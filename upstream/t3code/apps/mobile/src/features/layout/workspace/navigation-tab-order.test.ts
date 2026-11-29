import { expect, it } from "vite-plus/test";
import {
  enabledNavigationTabs,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
} from "./navigation-tab-order";

it("migrates previously hidden chats and retired sections to chats and settings", () => {
  const saved = ["usage", "issues", "pullRequests"];
  expect(enabledNavigationTabs(saved, ["threads"])).toEqual(["threads", "dsh", "recent"]);
  expect(resolveSelectedNavigationTab(saved, ["threads"], "usage")).toBe("threads");
  expect(selectedNavigationTab(saved, "threads", true)).toBe("settings");
});
