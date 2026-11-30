import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const api = vi.fn();
vi.mock("@/api", () => ({ api: (...args) => api(...args) }));
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock("sonner", () => ({ toast: { success: (...a) => toast.success(...a), error: (...a) => toast.error(...a) } }));

import ActionItems from "./ActionItems";

const M1 = "11111111-1111-4111-8111-111111111111";
const item = (o) => ({ id: "a1", description: "Update the runbook", assignee: "Priya Rao", deadlineText: "by 5 December", dueDate: "2099-12-05T00:00:00.000Z", project: "Apollo", priority: "HIGH", status: "OPEN", evidence: "Priya will update the runbook", startSec: 130, meeting: { id: M1, title: "Sprint planning", date: "2026-11-27T00:00:00.000Z" }, ...o });
let list;
function serve(extra = {}) {
  api.mockImplementation(async (path, options) => {
    if (extra[path]) return extra[path](options);
    if (path.startsWith("/api/action-items?")) return { success: true, total: list.length, actionItems: list };
    throw new Error(`unexpected ${path}`);
  });
}
const renderPage = () => render(<MemoryRouter><ActionItems /></MemoryRouter>);
beforeEach(() => { cleanup(); api.mockReset(); toast.success.mockReset(); toast.error.mockReset(); list = [item({}), item({ id: "a2", description: "Book a room", assignee: null, deadlineText: null, dueDate: null, project: null, priority: null, evidence: null, startSec: null })]; });

describe("Action items page", () => {
  it("lists tasks with only the facts the meeting stated, and links each task back to its meeting", async () => {
    serve(); renderPage();
    await screen.findByText("Update the runbook");
    expect(screen.getByText("Assigned to Priya Rao")).toBeTruthy();
    expect(screen.getByText("No assignee stated")).toBeTruthy(); // never invented
    expect(screen.getByText(/Due: by 5 December/)).toBeTruthy();
    expect(screen.getByText("HIGH")).toBeTruthy();
    expect(screen.getByText(/Priya will update the runbook/)).toBeTruthy();
    expect(screen.getByText("02:10")).toBeTruthy();
    const links = screen.getAllByRole("link", { name: /Sprint planning · Nov 27, 2026/ });
    expect(links).toHaveLength(2); // one per task, both from that meeting
    expect(links.every((l) => l.getAttribute("href") === `/app/meetings?open=${M1}`)).toBe(true);
    expect(screen.getByText("2 tasks")).toBeTruthy();
    expect(api.mock.calls[0][0]).toBe("/api/action-items?limit=200");
  });

  it("marking a task completed saves it, strikes it through, and a failed save is rolled back with a message", async () => {
    let fail = false;
    serve({ "/api/action-items/a1": () => { if (fail) throw new Error("Could not save"); return { success: true }; } });
    renderPage();
    const box = await screen.findByLabelText('Mark "Update the runbook" as completed');
    fireEvent.click(box);
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/action-items/a1", { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) }));
    await waitFor(() => expect(screen.getByLabelText('Mark "Update the runbook" as completed').checked).toBe(true));
    expect(screen.getByText("Update the runbook").className).toMatch(/line-through/);
    fail = true;
    fireEvent.click(screen.getByLabelText('Mark "Update the runbook" as completed'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not save"));
    await waitFor(() => expect(screen.getByLabelText('Mark "Update the runbook" as completed').checked).toBe(true));
  });

  it("the status menu offers Open / In progress / Completed / Cancelled", async () => {
    serve({ "/api/action-items/a2": () => ({ success: true }) }); renderPage();
    await screen.findByText("Book a room");
    const select = screen.getByLabelText("Status of Book a room");
    expect([...select.options].map((o) => o.value)).toEqual(["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"]);
    fireEvent.change(select, { target: { value: "IN_PROGRESS" } });
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/action-items/a2", { method: "PATCH", body: JSON.stringify({ status: "IN_PROGRESS" }) }));
  });

  it("status filter, search and assignee are sent to the server", async () => {
    serve({ "/api/action-items?limit=200&status=OPEN": () => ({ success: true, total: 1, actionItems: [list[0]] }), "/api/action-items?limit=200&q=runbook": () => ({ success: true, total: 1, actionItems: [list[0]] }), "/api/action-items?limit=200&assignee=priya": () => ({ success: true, total: 1, actionItems: [list[0]] }) });
    renderPage();
    await screen.findByText("Book a room");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(screen.queryByText("Book a room")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await screen.findByText("Book a room");
    fireEvent.change(screen.getByLabelText("Search action items"), { target: { value: "runbook" } });
    await waitFor(() => expect(screen.queryByText("Book a room")).toBeNull());
  });

  it("when a task no longer matches the active filter after a change it leaves the list", async () => {
    serve({ "/api/action-items?limit=200&status=OPEN": () => ({ success: true, total: 2, actionItems: list }), "/api/action-items/a1": () => ({ success: true }) });
    renderPage();
    await screen.findByText("Update the runbook");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/action-items?limit=200&status=OPEN"));
    fireEvent.click(await screen.findByLabelText('Mark "Update the runbook" as completed'));
    await waitFor(() => expect(screen.queryByText("Update the runbook")).toBeNull());
    expect(screen.getByText("Book a room")).toBeTruthy();
  });

  it("empty and error states", async () => {
    list = []; serve(); renderPage();
    expect(await screen.findByText("No action items")).toBeTruthy();
    cleanup();
    api.mockImplementation(async () => { throw new Error("Cannot reach the server. Please try again."); });
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Cannot reach the server/);
  });

  it("an overdue open task is marked as such", async () => {
    list = [item({ dueDate: "2020-01-01T00:00:00.000Z", deadlineText: "1 January" })];
    serve(); renderPage();
    expect(await screen.findByText(/overdue/)).toBeTruthy();
  });
});
