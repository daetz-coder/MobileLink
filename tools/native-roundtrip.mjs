import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { desktopClient } from "../bridge/t3-desktop.mjs";
import { resolveStateDir } from "../bridge/state-dir.mjs";
const origin = process.env.CHECK_HOST || "http://127.0.0.1:39773";
const key = (await readFile(join(resolveStateDir().dir, "pairing-key"), "utf8")).trim();
const { token } = await (
  await fetch(origin + "/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: "native", key }),
  })
).json();
const headers = { Authorization: "Bearer " + token };
const { ticket } = await (
  await fetch(origin + "/api/auth/websocket-ticket/rpc", { method: "POST", headers })
).json();
const ws = new WebSocket(origin.replace(/^http/, "ws") + "/ws?wsTicket=" + ticket);
const completed = new Set();
const pc = desktopClient((event) => {
  if (event.method === "turn/completed") completed.add(event.params.turn.id);
});
let threadId;
const calls = new Map();
ws.on("message", (raw) => {
  const msg = JSON.parse(raw);
  const call = calls.get(msg.requestId);
  if (call) {
    calls.delete(msg.requestId);
    if (msg.exit?._tag === "Success") call.resolve(msg.exit.value);
    else call.reject(Error(JSON.stringify(msg.exit)));
  }
});
function command(c) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject });
    ws.send(
      JSON.stringify({
        _tag: "Request",
        tag: "orchestration.dispatchCommand",
        id,
        payload: { ...c, threadId, commandId: id },
      }),
    );
  });
}
const detail = async () => {
  const r = await fetch(origin + "/api/orchestration/threads/" + threadId + "/bounded", {
    headers,
  });
  return (await r.json()).projection;
};
const queue = async () => (await pc.call("thread/queue/list", { threadId })).data;
const send = (text, mode) =>
  command({
    type: "message.dispatch",
    text,
    dispatchMode: { type: mode },
    messageId: randomUUID(),
    attachments: [],
  });
async function waitFor(fn) {
  for (let i = 0; i < 120; i++) {
    const r = await fn();
    if (r) return r;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw Error("Timed out waiting for test thread");
}
try {
  if (ws.readyState !== 1)
    await new Promise((r, j) => {
      ws.once("open", r);
      ws.once("error", j);
    });
  threadId = (
    await pc.call("thread/start", {
      cwd: await mkdtemp(join(tmpdir(), "mc-t3-test-")),
      sandbox: "read-only",
      approvalPolicy: "never",
    })
  ).thread.id;
  const first = await pc.call("turn/start", {
    threadId,
    input: [{ type: "text", text: "Reply with only ORCHID. No tools." }],
  });
  await waitFor(() => completed.has(first.turn.id));
  const original = await detail();
  assert(original.messages.some((m) => m.role === "assistant" && m.text.includes("ORCHID")));
  await send("更正先前消息：Reply with only TULIP. No tools.", "start_immediately");
  await waitFor(async () => {
    const p = await detail();
    return (
      p.messages.some((m) => m.role === "assistant" && m.text.includes("TULIP")) &&
      p.runs.at(-1)?.status === "completed"
    );
  });
  const updated = await detail();
  assert(
    original.messages.every((m) =>
      updated.messages.some((n) => n.id === m.id && n.text === m.text),
    ),
  );
  console.log("Original exchange and appended correction present on the same desktop thread.");
  await send("Draft queue test", "queue_after_active");
  const q = (await queue()).find((q) => q.input[0].text === "Draft queue test");
  assert(q);
  const run = (await detail()).runs.find((r) => r.status === "queued");
  assert(run);
  await command({ type: "queued-run.edit", runId: run.id, text: "Revised queue test" });
  assert(
    (await queue()).some((item) => item.id === q.id && item.input[0].text === "Revised queue test"),
  );
  await assert.rejects(command({ type: "queued-run.edit", runId: run.id, text: "stale edit" }));
  const revised = (await detail()).runs.find((r) => r.status === "queued");
  await command({ type: "queued-run.cancel", runId: revised.id });
  assert.equal((await queue()).length, 0);
  console.log("Same Mac queue item edited, stale edit rejected, test item removed.");
} finally {
  if (threadId) await pc.call("thread/archive", { threadId }).catch(() => {});
  pc.close();
  ws.close();
}
