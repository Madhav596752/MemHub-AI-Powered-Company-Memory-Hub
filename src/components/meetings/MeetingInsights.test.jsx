import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const api = vi.fn();
vi.mock("@/api", () => ({ api: (...args) => api(...args) }));
import MeetingInsights from "./MeetingInsights";

const STATS = {
  totalMeetings: 9, meetingsThisWeek: 2, transcriptionHours: 4.25, totalActionItems: 12, pendingActionItems: 5, completedActionItems: 7, overdueActionItems: 2,
  recentMeetings: [{ id: "m1", title: "Apollo kickoff", date: "2026-11-27T00:00:00.000Z" }],
  recentDecisions: [{ text: "Adopt PostgreSQL", meeting: { id: "m1", title: "Apollo kickoff", date: null } }],
  upcomingDeadlines: [{ id: "a1", description: "Update the runbook", assignee: "Priya Rao", dueDate: "2026-12-05T00:00:00.000Z" }],
};
const renderIt = () => render(<MemoryRouter><MeetingInsights /></MemoryRouter>);
beforeEach(() => { cleanup(); api.mockReset(); });

describe("Dashboard meeting insights", () => {
  it("shows every required statistic plus recent meetings, decisions and upcoming deadlines", async () => {
    api.mockResolvedValue({ success: true, stats: STATS });
    renderIt();
    const section = await screen.findByLabelText("Meetings");
    const stat = (label) => within(section).getByText(label).closest("[data-stat]").querySelector("[data-stat-value]").textContent;
    expect([stat("Total meetings"), stat("This week"), stat("Transcribed hours"), stat("Action items"), stat("Pending tasks"), stat("Completed tasks")]).toEqual(["9", "2", "4.25", "12", "5", "7"]);
    expect(within(section).getByText("2 overdue")).toBeTruthy();
    const links = within(section).getAllByRole("link", { name: "Apollo kickoff" }); // under recent meetings and under the decision
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(links.every((l) => l.getAttribute("href") === "/app/meetings?open=m1")).toBe(true);
    expect(within(section).getByText("Adopt PostgreSQL")).toBeTruthy();
    expect(within(section).getByText(/Priya Rao · Dec 5, 2026/)).toBeTruthy();
    expect(api).toHaveBeenCalledWith("/api/meetings/dashboard");
  });

  it("with no meetings it points to the Meetings page; with no data or a failure it renders nothing and never throws", async () => {
    api.mockResolvedValue({ success: true, stats: { ...STATS, totalMeetings: 0, recentMeetings: [] } });
    renderIt();
    expect(await screen.findByText(/No meetings yet/)).toBeTruthy();
    cleanup();
    api.mockRejectedValue(new Error("boom"));
    const { container } = renderIt();
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
    cleanup();
    api.mockResolvedValue({ success: true, stats: { totalMeetings: 1 } }); // incomplete answer
    const again = renderIt();
    await new Promise((r) => setTimeout(r, 20));
    expect(again.container.textContent).toBe("");
  });
});
