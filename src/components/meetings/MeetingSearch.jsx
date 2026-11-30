import { useEffect, useState } from "react";
import { Filter, Loader2, Search, X } from "lucide-react";
import { api } from "@/api";
import { formatDate } from "@/lib/meetingUtils";

const inputCls = "h-9 px-3 text-sm rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40";
const KIND_LABELS = { title: "Title", attendee: "Attendee", decision: "Decision", action: "Action item", summary: "Summary", topic: "Topic", project: "Project", technology: "Technology", transcript: "Transcript", semantic: "Related meaning" };
const EMPTY = { q: "", attendee: "", project: "", technology: "", from: "", to: "", scope: "all" };

// Search over meetings: title, attendee, project, technology, date, keywords, decisions, action items, and meaning (vector index).
// Nothing is requested until something is typed or a filter is set; `onActive` tells the page to show these results instead of the list.
export default function MeetingSearch({ onOpen, onActive }) {
  const [f, setF] = useState(EMPTY);
  const [showFilters, setShowFilters] = useState(false);
  const [state, setState] = useState({ loading: false, error: "", data: null });
  const active = Object.entries(f).some(([k, v]) => k !== "scope" && v.trim());

  useEffect(() => { onActive?.(active); }, [active, onActive]);

  useEffect(() => {
    if (!active) { setState({ loading: false, error: "", data: null }); return undefined; }
    let live = true;
    setState((s) => ({ ...s, loading: true, error: "" }));
    const t = setTimeout(async () => {
      const params = new URLSearchParams();
      Object.entries(f).forEach(([k, v]) => { if (v.trim() && !(k === "scope" && v === "all")) params.set(k, v.trim()); });
      try {
        const data = await api(`/api/meetings/search?${params}`);
        if (live) setState({ loading: false, error: "", data });
      } catch (err) {
        if (live) setState({ loading: false, error: err.message, data: null });
      }
    }, 400); // wait for the typing to pause
    return () => { live = false; clearTimeout(t); };
  }, [f, active]);

  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <label className="relative flex-1">
          <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input aria-label="Search meetings" value={f.q} onChange={set("q")} maxLength={200} placeholder="Search meetings, decisions, tasks, topics…" className={`${inputCls} w-full pl-9`} />
        </label>
        <button type="button" onClick={() => setShowFilters((v) => !v)} aria-expanded={showFilters} className="h-9 px-3 inline-flex items-center gap-2 rounded-lg border border-border text-sm hover:bg-secondary/50">
          <Filter className="h-4 w-4" /> Filters
        </button>
        {active && (
          <button type="button" onClick={() => setF(EMPTY)} title="Clear search" className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-border text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
        )}
      </div>

      {showFilters && (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3 rounded-xl border border-border bg-card p-4">
          <label className="space-y-1 text-xs font-mono text-muted-foreground">Attendee<input value={f.attendee} onChange={set("attendee")} className={`${inputCls} w-full`} /></label>
          <label className="space-y-1 text-xs font-mono text-muted-foreground">Project<input value={f.project} onChange={set("project")} className={`${inputCls} w-full`} /></label>
          <label className="space-y-1 text-xs font-mono text-muted-foreground">Technology<input value={f.technology} onChange={set("technology")} className={`${inputCls} w-full`} /></label>
          <label className="space-y-1 text-xs font-mono text-muted-foreground">From<input type="date" value={f.from} onChange={set("from")} className={`${inputCls} w-full`} /></label>
          <label className="space-y-1 text-xs font-mono text-muted-foreground">To<input type="date" value={f.to} onChange={set("to")} className={`${inputCls} w-full`} /></label>
          <label className="space-y-1 text-xs font-mono text-muted-foreground">Look in
            <select value={f.scope} onChange={set("scope")} className={`${inputCls} w-full`}>
              <option value="all">Everything</option><option value="decisions">Decisions</option><option value="actions">Action items</option><option value="transcript">Transcripts</option>
            </select>
          </label>
        </div>
      )}

      {active && (
        <div aria-live="polite">
          {state.loading && !state.data && <p className="text-xs font-mono text-muted-foreground flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Searching…</p>}
          {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
          {state.data && (
            <div className="space-y-2">
              <p className="text-xs font-mono text-muted-foreground">
                {state.data.total} meeting{state.data.total === 1 ? "" : "s"} found
                {state.data.semantic?.status === "unavailable" && " · search by meaning is unavailable right now, showing keyword matches"}
              </p>
              {state.data.results.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">No meetings match. Try fewer words or clear a filter.</p>
              ) : (
                <ul className="space-y-2">
                  {state.data.results.map((r) => (
                    <li key={r.meeting.id} className="rounded-xl border border-border bg-card p-4">
                      <button type="button" onClick={() => onOpen(r.meeting.id)} className="text-left font-medium hover:underline">{r.meeting.title}</button>
                      <span className="ml-3 font-mono text-xs text-muted-foreground">{formatDate(r.meeting.date)}</span>
                      {r.matches.length > 0 && (
                        <ul className="mt-2 space-y-1">
                          {r.matches.slice(0, 4).map((m, i) => (
                            <li key={i} className="text-xs text-muted-foreground flex gap-2">
                              <span className="shrink-0 rounded border border-border px-1.5 font-mono text-[10px]">{KIND_LABELS[m.kind] || m.kind}</span>
                              <span className="line-clamp-2">{m.text}</span>
                              {m.timestamp && <span className="shrink-0 font-mono text-primary">{m.timestamp}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
