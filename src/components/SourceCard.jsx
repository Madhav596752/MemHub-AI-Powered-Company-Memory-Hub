const typeColors = {
  PDF: "text-red-400 bg-red-500/10 border-red-500/20",
  MD: "text-cyan-400 bg-cyan-500/10 border-cyan-500/20",
  DOCX: "text-blue-400 bg-blue-500/10 border-blue-500/20",
  CSV: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20",
  TXT: "text-amber-400 bg-amber-500/10 border-amber-500/20",
  GH: "text-violet-400 bg-violet-500/10 border-violet-500/20",
  MTG: "text-pink-400 bg-pink-500/10 border-pink-500/20",
};

export default function SourceCard({ source, index }) {
  const cls = typeColors[source.type] || typeColors.PDF;
  return (
    <div className="w-full text-left group rounded-lg border border-border bg-card p-3 flex items-start gap-3">
      <span className={`shrink-0 h-8 w-8 rounded-md border flex items-center justify-center font-mono text-[10px] ${cls}`}>
        {source.type}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {typeof index === "number" && (
            <span className="font-mono text-[10px] text-muted-foreground">[{index + 1}]</span>
          )}
          <p className="text-sm font-medium truncate">
            {source.title}
          </p>
        </div>
        {source.origin && (
          <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{source.origin}</p>
        )}
        <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
          {source.meta}
        </p>
        {source.url && (
          <a
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block font-mono text-[11px] text-primary hover:underline"
          >
            {source.urlLabel || "Open on GitHub ↗"}
          </a>
        )}
        {source.excerpt && (
          <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed line-clamp-4 whitespace-pre-line">{source.excerpt}</p>
        )}
      </div>
    </div>
  );
}
