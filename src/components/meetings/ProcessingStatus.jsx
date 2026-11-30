import { AlertTriangle, CheckCircle2, Clock, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { STAGE_LABELS, isActiveJob, savedParts } from "@/lib/meetingUtils";

// The state of a recording's background processing: queued / progress bar / ready / failed with Retry.
// `compact` = one line for the meetings table; otherwise a full block for the details view.
export default function ProcessingStatus({ processing, onRetry, retrying = false, compact = false }) {
  if (!processing) return compact ? <span className="text-muted-foreground text-xs">—</span> : null;
  const { status, stage, progress = 0, errorMessage, stages = {} } = processing;

  if (status === "PENDING" || status === "PROCESSING") {
    const label = status === "PENDING" ? STAGE_LABELS.queued : STAGE_LABELS[stage] || "Processing";
    const pct = status === "PENDING" ? 0 : Math.max(0, Math.min(100, Number(progress) || 0));
    return (
      <div className={compact ? "min-w-[150px]" : "rounded-xl border border-primary/20 bg-primary/5 p-4"}>
        <div className="flex items-center gap-2 text-xs font-mono text-primary">
          {status === "PENDING" ? <Clock className="h-3.5 w-3.5" /> : <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{label}</span>
          <span className="ml-auto">{pct}%</span>
        </div>
        <div
          role="progressbar"
          aria-label="Processing progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          className="mt-1.5 h-1.5 w-full rounded-full bg-secondary overflow-hidden"
        >
          <div className="h-full rounded-full bg-primary transition-all duration-500" style={{ width: `${pct}%` }} />
        </div>
        {!compact && <p className="mt-2 text-xs text-muted-foreground">This can take a few minutes for long recordings. You can leave this page; processing continues on the server.</p>}
      </div>
    );
  }

  if (status === "FAILED") {
    const saved = savedParts(processing);
    if (compact) {
      return (
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-md border border-red-500/20 bg-red-500/10 px-1.5 py-0.5 font-mono text-[10px] text-red-400">
            <AlertTriangle className="h-3 w-3" /> Failed
          </span>
          {onRetry && (
            <button type="button" onClick={onRetry} disabled={retrying} title="Retry" className="p-1 rounded-md text-muted-foreground hover:text-foreground disabled:opacity-50">
              {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            </button>
          )}
        </div>
      );
    }
    return (
      <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm">
        <div className="flex items-start gap-2 text-red-400">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">Processing failed</p>
            <p className="mt-1 text-xs text-foreground/80 break-words">{errorMessage || "Something went wrong while processing this recording."}</p>
            {saved.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Already saved: {saved.join(", ")}. A retry continues where it stopped.</p>}
          </div>
        </div>
        {onRetry && (
          <Button type="button" size="sm" variant="outline" className="mt-3 rounded-lg" onClick={onRetry} disabled={retrying}>
            {retrying ? <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-2" />}
            Retry
          </Button>
        )}
      </div>
    );
  }

  // COMPLETED
  if (compact) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
        <CheckCircle2 className="h-3 w-3" /> Ready
      </span>
    );
  }
  return (
    <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-xs text-emerald-400 flex items-center gap-2">
      <CheckCircle2 className="h-4 w-4" />
      <span>Transcribed{stages.analysis === "ok" ? ", summarized" : ""} and searchable.</span>
      {stages.analysis === "skipped" && <span className="text-muted-foreground">No AI summary: the AI provider is not configured.</span>}
    </div>
  );
}

export { isActiveJob };
