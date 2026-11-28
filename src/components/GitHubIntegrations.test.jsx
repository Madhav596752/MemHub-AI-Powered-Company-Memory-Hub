// The GitHub panel and the Settings page gating. The api() helper is mocked: no server, no GitHub.
// The server enforces ADMIN-only access (server/src/routes/github.test.js); this checks the page only OFFERS it to admins
// and that the PAT is sent once and never kept or shown.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";

const api = vi.fn();
vi.mock("@/api", () => ({ api: (...args) => api(...args) }));
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock("sonner", () => ({ toast: { success: (...a) => toast.success(...a), error: (...a) => toast.error(...a) } }));
const auth = { user: { id: "u1", name: "Ada Admin", email: "a@x.test", role: "ADMIN", companyName: "Acme", companyId: "c1" }, isAdmin: true };
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));
vi.mock("@/contexts/ThemeContext", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));

import GitHubIntegrations from "./GitHubIntegrations";
import Settings from "@/pages/Settings";

const R1 = "11111111-1111-4111-8111-111111111111";
const repo = (over = {}) => ({
  id: R1, githubRepoId: "42", fullName: "acme/widgets", repoUrl: "https://github.com/acme/widgets", description: "Widgets", isPrivate: false,
  syncStatus: "IDLE", syncError: null, syncStartedAt: null, lastSyncedAt: null, lastSyncStats: null, documentCount: 0, ...over,
});
const CONN = { id: "c", status: "CONNECTED", githubLogin: "octo", tokenScopes: ["repo"], lastValidatedAt: "2026-11-01T10:00:00Z" };

let routes;
beforeEach(() => {
  cleanup(); api.mockReset(); toast.success.mockReset(); toast.error.mockReset();
  auth.user.role = "ADMIN"; auth.isAdmin = true;
  routes = {};
  api.mockImplementation(async (path, opts = {}) => {
    const key = `${opts.method || "GET"} ${path}`;
    if (!(key in routes)) throw new Error(`unexpected request ${key}`);
    const r = routes[key];
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(opts) : r;
  });
});

describe("Settings: GitHub section visibility", () => {
  it("an ADMIN sees the Integrations section and can open the GitHub panel", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: false, connection: null };
    render(<Settings />);
    fireEvent.click(screen.getByText("Integrations"));
    expect(await screen.findByText("GitHub Integrations")).toBeTruthy();
    expect(screen.getByLabelText("Personal Access Token")).toBeTruthy();
  });

  it("a MEMBER sees no Integrations section and makes no GitHub request", async () => {
    auth.user.role = "MEMBER"; auth.isAdmin = false;
    render(<Settings />);
    expect(screen.queryByText("Integrations")).toBeNull();
    expect(screen.queryByText("GitHub Integrations")).toBeNull();
    expect(api).not.toHaveBeenCalled();
  });
});

