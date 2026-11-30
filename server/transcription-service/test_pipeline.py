"""Pipeline tests. Audio/video fixtures are REAL files generated with ffmpeg; the speech-to-text provider is faked
(no network, no API key needed), except GroqProvider's HTTP handling, which is tested against httpx.MockTransport."""
import subprocess

import httpx
import pytest

import pipeline
from pipeline import GroqProvider, TranscriptionError


def ffmpeg(*args):
    subprocess.run([pipeline.FFMPEG, "-nostdin", "-v", "error", "-y", *args], check=True)


@pytest.fixture(scope="module")
def media(tmp_path_factory):
    d = tmp_path_factory.mktemp("media")
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=3", str(d / "short.wav"))
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=330:duration=150", "-c:a", "libmp3lame", str(d / "long.mp3"))
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=300:duration=4", "-c:a", "aac", str(d / "voice.m4a"))
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=3", "-f", "lavfi", "-i", "sine=frequency=500:duration=3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(d / "video.mp4"))
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=2", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(d / "silent_video.mp4"))
    (d / "garbage.mp3").write_bytes(b"this is not audio at all" * 50)
    return d


class FakeProvider:
    name, model, chunked = "fake", "fake-whisper", True

    def __init__(self, lang="en", fail_on=None):
        self.calls, self.lang, self.fail_on = [], lang, fail_on

    def transcribe(self, path, language, prompt, duration, progress):
        self.calls.append({"duration": round(duration, 1), "language": language, "prompt": prompt, "suffix": path.suffix})
        if self.fail_on is not None and len(self.calls) == self.fail_on:
            raise TranscriptionError("provider_failed", "boom", retryable=True)
        return {"language": self.lang, "segments": [
            {"start": 0.0, "end": 2.0, "text": " Hello team. ", "avg_logprob": -0.2, "no_speech_prob": 0.01},
            {"start": 2.0, "end": min(4.0, duration), "text": "हम आज release पर बात करेंगे।", "avg_logprob": -0.3, "no_speech_prob": 0.02},
        ]}


def run(src, tmp_path, provider, chunk=600, language=None, cancelled=lambda: False):
    stages = []
    out = pipeline.run_pipeline(src, tmp_path, provider, language, chunk, lambda s, p: stages.append((s, p)), cancelled)
    return out, stages


# ------------------------------------------------------------------ pure helpers

def test_parse_silences():
    err = "[silencedetect] silence_start: 10.5\n[silencedetect] silence_end: 11.7 | silence_duration: 1.2\n[silencedetect] silence_start: 40\n[silencedetect] silence_end: 41.25"
    assert pipeline.parse_silences(err) == [(10.5, 11.7), (40.0, 41.25)]
    assert pipeline.parse_silences("") == []


def test_plan_chunks_short_recording_is_one_chunk():
    assert pipeline.plan_chunks(300, [], 600) == [(0.0, 300)]
    assert pipeline.plan_chunks(0, [], 600) == []


def test_plan_chunks_cuts_in_the_nearest_pause():
    plan = pipeline.plan_chunks(1500, [(590, 592), (1205, 1207)], 600)
    assert plan[0] == (0.0, 591.0) and plan[1][0] == 591.0
    assert plan[1][1] == 1206.0  # second cut moved to the pause near 1200


def test_plan_chunks_without_pauses_cuts_exactly_and_covers_everything():
    plan = pipeline.plan_chunks(1700, [], 600)
    assert plan == [(0.0, 600.0), (600.0, 1200.0), (1200.0, 1700.0)]
    assert all(a[1] == b[0] for a, b in zip(plan, plan[1:])) and plan[-1][1] == 1700


def test_plan_chunks_never_leaves_a_tiny_last_chunk():
    plan = pipeline.plan_chunks(1210, [], 600)
    assert plan[-1][1] - plan[-1][0] >= 20


def test_resolve_language():
    assert pipeline.resolve_language(None) == (None, None)
    assert pipeline.resolve_language("auto") == (None, None)
    assert pipeline.resolve_language("HI") == ("hi", None)
    lang, prompt = pipeline.resolve_language("hinglish")
    assert lang is None and "Hindi" in prompt
    with pytest.raises(TranscriptionError):
        pipeline.resolve_language("english; rm -rf /")


