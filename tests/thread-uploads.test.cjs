const assert = require("node:assert/strict");
const { mkdtemp, rm, utimes } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Hono } = require("hono");

test("only a signed upload with the declared bytes can be sent and survive queue cleanup", async (t) => {
  const { installThreadUploads } = await import("../bridge/thread-uploads.mjs");
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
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

test("abandoned uploads expire while sent attachments are retained", async (t) => {
  const { installThreadUploads } = await import("../bridge/thread-uploads.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-upload-sweep-"));
  t.after(() => rm(state, { force: true, recursive: true }));
  const app = new Hono();
  const uploads = installThreadUploads(app, state, "test");
  const body = Buffer.from("sample-image");
  const input = { type: "image", name: "capture.png", mimeType: "image/png", sizeBytes: body.length };
  const post = (url) => app.request(url, {
    method: "POST", body, headers: { "content-type": "image/png" },
  });
  const sent = uploads.create(input);
  const abandoned = uploads.create(input);
  assert.equal((await post(sent.relativeUrl)).status, 204);
  assert.equal((await post(abandoned.relativeUrl)).status, 204);
  await uploads.inputs([{ ...input, id: sent.attachmentId }]);

  const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  await utimes(join(state, "attachments", abandoned.attachmentId), old, old);
  await uploads.sweep();
  assert.equal(await uploads.resolve(abandoned.attachmentId), null);
  assert.ok(await uploads.resolve(sent.attachmentId));

  // Sent attachments older than 7 days are also swept to avoid unbounded disk growth.
  const expiredSent = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  await utimes(join(state, "attachments", sent.attachmentId, ".sent"), expiredSent, expiredSent);
  await uploads.sweep();
  assert.equal(await uploads.resolve(sent.attachmentId), null);

  // Content-Type with charset parameter is accepted.
  const textBody = Buffer.from("hello text");
  const textInput = { type: "file", name: "note.txt", mimeType: "text/plain", sizeBytes: textBody.length };
  const textUpload = uploads.create(textInput);
  const textRes = await app.request(textUpload.relativeUrl, {
    method: "POST", body: textBody, headers: { "content-type": "text/plain; charset=utf-8" },
  });
  assert.equal(textRes.status, 204);
  uploads.close();
});

function makePng(width, height) {
  const zlib = require("node:zlib");
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + 1 + x * 3;
      raw[offset] = x & 0xff;
      raw[offset + 1] = y & 0xff;
      raw[offset + 2] = (x + y) & 0xff;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("oversized images are downscaled before Codex reads them", { skip: process.platform !== "darwin" }, async (t) => {
  const { readFile } = require("node:fs/promises");
  const { installThreadUploads } = await import("../bridge/thread-uploads.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-image-"));
  t.after(() => rm(state, { force: true, recursive: true }));
  const app = new Hono();
  const uploads = installThreadUploads(app, state, "test");
  const body = makePng(1800, 900);
  const input = { type: "image", name: "screenshot.png", mimeType: "image/png", sizeBytes: body.length };
  const created = uploads.create(input);
  const response = await app.request(created.relativeUrl, {
    method: "POST", body, headers: { "content-type": "image/png" },
  });
  assert.equal(response.status, 204);

  const prepared = await uploads.inputs([{ ...input, id: created.attachmentId }]);
  const original = await uploads.resolve(created.attachmentId);
  const path = prepared.images[0].path;
  assert.notEqual(path, original.target);
  const downscaled = await readFile(path);
  assert.equal(downscaled.readUInt32BE(16), 1536);
  assert.equal(downscaled.readUInt32BE(20), 768);
  const cached = await uploads.inputs([{ ...input, id: created.attachmentId }]);
  assert.equal(cached.images[0].path, path);
  uploads.close();
});
