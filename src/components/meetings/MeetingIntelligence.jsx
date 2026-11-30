import { useState } from "react";
import { ChevronDown, ChevronUp, Lightbulb, Loader2 } from "lucide-react";
import { api } from "@/api";
import { formatDate } from "@/lib/meetingUtils";

function Group({ title, empty, children, count }) {
  return (
    <div className="rounded-xl border border-border bg-background/50 p-4">
      <h3 className="text-xs font-mono uppercase tracking-wider text-muted-foreground">{title}</h3>
      {count === 0 ? <p className="mt-2 text-xs text-muted-foreground">{empty}</p> : <div className="mt-2">{children}</div>}
    </div>
  );
}

const Counted = ({ rows }) => (
  <ul className="space-y-1">{rows.map((r) => (
    <li key={r.name || r.topic} className="text-sm flex justify-between gap-3">
      <span className="truncate">{r.name || r.topic}</span>
      <span className="font-mono text-xs text-muted-foreground shrink-0" title={r.meetings.map((m) => m.title).join(", ")}>{r.count} meeting{r.count === 1 ? "" : "s"}</span>
    </li>
  ))}</ul>
);

// Cross-meeting intelligence (loaded only when opened): what keeps coming back, what is still open, who and what is involved.
export default function MeetingIntelligence({ onOpen }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ loading: false, error: "", data: null });

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !state.data && !state.loading) {
      setState({ loading: true, error: "", data: null });
      try {
        const d = await api("/api/meetings/intelligence");
        setState({ loading: false, error: "", data: d.intelligence });
      } catch (err) {
        setState({ loading: false, error: err.message, data: null });
      }
    }
  }
  const d = state.data;
  return (
    <div className="rounded-2xl border border-border bg-card">
      <button type="button" onClick={toggle} aria-expanded={open} className="w-full flex items-center justify-between px-5 py-4 text-left">
        <span className="flex items-center gap-2 text-sm font-medium"><Lightbulb className="h-4 w-4 text-primary" /> Meeting intelligence</span>
        {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
      </button>
      {open && (
        <div className="px-5 pb-5 space-y-3">
          {state.loading && <p className="text-xs font-mono text-muted-foreground flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Analysing meetings…</p>}
          {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
          {d && (
            <>
              <p className="text-xs font-mono text-muted-foreground">Based on {d.meetingsAnalysed} meeting{d.meetingsAnalysed === 1 ? "" : "s"} with an AI summary. Only facts found in the transcripts are used.</p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Group title="Recurring topics" count={d.recurringTopics.length} empty="No topic has come up in more than one meeting yet."><Counted rows={d.recurringTopics} /></Group>
                <Group title="Unresolved questions" count={d.unresolvedQuestions.length} empty="No open questions were found.">
                  <ul className="space-y-2">{d.unresolvedQuestions.map((q, i) => (
                    <li key={i} className="text-sm">{q.question}
                      <button type="button" onClick={() => onOpen(q.meeting.id)} className="block text-xs font-mono text-primary hover:underline">{q.meeting.title} · {formatDate(q.meeting.date)}{q.timestamp ? ` · ${q.timestamp}` : ""}</button>
                    </li>
                  ))}</ul>
                </Group>
                <Group title="People mentioned" count={d.people.length} empty="No people yet."><Counted rows={d.people} /></Group>
                <Group title="Projects" count={d.projects.length} empty="No projects yet."><Counted rows={d.projects} /></Group>
                <Group title="Technologies" count={d.technologies.length} empty="No technologies yet."><Counted rows={d.technologies} /></Group>
                <Group title="Dependencies" count={d.dependencies.length} empty="No dependencies were stated.">
                  <ul className="space-y-1">{d.dependencies.map((x, i) => <li key={i} className="text-sm"><span className="font-medium">{x.from.name}</span> depends on <span className="font-medium">{x.to.name}</span></li>)}</ul>
                </Group>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
