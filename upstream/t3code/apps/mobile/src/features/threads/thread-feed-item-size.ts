import { THREAD_WORK_ROW_MIN_HEIGHT } from "../../lib/layout";
import type { ThreadFeedEntry } from "../../lib/threadActivity";

// Content-driven rows must be measured by LegendList: returning a fixed size
// makes the list skip native measurement entirely.
const TURN_FOLD_HEIGHT = 42;
const WORK_GROUP_TOGGLE_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;

export function resolveThreadFeedFixedItemSize(
  entryType: ThreadFeedEntry["type"],
): number | undefined {
  switch (entryType) {
    case "run-fold":
      return TURN_FOLD_HEIGHT;
    case "work-toggle":
      return WORK_GROUP_TOGGLE_HEIGHT;
    case "activity-group":
    case "message":
      return undefined;
  }
}

// Estimate only the latest window. Markdown, images and font scaling still get native measurement.
export function estimateOpeningRows(
  rows: readonly { type: string; message?: { text: string } }[],
  width: number,
) {
  const chars = Math.max(16, Math.round((width - 48) / 10));
  let sum = 0,
    count = 0;
  for (let i = rows.length - 1; i >= Math.max(0, rows.length - 12) && count < 5; i--) {
    const row = rows[i]!;
    if (row.type !== "message" || !row.message) continue;
    const text = row.message.text;
    let lines = 1;
    for (let j = 0; j < Math.min(2048, text.length) && lines < 20; j++)
      if (text.charCodeAt(j) === 10) lines++;
    sum += Math.min(520, 76 + 22 * Math.max(lines, Math.ceil(text.length / chars)));
    count++;
  }
  return count ? Math.max(120, Math.round(sum / count)) : 180;
}

// A large final answer alone may fill the screen. Avoid mounting several more
// Markdown documents just to measure the initial scroll to the bottom.
export function openingWindow<T extends { type: string; message?: { text: string } }>(
  rows: readonly T[],
  width: number,
  height: number,
): readonly T[] {
  if (rows.length < 4 || width <= 0 || height <= 0) return rows;
  let remaining = height + 100;
  const chars = Math.max(20, Math.round(width / 8));
  for (let i = rows.length - 1; i >= Math.max(rows.length - 12, 1); i--) {
    const row = rows[i]!;
    if (row.type !== "message" || !row.message) continue;
    const text = row.message.text;
    const lines = Math.ceil(text.length / chars);
    remaining -= Math.min(height + 100, lines * 19 + 56);
    if (remaining <= 0) return rows.slice(i);
  }
  return rows;
}