def test_clean_segments_drops_silence_hallucinations_and_loops():
    segs = [
        {"start": 0, "end": 1, "text": "Real speech", "avg_logprob": -0.2, "no_speech_prob": 0.1},
        {"start": 1, "end": 2, "text": "Thank you.", "avg_logprob": -1.6, "no_speech_prob": 0.9},  # hallucinated on silence
        {"start": 2, "end": 3, "text": "   ", "avg_logprob": -0.1, "no_speech_prob": 0.0},
        {"start": 3, "end": 4, "text": "...", "avg_logprob": -0.1, "no_speech_prob": 0.0},
        *[{"start": 4 + i, "end": 5 + i, "text": "Okay.", "avg_logprob": -0.3, "no_speech_prob": 0.1} for i in range(6)],
    ]
    out = pipeline.clean_segments(segs)
    assert [s["text"] for s in out] == ["Real speech", "Okay.", "Okay."]


def test_merge_chunks_offsets_timestamps_and_picks_dominant_language():
    a = {"language": "en", "segments": [{"start": 0, "end": 2, "text": "one", "avg_logprob": -0.1, "no_speech_prob": 0}]}
    b = {"language": "hi", "segments": [{"start": 1, "end": 9, "text": "दो", "avg_logprob": -0.1, "no_speech_prob": 0}]}
    out = pipeline.merge_chunks([(0.0, a), (600.0, b)])
    assert [(s["start"], s["end"]) for s in out["segments"]] == [(0.0, 2.0), (601.0, 609.0)]
    assert out["language"] == "hi" and out["segments"][1]["text"] == "दो"


# ------------------------------------------------------------------ Groq HTTP handling (mock transport)

def groq(handler, sleeps):
    return GroqProvider("gsk_x", client=httpx.Client(transport=httpx.MockTransport(handler)), sleep=lambda s: sleeps.append(s))


def test_groq_success_sends_whisper_params_and_parses_segments(media):
    seen = {}

    def handler(req):
        seen["auth"] = req.headers["authorization"]
        body = req.read().decode("utf-8", "ignore")
        seen["body"] = body
        return httpx.Response(200, json={"language": "hindi", "text": "x", "segments": [{"start": 0.0, "end": 1.5, "text": "नमस्ते", "avg_logprob": -0.2, "no_speech_prob": 0.01}]})

    out = groq(handler, []).transcribe(media / "short.wav", "hi", "hint", 3.0, lambda f: None)
    assert seen["auth"] == "Bearer gsk_x"
    for needle in ("whisper-large-v3", "verbose_json", "segment", 'name="language"', "hint"):
        assert needle in seen["body"]
    assert out["segments"][0]["text"] == "नमस्ते" and out["language"] == "hindi"


def test_groq_auto_language_sends_no_language_field(media):
    seen = {}

    def handler(req):
        seen["body"] = req.read().decode("utf-8", "ignore")
        return httpx.Response(200, json={"language": "en", "segments": []})

    groq(handler, []).transcribe(media / "short.wav", None, None, 3.0, lambda f: None)
    assert 'name="language"' not in seen["body"]


def test_groq_retries_rate_limit_then_succeeds(media):
    calls, sleeps = [], []

    def handler(req):
        calls.append(1)
        if len(calls) < 3:
            return httpx.Response(429, headers={"retry-after": "3"}, json={"error": {"message": "slow down"}})
        return httpx.Response(200, json={"language": "en", "segments": [{"start": 0, "end": 1, "text": "ok"}]})

    out = groq(handler, sleeps).transcribe(media / "short.wav", None, None, 3.0, lambda f: None)
    assert len(calls) == 3 and len(sleeps) == 2 and out["segments"][0]["text"] == "ok"


def test_groq_gives_up_after_retries(media):
    with pytest.raises(TranscriptionError) as e:
        groq(lambda req: httpx.Response(503, json={}), []).transcribe(media / "short.wav", None, None, 3.0, lambda f: None)
    assert e.value.code == "provider_failed" and e.value.retryable


def test_groq_bad_key_is_not_retried_and_the_key_is_not_in_the_message(media):
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(401, json={"error": {"message": "invalid api key gsk_x"}})

    with pytest.raises(TranscriptionError) as e:
        groq(handler, []).transcribe(media / "short.wav", None, None, 3.0, lambda f: None)
    assert e.value.code == "provider_auth" and len(calls) == 1 and "gsk_x" not in e.value.message


