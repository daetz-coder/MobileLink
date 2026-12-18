import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 16));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("releases deferred work once after a frame and respects disposal", async () => {
  const { afterLaunch, beginLaunch, markLaunch } = await import("./launchTiming");
  const call = vi.fn();
  const disposed = vi.fn();
  beginLaunch();
  afterLaunch(call);
  afterLaunch(disposed)();
  markLaunch("interactive");
  expect(call).not.toHaveBeenCalled();
  vi.advanceTimersByTime(16);
  expect(call).toHaveBeenCalledTimes(1);
  expect(disposed).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  afterLaunch(call);
  expect(call).toHaveBeenCalledTimes(2);
});

it("releases headless startup work even if an earlier task throws", async () => {
  const { afterLaunch, beginLaunch, markLaunch } = await import("./launchTiming");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failed = vi.fn(() => { throw new Error("fixture"); });
  const next = vi.fn();

  beginLaunch();
  afterLaunch(failed);
  afterLaunch(next);
  vi.advanceTimersByTime(7999);
  expect(next).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);

  markLaunch("interactive");
  vi.runAllTimers();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledTimes(1);
});
