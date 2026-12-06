const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdir, mkdtemp, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { serve } = require("@hono/node-server");
const { Hono } = require("hono");
const { WebSocket } = require("ws");

test("the mobile transcript carries image references and the paired host serves their bytes", async (t) => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const { installSignedThreadAssets } = await import("../bridge/thread-assets.mjs");
  const temp = await mkdtemp(join(tmpdir(), "mobilecodex-media-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, "workspace");
  const localPath = join(temp, "photo.png");
  const previewPath = join(temp, "render.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=", "base64");
  await mkdir(cwd);
  await Promise.all([
    writeFile(localPath, png),
    writeFile(previewPath, png),
    writeFile(join(cwd, "guide.pdf"), "%PDF-test"),
    symlink(localPath, join(cwd, "escape.png")),
  ]);
  const thread = { id: "00000000-0000-0000-0000-000000000001", cwd, createdAt: 1, updatedAt: 1 };
  const items = [
    { id: "input", type: "userMessage", content: [
      { type: "text", text: "Use both pictures" },
      { type: "localImage", path: localPath },
      { type: "image", url: "data:image/png;base64," + png.toString("base64") },
    ] },
    { id: "generation", type: "imageGeneration", status: "completed",
      savedPath: join(cwd, "deleted.png"), result: png.toString("base64") },
    { id: "view", type: "imageView", path: "photo.png" },
    { id: "tool", type: "mcpToolCall", server: "toolbox", tool: "render", status: "completed",
      result: { content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] } },
    { id: "reply", type: "agentMessage", text: `![Render](${previewPath})` },
  ];
  const turn = { id: "00000000-0000-0000-0000-000000000002", items, status: "completed" };
  const app = new Hono();
  const signedAssets = installSignedThreadAssets(app, "test-key");
  app.use("/api/*", (c, next) => c.req.header("authorization") === "Bearer owner" ? next() : c.body(null, 401));
  const upgrade = installNativeHost(app, {
    key: "test-key", signedAssets, queue: { list: async () => [] },
    openDesktop: () => ({
      close() {},
      async call(method, params) {
        if (method === "model/list") return { data: [] };
        assert.equal(params.threadId, thread.id);
        if (method === "thread/read") return { thread };
        if (method === "thread/turns/list") return { data: [turn] };
        assert.equal(method, "thread/items/list");
        assert.equal(params.turnId, turn.id);
        return { data: items.map((item) => ({ item })) };
      },
    }),
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  server.on("upgrade", upgrade);
  await once(server, "listening");
  const root = "http://127.0.0.1:" + server.address().port;
  const headers = { authorization: "Bearer owner" };
  const bounded = await fetch(`${root}/api/orchestration/threads/${thread.id}/bounded?deferWork=1`, { headers });
  const projection = (await bounded.json()).projection;
  assert.equal(projection.messages[0].text, "Use both pictures");
  assert.equal(projection.turnItems[2].viewedImagePath, "photo.png");
  assert.deepEqual(projection.turnItems[3].output, [{ type: "image", mimeType: "image/png" }]);
  assert(!JSON.stringify(projection).includes(png.toString("base64")));
  const [input, generation] = projection.messages;
  assert.equal(input.attachments.length, 2);
  assert.equal(generation.role, "assistant");
  assert.equal(generation.attachments.length, 1);

  const { ticket } = await (await fetch(root + "/api/auth/websocket-ticket/rpc", { method: "POST", headers })).json();
  const ws = new WebSocket(root.replace("http:", "ws:") + "/ws?wsTicket=" + ticket);
  t.after(() => ws.terminate());
  await once(ws, "open");
  let id = 0;
  async function mint(resource) {
    const next = once(ws, "message", { signal: AbortSignal.timeout(3000) });
    ws.send(JSON.stringify({ _tag: "Request", id: String(++id), tag: "assets.createUrl", payload: { resource } }));
    const [raw] = await next;
    return JSON.parse(raw).exit;
  }
  for (const resource of [
    ...[...input.attachments, ...generation.attachments].map(({ id }) => ({ _tag: "attachment", attachmentId: id })),
    { _tag: "tool-output-image", threadId: thread.id, itemId: "tool", index: 0 },
  ]) {
    const exit = await mint(resource);
    assert.equal(exit._tag, "Success");
    const response = await fetch(root + exit.value.relativeUrl);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    assert.equal((await fetch(root + exit.value.relativeUrl.replace("/assets/", "/assets/x"))).status, 404);
  }
  const preview = await mint({ _tag: "media-file", threadId: thread.id, path: previewPath });
  assert.equal(preview._tag, "Success");
  assert.deepEqual(Buffer.from(await (await fetch(root + preview.value.relativeUrl)).arrayBuffer()), png);
  const pdf = await mint({ _tag: "media-file", threadId: thread.id, path: "guide.pdf" });
  assert.equal(pdf._tag, "Success");
  const pdfRange = await fetch(root + pdf.value.relativeUrl, { headers: { range: "bytes=0-3" } });
  assert.equal(pdfRange.status, 206);
  assert.equal(pdfRange.headers.get("content-range"), "bytes 0-3/9");
  assert.equal(await pdfRange.text(), "%PDF");
  for (const path of ["escape.png", "../photo.png", localPath]) {
    assert.equal((await mint({ _tag: "media-file", threadId: thread.id, path }))._tag, "Failure");
  }
  const web = `${root}/api/mobilecodex/thread-media/${thread.id}?path=guide.pdf`;
  assert.equal((await fetch(web)).status, 401);
  assert.equal(await (await fetch(web, { headers })).text(), "%PDF-test");
  await writeFile(join(cwd, "guide.pdf"), "%PDF-modified");
  assert.equal((await fetch(root + pdf.value.relativeUrl)).status, 404);
});