def test_groq_network_error_is_retried(media):
    calls = []

    def handler(req):
        calls.append(1)
        raise httpx.ConnectError("down")

    with pytest.raises(TranscriptionError) as e:
        groq(handler, []).transcribe(media / "short.wav", None, None, 3.0, lambda f: None)
    assert e.value.code == "provider_unreachable" and len(calls) == 3


# ------------------------------------------------------------------ full pipeline on real media

@pytest.mark.parametrize("name", ["short.wav", "voice.m4a", "video.mp4"])
def test_pipeline_transcribes_audio_and_extracts_audio_from_video(media, tmp_path, name):
    fake = FakeProvider()
    out, stages = run(media / name, tmp_path, fake)
    assert out["provider"] == "fake" and out["language"] == "en"
    assert out["segments"][0]["text"] == "Hello team."  # whitespace normalised
    assert out["segments"][1]["text"].startswith("हम आज")  # Hindi / mixed text preserved
    assert fake.calls[0]["suffix"] == ".flac"  # the provider only ever sees extracted 16 kHz mono audio
    assert out["durationSec"] > 1 and stages[-1][1] == 98
    assert [p for _, p in stages] == sorted(p for _, p in stages)  # progress never goes backwards


def test_pipeline_chunks_long_recordings_and_offsets_timestamps(media, tmp_path):
    fake = FakeProvider()
    out, stages = run(media / "long.mp3", tmp_path, fake, chunk=60)
    assert len(fake.calls) == 3  # 150 s in chunks of ~60 s
    starts = [s["start"] for s in out["segments"]]
    assert starts == sorted(starts) and starts[-1] > 100  # last chunk's segments sit near its own offset
    assert max(p for _, p in stages) <= 98
    assert not list(tmp_path.glob("chunk_*"))  # chunk files are removed as they are used


def test_pipeline_passes_language_and_hinglish_prompt(media, tmp_path):
    fake = FakeProvider()
    run(media / "short.wav", tmp_path, fake, language="hi")
    assert fake.calls[0]["language"] == "hi" and fake.calls[0]["prompt"] is None
    fake2 = FakeProvider()
    run(media / "short.wav", tmp_path, fake2, language="hinglish")
    assert fake2.calls[0]["language"] is None and "Hindi" in fake2.calls[0]["prompt"]


def test_pipeline_rejects_unreadable_and_audioless_files(media, tmp_path):
    with pytest.raises(TranscriptionError) as e:
        run(media / "garbage.mp3", tmp_path, FakeProvider())
    assert e.value.code == "invalid_media"
    with pytest.raises(TranscriptionError) as e:
        run(media / "silent_video.mp4", tmp_path, FakeProvider())
    assert e.value.code == "no_audio_stream"


def test_pipeline_failed_chunk_names_the_part_and_is_retryable(media, tmp_path):
    with pytest.raises(TranscriptionError) as e:
        run(media / "long.mp3", tmp_path, FakeProvider(fail_on=2), chunk=60)
    assert e.value.code == "chunk_failed" and "Part 2 of 3" in e.value.message and e.value.retryable


def test_pipeline_auth_failure_is_not_wrapped(media, tmp_path):
    class Bad(FakeProvider):
        def transcribe(self, *a, **k):
            raise TranscriptionError("provider_auth", "bad key")

    with pytest.raises(TranscriptionError) as e:
        run(media / "long.mp3", tmp_path, Bad(), chunk=60)
    assert e.value.code == "provider_auth"


def test_pipeline_can_be_cancelled_between_chunks(media, tmp_path):
    with pytest.raises(TranscriptionError) as e:
        run(media / "long.mp3", tmp_path, FakeProvider(), chunk=60, cancelled=lambda: True)
    assert e.value.code == "cancelled"


def test_pipeline_reports_an_empty_transcript(media, tmp_path):
    class Silent(FakeProvider):
        def transcribe(self, *a, **k):
            return {"language": "en", "segments": [{"start": 0, "end": 1, "text": "Thank you.", "avg_logprob": -2.0, "no_speech_prob": 0.99}]}

    with pytest.raises(TranscriptionError) as e:
        run(media / "short.wav", tmp_path, Silent())
    assert e.value.code == "empty_transcript"
