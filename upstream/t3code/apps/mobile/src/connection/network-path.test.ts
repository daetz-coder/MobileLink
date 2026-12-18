import { expect, it } from "vite-plus/test";
import { trackNetworkPath } from "./network-path";
it("detects a Wi-Fi handoff without an offline callback or repeated capability wakeups", () => {
  const changed = trackNetworkPath();
  expect(changed("WIFI", "one")).toBe(false);
  expect(changed("WIFI", null)).toBe(false);
  expect(changed("WIFI", "two")).toBe(true);
  expect(changed("WIFI", "two")).toBe(false);
  expect(changed(undefined, null)).toBe(false);
  expect(changed("CELLULAR", null)).toBe(true);
});
