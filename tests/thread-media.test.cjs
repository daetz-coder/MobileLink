const assert = require("node:assert/strict");
const { test } = require("node:test");

test("tool image metadata with a non-string MIME type is ignored", async () => {
  const { toolImages } = await import("../bridge/thread-media.mjs");
  assert.deepEqual(toolImages([{ type: "image", mimeType: 5 }]), []);
  assert.deepEqual(toolImages([{ type: "image", source: { type: "base64", media_type: 5, data: "AA==" } }]), []);
  assert.deepEqual(toolImages([{ type: "image", mimeType: "image/png", data: "AA==" }]), [
    { mimeType: "image/png", data: "AA==" },
  ]);
});

test("a malformed contentItems value does not break tool output projection", async () => {
  const { desktopToolOutput } = await import("../bridge/thread-media.mjs");
  assert.equal(desktopToolOutput({ type: "mcpToolCall", contentItems: { malformed: true } }), null);
  assert.deepEqual(desktopToolOutput({
    type: "mcpToolCall",
    contentItems: [{ type: "inputText", text: "ok" }],
  }), [{ type: "text", text: "ok" }]);
});

test("preview MIME types cover the media the phone classifies", async () => {
  const { previewMime } = await import("../bridge/thread-media.mjs");
  assert.equal(previewMime("clip.mkv"), "video/x-matroska");
  assert.equal(previewMime("clip.avi"), "video/x-msvideo");
  assert.equal(previewMime("clip.ogv"), "video/ogg");
  assert.equal(previewMime("clip.oga"), "audio/ogg");
  assert.equal(previewMime("clip.weba"), "audio/webm");
});
