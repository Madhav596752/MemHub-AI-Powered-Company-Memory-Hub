import { describe, it, expect, afterEach } from "vitest";
import { fileProblem, formatDuration, formatTimestamp, isMedia, micErrorMessage, pickRecorderFormat, savedParts, DEFAULT_CONFIG } from "./meetingUtils";

const file = (name, size = 10) => ({ name, size });

describe("fileProblem (browser-side validation, mirrors the server)", () => {
  it("accepts every supported recording and transcript format", () => {
    for (const n of ["a.mp3", "a.WAV", "a.m4a", "a.mp4", "a.webm", "a.txt", "a.md", "a.vtt", "a.srt", "a.pdf", "a.docx"]) expect(fileProblem(file(n))).toBeNull();
  });
  it("rejects unsupported types, double extensions and empty files", () => {
    expect(fileProblem(file("virus.exe"))).toMatch(/Only MP3, WAV, M4A, MP4, WEBM, TXT/);
    expect(fileProblem(file("a.mp3.exe"))).toMatch(/Only MP3/);
    expect(fileProblem(file("a.wav", 0))).toBe("That file is empty");
    expect(fileProblem(null)).toBe("Choose a file");
  });
  it("applies the recording size limit from the server config, and 5 MB for text", () => {
    const cfg = { ...DEFAULT_CONFIG, maxMediaMb: 2 };
    expect(fileProblem(file("a.mp3", 2 * 1024 * 1024), cfg)).toBeNull();
    expect(fileProblem(file("a.mp3", 2 * 1024 * 1024 + 1), cfg)).toMatch(/maximum 2 MB/);
    expect(fileProblem(file("a.txt", 5 * 1024 * 1024 + 1), cfg)).toBe("File is too large (maximum 5 MB)");
    expect(fileProblem(file("a.txt", 6 * 1024 * 1024))).toMatch(/5 MB/);
    expect(fileProblem(file("a.wav", 100 * 1024 * 1024))).toBeNull();
  });
  it("isMedia is by the last extension", () => {
    expect(isMedia("x.MP4")).toBe(true);
    expect(isMedia("x.mp4.txt")).toBe(false);
    expect(isMedia(undefined)).toBe(false);
  });
});

describe("formatting", () => {
  it("timestamps and durations", () => {
    expect(formatTimestamp(75)).toBe("01:15");
    expect(formatTimestamp(3725)).toBe("1:02:05");
    expect(formatTimestamp(-3)).toBe("00:00");
    expect(formatDuration(3900)).toBe("1 h 05 min");
    expect(formatDuration(600)).toBe("10 min");
    expect(formatDuration(42)).toBe("42 s");
    expect(formatDuration(0)).toBe("—");
  });
  it("savedParts says what a failed job still has", () => {
    expect(savedParts({ stages: { transcription: "ok", analysis: "failed", indexing: "ok" } })).toEqual(["transcript", "search index"]);
    expect(savedParts(null)).toEqual([]);
  });
});

describe("recording support", () => {
  const original = globalThis.MediaRecorder;
  afterEach(() => { globalThis.MediaRecorder = original; });
  it("picks webm when supported, falls back to mp4/m4a (Safari), and null when MediaRecorder is missing", () => {
    globalThis.MediaRecorder = { isTypeSupported: (m) => m === "audio/webm;codecs=opus" };
    expect(pickRecorderFormat()).toEqual({ mime: "audio/webm;codecs=opus", ext: ".webm" });
    globalThis.MediaRecorder = { isTypeSupported: (m) => m === "audio/mp4" };
    expect(pickRecorderFormat()).toEqual({ mime: "audio/mp4", ext: ".m4a" });
    globalThis.MediaRecorder = { isTypeSupported: () => false };
    expect(pickRecorderFormat()).toBeNull();
    delete globalThis.MediaRecorder;
    expect(pickRecorderFormat()).toBeNull();
  });
  it("microphone errors become helpful messages", () => {
    expect(micErrorMessage({ name: "NotAllowedError" })).toMatch(/blocked/);
    expect(micErrorMessage({ name: "NotFoundError" })).toMatch(/No microphone/);
    expect(micErrorMessage({ name: "NotReadableError" })).toMatch(/in use/);
    expect(micErrorMessage(new Error("x"))).toMatch(/Could not start/);
  });
});
