import { Link } from "react-router-dom";
import { ArrowRight, CalendarDays, CheckCircle2, Clock } from "lucide-react";
import { useMeetingStats } from "./MeetingAnalytics";
import StatCard from "@/components/StatCard";
import { formatDate } from "@/lib/meetingUtils";

// Dashboard section: meeting numbers, recent meetings, recent decisions, upcoming task deadlines.
export default function MeetingInsights() {
  const { stats } = useMeetingStats();
  if (!stats) return null;
  const empty = stats.totalMeetings === 0;
  return (
    <section aria-label="Meetings" className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold tracking-tight">Meetings</h2>
        <Link to="/app/meetings" className="text-xs font-mono text-primary hover:underline inline-flex items-center gap-1">Open meetings <ArrowRight className="h-3.5 w-3.5" /></Link>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
        <StatCard label="Total meetings" value={stats.totalMeetings} icon="FileText" />
        <StatCard label="This week" value={stats.meetingsThisWeek} icon="Clock" />
        <StatCard label="Transcribed hours" value={stats.transcriptionHours} icon="Activity" />
        <StatCard label="Action items" value={stats.totalActionItems} icon="Target" />
        <StatCard label="Pending tasks" value={stats.pendingActionItems} icon="AlertTriangle" note={stats.overdueActionItems ? `${stats.overdueActionItems} overdue` : undefined} />
        <StatCard label="Completed tasks" value={stats.completedActionItems} icon="CheckCircle2" />
      </div>
      {empty ? (
        <p className="text-sm text-muted-foreground">No meetings yet. Upload or record one on the Meetings page.</p>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="rounded-2xl border border-border bg-card p-5">
            <h3 className="text-sm font-medium flex items-center gap-2"><CalendarDays className="h-4 w-4 text-primary" /> Recent meetings</h3>
            <ul className="mt-3 space-y-2">{stats.recentMeetings.map((m) => (
              <li key={m.id} className="text-sm flex justify-between gap-3"><Link to={`/app/meetings?open=${m.id}`} className="truncate hover:underline">{m.title}</Link><span className="font-mono text-xs text-muted-foreground shrink-0">{formatDate(m.date)}</span></li>
            ))}</ul>
          </div>
          <div className="rounded-2xl border border-border bg-card p-5">
            <h3 className="text-sm font-medium flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-primary" /> Recent decisions</h3>
            {stats.recentDecisions.length === 0 ? <p className="mt-3 text-xs text-muted-foreground">No decisions extracted yet.</p> : (
              <ul className="mt-3 space-y-2">{stats.recentDecisions.map((d, i) => (
                <li key={i} className="text-sm"><p className="line-clamp-2">{d.text}</p><Link to={`/app/meetings?open=${d.meeting.id}`} className="text-xs font-mono text-muted-foreground hover:underline">{d.meeting.title}</Link></li>
              ))}</ul>
            )}
          </div>
          <div className="rounded-2xl border border-border bg-card p-5">
            <h3 className="text-sm font-medium flex items-center gap-2"><Clock className="h-4 w-4 text-primary" /> Upcoming deadlines</h3>
            {stats.upcomingDeadlines.length === 0 ? <p className="mt-3 text-xs text-muted-foreground">No task has a dated deadline.</p> : (
              <ul className="mt-3 space-y-2">{stats.upcomingDeadlines.map((a) => (
                <li key={a.id} className="text-sm"><p className="line-clamp-2">{a.description}</p><p className="text-xs font-mono text-muted-foreground">{a.assignee || "Unassigned"} · {formatDate(a.dueDate)}</p></li>
              ))}</ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
