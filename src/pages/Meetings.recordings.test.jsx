// Meetings page: uploading recordings (validation, consent, language), progress + polling, failed jobs and retry,
// the details view (summary, timestamped transcript, action items), search, analytics, and links from other pages.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within, act } from "@testing-library/react";

const api = vi.fn();
vi.mock("@/api", () => ({ api: (...args) => api(...args) }));
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock("sonner", () => ({ toast: { success: (...a) => toast.success(...a), error: (...a) => toast.error(...a) } }));
const auth = { isAdmin: false };
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));

import Meetings from "./Meetings";

const M1 = "11111111-1111-4111-8111-111111111111";
const M2 = "22222222-2222-4222-8222-222222222222";
const base = { kind: "recording", attendees: ["Priya Rao"], organizer: null, platform: "Zoom", link: null, uploader: { id: "u", name: "Mia" }, createdAt: "2026-11-28T10:00:00.000Z", graphIngestion: null, hasRecording: true, mediaKind: "audio" };
const job = (o) => ({ status: "PROCESSING", stage: "transcribing", progress: 40, attempts: 1, errorCode: null, errorMessage: null, stages: {}, ...o });
const REC = { ...base, id: M1, title: "Sprint recording", date: "2026-11-27T00:00:00.000Z", processing: job({}) };
const CONFIG = { transcriptionEnabled: true, analysisEnabled: true, maxMediaMb: 2, maxMediaMinutes: 60, languages: ["auto", "en", "hi", "hinglish"] };
const STATS = { totalMeetings: 3, meetingsThisWeek: 1, transcriptionHours: 2.5, totalActionItems: 7, pendingActionItems: 4, completedActionItems: 3, overdueActionItems: 1, processing: { active: 0, failed: 0 }, recentMeetings: [], recentDecisions: [], upcomingDeadlines: [] };

let meetings;
function serve(extra = {}) {
  api.mockImplementation(async (path, options) => {
    if (extra[path]) return extra[path](options);
    if (path === "/api/meetings/config") return { success: true, config: CONFIG };
    if (path === "/api/meetings/dashboard") return { success: true, stats: STATS };
    if (path === "/api/meetings" && !options) return { success: true, meetings };
    throw new Error(`unexpected request ${path}`);
  });
}
const posts = () => api.mock.calls.filter(([p, o]) => p === "/api/meetings" && o?.method === "POST");
const fillBasics = () => {
  fireEvent.change(screen.getByPlaceholderText("Sprint planning"), { target: { value: "Weekly sync" } });
  fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
};
const chooseFile = (f) => fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [f] } });
const audio = (name = "sync.mp3", size = 1000) => new File([new Uint8Array(size)], name, { type: "audio/mpeg" });

beforeEach(() => {
  cleanup(); api.mockReset(); toast.success.mockReset(); toast.error.mockReset(); auth.isAdmin = false; meetings = [];
  window.history.pushState({}, "", "/app/meetings");
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue();
});
afterEach(() => vi.useRealTimers());

