"""HTTP layer: authentication, upload limits, job lifecycle, idempotency, clean-up."""
import subprocess
import time

import pytest
from fastapi.testclient import TestClient

import app as service
import pipeline
from test_pipeline import FakeProvider

TOKEN = {"X-Internal-Token": "unit-test-token-0123456789"}


@pytest.fixture(autouse=True)
def fake_provider(monkeypatch):
    monkeypatch.setattr(service, "provider", FakeProvider())


@pytest.fixture(scope="module")
def wav(tmp_path_factory):
    p = tmp_path_factory.mktemp("w") / "a.wav"
    subprocess.run([pipeline.FFMPEG, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", str(p)], check=True)
    return p.read_bytes()


client = TestClient(service.app)


def submit(data, key="meeting:abc12345:1", language="auto", name="rec.wav", headers=TOKEN):
    return client.post("/jobs", headers=headers, data={"jobKey": key, "language": language}, files={"file": (name, data)})


def wait(job_id, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        body = client.get(f"/jobs/{job_id}", headers=TOKEN).json()
        if body["status"] in ("done", "failed"):
            return body
        time.sleep(0.1)
    raise AssertionError("job did not finish")


def test_health_needs_no_token_and_leaks_no_secret():
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["status"] == "ok" and r.json()["ffmpeg"] is True
    assert "gsk_" not in r.text and "unit-test-token" not in r.text


@pytest.mark.parametrize("headers", [{}, {"X-Internal-Token": "wrong"}, {"X-Internal-Token": ""}])
def test_every_job_endpoint_requires_the_token(headers, wav):
    assert submit(wav, headers=headers).status_code == 401
    assert client.get("/jobs/abc", headers=headers).status_code == 401
    assert client.delete("/jobs/abc", headers=headers).status_code == 401


def test_token_is_trimmed_like_the_node_side(wav):
    assert submit(wav, key="meeting:trim0001:1", headers={"X-Internal-Token": "  unit-test-token-0123456789 "}).status_code == 202


def test_job_lifecycle_returns_segments_and_deletes_files(wav):
    r = submit(wav, key="meeting:life0001:1")
    assert r.status_code == 202 and "result" not in r.json()
    done = wait(r.json()["jobId"])
    assert done["status"] == "done" and done["progress"] == 100
    seg = done["result"]["segments"]
    assert seg[0]["text"] == "Hello team." and done["result"]["language"] == "en"
    assert not (service.WORK_ROOT / r.json()["jobId"]).exists()  # the recording is not kept
    assert client.delete(f"/jobs/{r.json()['jobId']}", headers=TOKEN).json() == {"deleted": True}
    assert client.get(f"/jobs/{r.json()['jobId']}", headers=TOKEN).status_code == 404


def test_same_job_key_does_not_start_a_second_transcription(wav):
    first = submit(wav, key="meeting:idem0001:1").json()["jobId"]
    second = submit(wav, key="meeting:idem0001:1").json()["jobId"]
    assert first == second
    wait(first)
    assert len(service.provider.calls) == 1


def test_failed_job_can_be_resubmitted_with_the_same_key():
    bad = submit(b"not media " * 100, key="meeting:retry001:1").json()["jobId"]
    failed = wait(bad)
    assert failed["status"] == "failed" and failed["error"]["code"] == "invalid_media" and "result" not in failed
    again = submit(b"still not media " * 100, key="meeting:retry001:1").json()["jobId"]
    assert again != bad


def test_validation_errors(wav, monkeypatch):
    assert submit(wav, key="x").status_code == 422  # key too short / unsafe
    assert submit(wav, key="bad key with spaces").status_code == 422
    assert submit(wav, key="meeting:lang0001:1", language="en; rm -rf /").status_code == 422
    assert submit(b"", key="meeting:empty001:1").status_code == 422
    monkeypatch.setattr(service, "MAX_UPLOAD_BYTES", 1000)
    assert submit(wav, key="meeting:big00001:1").status_code == 413


def test_oversize_upload_leaves_no_files_behind(wav, monkeypatch):
    before = set(p.name for p in service.WORK_ROOT.iterdir())
    monkeypatch.setattr(service, "MAX_UPLOAD_BYTES", 1000)
    assert submit(wav, key="meeting:big00002:1").status_code == 413
    assert set(p.name for p in service.WORK_ROOT.iterdir()) == before


def test_client_file_name_is_never_used_as_a_path(wav):
    r = submit(wav, key="meeting:path0001:1", name="../../etc/passwd")
    assert r.status_code == 202
    assert wait(r.json()["jobId"])["status"] == "done"


def test_unknown_job_is_404():
    assert client.get("/jobs/doesnotexist", headers=TOKEN).status_code == 404
