const assert = require("node:assert/strict");
const { test } = require("node:test");

function fakeStdin(writes) {
  return { destroyed: false, writableEnded: false, write: (line) => writes.push(JSON.parse(line)) };
}

test("a malformed question is denied instead of aborting the turn", async () => {
  const { claudePermissionRequests } = await import("../bridge/claude-permissions.mjs");
  const writes = [];
  const permissions = claudePermissionRequests("thread", "turn", fakeStdin(writes));
  const frame = {
    type: "control_request",
    request_id: "request-1",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      tool_use_id: "tool-1",
      input: { questions: [null, { question: 5 }] },
    },
  };
  assert.equal(permissions.observe(frame), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].response.request_id, "request-1");
  assert.equal(writes[0].response.response.behavior, "deny");
});

test("a question with malformed options still reaches the phone", async () => {
  const { claudePermissionRequests } = await import("../bridge/claude-permissions.mjs");
  const writes = [];
  const permissions = claudePermissionRequests("thread", "turn", fakeStdin(writes));
  const frame = {
    type: "control_request",
    request_id: "request-2",
    request: {
      subtype: "can_use_tool",
      tool_name: "AskUserQuestion",
      tool_use_id: "tool-2",
      input: { questions: [{ question: "Pick one", header: "Choice", options: [null, { label: "A" }] }] },
    },
  };
  assert.equal(permissions.observe(frame), true);
  assert.equal(writes.length, 0);
});