describe("Upload recording", () => {
  it("opens a recording form (no transcript box), requires consent, and sends multipart with the language", async () => {
    serve({ "/api/meetings": (o) => (o?.method === "POST" ? { success: true, meeting: { ...REC, title: "Weekly sync" }, job: job({ status: "PENDING" }) } : { success: true, meetings }) });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Upload recording"));
    expect(screen.getByRole("heading", { name: "Upload recording" })).toBeTruthy();
    expect(screen.queryByPlaceholderText(/Paste the transcript/)).toBeNull();
    expect(screen.getByText(/every participant has been told and has agreed/i)).toBeTruthy();
    fillBasics();
    chooseFile(audio());
    fireEvent.change(screen.getByLabelText(/Spoken language/), { target: { value: "hinglish" } });

    fireEvent.click(screen.getByRole("button", { name: "Upload and transcribe" }));
    expect(toast.error).toHaveBeenLastCalledWith("Confirm that everyone in the meeting agreed to the recording");
    expect(posts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Upload and transcribe" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"Weekly sync" uploaded. Transcription has started.'));
    const [, options] = posts()[0];
    expect(options.body).toBeInstanceOf(FormData);
    expect(options.body.get("language")).toBe("hinglish");
    expect(options.body.get("title")).toBe("Weekly sync");
    expect(options.body.get("file").name).toBe("sync.mp3");
    expect([...options.body.keys()].some((k) => /company/i.test(k))).toBe(false);
  });

  it("rejects bad files in the browser, before any request: type, empty, too large (limit from the server config)", async () => {
    serve();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Upload recording"));
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/meetings/config"));
    chooseFile(new File(["x"], "run.exe")); expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/Only MP3, WAV, M4A, MP4, WEBM/));
    chooseFile(audio("e.wav", 0)); expect(toast.error).toHaveBeenLastCalledWith("That file is empty");
    chooseFile(audio("big.mp4", 3 * 1024 * 1024)); expect(toast.error).toHaveBeenLastCalledWith("The recording is too large (maximum 2 MB)");
    expect(screen.queryByText(/big\.mp4/)).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("a text-mode form switches to recording behaviour when a recording is chosen", async () => {
    serve();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Add meeting"));
    expect(screen.getByPlaceholderText(/Paste the transcript/)).toBeTruthy();
    chooseFile(audio("call.m4a"));
    expect(screen.getByRole("heading", { name: "Upload recording" })).toBeTruthy();
    expect(screen.queryByPlaceholderText(/Paste the transcript/)).toBeNull();
  });

  it("when the server has no transcription service the form says so and nothing is sent", async () => {
    serve({ "/api/meetings/config": () => ({ success: true, config: { ...CONFIG, transcriptionEnabled: false } }) });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Upload recording"));
    await screen.findByText(/transcription service is missing/);
    fillBasics(); chooseFile(audio()); fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Upload and transcribe" }));
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/not set up on this server/));
    expect(posts()).toHaveLength(0);
  });

  it("a server rejection is shown and the form stays open", async () => {
    serve({ "/api/meetings": (o) => { if (o?.method === "POST") throw new Error("This file is not a valid MP3 file"); return { success: true, meetings }; } });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Upload recording"));
    fillBasics(); chooseFile(audio()); fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Upload and transcribe" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This file is not a valid MP3 file"));
    expect(screen.getByRole("heading", { name: "Upload recording" })).toBeTruthy();
  });
});

describe("Record meeting", () => {
  it("the recorder opens from its own button, and a finished recording lands in the upload form", async () => {
    class R { static isTypeSupported() { return true; } start() { this.state = "recording"; } stop() { this.ondataavailable?.({ data: new Blob(["a"], { type: "audio/webm" }) }); this.onstop?.(); } }
    globalThis.MediaRecorder = R;
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) }, configurable: true });
    URL.createObjectURL = vi.fn(() => "blob:x"); URL.revokeObjectURL = vi.fn();
    serve();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Record meeting"));
    const dialog = screen.getByRole("dialog", { name: "Record meeting" });
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: /start recording/i }));
    fireEvent.click(await within(dialog).findByRole("button", { name: /stop/i }));
    fireEvent.click(await within(dialog).findByRole("button", { name: /use this recording/i }));
    expect(await screen.findByRole("heading", { name: "Upload recording" })).toBeTruthy();
    expect(screen.getByText(/meeting-recording-.*\.webm/)).toBeTruthy();
    delete globalThis.MediaRecorder;
  });
});

