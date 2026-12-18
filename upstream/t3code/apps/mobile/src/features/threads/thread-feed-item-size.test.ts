import { it, expect } from "vite-plus/test";
import { estimateOpeningRows, openingWindow } from "./thread-feed-item-size";
it("estimates the last visible messages with bounded work and keeps variable height", () => {
  const message = (text: string) => ({ type: "message", message: { text } });
  expect(estimateOpeningRows([], 360)).toBe(180);
  expect(estimateOpeningRows([message("hello")], 360)).toBe(120);
  expect(estimateOpeningRows([message("行\n".repeat(50000))], 360)).toBe(520);
  expect(estimateOpeningRows([message("x".repeat(320))], 320)).toBeGreaterThan(
    estimateOpeningRows([message("x".repeat(320))], 700),
  );
  expect(
    estimateOpeningRows(
      [message("x".repeat(2000)), ...Array.from({ length: 12 }, () => ({ type: "work" }))],
      400,
    ),
  ).toBe(180);
});

it("only limits the opening layout when the tail can fill the viewport", () => {
  const row = (text: string) => ({ type: "message", message: { text } });
  const rows = [row("start"), row("a"), row("b"), row("end")];
  expect(openingWindow(rows, 400, 800)).toBe(rows);
  const long = [...rows, row("x".repeat(3000)), { type: "work-toggle" }];
  expect(openingWindow(long, 400, 800)).toEqual(long.slice(-2));
  expect(openingWindow(long, 0, 800)).toBe(long);
});
