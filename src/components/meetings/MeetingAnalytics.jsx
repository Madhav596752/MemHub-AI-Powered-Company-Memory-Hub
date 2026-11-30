import { useEffect, useState } from "react";
import StatCard from "@/components/StatCard";
import { api } from "@/api";

// Meeting numbers from GET /api/meetings/dashboard. Fails quietly: analytics are a bonus, never a reason to break the page.
export function useMeetingStats(refreshKey = 0) {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api("/api/meetings/dashboard")).then((d) => {
      if (!live) return;
      // Only a complete answer is shown; anything else (old server, error body) hides the section instead of breaking the page.
      const ok = d?.stats && Array.isArray(d.stats.recentMeetings) && Array.isArray(d.stats.recentDecisions) && Array.isArray(d.stats.upcomingDeadlines);
      setStats(ok ? d.stats : null);
      setError(!ok);
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [refreshKey]);
  return { stats, error };
}

export default function MeetingAnalytics({ refreshKey }) {
  const { stats, error } = useMeetingStats(refreshKey);
  if (error || !stats) return null;
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3" aria-label="Meeting analytics">
      <StatCard label="Total meetings" value={stats.totalMeetings} icon="FileText" />
      <StatCard label="This week" value={stats.meetingsThisWeek} icon="Clock" />
      <StatCard label="Transcribed hours" value={stats.transcriptionHours} icon="Activity" />
      <StatCard label="Action items" value={stats.totalActionItems} icon="Target" />
      <StatCard label="Pending tasks" value={stats.pendingActionItems} icon="AlertTriangle" note={stats.overdueActionItems ? `${stats.overdueActionItems} overdue` : undefined} />
      <StatCard label="Completed tasks" value={stats.completedActionItems} icon="CheckCircle2" />
    </div>
  );
}
