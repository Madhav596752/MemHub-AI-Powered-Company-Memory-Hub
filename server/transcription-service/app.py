"""MemHub transcription service: audio/video -> timestamped transcript segments with Whisper.

Endpoints (every one except /health needs the shared secret in the X-Internal-Token header):
  GET    /health          provider, ffmpeg availability, running jobs (no secrets)
  POST   /jobs            multipart: file, language ('auto' | 'hi' | 'en' | 'hinglish' | ISO code), jobKey  -> 202 {jobId}
  GET    /jobs/{id}       {status: queued|running|done|failed, progress, stage, error?, result?}
  DELETE /jobs/{id}       cancels a running job / forgets a finished one and removes its files

Why jobs: transcribing an hour of audio takes minutes. The Express backend submits a job, polls it, and stores the
result in PostgreSQL. This service keeps NOTHING durable: jobs live in memory, uploaded files are deleted as soon as a job
ends. If the service restarts, the backend sees "job not found" and simply submits the recording again (it still has the file).

jobKey makes submission idempotent: submitting the same key again returns the job that already exists instead of
starting a second transcription of the same recording.

Providers: groq (default, Groq's hosted Whisper; needs GROQ_API_KEY) or local (faster-whisper on this machine).
The Groq key is read from the environment / server/.env of the BACKEND host and never leaves it: browsers never talk to this service.
"""
import hmac
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Dict, Optional

import anyio
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile

import pipeline
from pipeline import GroqProvider, LocalProvider, TranscriptionError


def _load_env_file(allowed: set) -> None:
    """Same helper as the embedding service: read ONLY the listed keys from server/.env when they are not already set."""
    path = Path(__file__).resolve().parent.parent / ".env"
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key.startswith("export "):
            key = key[7:].strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].strip()
        if key in allowed and value and not os.environ.get(key, "").strip():
            os.environ[key] = value


_load_env_file({
    "TRANSCRIPTION_SERVICE_TOKEN", "TRANSCRIPTION_PROVIDER", "GROQ_API_KEY", "WHISPER_MODEL", "WHISPER_API_URL",
    "TRANSCRIPTION_CHUNK_SECONDS", "TRANSCRIPTION_MAX_UPLOAD_MB", "TRANSCRIPTION_MAX_CONCURRENCY",
    "WHISPER_LOCAL_MODEL", "WHISPER_LOCAL_DEVICE", "WHISPER_LOCAL_COMPUTE",
})

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("memhub.transcribe")


def _int(name: str, default: int, lo: int, hi: int) -> int:
    try:
        v = int(os.getenv(name, ""))
    except ValueError:
        return default
    return v if lo <= v <= hi else default


SERVICE_TOKEN = os.getenv("TRANSCRIPTION_SERVICE_TOKEN", "").strip()
if not SERVICE_TOKEN:
    raise RuntimeError(
        "TRANSCRIPTION_SERVICE_TOKEN is not set (neither in this terminal nor in server/.env). Set the same long random value "
        "for this service and for the Node server so only the Express backend can call it."
    )

PROVIDER_NAME = os.getenv("TRANSCRIPTION_PROVIDER", "groq").strip().lower()
CHUNK_SECONDS = _int("TRANSCRIPTION_CHUNK_SECONDS", 600, 60, 1500)
MAX_UPLOAD_BYTES = _int("TRANSCRIPTION_MAX_UPLOAD_MB", 1024, 1, 10_000) * 1024 * 1024
MAX_CONCURRENCY = _int("TRANSCRIPTION_MAX_CONCURRENCY", 1, 1, 8)
JOB_TTL_SECONDS = 3600
WORK_ROOT = Path(tempfile.gettempdir()) / "memhub-transcribe"
WORK_ROOT.mkdir(parents=True, exist_ok=True)


def build_provider():
    if PROVIDER_NAME == "local":
        return LocalProvider(os.getenv("WHISPER_LOCAL_MODEL", "small"), os.getenv("WHISPER_LOCAL_DEVICE", "auto"), os.getenv("WHISPER_LOCAL_COMPUTE", "default"))
    if PROVIDER_NAME != "groq":
        raise RuntimeError("TRANSCRIPTION_PROVIDER must be 'groq' or 'local'")
    key = os.getenv("GROQ_API_KEY", "").strip()
    if not key:
        logger.warning("GROQ_API_KEY is not set: every transcription will fail with provider_auth until it is.")
    return GroqProvider(key, os.getenv("WHISPER_MODEL", "whisper-large-v3"), os.getenv("WHISPER_API_URL", "https://api.groq.com/openai/v1"))


provider = build_provider()


class Job:
    def __init__(self, key: str, language: str):
        self.id = uuid.uuid4().hex
        self.key = key
        self.language = language
        self.status = "queued"
        self.stage = "queued"
        self.progress = 0
        self.error: Optional[Dict[str, object]] = None
        self.result: Optional[Dict[str, object]] = None
        self.cancel = threading.Event()
        self.created = time.time()
        self.finished: Optional[float] = None
        self.workdir = WORK_ROOT / self.id

    def view(self, include_result: bool = True) -> Dict[str, object]:
        out: Dict[str, object] = {"jobId": self.id, "status": self.status, "stage": self.stage, "progress": self.progress}
        if self.error:
            out["error"] = self.error
        if include_result and self.status == "done":
            out["result"] = self.result
        return out


