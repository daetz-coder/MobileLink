import { expect, it } from "vite-plus/test";
import {
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
} from "./navigation-tab-order";

it("migrates previously hidden chats and retired sections to chats and settings", () => {
  const saved = ["workflows", "usage", "issues", "pullRequests"];
  expect(resolveNavigationTabOrder(saved)).toEqual(["threads", "recent"]);
  expect(resolveSelectedNavigationTab(saved, "usage")).toBe("threads");
  expect(selectedNavigationTab(saved, "threads", true)).toBe("settings");
});
