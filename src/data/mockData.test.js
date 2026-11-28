// Guards against fake datasets creeping back into production code (see MOCK_INVENTORY.md).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as data from "./mockData.js";

const SRC = path.resolve(__dirname, "..");
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
const files = walk(SRC).filter((f) => /\.(js|jsx)$/.test(f) && !/\.test\.(js|jsx)$/.test(f) && !f.endsWith("mockData.js"));

describe("src/data/mockData.js holds UI copy only", () => {
  it("exports exactly the two UI prompt lists", () => {
    expect(Object.keys(data).sort()).toEqual(["promptCards", "promptSuggestions"]);
  });

  it("the prompt lists are plain strings / {title, icon} (no document-, graph- or answer-shaped fake data)", () => {
    expect(data.promptSuggestions.every((s) => typeof s === "string")).toBe(true);
    expect(data.promptCards.every((c) => Object.keys(c).sort().join() === "icon,title")).toBe(true);
  });

  it("production files import nothing from it except those two names", () => {
    const importRe = /import\s*\{([^}]*)\}\s*from\s*["'][^"']*mockData(?:\.js)?["']/g;
    const bad = [];
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      if (/import\s+\*\s+as\s+\w+\s+from\s*["'][^"']*mockData/.test(src) || /import\(\s*["'][^"']*mockData/.test(src)) bad.push(`${f}: namespace/dynamic import`);
      for (const m of src.matchAll(importRe)) {
        for (const name of m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          if (!["promptSuggestions", "promptCards"].includes(name)) bad.push(`${path.relative(SRC, f)}: ${name}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
