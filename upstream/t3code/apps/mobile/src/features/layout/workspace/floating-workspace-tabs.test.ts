import { expect, it } from "vite-plus/test";

import { floatingTabsMetrics } from "./floating-workspace-tabs";
import { resolveAndroidNavigationStyle } from "../../../lib/androidNavigationStyle";

it.each([
  [undefined, "Samsung", false, "one-ui"],
  [undefined, "samsung", false, "one-ui"],
  [undefined, "Google", false, "material"],
  [undefined, null, false, "material"],
  [undefined, "Google", true, "one-ui"],
  ["material", "Samsung", false, "material"],
  ["one-ui", "Google", false, "one-ui"],
  ["material", "Google", true, "material"],
] as const)(
  "resolves navigation preference %s on %s with preview %s",
  (preference, manufacturer, preview, expected) => {
    expect(resolveAndroidNavigationStyle(preference, manufacturer, preview)).toBe(expected);
  },
);

it.each([
  [475, 1, 56, 4, 56],
  [411, 1, 56, 4, 56],
  [475, 1.25, 70, 4, 70],
  [320, 11 / 16, 48, 4, 48],
  [320, 1, 56, 4, 56],
  [320, 22 / 16, 77, 4, 72],
  [300, 22 / 16, 77, 4, 67],
  [411, 22 / 16, 77, 4, 77],
  [320, 22 / 16, 77, 2, 77],
] as const)(
  "fills a %sdp row at scale %s with a %sdp preferred tab height",
  (width, scale, fabSize, count, height) => {
    const metrics = floatingTabsMetrics(count, scale, fabSize, width, true);
    expect(metrics.pill + 2 * 16).toBeCloseTo(width);
    expect(metrics.height).toBeCloseTo(height);
    expect(metrics.pill / count).toBeGreaterThanOrEqual(metrics.height - 0.001);
  },
);