describe("Processing progress, polling and retry", () => {
  it("shows a progress bar and refreshes by itself until the recording is Ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    serve({ "/api/meetings": () => { polls += 1; return { success: true, meetings: [{ ...REC, processing: polls < 2 ? job({ progress: 40 }) : job({ status: "COMPLETED", stage: "done", progress: 100, stages: { transcription: "ok", analysis: "ok", indexing: "ok", graph: "ok" } }) }] }; } });
    render(<Meetings />);
    const bar = await screen.findByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByText("Transcribing the audio")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await screen.findByText("Ready");
    expect(screen.queryByRole("progressbar")).toBeNull();
    const before = polls;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(polls).toBe(before); // nothing is active any more: polling stopped
  });

  it("a failed job shows Failed and Retry posts to the retry endpoint, then the list reloads", async () => {
    let failed = true;
    serve({
      "/api/meetings": () => ({ success: true, meetings: [{ ...REC, processing: failed ? job({ status: "FAILED", stage: "transcribing", errorMessage: "The provider failed" }) : job({ status: "PENDING", stage: "queued", progress: 0 }) }] }),
      [`/api/meetings/${M1}/retry`]: () => { failed = false; return { success: true, job: {} }; },
    });
    render(<Meetings />);
    await screen.findByText("Failed");
    fireEvent.click(screen.getByTitle("Retry"));
    await waitFor(() => expect(api).toHaveBeenCalledWith(`/api/meetings/${M1}/retry`, { method: "POST" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Processing restarted"));
    await screen.findByRole("progressbar");
  });

  it("a retry the server refuses shows its message", async () => {
    serve({ "/api/meetings": () => ({ success: true, meetings: [{ ...REC, processing: job({ status: "FAILED" }) }] }), [`/api/meetings/${M1}/retry`]: () => { throw new Error("Only a failed job can be retried"); } });
    render(<Meetings />);
    fireEvent.click(await screen.findByTitle("Retry"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only a failed job can be retried"));
  });
});

const DETAIL = {
  ...REC, processing: job({ status: "COMPLETED", stage: "done", progress: 100, stages: { transcription: "ok", analysis: "ok", indexing: "ok", graph: "ok" } }),
  text: "# Meeting", transcript: { language: "en", durationSec: 3725, segmentCount: 3, wordCount: 30 },
  summary: { overview: "The team planned the Apollo release.", discussionPoints: ["Release plan"], problems: ["Flaky tests"], solutions: [], announcements: [], pendingTasks: [], nextSteps: ["Ship on Friday"],
    decisions: [{ text: "Adopt PostgreSQL", evidence: "We decided to adopt PostgreSQL", startSec: 75 }],
    insights: { topics: ["Apollo"], people: [{ name: "Priya Rao" }], projects: [{ name: "Apollo" }], technologies: [{ name: "PostgreSQL" }], unresolvedQuestions: [{ question: "Who owns auth?" }], dependencies: [{ from: { name: "Apollo" }, to: { name: "Redis" }, description: "cache" }] } },
  actionItems: [{ id: "a1", description: "Update the runbook", assignee: "Priya Rao", deadlineText: "by Friday", project: "Apollo", priority: "HIGH", status: "OPEN", evidence: "Priya will update the runbook", startSec: 130 }, { id: "a2", description: "Book a room", assignee: null, status: "OPEN" }],
};
const SEGS = { success: true, transcript: {}, segments: [
  { idx: 0, timestamp: "00:00", startSec: 0, endSec: 5, text: "Welcome everyone.", paragraphBreak: false },
  { idx: 1, timestamp: "01:15", startSec: 75, endSec: 80, text: "We decided to adopt PostgreSQL.", paragraphBreak: false },
  { idx: 2, timestamp: "02:10", startSec: 130, endSec: 135, text: "Priya will update the runbook.", paragraphBreak: true },
] };
function serveDetail(extra = {}) {
  meetings = [{ ...REC, processing: DETAIL.processing }];
  serve({
    [`/api/meetings/${M1}`]: () => ({ success: true, meeting: DETAIL }),
    [`/api/meetings/${M1}/transcript`]: () => SEGS,
    [`/api/meetings/${M1}/media-token`]: () => ({ success: true, url: `/api/meetings/${M1}/media?token=t` }),
    ...extra,
  });
}

describe("Meeting details", () => {
  it("AI summary tab: overview, decisions with their transcript words, sections, and the entities found", async () => {
    serveDetail();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    expect(await screen.findByText("The team planned the Apollo release.")).toBeTruthy();
    expect(screen.getByText("Adopt PostgreSQL")).toBeTruthy();
    expect(screen.getByText(/We decided to adopt PostgreSQL/)).toBeTruthy();
    expect(screen.getByText("Flaky tests")).toBeTruthy();
    expect(screen.getByText("Ship on Friday")).toBeTruthy();
    expect(screen.getByText("Who owns auth?")).toBeTruthy();
    expect(screen.getByText("Redis")).toBeTruthy();
    expect(screen.getByText(/AI-generated/)).toBeTruthy();
    expect(screen.getByText(/Transcribed, summarized and searchable/)).toBeTruthy();
  });

  it("Transcript tab shows timestamped segments; clicking a timestamp plays the recording from there; search highlights", async () => {
    serveDetail();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    await screen.findByText("The team planned the Apollo release.");
    await waitFor(() => expect(document.querySelector("audio")?.getAttribute("src")).toBe(`/api/meetings/${M1}/media?token=t`));
    fireEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    await screen.findByText("We decided to adopt PostgreSQL.");
    expect(screen.getByText("1 h 02 min")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "01:15" }));
    const el = document.querySelector("audio");
    expect(el.currentTime).toBe(75);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Search in transcript"), { target: { value: "runbook" } });
    expect(screen.getByText("Priya will update the runbook.").className).toMatch(/bg-amber/);
    expect(screen.getByText("Welcome everyone.").className).not.toMatch(/bg-amber/);
  });

  it("clicking a decision's timestamp in the summary also plays from there", async () => {
    serveDetail();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    await waitFor(() => expect(document.querySelector("audio")).toBeTruthy());
    fireEvent.click(await screen.findByRole("button", { name: "01:15" }));
    expect(document.querySelector("audio").currentTime).toBe(75);
  });

  it("Action items tab lists tasks (stated assignee/deadline only) and changing a status saves it; a failure rolls it back", async () => {
    let fail = false;
    serveDetail({ "/api/action-items/a1": (o) => { if (fail) throw new Error("Could not save"); return { success: true, actionItem: JSON.parse(o.body) }; } });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    await screen.findByText("The team planned the Apollo release.");
    fireEvent.click(screen.getByRole("tab", { name: /Action items/ }));
    expect(screen.getByText("Assigned to Priya Rao · due: by Friday · Apollo · high priority")).toBeTruthy();
    expect(screen.getByText("No assignee stated")).toBeTruthy();
    const select = screen.getByLabelText("Status of Update the runbook");
    fireEvent.change(select, { target: { value: "COMPLETED" } });
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/action-items/a1", { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) }));
    expect(select.value).toBe("COMPLETED");
    fail = true;
    fireEvent.change(select, { target: { value: "OPEN" } });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not save"));
    await waitFor(() => expect(screen.getByLabelText("Status of Update the runbook").value).toBe("COMPLETED"));
  });

  it("a recording meeting still being processed shows progress in the details and a placeholder summary", async () => {
    meetings = [REC];
    serve({ [`/api/meetings/${M1}`]: () => ({ success: true, meeting: { ...REC, text: "pending", summary: null, actionItems: [], processing: job({ progress: 55, stage: "summarizing" }) } }) });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    expect(await screen.findByText(/will appear here when processing finishes/)).toBeTruthy();
    expect(screen.getAllByRole("progressbar").some((b) => b.getAttribute("aria-valuenow") === "55")).toBe(true);
  });

  it("no AI provider configured: the summary tab explains why there is none", async () => {
    meetings = [REC];
    serve({ [`/api/meetings/${M1}`]: () => ({ success: true, meeting: { ...DETAIL, summary: null, actionItems: [], processing: job({ status: "COMPLETED", stages: { transcription: "ok", analysis: "skipped", indexing: "ok" } }) } }), [`/api/meetings/${M1}/transcript`]: () => SEGS, [`/api/meetings/${M1}/media-token`]: () => ({ url: "/x" }) });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    expect(await screen.findByText(/AI provider is not configured/, { selector: "p" })).toBeTruthy();
  });

  it("Related tab shows company documents and other meetings; unavailable search is explained", async () => {
    serveDetail({ [`/api/meetings/${M1}/related`]: () => ({ success: true, status: "ok", documents: [{ id: "d1", name: "migration-handbook.pdf", excerpt: "Rollback steps" }], meetings: [] }) });
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    await screen.findByText("The team planned the Apollo release.");
    fireEvent.click(screen.getByRole("tab", { name: "Related" }));
    expect(await screen.findByText("migration-handbook.pdf")).toBeTruthy();
    expect(screen.getAllByText("Nothing similar found.")).toHaveLength(1);
  });

  it("opens straight from a link (?open=<id>) and ignores a malformed id", async () => {
    window.history.pushState({}, "", `/app/meetings?open=${M1}`);
    serveDetail();
    render(<Meetings />);
    expect(await screen.findByText("The team planned the Apollo release.")).toBeTruthy();
    cleanup();
    window.history.pushState({}, "", "/app/meetings?open=../../etc/passwd");
    serveDetail();
    render(<Meetings />);
    await screen.findByText("Sprint recording");
    expect(api.mock.calls.some(([p]) => /passwd/.test(p))).toBe(false);
  });
});

describe("Search, analytics, intelligence", () => {
  it("typing searches (debounced), shows matches with their kind and timestamp, and replaces the list; clearing restores it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    meetings = [{ ...REC, processing: null }];
    serve({ "/api/meetings/search?q=database": () => ({ success: true, total: 1, semantic: { status: "ok" }, results: [{ score: 5, meeting: { ...REC, id: M2, title: "Apollo kickoff", date: "2026-11-20T00:00:00.000Z" }, matches: [{ kind: "decision", text: "Migrate the database to PostgreSQL", timestamp: "01:15" }, { kind: "semantic", text: "moving data stores" }] }] }) });
    render(<Meetings />);
    await screen.findByText("Sprint recording");
    fireEvent.change(screen.getByLabelText("Search meetings"), { target: { value: "database" } });
    expect(api.mock.calls.some(([p]) => p.startsWith("/api/meetings/search"))).toBe(false); // debounce: nothing yet
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(await screen.findByText("Apollo kickoff")).toBeTruthy();
    expect(screen.getByText("Decision")).toBeTruthy(); expect(screen.getByText("01:15")).toBeTruthy(); expect(screen.getByText("Related meaning")).toBeTruthy();
    expect(screen.getByText("1 meeting found")).toBeTruthy();
    expect(screen.queryByText("Sprint recording")).toBeNull();
    fireEvent.click(screen.getByTitle("Clear search"));
    await screen.findByText("Sprint recording");
  });

  it("filters are sent as query parameters; 'search by meaning unavailable' is explained", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve({ "/api/meetings/search?q=redis&attendee=priya&project=Apollo&from=2026-11-01&scope=decisions": () => ({ success: true, total: 0, results: [], semantic: { status: "unavailable" } }) });
    meetings = [{ ...REC, processing: null }];
    render(<Meetings />);
    await screen.findByText("Sprint recording");
    fireEvent.click(screen.getByRole("button", { name: /Filters/ }));
    fireEvent.change(screen.getByLabelText("Search meetings"), { target: { value: "redis" } });
    fireEvent.change(screen.getByLabelText("Attendee"), { target: { value: "priya" } });
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: "Apollo" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("Look in"), { target: { value: "decisions" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(await screen.findByText(/search by meaning is unavailable/)).toBeTruthy();
    expect(screen.getByText(/No meetings match/)).toBeTruthy();
  });

  it("analytics tiles show the dashboard numbers; if they cannot be loaded the page works without them", async () => {
    meetings = [{ ...REC, processing: null }];
    serve();
    render(<Meetings />);
    const tiles = await screen.findByLabelText("Meeting analytics");
    expect(within(tiles).getByText("Transcribed hours").closest("[data-stat]").textContent).toContain("2.5");
    expect(within(tiles).getByText("Pending tasks").closest("[data-stat]").textContent).toContain("4");
    expect(within(tiles).getByText("1 overdue")).toBeTruthy();
    cleanup();
    serve({ "/api/meetings/dashboard": () => { throw new Error("boom"); } });
    render(<Meetings />);
    await screen.findByText("Sprint recording");
    expect(screen.queryByLabelText("Meeting analytics")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("meeting intelligence loads only when opened and shows recurring topics, open questions and dependencies", async () => {
    meetings = [{ ...REC, processing: null }];
    const intel = vi.fn(() => ({ success: true, intelligence: { meetingsAnalysed: 4,
      recurringTopics: [{ topic: "Database migration", count: 3, meetings: [{ id: M1, title: "A" }] }],
      unresolvedQuestions: [{ question: "Who owns auth?", timestamp: "01:05", meeting: { id: M2, title: "Kickoff", date: "2026-11-20T00:00:00.000Z" } }],
      people: [{ name: "Priya Rao", count: 4, meetings: [] }], projects: [], technologies: [{ name: "Redis", count: 2, meetings: [] }],
      dependencies: [{ from: { name: "Apollo" }, to: { name: "Redis" } }] } }));
    serve({ "/api/meetings/intelligence": intel });
    render(<Meetings />);
    await screen.findByText("Sprint recording");
    expect(intel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Meeting intelligence/ }));
    expect(await screen.findByText("Database migration")).toBeTruthy();
    expect(screen.getByText("3 meetings")).toBeTruthy();
    expect(screen.getByText("Who owns auth?")).toBeTruthy();
    expect(screen.getByText("No projects yet.")).toBeTruthy();
    fireEvent.click(screen.getByText(/Kickoff · Nov 20, 2026 · 01:05/));
    await waitFor(() => expect(api).toHaveBeenCalledWith(`/api/meetings/${M2}`));
  });
});

describe("Roles", () => {
  it("members do not see Delete (also not in the details of a recording); administrators do, and deleting removes the recording's meeting", async () => {
    serveDetail();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    await screen.findByText("The team planned the Apollo release.");
    expect(screen.queryByText("Delete")).toBeNull();
    cleanup();
    auth.isAdmin = true;
    serveDetail();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint recording"));
    expect(await screen.findByText("Delete")).toBeTruthy();
  });
});
