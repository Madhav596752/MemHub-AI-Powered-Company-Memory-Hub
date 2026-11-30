// Shared helpers of the meeting screens (no React in here, so they are easy to test).

export const MEDIA_RE = /\.(mp3|wav|m4a|mp4|webm)$/i;
export const TEXT_RE = /\.(txt|md|vtt|srt|docx|pdf)$/i;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024; // keep in sync with the server (routes/meetings.js)

// Used until GET /api/meetings/config answers (and when it cannot): permissive, the server is the real check.
export const DEFAULT_CONFIG = {
  transcriptionEnabled: true,
  analysisEnabled: true,
  maxMediaMb: 500,
  maxMediaMinutes: 240,
  languages: ["auto", "en", "hi", "hinglish"],
};

export const LANGUAGE_LABELS = {
  auto: "Detect automatically",
  en: "English",
  hi: "Hindi",
  hinglish: "Hindi + English mixed",
};

export const CONSENT_NOTICE =
  "Record or upload a meeting only if every participant has been told and has agreed. Recordings and their transcripts are visible to your company's members and are processed by an AI speech-to-text service.";

export const isMedia = (name) => MEDIA_RE.test(String(name || ""));

// -> an error message, or null when the file is acceptable. Mirrors the server checks (which stay authoritative).
export function fileProblem(file, config = DEFAULT_CONFIG) {
  if (!file) return "Choose a file";
  if (!MEDIA_RE.test(file.name) && !TEXT_RE.test(file.name)) {
    return "Only MP3, WAV, M4A, MP4, WEBM, TXT, MD, VTT, SRT, DOCX and PDF files are allowed";
  }
  if (file.size === 0) return "That file is empty";
  if (MEDIA_RE.test(file.name)) {
    const max = (config.maxMediaMb || DEFAULT_CONFIG.maxMediaMb) * 1024 * 1024;
    if (file.size > max) return `The recording is too large (maximum ${config.maxMediaMb} MB)`;
  } else if (file.size > MAX_TEXT_BYTES) {
    return "File is too large (maximum 5 MB)";
  }
  return null;
}

export function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

export function formatDuration(sec) {
  const total = Math.round(Number(sec) || 0);
  if (total <= 0) return "—";
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`;
  if (m > 0) return `${m} min`;
  return `${total} s`;
}

export function formatDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

export const STAGE_LABELS = {
  queued: "Waiting in the queue",
  transcribing: "Transcribing the audio",
  saving: "Saving the transcript",
  summarizing: "Writing the summary and finding tasks",
  indexing: "Making it searchable",
  done: "Done",
};

export const isActiveJob = (processing) => processing?.status === "PENDING" || processing?.status === "PROCESSING";

// Parts of the pipeline that finished, in words (for a FAILED job: what is still safe).
export function savedParts(processing) {
  const s = processing?.stages || {};
  const out = [];
  if (s.transcription === "ok") out.push("transcript");
  if (s.analysis === "ok") out.push("summary and tasks");
  if (s.indexing === "ok") out.push("search index");
  return out;
}

export const STATUS_OPTIONS = [
  { value: "OPEN", label: "Open" },
  { value: "IN_PROGRESS", label: "In progress" },
  { value: "COMPLETED", label: "Completed" },
  { value: "CANCELLED", label: "Cancelled" },
];

// Best container the browser can record: [mime, file extension the server accepts]
export function pickRecorderFormat() {
  if (typeof MediaRecorder === "undefined") return null;
  const options = [
    ["audio/webm;codecs=opus", ".webm"],
    ["audio/webm", ".webm"],
    ["audio/mp4", ".m4a"],
  ];
  for (const [mime, ext] of options) {
    if (typeof MediaRecorder.isTypeSupported !== "function" || MediaRecorder.isTypeSupported(mime)) return { mime, ext };
  }
  return null;
}

export function micErrorMessage(err) {
  const name = err?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found on this device.";
  if (name === "NotReadableError") return "The microphone is in use by another application.";
  return "Could not start recording. Please try again.";
}