describe("GitHub panel", () => {
  it("connect: sends the PAT once, shows the account, clears the field and never displays the token", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: false, connection: null };
    routes["POST /api/github/connect"] = (opts) => { expect(JSON.parse(opts.body)).toEqual({ token: "ghp_secret123" }); return { success: true, connection: CONN }; };
    routes["GET /api/github/repositories"] = { success: true, repositories: [] };
    render(<GitHubIntegrations />);
    const input = await screen.findByLabelText("Personal Access Token");
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: "ghp_secret123" } });
    fireEvent.click(screen.getByText("Connect GitHub"));
    expect(await screen.findByText(/Connected as @octo/)).toBeTruthy();
    expect(document.body.innerHTML.includes("ghp_secret123")).toBe(false);
    expect(toast.success).toHaveBeenCalled();
  });

  it("an invalid PAT shows the server message and stays on the connect form", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: false, connection: null };
    routes["POST /api/github/connect"] = new Error("Invalid or expired GitHub Personal Access Token.");
    render(<GitHubIntegrations />);
    fireEvent.change(await screen.findByLabelText("Personal Access Token"), { target: { value: "ghp_bad" } });
    fireEvent.click(screen.getByText("Connect GitHub"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Invalid or expired/);
    expect(screen.queryByText(/Connected as/)).toBeNull();
  });

  it("lists available repositories, adds one, and the list marks it as added", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: true, connection: CONN };
    routes["GET /api/github/repositories"] = { success: true, repositories: [] };
    routes["GET /api/github/available-repositories"] = { success: true, repositories: [{ githubRepoId: "42", fullName: "acme/widgets", description: "Widgets", isPrivate: true }] };
    routes["POST /api/github/repositories"] = { success: true, repository: repo() };
    render(<GitHubIntegrations />);
    fireEvent.click(await screen.findByText("Show available repositories"));
    expect(await screen.findByText("acme/widgets")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Add").at(-1)); // the row button (the first "Add" is the manual form)
    await waitFor(() => expect(screen.getByText("Added")).toBeTruthy());
    expect(await screen.findByText(/0 documents/)).toBeTruthy();
  });

  it("shows status, last successful sync, statistics and errors of a connected repository", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: true, connection: CONN };
    routes["GET /api/github/repositories"] = { success: true, repositories: [repo({
      syncStatus: "PARTIAL", syncError: "1 document(s) could not be indexed for search. They will be retried on the next sync.",
      lastSyncedAt: "2026-11-02T08:00:00Z", documentCount: 6,
      lastSyncStats: { fetched: 6, created: 6, updated: 0, skippedUnchanged: 0, indexed: 5, indexingFailed: 1, graphProcessed: 6, graphFailed: 0, resources: { docs: 2, issues: 1, pullRequests: 1, commits: 1 } },
    })] };
    render(<GitHubIntegrations />);
    expect(await screen.findByText("Synced with errors")).toBeTruthy();
    expect(screen.getByText(/could not be indexed for search/)).toBeTruthy();
    expect(screen.getByText(/6 documents/)).toBeTruthy();
    expect(screen.getByText("Index failed")).toBeTruthy();
    expect(screen.getByText(/2 docs · 1 issues · 1 pull requests · 1 commits/)).toBeTruthy();
  });

  it("Sync now starts a sync, shows progress and polls until it finishes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let polls = 0;
      routes["GET /api/github/connection"] = { success: true, connected: true, connection: CONN };
      routes["GET /api/github/repositories"] = () => {
        polls += 1;
        return { success: true, repositories: [polls >= 3 ? repo({ syncStatus: "SUCCEEDED", lastSyncedAt: "2026-11-02T08:00:00Z", documentCount: 6 }) : repo({ syncStatus: "SYNCING", syncStartedAt: "2026-11-02T07:59:00Z" })] };
      };
      routes[`POST /api/github/repositories/${R1}/sync`] = { success: true, repository: repo({ syncStatus: "SYNCING", syncStartedAt: "2026-11-02T07:59:00Z" }) };
      // start from IDLE
      let first = true;
      const idle = routes["GET /api/github/repositories"];
      routes["GET /api/github/repositories"] = () => (first ? ((first = false), { success: true, repositories: [repo()] }) : idle());
      render(<GitHubIntegrations />);
      fireEvent.click(await screen.findByText("Sync now"));
      expect(await screen.findByRole("progressbar")).toBeTruthy();
      for (let i = 0; i < 3; i += 1) await vi.advanceTimersByTimeAsync(3100); // 2 polls still SYNCING, the 3rd SUCCEEDED
      await waitFor(() => expect(screen.getByText("Synced")).toBeTruthy());
      expect(screen.queryByRole("progressbar")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("removing a repository asks for confirmation first, then calls DELETE", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: true, connection: CONN };
    routes["GET /api/github/repositories"] = { success: true, repositories: [repo({ documentCount: 6 })] };
    routes[`DELETE /api/github/repositories/${R1}`] = { success: true };
    render(<GitHubIntegrations />);
    fireEvent.click(await screen.findByLabelText("Remove acme/widgets"));
    expect(api).not.toHaveBeenCalledWith(`/api/github/repositories/${R1}`, expect.anything());
    fireEvent.click(screen.getByText("Remove repository"));
    await waitFor(() => expect(screen.queryByText(/No repositories yet/)).toBeTruthy());
    expect(api).toHaveBeenCalledWith(`/api/github/repositories/${R1}`, { method: "DELETE" });
  });

  it("disconnect asks for confirmation, then returns to the connect form", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: true, connection: CONN };
    routes["GET /api/github/repositories"] = { success: true, repositories: [] };
    routes["DELETE /api/github/disconnect"] = { success: true };
    render(<GitHubIntegrations />);
    fireEvent.click(await screen.findByText("Disconnect"));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(api).not.toHaveBeenCalledWith("/api/github/disconnect", expect.anything());
    fireEvent.click(screen.getAllByText("Disconnect").at(-1));
    expect(await screen.findByLabelText("Personal Access Token")).toBeTruthy();
  });

  it("a rejected saved token asks the admin to reconnect", async () => {
    routes["GET /api/github/connection"] = { success: true, connected: false, connection: { ...CONN, status: "INVALID" } };
    routes["GET /api/github/repositories"] = { success: true, repositories: [] };
    render(<GitHubIntegrations />);
    expect(await screen.findByText(/saved token was rejected/)).toBeTruthy();
  });
});
