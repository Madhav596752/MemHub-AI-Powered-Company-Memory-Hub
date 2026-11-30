import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import SourceCard from "./SourceCard";

afterEach(cleanup);

describe("SourceCard: GitHub citations", () => {
  it("shows where a GitHub citation comes from and links to the original resource safely", () => {
    render(<SourceCard index={0} source={{ type: "GH", title: "Issue #7", meta: "chunk 1", origin: "Issue · acme/widgets", url: "https://github.com/acme/widgets/issues/7", excerpt: "text" }} />);
    const link = screen.getByText(/Open on GitHub/);
    expect(link.getAttribute("href")).toBe("https://github.com/acme/widgets/issues/7");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText("Issue · acme/widgets")).toBeTruthy();
  });

  it("uploaded documents render exactly as before (no link, no origin line)", () => {
    render(<SourceCard index={1} source={{ type: "PDF", title: "handbook.pdf", meta: "chunk 2 · chars 0–10", excerpt: "hi" }} />);
    expect(screen.queryByText(/Open on GitHub/)).toBeNull();
    expect(screen.getByText("handbook.pdf")).toBeTruthy();
  });
});

describe("SourceCard: meeting citations", () => {
  it("shows the meeting origin and a meeting-specific link label (never \"Open on GitHub\")", () => {
    render(<SourceCard index={0} source={{ type: "MTG", title: "Sprint Planning — Meeting 2026-11-27", meta: "chunk 2", origin: "Meeting transcript · Nov 27, 2026", url: "https://zoom.example/j/1", urlLabel: "Open meeting link ↗", excerpt: "We decided to adopt Redis." }} />);
    expect(screen.getByText("MTG")).toBeTruthy();
    expect(screen.getByText("Meeting transcript · Nov 27, 2026")).toBeTruthy();
    expect(screen.queryByText(/Open on GitHub/)).toBeNull();
    const link = screen.getByText("Open meeting link ↗");
    expect(link.getAttribute("href")).toBe("https://zoom.example/j/1");
    expect(link.getAttribute("rel")).toContain("noopener");
  });
});
