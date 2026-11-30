"""Configurable speaker diarization for the MemHub transcription service.

Whisper alone is speech-to-text and does NOT identify who is speaking. This module provides
separate, configurable speaker diarization and aligns speaker turns to Whisper segments by
time overlap:

  - pyannote  (DIARIZATION_PROVIDER=pyannote)  pyannote/speaker-diarization-3.1 (requires pyannote.audio + HF_TOKEN)
  - remote    (DIARIZATION_PROVIDER=remote)    HTTP diarization endpoint (DIARIZATION_API_URL + DIARIZATION_API_KEY)
  - acoustic  (DIARIZATION_PROVIDER=acoustic)  local spectral/MFCC-style frame clustering on 16 kHz PCM audio (no GPU/HF token needed)
  - none      (DIARIZATION_PROVIDER=none)      disabled

Nothing here invents speaker identities: speakers get deterministic IDs (SPEAKER_00, SPEAKER_01, ...)
and neutral display labels (Speaker 1, Speaker 2, ...). Users can rename speakers in the MemHub UI.
"""
from __future__ import annotations

import logging
import math
import os
import shutil
import struct
import subprocess
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger("memhub.diarize")

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"


@dataclass(frozen=True)
class SpeakerTurn:
    start: float
    end: float
    speaker_key: str


class DiarizationError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _normalize_speaker_key(raw: str, index_map: Dict[str, str]) -> str:
    cleaned = str(raw or "").strip() or "SPEAKER_00"
    if cleaned not in index_map:
        index_map[cleaned] = f"SPEAKER_{len(index_map):02d}"
    return index_map[cleaned]


def _default_label(speaker_key: str, ordinal: int) -> str:
    return f"Speaker {ordinal + 1}"


def align_speakers(
    segments: List[Dict[str, object]],
    turns: Sequence[SpeakerTurn],
    *,
    max_gap_sec: float = 1.5,
) -> Tuple[List[Dict[str, object]], List[Dict[str, object]]]:
    """Associates each transcript segment with the best-overlapping speaker turn.

    Returns (updated_segments, speakers_metadata).
    """
    if not segments or not turns:
        return [dict(s) for s in segments], []

    ordered_turns = sorted((t for t in turns if t.end > t.start), key=lambda t: (t.start, t.end))
    if not ordered_turns:
        return [dict(s) for s in segments], []

    key_map: Dict[str, str] = {}
    first_seen_order: List[str] = []
    updated: List[Dict[str, object]] = []

    for seg in segments:
        s_start = float(seg.get("start", 0.0))
        s_end = max(s_start, float(seg.get("end", s_start)))
        overlap_by_key: Dict[str, float] = {}

        for turn in ordered_turns:
            if turn.start > s_end:
                break
            if turn.end <= s_start:
                continue
            ov = min(s_end, turn.end) - max(s_start, turn.start)
            if ov > 0:
                overlap_by_key[turn.speaker_key] = overlap_by_key.get(turn.speaker_key, 0.0) + ov

        chosen_raw: Optional[str] = None
        if overlap_by_key:
            chosen_raw = max(overlap_by_key.items(), key=lambda item: item[1])[0]
        else:
            mid = (s_start + s_end) / 2.0
            nearest = min(
                ordered_turns,
                key=lambda t: 0.0 if t.start <= mid <= t.end else min(abs(mid - t.start), abs(mid - t.end)),
            )
            dist = 0.0 if nearest.start <= mid <= nearest.end else min(abs(mid - nearest.start), abs(mid - nearest.end))
            if dist <= max_gap_sec:
                chosen_raw = nearest.speaker_key

        row = dict(seg)
        if chosen_raw is not None:
            s_key = _normalize_speaker_key(chosen_raw, key_map)
            if s_key not in first_seen_order:
                first_seen_order.append(s_key)
            row["speakerKey"] = s_key
            row["speaker"] = _default_label(s_key, first_seen_order.index(s_key))
        updated.append(row)

    stats: Dict[str, Dict[str, object]] = {
        s_key: {
            "speakerKey": s_key,
            "label": _default_label(s_key, idx),
            "segmentCount": 0,
            "speakingSec": 0.0,
        }
        for idx, s_key in enumerate(first_seen_order)
    }
    for row in updated:
        s_key = row.get("speakerKey")
        if isinstance(s_key, str) and s_key in stats:
            stats[s_key]["segmentCount"] = int(stats[s_key]["segmentCount"]) + 1
            dur = max(0.0, float(row.get("end", 0.0)) - float(row.get("start", 0.0)))
            stats[s_key]["speakingSec"] = round(float(stats[s_key]["speakingSec"]) + dur, 2)

    return updated, list(stats.values())