class JobManager:
    def __init__(self, workers: int):
        self.jobs: Dict[str, Job] = {}
        self.by_key: Dict[str, str] = {}
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="transcribe")

    def submit(self, key: str, language: str, make_input) -> Job:
        with self.lock:
            self._sweep()
            existing = self.jobs.get(self.by_key.get(key, ""))
            if existing and existing.status != "failed":
                return existing  # idempotent: same recording, same job
            job = Job(key, language)
            self.jobs[job.id] = job
            self.by_key[key] = job.id
        job.workdir.mkdir(parents=True, exist_ok=True)
        try:
            src = make_input(job.workdir)
        except BaseException:
            self.forget(job.id)
            raise
        self.pool.submit(self._run, job, src)
        return job

    def _run(self, job: Job, src: Path):
        job.status, job.stage = "running", "starting"
        language = job.language

        def progress(stage: str, pct: int):
            job.stage, job.progress = stage, max(job.progress, min(pct, 99))

        try:
            if job.cancel.is_set():
                raise TranscriptionError("cancelled", "Transcription was cancelled.")
            job.result = pipeline.run_pipeline(src, job.workdir, provider, language, CHUNK_SECONDS, progress, job.cancel.is_set)
            job.status, job.stage, job.progress = "done", "done", 100
        except TranscriptionError as exc:
            logger.error("job %s failed: %s", job.id, exc.code)
            job.status, job.error = "failed", {"code": exc.code, "message": exc.message, "retryable": exc.retryable}
        except Exception:  # never leak internals to the client
            logger.exception("job %s crashed", job.id)
            job.status, job.error = "failed", {"code": "internal_error", "message": "The transcription service hit an unexpected error.", "retryable": True}
        finally:
            job.finished = time.time()
            shutil.rmtree(job.workdir, ignore_errors=True)  # the recording is never kept

    def get(self, job_id: str) -> Optional[Job]:
        with self.lock:
            return self.jobs.get(job_id)

    def forget(self, job_id: str):
        with self.lock:
            job = self.jobs.pop(job_id, None)
            if job:
                job.cancel.set()
                if self.by_key.get(job.key) == job.id:
                    self.by_key.pop(job.key, None)
                shutil.rmtree(job.workdir, ignore_errors=True)

    def _sweep(self):
        now = time.time()
        for jid in [j.id for j in self.jobs.values() if j.finished and now - j.finished > JOB_TTL_SECONDS]:
            job = self.jobs.pop(jid)
            if self.by_key.get(job.key) == jid:
                self.by_key.pop(job.key, None)

    def active(self) -> int:
        with self.lock:
            return sum(1 for j in self.jobs.values() if j.status in ("queued", "running"))


manager = JobManager(MAX_CONCURRENCY)
app = FastAPI(title="MemHub transcription service", docs_url=None, redoc_url=None, openapi_url=None)


def require_token(x_internal_token: str = Header(default="")):
    # Constant-time comparison, same trimming rule as the Node side.
    if not hmac.compare_digest(x_internal_token.strip().encode(), SERVICE_TOKEN.encode()):
        raise HTTPException(status_code=401, detail="invalid internal token")


@app.get("/health")
def health():
    return {
        "status": "ok", "provider": provider.name, "model": getattr(provider, "model", None),
        "ffmpeg": shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None,
        "groqConfigured": bool(os.getenv("GROQ_API_KEY", "").strip()) if provider.name == "groq" else None,
        "activeJobs": manager.active(),
    }


_KEY = re.compile(r"^[A-Za-z0-9:_.-]{8,120}$")


@app.post("/jobs", status_code=202, dependencies=[Depends(require_token)])
async def create_job(file: UploadFile = File(...), language: str = Form("auto"), jobKey: str = Form(...)):
    if not _KEY.match(jobKey):
        raise HTTPException(status_code=422, detail="invalid jobKey")
    try:
        pipeline.resolve_language(language)
    except TranscriptionError:
        raise HTTPException(status_code=422, detail="invalid language")

    def make_input(workdir: Path) -> Path:
        dst = workdir / "input.bin"  # the client's file name is never used
        size = 0
        with open(dst, "wb") as out:
            while True:
                block = file.file.read(1024 * 1024)
                if not block:
                    break
                size += len(block)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="file too large")
                out.write(block)
        if size == 0:
            raise HTTPException(status_code=422, detail="empty file")
        return dst

    # Reading the upload is blocking file I/O: do it off the event loop.
    job = await anyio.to_thread.run_sync(lambda: manager.submit(jobKey, language, make_input))
    return job.view(include_result=False)


@app.get("/jobs/{job_id}", dependencies=[Depends(require_token)])
def get_job(job_id: str):
    job = manager.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    return job.view()


@app.delete("/jobs/{job_id}", dependencies=[Depends(require_token)])
def delete_job(job_id: str):
    manager.forget(job_id)
    return {"deleted": True}
