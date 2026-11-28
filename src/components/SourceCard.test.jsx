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
