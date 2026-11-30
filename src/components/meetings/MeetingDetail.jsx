import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, Loader2, Play, Search, Sparkles, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/api";
import ProcessingStatus from "./ProcessingStatus";
import { STATUS_OPTIONS, formatDate, formatDuration, formatTimestamp, isActiveJob } from "@/lib/meetingUtils";

const TABS = [
  { id: "summary", label: "AI summary" },
  { id: "transcript", label: "Transcript" },
  { id: "actions", label: "Action items" },
  { id: "related", label: "Related" },
];

const SUMMARY_SECTIONS = [
  ["discussionPoints", "Main discussion points"],
  ["problems", "Problems discussed"],
  ["solutions", "Solutions suggested"],
  ["announcements", "Important announcements"],
  ["pendingTasks", "Pending tasks"],
  ["nextSteps", "Next steps"],
];

const Bullets = ({ title, items }) =>
  items?.length ? (
    <div>
      <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">{title}</h4>
      <ul className="mt-1.5 list-disc pl-5 space-y-1 text-sm">{items.map((t, i) => <li key={i}>{t}</li>)}</ul>
    </div>
  ) : null;

function Chips({ title, items }) {
  if (!items?.length) return null;
  return (
    <div>
      <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">{title}</h4>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {items.map((it) => <span key={it.name || it} className="rounded-md border border-border bg-secondary/50 px-2 py-0.5 text-xs">{it.name || it}</span>)}
      </div>
    </div>
  );
}

