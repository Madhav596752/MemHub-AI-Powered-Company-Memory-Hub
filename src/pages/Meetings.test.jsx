// Meetings page: listing, adding (pasted text -> JSON, file -> multipart), failure messages, and role-based controls.
// Deleting is administrator-only on the server (DELETE /api/meetings/:id); the page only OFFERS it to administrators.
// Hiding a button is a convenience, never the security (see server/src/routes/meetings.test.js).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";

const api = vi.fn();
vi.mock("@/api", () => ({ api: (...args) => api(...args) }));
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock("sonner", () => ({ toast: { success: (...a) => toast.success(...a), error: (...a) => toast.error(...a) } }));
const auth = { isAdmin: false };
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }));

import Meetings from "./Meetings";

const M1 = "11111111-1111-4111-8111-111111111111";
const MEETING = {
  id: M1, title: "Sprint Planning", date: "2026-11-27T00:00:00.000Z", kind: "transcript", attendees: ["Priya Rao", "Sam Lee"],
  organizer: null, platform: "Zoom", link: "https://zoom.example/j/1", uploader: { id: "u1", name: "Priya Rao" }, createdAt: "2026-11-28T10:00:00.000Z",
  graphIngestion: { status: "processed", entityCount: 4, relationshipCount: 3 },
};

function serve(extra = {}) {
  api.mockImplementation(async (path, options) => {
    if (extra[path]) return extra[path](options);
    if (path === "/api/meetings" && !options) return { success: true, meetings: [MEETING] };
    if (path === `/api/meetings/${M1}` && !options) return { success: true, meeting: { ...MEETING, text: "# Meeting: Sprint Planning\n\nPriya: hello" } };
    throw new Error(`unexpected request ${path}`);
  });
}

beforeEach(() => { cleanup(); api.mockReset(); toast.success.mockReset(); toast.error.mockReset(); auth.isAdmin = false; });