# ---------------------------------------------------------------- providers

class NullDiarizer:
    name = "none"
    enabled = False

    def diarize(self, audio_path: Path, workdir: Path, segments: Optional[List[Dict[str, object]]] = None) -> List[SpeakerTurn]:
        return []


class PyannoteDiarizer:
    """Real speaker diarization using pyannote.audio."""
    name = "pyannote"
    enabled = True

    def __init__(self, model: str = "pyannote/speaker-diarization-3.1", auth_token: str = "", min_speakers: Optional[int] = None, max_speakers: Optional[int] = None):
        self.model = model
        self.auth_token = auth_token.strip()
        self.min_speakers = min_speakers
        self.max_speakers = max_speakers
        self._pipeline = None

    def _load(self):
        if self._pipeline is None:
            try:
                from pyannote.audio import Pipeline  # type: ignore
            except ImportError as exc:
                raise DiarizationError("diarization_missing", "pyannote.audio is not installed.") from exc
            if not self.auth_token:
                raise DiarizationError("diarization_auth", "HF_TOKEN / PYANNOTE_AUTH_TOKEN is required for pyannote diarization.")
            try:
                self._pipeline = Pipeline.from_pretrained(self.model, use_auth_token=self.auth_token)
            except TypeError:
                self._pipeline = Pipeline.from_pretrained(self.model, token=self.auth_token)
        return self._pipeline

    def diarize(self, audio_path: Path, workdir: Path, segments: Optional[List[Dict[str, object]]] = None) -> List[SpeakerTurn]:
        wav_path = _ensure_wav_16k(audio_path, workdir / "diarize_input.wav")
        try:
            pipe = self._load()
            kwargs = {}
            if self.min_speakers:
                kwargs["min_speakers"] = self.min_speakers
            if self.max_speakers:
                kwargs["max_speakers"] = self.max_speakers
            annotation = pipe(str(wav_path), **kwargs)
            turns: List[SpeakerTurn] = []
            for turn, _, speaker in annotation.itertracks(yield_label=True):
                if float(turn.end) > float(turn.start):
                    turns.append(SpeakerTurn(start=round(float(turn.start), 3), end=round(float(turn.end), 3), speaker_key=str(speaker)))
            return turns
        finally:
            if wav_path != audio_path:
                wav_path.unlink(missing_ok=True)


class RemoteDiarizer:
    """Calls an external HTTP diarization microservice."""
    name = "remote"
    enabled = True

    def __init__(self, url: str, api_key: str = "", timeout_sec: float = 300.0, client=None):
        import httpx
        self.url = url.strip().rstrip("/")
        self.api_key = api_key.strip()
        self.client = client or httpx.Client(timeout=timeout_sec)

    def diarize(self, audio_path: Path, workdir: Path, segments: Optional[List[Dict[str, object]]] = None) -> List[SpeakerTurn]:
        if not self.url:
            raise DiarizationError("diarization_misconfigured", "DIARIZATION_API_URL is not configured.")
        headers = {}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        with open(audio_path, "rb") as fh:
            res = self.client.post(self.url, headers=headers, files={"file": (audio_path.name, fh)})
        if res.status_code != 200:
            raise DiarizationError("diarization_failed", f"Remote diarization failed with HTTP {res.status_code}.")
        body = res.json()
        raw_turns = body.get("turns") or body.get("segments") or []
        turns: List[SpeakerTurn] = []
        for item in raw_turns:
            start = float(item.get("start", 0.0))
            end = float(item.get("end", 0.0))
            speaker = str(item.get("speaker") or item.get("speakerKey") or "").strip()
            if end > start and speaker:
                turns.append(SpeakerTurn(start=round(start, 3), end=round(end, 3), speaker_key=speaker))
        return turns