function SummaryPanel({ meeting, onSeek }) {
  const s = meeting.summary;
  const ins = s?.insights;
  if (!s) {
    const job = meeting.processing;
    return (
      <p className="text-sm text-muted-foreground">
        {isActiveJob(job) ? "The AI summary will appear here when processing finishes."
          : job?.status === "FAILED" ? "No AI summary yet. Use Retry above to try again."
          : job?.stages?.analysis === "skipped" ? "No AI summary was created because the AI provider is not configured on this server."
          : "There is no AI summary for this meeting."}
      </p>
    );
  }
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 text-[11px] font-mono text-muted-foreground"><Sparkles className="h-3.5 w-3.5" /> AI-generated · decisions show the transcript words they come from</div>
      <div>
        <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Overview</h4>
        <p className="mt-1.5 text-sm leading-relaxed">{s.overview || "—"}</p>
      </div>
      {s.decisions?.length > 0 && (
        <div>
          <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Important decisions</h4>
          <ul className="mt-1.5 space-y-2">
            {s.decisions.map((d, i) => (
              <li key={i} className="rounded-lg border border-border bg-secondary/30 p-3 text-sm">
                <p className="font-medium">{d.text}</p>
                {d.evidence && (
                  <p className="mt-1 text-xs text-muted-foreground italic">
                    “{d.evidence}”
                    {d.startSec != null && meeting.hasRecording && (
                      <button type="button" onClick={() => onSeek(d.startSec)} className="ml-2 not-italic font-mono text-primary hover:underline">{formatTimestamp(d.startSec)}</button>
                    )}
                    {d.startSec != null && !meeting.hasRecording && <span className="ml-2 not-italic font-mono">{formatTimestamp(d.startSec)}</span>}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {SUMMARY_SECTIONS.map(([key, title]) => <Bullets key={key} title={title} items={s[key]} />)}
      {ins?.unresolvedQuestions?.length > 0 && (
        <div>
          <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Unresolved questions</h4>
          <ul className="mt-1.5 list-disc pl-5 space-y-1 text-sm">{ins.unresolvedQuestions.map((q, i) => <li key={i}>{q.question}</li>)}</ul>
        </div>
      )}
      <Chips title="People mentioned" items={ins?.people} />
      <Chips title="Projects" items={ins?.projects} />
      <Chips title="Technologies" items={ins?.technologies} />
      {ins?.dependencies?.length > 0 && (
        <div>
          <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Dependencies</h4>
          <ul className="mt-1.5 space-y-1 text-sm">{ins.dependencies.map((d, i) => <li key={i}><span className="font-medium">{d.from.name}</span> depends on <span className="font-medium">{d.to.name}</span>{d.description ? ` — ${d.description}` : ""}</li>)}</ul>
        </div>
      )}
      <Chips title="Topics" items={ins?.topics} />
    </div>
  );
}

function TranscriptPanel({ meeting, audio, current, onSeek }) {
  const [segments, setSegments] = useState(null);
  const [error, setError] = useState("");
  const [find, setFind] = useState("");
  const hasSegments = (meeting.transcript?.segmentCount || 0) > 0;

  useEffect(() => {
    if (!hasSegments) return;
    let live = true;
    api(`/api/meetings/${meeting.id}/transcript`)
      .then((d) => live && setSegments(d.segments))
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [meeting.id, hasSegments]);

  if (!hasSegments) {
    return (
      <div>
        <p className="text-xs text-muted-foreground font-mono mb-1">Content as indexed</p>
        <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-secondary/40 p-3 text-xs max-h-96 overflow-y-auto">{meeting.text}</pre>
      </div>
    );
  }
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!segments) return <p className="text-xs font-mono text-muted-foreground">Loading transcript…</p>;

  const q = find.trim().toLowerCase();
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-xs font-mono text-muted-foreground">
        <span>{formatDuration(meeting.transcript.durationSec)}</span>
        {meeting.transcript.language && <span>language: {meeting.transcript.language}</span>}
        <span>{meeting.transcript.wordCount} words</span>
        <label className="ml-auto relative">
          <Search className="h-3.5 w-3.5 absolute left-2 top-1/2 -translate-y-1/2" />
          <input aria-label="Search in transcript" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find in transcript" className="h-8 pl-7 pr-2 text-xs rounded-md bg-card border border-border focus:outline-none focus:ring-2 focus:ring-primary/40" />
        </label>
      </div>
      <div className="max-h-[420px] overflow-y-auto rounded-lg border border-border bg-secondary/20 p-3 text-sm leading-relaxed">
        {segments.map((s) => {
          const hit = q && s.text.toLowerCase().includes(q);
          const active = audio && current >= s.startSec && current < s.endSec;
          return (
            <div key={s.idx} className={s.paragraphBreak ? "mt-3" : ""}>
              <button type="button" onClick={() => onSeek(s.startSec)} disabled={!meeting.hasRecording} title={meeting.hasRecording ? "Play from here" : undefined}
                className="mr-2 font-mono text-[11px] text-primary hover:underline disabled:no-underline disabled:text-muted-foreground disabled:cursor-default">
                {s.timestamp}
              </button>
              <span className={`${active ? "bg-primary/20 rounded" : ""} ${hit ? "bg-amber-500/30 rounded" : ""}`}>{s.text}</span>{" "}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ActionsPanel({ items, onStatus, busyId }) {
  if (!items?.length) return <p className="text-sm text-muted-foreground">No action items were found in this meeting.</p>;
  return (
    <ul className="space-y-2">
      {items.map((a) => (
        <li key={a.id} className="rounded-lg border border-border bg-secondary/30 p-3">
          <div className="flex items-start justify-between gap-3">
            <p className={`text-sm font-medium ${a.status === "COMPLETED" ? "line-through text-muted-foreground" : ""}`}>{a.description}</p>
            <select aria-label={`Status of ${a.description}`} value={a.status} disabled={busyId === a.id} onChange={(e) => onStatus(a, e.target.value)}
              className="h-8 rounded-md bg-card border border-border text-xs px-1.5">
              {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          <p className="mt-1 text-xs text-muted-foreground font-mono">
            {a.assignee ? `Assigned to ${a.assignee}` : "No assignee stated"}
            {a.deadlineText ? ` · due: ${a.deadlineText}` : ""}
            {a.project ? ` · ${a.project}` : ""}
            {a.priority ? ` · ${a.priority.toLowerCase()} priority` : ""}
          </p>
          {a.evidence && <p className="mt-1 text-xs text-muted-foreground italic">“{a.evidence}”{a.startSec != null ? <span className="not-italic font-mono"> {formatTimestamp(a.startSec)}</span> : null}</p>}
        </li>
      ))}
    </ul>
  );
}

function RelatedPanel({ meetingId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api(`/api/meetings/${meetingId}/related`).then((d) => live && setData(d)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [meetingId]);
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!data) return <p className="text-xs font-mono text-muted-foreground">Looking for related material…</p>;
  if (data.status === "unavailable") return <p className="text-sm text-muted-foreground">Related material is unavailable because search is not reachable right now.</p>;
  const List = ({ title, rows }) => (
    <div>
      <h4 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">{title}</h4>
      {rows.length === 0 ? <p className="mt-1.5 text-sm text-muted-foreground">Nothing similar found.</p> : (
        <ul className="mt-1.5 space-y-2">{rows.map((r) => (
          <li key={r.id} className="rounded-lg border border-border bg-secondary/30 p-3"><p className="text-sm font-medium flex items-center gap-2"><FileText className="h-3.5 w-3.5" />{r.name}</p><p className="mt-1 text-xs text-muted-foreground line-clamp-2">{r.excerpt}</p></li>
        ))}</ul>
      )}
    </div>
  );
  return <div className="space-y-5"><List title="Company documents" rows={data.documents} /><List title="Other meetings" rows={data.meetings} /></div>;
}

// The details view of one meeting. Loads (and, while the recording is being processed, polls) GET /api/meetings/:id itself.
export default function MeetingDetail({ id, isAdmin, deleting, onClose, onDelete, onChanged }) {
  const [meeting, setMeeting] = useState(null);
  const [tab, setTab] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [audioUrl, setAudioUrl] = useState("");
  const [current, setCurrent] = useState(0);
  const audioRef = useRef(null);
  const tabChosen = useRef(false);

  const load = useCallback(async () => {
    try {
      const data = await api(`/api/meetings/${id}`);
      setMeeting(data.meeting);
      // Recordings (they have a processing job) open on the summary: progress, failure or "no AI summary" is explained there. Plain text meetings open on their text.
      if (!tabChosen.current) setTab(data.meeting.summary || data.meeting.processing ? "summary" : "transcript");
      return data.meeting;
    } catch (err) {
      toast.error(err.message);
      return null;
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const active = isActiveJob(meeting?.processing);
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(async () => { const m = await load(); if (m && !isActiveJob(m.processing)) onChanged?.(); }, 3000);
    return () => clearInterval(t);
  }, [active, load, onChanged]);

  // A signed, short-lived URL for playback (the <audio> element cannot send the login header).
  useEffect(() => {
    if (!meeting?.hasRecording) return undefined;
    let live = true;
    api(`/api/meetings/${meeting.id}/media-token`, { method: "POST" }).then((d) => live && setAudioUrl(d.url)).catch(() => {});
    return () => { live = false; };
  }, [meeting?.id, meeting?.hasRecording]);

  function seek(sec) {
    const el = audioRef.current;
    if (!el) return;
    el.currentTime = sec;
    el.play().catch(() => {});
  }

  async function retry() {
    setRetrying(true);
    try {
      await api(`/api/meetings/${id}/retry`, { method: "POST" });
      toast.success("Processing restarted");
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setRetrying(false);
    }
  }

  async function setStatus(item, status) {
    const before = meeting.actionItems;
    setBusyId(item.id);
    setMeeting((m) => ({ ...m, actionItems: m.actionItems.map((a) => (a.id === item.id ? { ...a, status } : a)) }));
    try {
      await api(`/api/action-items/${item.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      onChanged?.();
    } catch (err) {
      setMeeting((m) => ({ ...m, actionItems: before }));
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Meeting details" className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl border border-border bg-card p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
        {!meeting ? (
          <div className="py-10 flex justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4">
              <h2 className="text-lg font-semibold tracking-tight break-words">{meeting.title}</h2>
              <button type="button" onClick={onClose} className="p-1 rounded-md text-muted-foreground hover:text-foreground" title="Close"><X className="h-4 w-4" /></button>
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              <div><dt className="text-xs text-muted-foreground font-mono">Date</dt><dd>{formatDate(meeting.date)}</dd></div>
              <div><dt className="text-xs text-muted-foreground font-mono">Type</dt><dd className="capitalize">{meeting.kind}</dd></div>
              <div className="col-span-2"><dt className="text-xs text-muted-foreground font-mono">Attendees</dt><dd>{meeting.attendees.length ? meeting.attendees.join(", ") : "—"}</dd></div>
              {meeting.organizer && <div><dt className="text-xs text-muted-foreground font-mono">Organizer</dt><dd>{meeting.organizer}</dd></div>}
              {meeting.platform && <div><dt className="text-xs text-muted-foreground font-mono">Platform</dt><dd>{meeting.platform}</dd></div>}
              {meeting.link && (
                <div><dt className="text-xs text-muted-foreground font-mono">Link</dt><dd><a href={meeting.link} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Open meeting link ↗</a></dd></div>
              )}
              <div><dt className="text-xs text-muted-foreground font-mono">Added by</dt><dd>{meeting.uploader?.name || "—"}</dd></div>
            </dl>

            <ProcessingStatus processing={meeting.processing} onRetry={retry} retrying={retrying} />

            {meeting.hasRecording && (
              audioUrl
                ? (meeting.mediaKind === "video"
                  ? <video ref={audioRef} controls src={audioUrl} onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)} className="w-full rounded-lg max-h-64 bg-black" />
                  : <audio ref={audioRef} controls src={audioUrl} onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)} className="w-full" />)
                : <p className="text-xs font-mono text-muted-foreground flex items-center gap-2"><Play className="h-3.5 w-3.5" /> Preparing the recording…</p>
            )}

            <div role="tablist" className="flex gap-1 border-b border-border">
              {TABS.map((t) => (
                <button key={t.id} role="tab" aria-selected={tab === t.id} type="button" onClick={() => { tabChosen.current = true; setTab(t.id); }}
                  className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === t.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
                  {t.label}{t.id === "actions" && meeting.actionItems?.length ? ` (${meeting.actionItems.length})` : ""}
                </button>
              ))}
            </div>

            <div role="tabpanel">
              {tab === "summary" && <SummaryPanel meeting={meeting} onSeek={seek} />}
              {tab === "transcript" && <TranscriptPanel meeting={meeting} audio={Boolean(audioUrl)} current={current} onSeek={seek} />}
              {tab === "actions" && <ActionsPanel items={meeting.actionItems} onStatus={setStatus} busyId={busyId} />}
              {tab === "related" && <RelatedPanel meetingId={meeting.id} />}
            </div>

            {isAdmin && (
              <div className="flex justify-end pt-2">
                <Button variant="destructive" className="rounded-lg" onClick={() => onDelete(meeting)} disabled={deleting}>
                  <Trash2 className="h-4 w-4 mr-2" /> Delete
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
