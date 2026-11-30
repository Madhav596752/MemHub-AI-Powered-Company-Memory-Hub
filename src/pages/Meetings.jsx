import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Loader2, Mic, Plus, ShieldAlert, Trash2, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import EmptyState from "@/components/EmptyState";
import MeetingAnalytics from "@/components/meetings/MeetingAnalytics";
import MeetingDetail from "@/components/meetings/MeetingDetail";
import MeetingIntelligence from "@/components/meetings/MeetingIntelligence";
import MeetingSearch from "@/components/meetings/MeetingSearch";
import ProcessingStatus from "@/components/meetings/ProcessingStatus";
import RecordMeeting from "@/components/meetings/RecordMeeting";
import { api } from "@/api";
import { useAuth } from "@/contexts/AuthContext";
import { CONSENT_NOTICE, DEFAULT_CONFIG, LANGUAGE_LABELS, fileProblem, formatDate, isActiveJob, isMedia } from "@/lib/meetingUtils";

const EMPTY_FORM = { title: "", date: "", attendees: "", kind: "transcript", platform: "", meetingUrl: "", transcript: "", language: "auto" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inputCls =
  "w-full h-10 px-3 text-sm rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40";

function GraphBadge({ ingestion }) {
  if (!ingestion) return <span className="text-muted-foreground text-xs">—</span>;
  const styles = {
    processed: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
    failed: "bg-red-500/10 text-red-400 border-red-500/20",
    skipped: "bg-amber-500/10 text-amber-400 border-amber-500/20",
  };
  const label = { processed: "In graph", failed: "Graph failed", skipped: "Graph off" }[ingestion.status] || ingestion.status;
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${styles[ingestion.status] || styles.skipped}`}>
      {label}
    </span>
  );
}

export default function Meetings() {
  // Deleting is administrator-only on the server; members simply don't see the control.
  const isAdmin = Boolean(useAuth()?.isAdmin);
  const [meetings, setMeetings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [recordingMode, setRecordingMode] = useState(false); // the form was opened with "Upload recording"
  const [showRecorder, setShowRecorder] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [file, setFile] = useState(null);
  const [consent, setConsent] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [retryingId, setRetryingId] = useState(null);
  const [searching, setSearching] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  const fileInput = useRef(null);

  const loadMeetings = useCallback(async () => {
    try {
      const data = await api("/api/meetings");
      setMeetings(data.meetings);
      setLoadError("");
    } catch (err) {
      setLoadError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadMeetings(); }, [loadMeetings]);

  // Limits and capabilities from the server (never secrets). If this fails the defaults apply and the server still validates everything.
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api("/api/meetings/config")).then((d) => { if (live && d?.config) setConfig({ ...DEFAULT_CONFIG, ...d.config }); }).catch(() => {});
    return () => { live = false; };
  }, []);

  // Linked from the Dashboard / Action items: /app/meetings?open=<meeting id>
  useEffect(() => {
    const open = new URLSearchParams(window.location.search).get("open");
    if (open && UUID_RE.test(open)) setSelectedId(open);
  }, []);

  // While any recording is being processed, refresh the list every few seconds.
  const anyActive = meetings.some((m) => isActiveJob(m.processing));
  useEffect(() => {
    if (!anyActive) return undefined;
    const t = setTimeout(async () => { await loadMeetings(); setRefreshKey((k) => k + 1); }, 3000);
    return () => clearTimeout(t);
  }, [anyActive, meetings, loadMeetings]);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const recording = recordingMode || Boolean(file && isMedia(file.name));

  function pickFile(f) {
    if (!f) return;
    const problem = fileProblem(f, config);
    if (problem) return toast.error(problem);
    setFile(f);
  }

  function openForm({ recordingFile = null, recording: rec = false } = {}) {
    setRecordingMode(rec || Boolean(recordingFile));
    setFile(recordingFile);
    setConsent(false);
    setShowForm(true);
  }

  function closeForm() {
    setShowForm(false);
    setRecordingMode(false);
    setForm(EMPTY_FORM);
    setFile(null);
    setConsent(false);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function submit(e) {
    e.preventDefault();
    if (saving) return;
    if (!form.title.trim()) return toast.error("Give the meeting a title");
    if (!form.date) return toast.error("Choose the meeting date");
    if (recording) {
      if (!file) return toast.error("Choose a recording");
      if (!isMedia(file.name)) return toast.error("Choose an audio or video recording");
      if (!consent) return toast.error("Confirm that everyone in the meeting agreed to the recording");
      if (config.transcriptionEnabled === false) return toast.error("Recording upload is not set up on this server. Ask an administrator.");
    } else if (!file && !form.transcript.trim()) {
      return toast.error("Paste the transcript or notes, or choose a file");
    }

    setSaving(true);
    try {
      const details = { title: form.title, date: form.date, attendees: form.attendees, kind: form.kind, platform: form.platform, meetingUrl: form.meetingUrl };
      let options;
      if (file) {
        const body = new FormData();
        Object.entries(details).forEach(([k, v]) => v && body.append(k, v));
        if (recording) body.append("language", form.language);
        body.append("file", file);
        options = { method: "POST", body };
      } else {
        options = { method: "POST", body: JSON.stringify({ ...details, transcript: form.transcript }) };
      }
      const data = await api("/api/meetings", options);
      if (recording) {
        // 202: stored and queued. Transcription, summary and indexing continue on the server.
        toast.success(`"${data.meeting.title}" uploaded. Transcription has started.`);
      } else if (data.indexing?.status === "indexed") {
        // The meeting is saved even when indexing fails, so check the indexing result before claiming success.
        toast.success(`"${data.meeting.title}" added and indexed`);
      } else {
        toast.error(
          `"${data.meeting.title}" was saved but is NOT searchable yet. ${data.indexing?.message || "Indexing failed."}${isAdmin ? "" : " Ask an administrator to re-index it."}`,
          { duration: 15000 }
        );
      }
      closeForm();
      await loadMeetings();
      setRefreshKey((k) => k + 1);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function retry(m) {
    setRetryingId(m.id);
    try {
      await api(`/api/meetings/${m.id}/retry`, { method: "POST" });
      toast.success("Processing restarted");
      await loadMeetings();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setRetryingId(null);
    }
  }

  async function deleteMeeting(m) {
    if (!window.confirm(`Delete "${m.title}"? This cannot be undone.`)) return;
    setDeletingId(m.id);
    try {
      await api(`/api/meetings/${m.id}`, { method: "DELETE" });
      toast.success("Meeting deleted");
      if (selectedId === m.id) setSelectedId(null);
      await loadMeetings();
      setRefreshKey((k) => k + 1);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setDeletingId(null);
    }
  }

  const onChanged = useCallback(() => { loadMeetings(); setRefreshKey((k) => k + 1); }, [loadMeetings]);

  return (
    <div className="p-6 md:p-8 max-w-[1400px] mx-auto space-y-6">
      <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold tracking-tighter">Meetings</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Record or upload meetings, or add a transcript. They are transcribed, summarized and made searchable, and their decisions and action items join your knowledge graph.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => openForm({ recording: true })} className="rounded-lg h-10">
            <Upload className="h-4 w-4 mr-2" /> Upload recording
          </Button>
          <Button variant="outline" onClick={() => setShowRecorder(true)} className="rounded-lg h-10">
            <Mic className="h-4 w-4 mr-2" /> Record meeting
          </Button>
          <Button onClick={() => openForm()} className="rounded-lg h-10">
            <Plus className="h-4 w-4 mr-2" /> Add meeting
          </Button>
        </div>
      </div>

      <MeetingAnalytics refreshKey={refreshKey} />
      <MeetingSearch onOpen={setSelectedId} onActive={setSearching} />

      {loadError && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/10 text-destructive text-sm px-4 py-3 flex items-center justify-between gap-4">
          <span>{loadError}</span>
          <Button variant="outline" size="sm" onClick={loadMeetings}>Retry</Button>
        </div>
      )}

      {searching ? null : loading ? (
        <p className="text-center text-muted-foreground font-mono text-xs py-10">Loading meetings…</p>
      ) : meetings.length === 0 && !loadError ? (
        <EmptyState
          icon={CalendarDays}
          title="No meetings yet"
          description="Upload or record a meeting, or paste a transcript or upload a .vtt, .srt, .txt, .md, .docx or .pdf file."
          action={<Button onClick={() => openForm()} className="rounded-lg"><Plus className="h-4 w-4 mr-2" /> Add meeting</Button>}
        />
      ) : (
        <div className="rounded-2xl border border-border bg-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] uppercase tracking-[0.14em] text-muted-foreground border-b border-border">
                <tr>
                  <th className="px-5 py-3 font-medium">Meeting</th>
                  <th className="px-5 py-3 font-medium">Date</th>
                  <th className="px-5 py-3 font-medium">Attendees</th>
                  <th className="px-5 py-3 font-medium">Type</th>
                  <th className="px-5 py-3 font-medium">Processing</th>
                  <th className="px-5 py-3 font-medium">Graph</th>
                  <th className="px-5 py-3 font-medium">Added by</th>
                  {isAdmin && <th className="px-5 py-3 font-medium text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {meetings.map((m) => (
                  <tr key={m.id} className="border-b border-border last:border-0 hover:bg-secondary/40 transition-colors">
                    <td className="px-5 py-3">
                      <button type="button" onClick={() => setSelectedId(m.id)} className="block max-w-[320px] truncate text-left font-medium hover:underline">
                        {m.title}
                      </button>
                    </td>
                    <td className="px-5 py-3 text-muted-foreground font-mono text-xs">{formatDate(m.date)}</td>
                    <td className="px-5 py-3 text-muted-foreground">{m.attendees.length || "—"}</td>
                    <td className="px-5 py-3 text-muted-foreground capitalize">{m.kind}</td>
                    <td className="px-5 py-3"><ProcessingStatus compact processing={m.processing} onRetry={() => retry(m)} retrying={retryingId === m.id} /></td>
                    <td className="px-5 py-3"><GraphBadge ingestion={m.graphIngestion} /></td>
                    <td className="px-5 py-3 text-muted-foreground">{m.uploader?.name || "—"}</td>
                    {isAdmin && (
                      <td className="px-5 py-3">
                        <div className="flex items-center justify-end">
                          <button
                            type="button"
                            onClick={() => deleteMeeting(m)}
                            disabled={deletingId === m.id}
                            title="Delete"
                            className="p-1.5 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 disabled:opacity-50"
                          >
                            {deletingId === m.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!searching && meetings.length > 0 && <MeetingIntelligence onOpen={setSelectedId} />}

      {showRecorder && (
        <RecordMeeting
          maxMinutes={config.maxMediaMinutes}
          onCancel={() => setShowRecorder(false)}
          onDone={(f) => { setShowRecorder(false); openForm({ recordingFile: f }); }}
        />
      )}

      {/* Add meeting / Upload recording */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => !saving && closeForm()}>
          <form
            onSubmit={submit}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-border bg-card p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <h2 className="text-lg font-semibold tracking-tight">{recording ? "Upload recording" : "Add meeting"}</h2>
              <button type="button" onClick={closeForm} disabled={saving} className="p-1 rounded-md text-muted-foreground hover:text-foreground" title="Close">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="space-y-1 text-xs font-mono text-muted-foreground md:col-span-2">
                Title *
                <input value={form.title} onChange={set("title")} maxLength={200} placeholder="Sprint planning" className={inputCls} />
              </label>
              <label className="space-y-1 text-xs font-mono text-muted-foreground">
                Date *
                <input type="date" value={form.date} onChange={set("date")} className={inputCls} />
              </label>
              {!recording && (
                <label className="space-y-1 text-xs font-mono text-muted-foreground">
                  Type
                  <select value={form.kind} onChange={set("kind")} className={inputCls}>
                    <option value="transcript">Transcript</option>
                    <option value="notes">Notes</option>
                  </select>
                </label>
              )}
              {recording && (
                <label className="space-y-1 text-xs font-mono text-muted-foreground">
                  Spoken language
                  <select value={form.language} onChange={set("language")} className={inputCls}>
                    {config.languages.map((l) => <option key={l} value={l}>{LANGUAGE_LABELS[l] || l}</option>)}
                  </select>
                </label>
              )}
              <label className="space-y-1 text-xs font-mono text-muted-foreground md:col-span-2">
                Attendees (comma-separated)
                <input value={form.attendees} onChange={set("attendees")} placeholder="Priya Rao, Sam Lee" className={inputCls} />
              </label>
              <label className="space-y-1 text-xs font-mono text-muted-foreground">
                Platform
                <input value={form.platform} onChange={set("platform")} maxLength={100} placeholder="Zoom, Meet, Teams…" className={inputCls} />
              </label>
              <label className="space-y-1 text-xs font-mono text-muted-foreground">
                Meeting link
                <input value={form.meetingUrl} onChange={set("meetingUrl")} placeholder="https://…" className={inputCls} />
              </label>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-mono text-muted-foreground">{recording ? "Recording *" : "Transcript or notes *"}</p>
              {file ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-sm">
                  <span className="truncate">{file.name} <span className="text-muted-foreground font-mono text-xs">({(file.size / 1024 / 1024).toFixed(1)} MB)</span></span>
                  <button type="button" onClick={() => { setFile(null); if (fileInput.current) fileInput.current.value = ""; }} className="text-xs text-muted-foreground hover:text-foreground">
                    Remove
                  </button>
                </div>
              ) : !recording ? (
                <textarea
                  value={form.transcript}
                  onChange={set("transcript")}
                  rows={8}
                  placeholder="Paste the transcript or your notes here…"
                  className="w-full px-3 py-2 text-sm rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40"
                />
              ) : null}
              <div className="flex items-center gap-3">
                <Button type="button" variant="outline" size="sm" className="rounded-lg" onClick={() => fileInput.current?.click()}>
                  <Upload className="h-4 w-4 mr-2" /> {recording ? "Choose recording" : "Or choose a file"}
                </Button>
                <span className="text-[11px] font-mono text-muted-foreground">
                  {recording ? `MP3, WAV, M4A, MP4 or WEBM · up to ${config.maxMediaMb} MB` : `TXT, MD, VTT, SRT, DOCX, PDF · up to 5 MB, or a recording (MP3, WAV, M4A, MP4, WEBM) up to ${config.maxMediaMb} MB`}
                </span>
              </div>
              <input ref={fileInput} type="file" accept=".txt,.md,.vtt,.srt,.docx,.pdf,.mp3,.wav,.m4a,.mp4,.webm" className="hidden" onChange={(e) => pickFile(e.target.files?.[0])} />
            </div>

            {recording && (
              <div className="space-y-3">
                {config.transcriptionEnabled === false && (
                  <p role="alert" className="text-sm text-destructive">Recording upload is not set up on this server (the transcription service is missing). Text transcripts still work.</p>
                )}
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs flex gap-2 text-amber-300">
                  <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
                  <p>{CONSENT_NOTICE}</p>
                </div>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
                  <span>Everyone in this meeting knows it was recorded and agreed to it.</span>
                </label>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" className="rounded-lg" onClick={closeForm} disabled={saving}>Cancel</Button>
              <Button type="submit" className="rounded-lg" disabled={saving}>
                {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                {saving ? (recording ? "Uploading…" : "Adding and indexing…") : recording ? "Upload and transcribe" : "Add meeting"}
              </Button>
            </div>
          </form>
        </div>
      )}

      {selectedId && (
        <MeetingDetail
          id={selectedId}
          isAdmin={isAdmin}
          deleting={deletingId === selectedId}
          onClose={() => setSelectedId(null)}
          onDelete={deleteMeeting}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}
