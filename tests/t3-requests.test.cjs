const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("mobile requests validate answers and clear once resolved", async () => {
  const { mobileRequests } = await import("../bridge/t3-requests.mjs");
  const requests = mobileRequests();
  const threadId = randomUUID();
  const event = {
    id: "request-1",
    method: "item/tool/requestUserInput",
    params: { threadId, questions: [{ id: "question-1", question: "Proceed?" }] },
  };
  requests.observe(event);
  assert.equal(requests.summaries().length, 1);
  assert.equal(requests.has(threadId, "request-1"), true);
  assert.equal(requests.has(randomUUID(), "request-1"), false);

  const sent = [];
  const client = { respond: (id, response) => sent.push([id, response]) };
  assert.throws(() => requests.respond(client, {
    threadId, requestId: "request-1", answers: {},
  }), /unanswered/);
  requests.respond(client, {
    threadId, requestId: "request-1", answers: { "question-1": ["yes"] },
  });
  assert.deepEqual(sent, [[
    "request-1",
    { answers: { "question-1": { answers: ["yes"] } } },
  ]]);
  assert.equal(requests.summaries().length, 0);

  requests.observe(event);
  requests.observe({ method: "serverRequest/resolved", params: { requestId: "request-1" } });
  assert.equal(requests.summaries().length, 0);
});
