const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Hono } = require("hono");

test("only a signed upload with the declared bytes can be sent and survive queue cleanup", async (t) => {
  const { installThreadUploads } = await import("./thread-uploads.mjs");
  const { dispatch } = await import("./t3-desktop.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-upload-"));
  t.after(() => rm(state, { force: true, recursive: true }));
  const app = new Hono();
  const uploads = installThreadUploads(app, state, "test");
  const body = Buffer.from("sample-image");
  const input = { type: "image", name: "capture.png", mimeType: "image/png", sizeBytes: body.length };
  const { relativeUrl, attachmentId } = uploads.create(input);
  assert.equal(await uploads.resolve(attachmentId), null);
  const post = (url, bytes) => app.request(url, { method: "POST", body: bytes, headers: { "content-type": "image/png" } });
  assert.equal((await post(relativeUrl + "x", body)).status, 404);
  assert.equal((await post(relativeUrl, body.subarray(1))).status, 400);
  assert.equal((await post(relativeUrl, body)).status, 204);
  const prepared = await uploads.inputs([{ ...input, id: attachmentId }]);
  assert.equal(prepared.images[0].mimeType, "image/png");
  const sent = [];
  const threadId = "12345678-1234-1234-1234-123456789abc";
  await dispatch(null, { add: (...args) => sent.push(args) }, {
    type: "message.dispatch", threadId, messageId: "test-message",
    text: "Look at the screenshot", attachments: [input], explicitQueue: true,
    dispatchMode: { type: "queue_after_active" },
  }, prepared);
  assert.deepEqual(sent, [[threadId, "test-message", [
    { type: "text", text: "Look at the screenshot" }, { type: "localImage", path: prepared.images[0].path },
  ]]]);
  await uploads.remove(attachmentId);
  assert.ok(await uploads.resolve(attachmentId));

  const pending = uploads.create(input);
  assert.equal((await post(pending.relativeUrl, body)).status, 204);
  await uploads.remove(pending.attachmentId);
  assert.equal(await uploads.resolve(pending.attachmentId), null);

  const valid = uploads.create(input);
  const missing = uploads.create(input);
  assert.equal((await post(valid.relativeUrl, body)).status, 204);
  await assert.rejects(uploads.inputs([
    { ...input, id: valid.attachmentId },
    { ...input, id: missing.attachmentId },
  ]), /no longer available/);
  await uploads.remove(valid.attachmentId);
  assert.equal(await uploads.resolve(valid.attachmentId), null);
});
