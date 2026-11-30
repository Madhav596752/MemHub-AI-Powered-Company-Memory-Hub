import { useEffect, useRef, useState } from "react";
import { Loader2, Mic, ShieldAlert, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CONSENT_NOTICE, formatTimestamp, micErrorMessage, pickRecorderFormat } from "@/lib/meetingUtils";

// Records the microphone with the browser's MediaRecorder and hands the result back as a File.
// Nothing is uploaded here: the parent opens the normal "add meeting" form with the file preselected.
// Recording only starts after the person confirms that everyone present agreed, and after the browser's own permission prompt.
export default function RecordMeeting({ maxMinutes = 240, onDone, onCancel }) {
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState("idle"); // idle | requesting | recording | stopped
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [result, setResult] = useState(null); // { file, url }
  const recorder = useRef(null);
  const stream = useRef(null);
  const chunks = useRef([]);
  const timer = useRef(null);
  const format = useRef(pickRecorderFormat());

  function release() {
    clearInterval(timer.current);
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  }

  useEffect(() => () => { release(); if (recorder.current?.state === "recording") recorder.current.stop(); }, []);
  useEffect(() => () => { if (result?.url) URL.revokeObjectURL(result.url); }, [result]);

  const supported = Boolean(navigator.mediaDevices?.getUserMedia) && Boolean(format.current);

  async function start() {
    setError("");
    if (!consent) return;
    setPhase("requesting");
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      setPhase("idle");
      setError(micErrorMessage(err));
      return;
    }
    try {
      const rec = new MediaRecorder(stream.current, { mimeType: format.current.mime });
      chunks.current = [];
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.current.push(e.data); };
      rec.onstop = () => {
        release();
        const blob = new Blob(chunks.current, { type: format.current.mime.split(";")[0] });
        if (blob.size === 0) { setPhase("idle"); setError("Nothing was recorded."); return; }
        const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
        const file = new File([blob], `meeting-recording-${stamp}${format.current.ext}`, { type: blob.type });
        setResult({ file, url: URL.createObjectURL(blob) });
        setPhase("stopped");
      };
      rec.onerror = () => { release(); setPhase("idle"); setError("The recording stopped because of an error."); };
      rec.start(1000); // a chunk every second, so a crash does not lose everything
      recorder.current = rec;
      setSeconds(0);
      setPhase("recording");
      timer.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    } catch {
      release();
      setPhase("idle");
      setError("This browser cannot record audio. Try a recent Chrome, Edge, Firefox or Safari, or upload a file instead.");
    }
  }

  function stop() {
    if (recorder.current?.state === "recording") recorder.current.stop();
  }

  // Safety net: stop at the maximum length the server accepts.
  useEffect(() => {
    if (phase === "recording" && seconds >= maxMinutes * 60) stop();
  }, [seconds, phase, maxMinutes]);

  function cancel() {
    release();
    if (recorder.current?.state === "recording") { recorder.current.onstop = null; recorder.current.stop(); }
    onCancel();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Record meeting">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <h2 className="text-lg font-semibold tracking-tight">Record meeting</h2>
          <button type="button" onClick={cancel} className="p-1 rounded-md text-muted-foreground hover:text-foreground" title="Close"><X className="h-4 w-4" /></button>
        </div>

        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs flex gap-2 text-amber-300">
          <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
          <p>{CONSENT_NOTICE}</p>
        </div>

        {!supported && <p role="alert" className="text-sm text-destructive">This browser cannot record audio. Use Upload recording instead.</p>}

        {phase !== "stopped" && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consent} disabled={phase !== "idle"} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
            <span>Everyone in this meeting knows it is being recorded and has agreed.</span>
          </label>
        )}

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        {phase === "recording" && (
          <div className="flex items-center gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
            <span className="h-2.5 w-2.5 rounded-full bg-red-500 animate-pulse" />
            <span className="font-mono text-lg" aria-live="off">{formatTimestamp(seconds)}</span>
            <span className="text-xs text-muted-foreground">Recording… keep this tab open</span>
          </div>
        )}

        {phase === "stopped" && result && (
          <div className="space-y-2">
            <p className="text-sm">Recorded {formatTimestamp(seconds)}. Listen back before you continue:</p>
            <audio controls src={result.url} className="w-full" />
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          {phase === "idle" || phase === "requesting" ? (
            <Button type="button" className="rounded-lg" onClick={start} disabled={!consent || !supported || phase === "requesting"}>
              {phase === "requesting" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Mic className="h-4 w-4 mr-2" />}
              {phase === "requesting" ? "Waiting for permission…" : "Start recording"}
            </Button>
          ) : phase === "recording" ? (
            <Button type="button" variant="destructive" className="rounded-lg" onClick={stop}>
              <Square className="h-4 w-4 mr-2" /> Stop
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" className="rounded-lg" onClick={() => { setResult(null); setPhase("idle"); setSeconds(0); }}>Record again</Button>
              <Button type="button" className="rounded-lg" onClick={() => onDone(result.file)}>Use this recording</Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
