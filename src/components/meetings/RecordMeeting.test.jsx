// The browser recorder: consent first, then the browser's permission prompt, then MediaRecorder. All browser APIs are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import RecordMeeting from "./RecordMeeting";

let recorders;
class FakeRecorder {
  static isTypeSupported(m) { return m === "audio/webm;codecs=opus" || m === "audio/webm"; }
  constructor(stream, opts) { this.stream = stream; this.opts = opts; this.state = "inactive"; recorders.push(this); }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["audio-bytes"], { type: "audio/webm" }) }); this.onstop?.(); }
}
const track = { stop: vi.fn() };
const getUserMedia = vi.fn();

beforeEach(() => {
  cleanup(); recorders = []; track.stop.mockReset(); getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({ getTracks: () => [track] });
  globalThis.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  URL.createObjectURL = vi.fn(() => "blob:fake"); URL.revokeObjectURL = vi.fn();
});
afterEach(() => { delete globalThis.MediaRecorder; vi.useRealTimers(); });

const startBtn = () => screen.getByRole("button", { name: /start recording/i });

describe("RecordMeeting", () => {
  it("shows the consent notice and does not record (or even ask for the microphone) until consent is confirmed", () => {
    render(<RecordMeeting onDone={() => {}} onCancel={() => {}} />);
    expect(screen.getByText(/every participant has been told and has agreed/i)).toBeTruthy();
    expect(startBtn().disabled).toBe(true);
    fireEvent.click(startBtn());
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(startBtn().disabled).toBe(false);
  });

  it("records, stops, previews and hands the result back as a .webm File; the microphone is released", async () => {
    const onDone = vi.fn();
    render(<RecordMeeting onDone={onDone} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(startBtn());
    await screen.findByRole("button", { name: /stop/i });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(recorders[0].opts.mimeType).toBe("audio/webm;codecs=opus");
    fireEvent.click(screen.getByRole("button", { name: /stop/i }));
    fireEvent.click(await screen.findByRole("button", { name: /use this recording/i }));
    const file = onDone.mock.calls[0][0];
    expect(file).toBeInstanceOf(File);
    expect(file.name).toMatch(/^meeting-recording-.*\.webm$/);
    expect(file.size).toBeGreaterThan(0);
    expect(track.stop).toHaveBeenCalled();
  });

  it("a denied microphone permission is explained, and recording never starts", async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    render(<RecordMeeting onDone={() => {}} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(startBtn());
    expect((await screen.findByRole("alert")).textContent).toMatch(/Microphone access was blocked/);
    expect(recorders).toHaveLength(0);
    expect(startBtn()).toBeTruthy(); // can try again
  });

  it("a browser without recording support says so and offers the upload instead", () => {
    delete globalThis.MediaRecorder;
    render(<RecordMeeting onDone={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole("alert").textContent).toMatch(/cannot record audio/);
    expect(startBtn().disabled).toBe(true);
  });

  it("Cancel while recording stops the microphone and discards the audio", async () => {
    const onDone = vi.fn(); const onCancel = vi.fn();
    render(<RecordMeeting onDone={onDone} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(startBtn());
    await screen.findByRole("button", { name: /stop/i });
    fireEvent.click(screen.getByTitle("Close"));
    expect(onCancel).toHaveBeenCalled(); expect(onDone).not.toHaveBeenCalled(); expect(track.stop).toHaveBeenCalled();
  });

  it("stops by itself at the maximum length", async () => {
    vi.useFakeTimers();
    render(<RecordMeeting maxMinutes={1} onDone={() => {}} onCancel={() => {}} />);
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => { fireEvent.click(startBtn()); });
    expect(recorders[0].state).toBe("recording");
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(recorders[0].state).toBe("inactive");
  });
});
