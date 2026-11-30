import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ListChecks, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { api } from "@/api";
import { STATUS_OPTIONS, formatDate, formatTimestamp } from "@/lib/meetingUtils";

const FILTERS = [{ id: "", label: "All" }, { id: "OPEN", label: "Open" }, { id: "IN_PROGRESS", label: "In progress" }, { id: "COMPLETED", label: "Completed" }];
const inputCls = "h-9 px-3 text-sm rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40";
const PRIORITY_CLS = { CRITICAL: "text-red-400 border-red-500/30 bg-red-500/10", HIGH: "text-amber-400 border-amber-500/30 bg-amber-500/10", MEDIUM: "text-blue-400 border-blue-500/30 bg-blue-500/10", LOW: "text-muted-foreground border-border" };

// Every action item extracted from meetings: search, filter, change status, and jump to the meeting a task came from.
export default function ActionItems() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [assignee, setAssignee] = useState("");
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ limit: "200" });
    if (status) params.set("status", status);
    if (q.trim()) params.set("q", q.trim());
    if (assignee.trim()) params.set("assignee", assignee.trim());
    try {
      const data = await api(`/api/action-items?${params}`);
      setItems(data.actionItems);
      setTotal(data.total);
      setError("");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [status, q, assignee]);

  useEffect(() => {
    const t = setTimeout(load, q || assignee ? 350 : 0); // debounce typing
    return () => clearTimeout(t);
  }, [load, q, assignee]);

  async function change(item, next) {
    const before = items;
    setBusyId(item.id);
    setItems((list) => list.map((a) => (a.id === item.id ? { ...a, status: next } : a)));
    try {
      await api(`/api/action-items/${item.id}`, { method: "PATCH", body: JSON.stringify({ status: next }) });
      if (status && status !== next) setItems((list) => list.filter((a) => a.id !== item.id)); // it no longer matches the filter
    } catch (err) {
      setItems(before);
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  }

  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const overdue = (a) => (a.status === "OPEN" || a.status === "IN_PROGRESS") && a.dueDate && new Date(a.dueDate) < today;

  return (
    <div className="p-6 md:p-8 max-w-[1100px] mx-auto space-y-6">
      <div>
        <h1 className="text-3xl font-semibold tracking-tighter">Action items</h1>
        <p className="mt-1 text-sm text-muted-foreground">Tasks found in your meetings. An assignee or deadline is only shown when the meeting actually stated it.</p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Filter by status" className="inline-flex rounded-lg border border-border overflow-hidden">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={status === f.id} onClick={() => setStatus(f.id)}
              className={`px-3 h-9 text-sm ${status === f.id ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-secondary/50"}`}>{f.label}</button>
          ))}
        </div>
        <label className="relative flex-1 min-w-[200px]">
          <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input aria-label="Search action items" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tasks, people, projects, meetings" className={`${inputCls} w-full pl-9`} />
        </label>
        <input aria-label="Filter by assignee" value={assignee} onChange={(e) => setAssignee(e.target.value)} placeholder="Assignee" className={`${inputCls} w-40`} />
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {loading ? (
        <p className="text-center text-muted-foreground font-mono text-xs py-10 flex items-center justify-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading action items…</p>
      ) : items.length === 0 && !error ? (
        <EmptyState icon={ListChecks} title="No action items" description={status || q || assignee ? "Nothing matches these filters." : "Action items appear here after a meeting recording or transcript has been analysed."} />
      ) : (
        <>
          <p className="text-xs font-mono text-muted-foreground">{total} task{total === 1 ? "" : "s"}</p>
          <ul className="space-y-2">
            {items.map((a) => (
              <li key={a.id} className="rounded-xl border border-border bg-card p-4">
                <div className="flex items-start gap-3">
                  <input type="checkbox" aria-label={`Mark "${a.description}" as completed`} checked={a.status === "COMPLETED"} disabled={busyId === a.id}
                    onChange={(e) => change(a, e.target.checked ? "COMPLETED" : "OPEN")} className="mt-1 h-4 w-4" />
                  <div className="min-w-0 flex-1">
                    <p className={`text-sm font-medium ${a.status === "COMPLETED" || a.status === "CANCELLED" ? "line-through text-muted-foreground" : ""}`}>{a.description}</p>
                    <p className="mt-1 text-xs font-mono text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
                      <span>{a.assignee ? `Assigned to ${a.assignee}` : "No assignee stated"}</span>
                      {a.deadlineText && <span className={overdue(a) ? "text-red-400" : ""}>Due: {a.deadlineText}{a.dueDate ? ` (${formatDate(a.dueDate)})` : ""}{overdue(a) ? " · overdue" : ""}</span>}
                      {a.project && <span>{a.project}</span>}
                    </p>
                    {a.evidence && <p className="mt-1 text-xs text-muted-foreground italic line-clamp-2">“{a.evidence}”{a.startSec != null ? <span className="not-italic font-mono"> {formatTimestamp(a.startSec)}</span> : null}</p>}
                    <Link to={`/app/meetings?open=${a.meeting.id}`} className="mt-1 inline-block text-xs font-mono text-primary hover:underline">
                      {a.meeting.title || "Meeting"}{a.meeting.date ? ` · ${formatDate(a.meeting.date)}` : ""}
                    </Link>
                  </div>
                  <div className="flex flex-col items-end gap-2 shrink-0">
                    {a.priority && <span className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${PRIORITY_CLS[a.priority]}`}>{a.priority}</span>}
                    <select aria-label={`Status of ${a.description}`} value={a.status} disabled={busyId === a.id} onChange={(e) => change(a, e.target.value)} className="h-8 rounded-md bg-card border border-border text-xs px-1.5">
                      {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
