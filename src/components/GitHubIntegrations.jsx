// GitHub Integrations panel (Settings). ADMIN only: the server enforces this on every /api/github route
// (permission "integration:manage"); the Settings page also hides the section from members.
// The Personal Access Token is typed here, sent once to POST /api/github/connect and cleared from state
// immediately. It is never stored in the browser and the API never returns it.
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Github, Loader2, Plus, RefreshCw, Trash2, Unplug, Lock, Globe, AlertTriangle, CheckCircle2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/api";

const POLL_MS = 3000;
const BUSY = new Set(["QUEUED", "SYNCING"]);

export function formatWhen(value) {
  if (!value) return "Never";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Never" : d.toLocaleString();
}

const STATUS_STYLE = {
  IDLE: "text-muted-foreground bg-secondary border-border",
  QUEUED: "text-amber-500 bg-amber-500/10 border-amber-500/20",
  SYNCING: "text-cyan-400 bg-cyan-500/10 border-cyan-500/20",
  SUCCEEDED: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20",
  PARTIAL: "text-amber-500 bg-amber-500/10 border-amber-500/20",
  FAILED: "text-red-400 bg-red-500/10 border-red-500/20",
};
const STATUS_LABEL = {
  IDLE: "Not synced", QUEUED: "Queued", SYNCING: "Syncing", SUCCEEDED: "Synced", PARTIAL: "Synced with errors", FAILED: "Failed",
};