describe("Meetings: list and details", () => {
  it("shows the meetings and opens the indexed content; a member sees no Delete control", async () => {
    serve();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Sprint Planning"));
    await screen.findByText(/Priya: hello/);
    expect(screen.getByText("Priya Rao, Sam Lee")).toBeTruthy();
    expect(screen.getByText("In graph")).toBeTruthy();
    expect(screen.queryByTitle("Delete")).toBeNull();
    expect(screen.queryByText("Delete")).toBeNull();
    expect(screen.getByText("Open meeting link ↗").getAttribute("href")).toBe("https://zoom.example/j/1");
  });

  it("an administrator can delete (after confirming) and the list reloads", async () => {
    auth.isAdmin = true;
    let deleted = false;
    serve({
      "/api/meetings": (options) => (options?.method === "DELETE" ? {} : { success: true, meetings: deleted ? [] : [MEETING] }),
      [`/api/meetings/${M1}`]: (options) => { if (options?.method === "DELETE") { deleted = true; return { success: true }; } return { success: true, meeting: { ...MEETING, text: "x" } }; },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<Meetings />);
    fireEvent.click(await screen.findByTitle("Delete"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Meeting deleted"));
    expect(api).toHaveBeenCalledWith(`/api/meetings/${M1}`, { method: "DELETE" });
    await screen.findByText("No meetings yet");
  });

  it("shows an empty state and a load error with Retry", async () => {
    api.mockResolvedValueOnce({ success: true, meetings: [] });
    render(<Meetings />);
    await screen.findByText("No meetings yet");
    cleanup();
    api.mockRejectedValueOnce(new Error("Something went wrong on our side. Please try again."));
    render(<Meetings />);
    await screen.findByText(/Something went wrong on our side/);
    expect(screen.getByText("Retry")).toBeTruthy();
  });
});

describe("Meetings: adding", () => {
  async function openForm() {
    serve();
    render(<Meetings />);
    fireEvent.click(await screen.findByText("Add meeting"));
    await screen.findByText("Transcript or notes *");
  }
  const fill = (label, value) => fireEvent.change(screen.getByPlaceholderText(label), { target: { value } });

  it("pasted text is sent as JSON with the details; success says it was indexed", async () => {
    await openForm();
    serve({ "/api/meetings": (o) => (o?.method === "POST" ? { success: true, meeting: { ...MEETING, title: "Retro" }, indexing: { status: "indexed", chunks: 2 } } : { success: true, meetings: [] }) });
    fill("Sprint planning", "Retro");
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
    fill("Priya Rao, Sam Lee", "Priya Rao, Sam Lee");
    fill("Paste the transcript or your notes here…", "Priya: we decided to adopt Redis.");
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('"Retro" added and indexed'));
    const post = api.mock.calls.find(([, o]) => o?.method === "POST");
    expect(post[0]).toBe("/api/meetings");
    expect(JSON.parse(post[1].body)).toMatchObject({ title: "Retro", date: "2026-11-20", attendees: "Priya Rao, Sam Lee", kind: "transcript", transcript: "Priya: we decided to adopt Redis." });
  });

  it("a chosen file is sent as multipart (details + file), without the pasted-text field", async () => {
    await openForm();
    serve({ "/api/meetings": (o) => (o?.method === "POST" ? { success: true, meeting: MEETING, indexing: { status: "indexed", chunks: 1 } } : { success: true, meetings: [] }) });
    fill("Sprint planning", "Review");
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
    const file = new File(["WEBVTT"], "review.vtt", { type: "text/vtt" });
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
    await screen.findByText("review.vtt");
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const body = api.mock.calls.find(([, o]) => o?.method === "POST")[1].body;
    expect(body instanceof FormData).toBe(true);
    expect(body.get("title")).toBe("Review");
    expect(body.get("date")).toBe("2026-11-20");
    expect(body.get("file").name).toBe("review.vtt");
    expect(body.has("transcript")).toBe(false);
  });

  it("missing fields and bad files are rejected in the browser before any request", async () => {
    await openForm();
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    expect(toast.error).toHaveBeenLastCalledWith("Give the meeting a title");
    fill("Sprint planning", "T");
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    expect(toast.error).toHaveBeenLastCalledWith("Choose the meeting date");
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    expect(toast.error).toHaveBeenLastCalledWith("Paste the transcript or notes, or choose a file");
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(["x"], "virus.exe")] } });
    expect(toast.error).toHaveBeenLastCalledWith("Only MP3, WAV, M4A, MP4, WEBM, TXT, MD, VTT, SRT, DOCX and PDF files are allowed");
    expect(api.mock.calls.some(([, o]) => o?.method === "POST")).toBe(false);
  });

  it("saved-but-not-indexed is reported as a warning, not as success", async () => {
    await openForm();
    serve({ "/api/meetings": (o) => (o?.method === "POST" ? { success: true, meeting: MEETING, indexing: { status: "failed", message: "The embedding service is currently unavailable." } } : { success: true, meetings: [] }) });
    fill("Sprint planning", "T");
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
    fill("Paste the transcript or your notes here…", "text");
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error.mock.calls[0][0]).toMatch(/NOT searchable yet.*embedding service is currently unavailable.*Ask an administrator/);
  });

  it("a server validation error is shown and the form stays open with the user's input", async () => {
    await openForm();
    serve({ "/api/meetings": (o) => { if (o?.method === "POST") throw new Error("Meeting date is not a valid date (use YYYY-MM-DD)"); return { success: true, meetings: [] }; } });
    fill("Sprint planning", "Keep me");
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: "2026-11-20" } });
    fill("Paste the transcript or your notes here…", "text");
    fireEvent.click(screen.getAllByText("Add meeting").at(-1));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Meeting date is not a valid date (use YYYY-MM-DD)"));
    expect(screen.getByPlaceholderText("Sprint planning").value).toBe("Keep me");
  });
});
