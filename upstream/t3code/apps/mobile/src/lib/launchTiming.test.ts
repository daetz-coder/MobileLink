import { expect, it, vi } from "vite-plus/test";
import { afterLaunch, beginLaunch, markLaunch } from "./launchTiming";

it("releases deferred work only once and respects disposal and headless startup", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 16));
  try {
    const call = vi.fn();
    beginLaunch();
    afterLaunch(call);
    afterLaunch(() => call())();
    expect(call).not.toHaveBeenCalled();
    markLaunch("interactive");
    expect(call).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(call).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(8000);
    expect(call).toHaveBeenCalledTimes(1);
    afterLaunch(call);
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