function StatusBadge({ status }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] ${STATUS_STYLE[status] || STATUS_STYLE.IDLE}`}>
      {BUSY.has(status) && <Loader2 className="h-3 w-3 animate-spin" />}
      {STATUS_LABEL[status] || status}
    </span>
  );
}

function Stats({ stats }) {
  if (!stats) return null;
  const res = stats.resources || {};
  const cells = [
    ["Fetched", stats.fetched], ["Created", stats.created], ["Updated", stats.updated], ["Unchanged", stats.skippedUnchanged],
    ["Removed", stats.removed], ["Indexed", stats.indexed], ["Index failed", stats.indexingFailed],
    ["Graph ok", stats.graphProcessed], ["Graph failed", stats.graphFailed],
  ].filter(([, v]) => typeof v === "number");
  return (
    <div className="mt-3 space-y-2">
      <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
        {cells.map(([label, value]) => (
          <div key={label} className="rounded-md border border-border bg-background/50 px-2 py-1.5">
            <p className="font-mono text-[10px] text-muted-foreground">{label}</p>
            <p className={`text-sm font-medium ${/failed/i.test(label) && value > 0 ? "text-red-400" : ""}`}>{value}</p>
          </div>
        ))}
      </div>
      {(res.docs != null || res.issues != null) && (
        <p className="font-mono text-[10px] text-muted-foreground">
          Resources: {res.docs ?? 0} docs · {res.issues ?? 0} issues · {res.pullRequests ?? 0} pull requests · {res.commits ?? 0} commits
        </p>
      )}
    </div>
  );
}

function RepoRow({ repo, onSync, onRemove, busyAction }) {
  const busy = BUSY.has(repo.syncStatus);
  return (
    <li className="rounded-lg border border-border bg-background/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {repo.isPrivate ? <Lock className="h-3.5 w-3.5 text-muted-foreground" /> : <Globe className="h-3.5 w-3.5 text-muted-foreground" />}
            <a href={repo.repoUrl} target="_blank" rel="noopener noreferrer" className="text-sm font-medium hover:underline truncate">{repo.fullName}</a>
            <StatusBadge status={repo.syncStatus} />
          </div>
          {repo.description && <p className="mt-1 text-xs text-muted-foreground line-clamp-2">{repo.description}</p>}
          <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            {repo.documentCount} document{repo.documentCount === 1 ? "" : "s"} · last successful sync: {formatWhen(repo.lastSyncedAt)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy || busyAction === repo.id} onClick={() => onSync(repo)}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            {busy ? "Syncing…" : "Sync now"}
          </Button>
          <Button variant="ghost" size="sm" title="Remove repository" aria-label={`Remove ${repo.fullName}`} disabled={busy || busyAction === repo.id} onClick={() => onRemove(repo)}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {busy && (
        <div className="mt-3">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary" role="progressbar" aria-label="Synchronization in progress">
            <div className="h-full w-1/3 rounded-full bg-primary animate-pulse" />
          </div>
          <p className="mt-1 font-mono text-[10px] text-muted-foreground">
            Started {formatWhen(repo.syncStartedAt)}. Fetching, indexing and building the knowledge graph. The server does not report a percentage.
          </p>
        </div>
      )}

      {repo.syncError && !busy && (
        <p className="mt-3 flex items-start gap-2 rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{repo.syncError}</span>
        </p>
      )}
      {!busy && <Stats stats={repo.lastSyncStats} />}
    </li>
  );
}

export default function GitHubIntegrations() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [connection, setConnection] = useState(null); // null = not connected
  const [repos, setRepos] = useState([]);
  const [token, setToken] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [available, setAvailable] = useState(null); // null = not loaded
  const [availableLoading, setAvailableLoading] = useState(false);
  const [availableError, setAvailableError] = useState("");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [adding, setAdding] = useState("");
  const [busyAction, setBusyAction] = useState("");
  const [confirm, setConfirm] = useState(null); // { kind: "remove"|"disconnect", repo? }
  const mounted = useRef(true);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const loadRepos = useCallback(async () => {
    const data = await api("/api/github/repositories");
    if (mounted.current) setRepos(data.repositories || []);
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await api("/api/github/connection");
      if (!mounted.current) return;
      const conn = data.connected ? data.connection : (data.connection?.status === "INVALID" ? data.connection : null);
      setConnection(conn);
      setLoadError("");
      if (data.connection) await loadRepos();
    } catch (err) {
      if (mounted.current) setLoadError(err.message);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [loadRepos]);

  useEffect(() => { load(); }, [load]);

  // Poll while any repository is syncing so status, stats and errors appear without a manual refresh.
  const anyBusy = repos.some((r) => BUSY.has(r.syncStatus));
  useEffect(() => {
    if (!anyBusy) return undefined;
    const id = setInterval(() => { loadRepos().catch(() => {}); }, POLL_MS);
    return () => clearInterval(id);
  }, [anyBusy, loadRepos]);

  const isConnected = connection?.status === "CONNECTED";

  async function connect(e) {
    e.preventDefault();
    const value = token.trim();
    if (!value) { setConnectError("Enter a GitHub Personal Access Token."); return; }
    setConnecting(true); setConnectError("");
    try {
      const data = await api("/api/github/connect", { method: "POST", body: JSON.stringify({ token: value }) });
      setConnection(data.connection);
      setToken(""); // never keep the PAT around after it was sent
      setAvailable(null);
      await loadRepos().catch(() => {});
      toast.success(`Connected as ${data.connection?.githubLogin || "GitHub user"}`);
    } catch (err) {
      setConnectError(err.message);
    } finally {
      setConnecting(false);
    }
  }

  async function loadAvailable() {
    setAvailableLoading(true); setAvailableError("");
    try {
      const data = await api("/api/github/available-repositories");
      setAvailable(data.repositories || []);
    } catch (err) {
      setAvailableError(err.message);
      if (/token/i.test(err.message)) load();
    } finally {
      setAvailableLoading(false);
    }
  }

  async function addRepo(repository) {
    setAdding(repository);
    try {
      const data = await api("/api/github/repositories", { method: "POST", body: JSON.stringify({ repository }) });
      setRepos((prev) => [data.repository, ...prev]);
      setManual("");
      toast.success(`Added ${data.repository.fullName}. Click "Sync now" to import it.`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setAdding("");
    }
  }

  async function syncRepo(repo) {
    setBusyAction(repo.id);
    try {
      const data = await api(`/api/github/repositories/${repo.id}/sync`, { method: "POST" });
      if (data.repository) setRepos((prev) => prev.map((r) => (r.id === repo.id ? data.repository : r)));
      else await loadRepos();
      toast.success("Synchronization started");
    } catch (err) {
      toast.error(err.message);
      loadRepos().catch(() => {});
    } finally {
      setBusyAction("");
    }
  }

  async function doRemove(repo) {
    setBusyAction(repo.id);
    try {
      await api(`/api/github/repositories/${repo.id}`, { method: "DELETE" });
      setRepos((prev) => prev.filter((r) => r.id !== repo.id));
      toast.success(`Removed ${repo.fullName} and its imported documents`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyAction(""); setConfirm(null);
    }
  }

  async function doDisconnect() {
    setBusyAction("disconnect");
    try {
      await api("/api/github/disconnect", { method: "DELETE" });
      setConnection(null); setAvailable(null);
      toast.success("GitHub disconnected. Imported documents were kept.");
      await loadRepos().catch(() => {});
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyAction(""); setConfirm(null);
    }
  }

  if (loading) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading GitHub integration…</div>;
  }

  const connectedIds = new Set(repos.map((r) => String(r.githubRepoId)));
  const filtered = (available || []).filter((r) => !filter || r.fullName.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">GitHub Integrations</h2>
        <p className="text-xs text-muted-foreground font-mono mt-1">Import READMEs, docs, issues, pull requests and commits into your company memory</p>
      </div>

      {loadError && (
        <p role="alert" className="rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-400">{loadError}</p>
      )}

      {/* 1 + 2: connect / connected account */}
      {isConnected ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-background/50 p-4">
          <div className="flex items-center gap-3">
            <span className="h-9 w-9 rounded-full bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400"><Github className="h-4 w-4" /></span>
            <div>
              <p className="text-sm font-medium flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> Connected as @{connection.githubLogin}
              </p>
              <p className="font-mono text-[11px] text-muted-foreground">
                Token scopes: {connection.tokenScopes?.length ? connection.tokenScopes.join(", ") : "not reported (fine-grained token)"} · validated {formatWhen(connection.lastValidatedAt)}
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" disabled={busyAction === "disconnect"} onClick={() => setConfirm({ kind: "disconnect" })}>
            <Unplug className="h-3.5 w-3.5" /> Disconnect
          </Button>
        </div>
      ) : (
        <form onSubmit={connect} className="rounded-lg border border-border bg-background/50 p-4 space-y-3">
          {connection?.status === "INVALID" && (
            <p role="alert" className="flex items-start gap-2 rounded-md border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              The saved token was rejected by GitHub (expired or revoked). Enter a new Personal Access Token to reconnect.
            </p>
          )}
          <div>
            <label htmlFor="gh-token" className="text-xs uppercase tracking-[0.14em] text-muted-foreground">Personal Access Token</label>
            <Input
              id="gh-token" className="mt-2 h-10 font-mono text-xs" type="password" autoComplete="off" spellCheck={false}
              placeholder="ghp_… or github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} disabled={connecting}
            />
            <p className="mt-1.5 text-xs text-muted-foreground font-mono">
              Read-only access is enough (repo contents, issues, pull requests, metadata). The token is encrypted on the server and is never shown again.
            </p>
          </div>
          {connectError && <p role="alert" className="text-xs text-red-400">{connectError}</p>}
          <Button type="submit" disabled={connecting || !token.trim()}>
            {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Github className="h-4 w-4" />}
            {connecting ? "Verifying…" : "Connect GitHub"}
          </Button>
        </form>
      )}

      {/* 3 + 4: available repositories + add */}
      {isConnected && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">Add repositories</p>
            <Button variant="outline" size="sm" onClick={loadAvailable} disabled={availableLoading}>
              {availableLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {available ? "Refresh list" : "Show available repositories"}
            </Button>
          </div>

          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (manual.trim()) addRepo(manual.trim()); }}>
            <Input className="h-9 text-xs font-mono" placeholder="owner/repo or https://github.com/owner/repo" value={manual} onChange={(e) => setManual(e.target.value)} aria-label="Repository to add" />
            <Button type="submit" size="sm" className="h-9" disabled={!manual.trim() || adding === manual.trim()}>
              <Plus className="h-3.5 w-3.5" /> Add
            </Button>
          </form>

          {availableError && <p role="alert" className="text-xs text-red-400">{availableError}</p>}
          {available && (
            <div className="rounded-lg border border-border">
              <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <Search className="h-3.5 w-3.5 text-muted-foreground" />
                <input className="w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground" placeholder="Filter repositories" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter available repositories" />
              </div>
              {filtered.length === 0 ? (
                <p className="px-3 py-4 text-xs text-muted-foreground">{available.length === 0 ? "This token can not see any repositories." : "No repositories match."}</p>
              ) : (
                <ul className="max-h-64 overflow-y-auto divide-y divide-border">
                  {filtered.map((r) => {
                    const already = connectedIds.has(String(r.githubRepoId));
                    return (
                      <li key={r.githubRepoId} className="flex items-center justify-between gap-3 px-3 py-2">
                        <div className="min-w-0">
                          <p className="text-sm truncate flex items-center gap-1.5">
                            {r.isPrivate ? <Lock className="h-3 w-3 text-muted-foreground" /> : <Globe className="h-3 w-3 text-muted-foreground" />}
                            {r.fullName}
                          </p>
                          {r.description && <p className="text-[11px] text-muted-foreground truncate">{r.description}</p>}
                        </div>
                        <Button variant="outline" size="sm" disabled={already || adding === r.fullName} onClick={() => addRepo(r.fullName)}>
                          {already ? "Added" : <><Plus className="h-3.5 w-3.5" /> Add</>}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* 5-9: connected repositories, sync, status, stats */}
      {(isConnected || repos.length > 0) && (
        <div className="space-y-3">
          <p className="text-sm font-medium">Connected repositories</p>
          {repos.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
              No repositories yet. Add one above, then click &quot;Sync now&quot; to import its content.
            </p>
          ) : (
            <ul className="space-y-3">
              {repos.map((r) => (
                <RepoRow key={r.id} repo={r} busyAction={busyAction} onSync={syncRepo} onRemove={(repo) => setConfirm({ kind: "remove", repo })} />
              ))}
            </ul>
          )}
          {!isConnected && repos.length > 0 && (
            <p className="text-xs text-muted-foreground font-mono">GitHub is disconnected: these repositories keep their imported documents but can not be synchronized until you reconnect.</p>
          )}
        </div>
      )}

      {/* 10 + 11: confirmations */}
      {confirm && (
        <div role="alertdialog" aria-label="Confirm" className="rounded-lg border border-red-500/30 bg-red-500/5 p-4 space-y-3">
          {confirm.kind === "remove" ? (
            <p className="text-sm">Remove <strong>{confirm.repo.fullName}</strong>? Its imported documents, search index entries and graph data are deleted from MemHub. Nothing changes on GitHub.</p>
          ) : (
            <p className="text-sm">Disconnect GitHub? The stored token is erased. Already imported documents stay searchable; repositories can not sync until you reconnect.</p>
          )}
          <div className="flex gap-2">
            <Button variant="destructive" size="sm" disabled={Boolean(busyAction)} onClick={() => (confirm.kind === "remove" ? doRemove(confirm.repo) : doDisconnect())}>
              {busyAction ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {confirm.kind === "remove" ? "Remove repository" : "Disconnect"}
            </Button>
            <Button variant="outline" size="sm" disabled={Boolean(busyAction)} onClick={() => setConfirm(null)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
