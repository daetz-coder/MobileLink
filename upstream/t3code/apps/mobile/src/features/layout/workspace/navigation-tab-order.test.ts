import { expect, it } from "vite-plus/test";
import {
  enabledNavigationTabs,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
} from "./navigation-tab-order";

it("migrates previously hidden chats and retired sections to chats and settings", () => {
  const saved = ["dsh", "usage", "issues", "pullRequests"];
  expect(enabledNavigationTabs(saved, ["threads"])).toEqual(["threads", "recent"]);
  expect(resolveSelectedNavigationTab(saved, ["threads"], "usage")).toBe("threads");
  expect(selectedNavigationTab(saved, "threads", true)).toBe("settings");
});