def _ensure_wav_16k(src: Path, dst: Path) -> Path:
    if src.suffix.lower() == ".wav":
        return src
    res = subprocess.run(
        [FFMPEG, "-nostdin", "-v", "error", "-y", "-i", str(src), "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", str(dst)],
        capture_output=True, text=True, timeout=600, check=False,
    )
    if res.returncode != 0 or not dst.exists():
        raise DiarizationError("diarization_ffmpeg_failed", "Could not prepare audio for diarization.")
    return dst


def _read_pcm_16k(wav_path: Path) -> Tuple[int, List[float]]:
    with wave.open(str(wav_path), "rb") as wf:
        rate = wf.getframerate()
        channels = wf.getnchannels()
        width = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if width != 2 or not frames:
        return rate, []
    count = len(frames) // 2
    samples = struct.unpack(f"<{count}h", frames)
    if channels > 1:
        samples = samples[::channels]
    return rate, [s / 32768.0 for s in samples]


def _segment_features(samples: Sequence[float], rate: int, start_sec: float, end_sec: float) -> Optional[Tuple[float, float, float, float]]:
    """Extracts lightweight acoustic voice signature: (log_rms, zcr, spectral_tilt, pitch_proxy)."""
    i0 = max(0, int(start_sec * rate))
    i1 = min(len(samples), int(end_sec * rate))
    if i1 - i0 < max(160, int(0.12 * rate)):
        return None
    chunk = samples[i0:i1]
    n = len(chunk)
    rms = math.sqrt(sum(x * x for x in chunk) / n)
    if rms < 1e-4:
        return None
    zcr = sum(1 for a, b in zip(chunk, chunk[1:]) if (a >= 0) != (b >= 0)) / max(1, n - 1)
    # First-order difference energy ratio approximates spectral centroid / brightness
    diff_rms = math.sqrt(sum((b - a) ** 2 for a, b in zip(chunk, chunk[1:])) / max(1, n - 1))
    brightness = diff_rms / (rms + 1e-8)
    # Short-lag autocorrelation pitch proxy (80 Hz - 300 Hz -> lags 53..200 at 16 kHz)
    lo_lag = max(16, rate // 300)
    hi_lag = min(n // 2, rate // 75)
    best_corr = 0.0
    best_lag = lo_lag
    step = max(1, (n - hi_lag) // 400)
    for lag in range(lo_lag, hi_lag, 2):
        acc = 0.0
        norm_a = 0.0
        norm_b = 0.0
        for idx in range(0, n - lag, step):
            va, vb = chunk[idx], chunk[idx + lag]
            acc += va * vb
            norm_a += va * va
            norm_b += vb * vb
        denom = math.sqrt(norm_a * norm_b) + 1e-9
        corr = acc / denom
        if corr > best_corr:
            best_corr = corr
            best_lag = lag
    pitch_hz = (rate / best_lag) if best_corr > 0.25 else 150.0
    return (
        math.log10(rms + 1e-6),
        zcr * 10.0,
        brightness * 5.0,
        pitch_hz / 100.0,
    )


def _dist(a: Tuple[float, ...], b: Tuple[float, ...]) -> float:
    # Pitch and spectral brightness carry the strongest speaker-distinguishing weight
    weights = (0.4, 1.2, 1.5, 2.2)
    return math.sqrt(sum(w * (x - y) ** 2 for w, x, y in zip(weights, a, b)))


class AcousticDiarizer:
    """Pure-Python acoustic feature clustering over speech segments (no GPU or HF token required).

    Uses pitch-proxy, zero-crossing rate, spectral brightness, and energy features per speech
    segment and clusters distinct voices when their acoustic signatures diverge above threshold.
    """
    name = "acoustic"
    enabled = True

    def __init__(self, distance_threshold: float = 0.55, max_speakers: int = 8):
        self.distance_threshold = distance_threshold
        self.max_speakers = max_speakers

    def diarize(self, audio_path: Path, workdir: Path, segments: Optional[List[Dict[str, object]]] = None) -> List[SpeakerTurn]:
        if not segments:
            return []
        wav_path = _ensure_wav_16k(audio_path, workdir / "diarize_input.wav")
        try:
            rate, samples = _read_pcm_16k(wav_path)
            if not samples or rate <= 0:
                return []

            centroids: List[Tuple[float, ...]] = []
            counts: List[int] = []
            turns: List[SpeakerTurn] = []

            for seg in segments:
                start = float(seg.get("start", 0.0))
                end = float(seg.get("end", start))
                if end <= start:
                    continue
                feat = _segment_features(samples, rate, start, end)
                if feat is None:
                    speaker_idx = 0 if centroids else 0
                elif not centroids:
                    centroids.append(feat)
                    counts.append(1)
                    speaker_idx = 0
                else:
                    distances = [_dist(feat, c) for c in centroids]
                    best_idx = min(range(len(distances)), key=lambda i: distances[i])
                    if distances[best_idx] > self.distance_threshold and len(centroids) < self.max_speakers:
                        centroids.append(feat)
                        counts.append(1)
                        speaker_idx = len(centroids) - 1
                    else:
                        speaker_idx = best_idx
                        n = counts[best_idx]
                        centroids[best_idx] = tuple((c * n + f) / (n + 1) for c, f in zip(centroids[best_idx], feat))
                        counts[best_idx] = n + 1

                turns.append(SpeakerTurn(start=round(start, 3), end=round(end, 3), speaker_key=f"SPEAKER_{speaker_idx:02d}"))
            return turns
        finally:
            if wav_path != audio_path:
                wav_path.unlink(missing_ok=True)


def build_diarizer() -> object:
    enabled_raw = os.getenv("DIARIZATION_ENABLED", "false").strip().lower()
    provider = os.getenv("DIARIZATION_PROVIDER", "none").strip().lower()
    if enabled_raw in ("false", "0", "no", "") and provider in ("none", ""):
        return NullDiarizer()
    if enabled_raw in ("false", "0", "no"):
        return NullDiarizer()
    if provider in ("", "auto"):
        if os.getenv("HF_TOKEN", "").strip() or os.getenv("PYANNOTE_AUTH_TOKEN", "").strip():
            provider = "pyannote"
        elif os.getenv("DIARIZATION_API_URL", "").strip():
            provider = "remote"
        else:
            provider = "acoustic"
    if provider == "none":
        return NullDiarizer()
    if provider == "pyannote":
        token = os.getenv("HF_TOKEN", "").strip() or os.getenv("PYANNOTE_AUTH_TOKEN", "").strip()
        model = os.getenv("DIARIZATION_MODEL", "pyannote/speaker-diarization-3.1").strip()
        return PyannoteDiarizer(model=model, auth_token=token)
    if provider == "remote":
        return RemoteDiarizer(
            url=os.getenv("DIARIZATION_API_URL", ""),
            api_key=os.getenv("DIARIZATION_API_KEY", ""),
        )
    if provider == "acoustic":
        return AcousticDiarizer()
    raise RuntimeError("DIARIZATION_PROVIDER must be 'none', 'pyannote', 'remote', or 'acoustic'")
