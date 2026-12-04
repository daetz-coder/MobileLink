const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Hono } = require("hono");

test("the Mac authorizes each device once and can revoke it independently", async (t) => {
  const { adminDeviceStore } = await import("./admin-devices.mjs");
  const { installMacAdmin } = await import("./mac-admin.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-admin-"));
  const owner = adminDeviceStore(state);
  const app = new Hono();
  app.use("/api/*", (c, next) => c.req.header("authorization") === "Bearer paired" ? next() : c.body(null, 401));
  const admin = installMacAdmin(app, { state, home: state, workspaceForThread: async () => state,
    terminalCommand: ["/bin/sh", "-c", "printf 'test ready\\n'; read answer"] });
  t.after(async () => { admin.close(); owner.close(); await rm(state, { recursive: true, force: true }); });

  const call = (path, { data, token, method = "GET", paired = true } = {}) =>
    app.request("/api/mobilecodex/admin" + path, { method, body: data ? JSON.stringify(data) : undefined,
      headers: { ...(paired ? { authorization: "Bearer paired" } : {}), ...(token ? { "x-mobilelink-admin": token } : {}) } });
  const grant = owner.createGrant("First phone");
  assert.equal((await call("/claim", { method: "POST", data: { code: grant.code }, paired: false })).status, 401);
  assert.equal((await call("/terminal", { method: "POST", data: {} })).status, 403);
  const first = await (await call("/claim", { method: "POST", data: { code: grant.code } })).json();
  assert.equal(first.label, "First phone");
  assert.equal((await call("/claim", { method: "POST", data: { code: grant.code } })).status, 403);
  const second = owner.claim(owner.createGrant("Second phone").code);
  const opened = await call("/terminal", { method: "POST", token: first.token, data: {} });
  assert.equal(opened.status, 200);
  const session = await opened.json();
  assert.equal((await call("/session/" + session.id, { token: second.token })).status, 404);
  assert.equal((await call("/session/" + session.id, { token: first.token, method: "DELETE" })).status, 204);
  assert.equal(owner.revoke(first.id), true);
  assert.equal((await call("/status", { token: first.token })).status, 403);
  assert.equal((await call("/status", { token: second.token })).status, 200);
});

test("the terminal driver passes data in both directions through a real PTY", async () => {
  const child = spawn("python3", [join(__dirname, "admin-pty.py"), "/bin/sh", "-c",
    "printf 'ready\\n'; IFS= read -r value; printf 'got:%s\\n' \"$value\""],
    { stdio: ["pipe", "pipe", "pipe"] });
  const ended = once(child, "close");
  const first = once(child.stdout, "data");
  assert.match(String((await first)[0]), /ready/);
  const output = [];
  child.stdout.on("data", value => output.push(value));
  child.stdin.write(JSON.stringify({ data: Buffer.from("hello\n").toString("base64") }) + "\n");
  assert.equal((await ended)[0], 0);
  assert.match(Buffer.concat(output).toString(), /got:hello/);
});

test("scheduled prompts run once and an already revoked device cannot leave a new prompt behind", { timeout: 8000 }, async (t) => {
  const { adminDeviceStore } = await import("./admin-devices.mjs");
  const { installMacAdmin } = await import("./mac-admin.mjs");
  const { installAdminSchedules } = await import("./admin-schedules.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-schedules-"));
  const owner = adminDeviceStore(state);
  const workspaceForThread = async () => state;
  const app = new Hono();
  const admin = installMacAdmin(app, { state, workspaceForThread });
  const delivered = Promise.withResolvers();
  let clock = 100;
  const scheduler = installAdminSchedules(app, {
    state, workspaceForThread, clock: () => clock, hasDevice: admin.hasDevice,
    sendPrompt: (task) => delivered.resolve(task),
  });
  t.after(async () => { scheduler.close(); admin.close(); owner.close(); await rm(state, { recursive: true, force: true }); });
  const first = owner.claim(owner.createGrant("First").code);
  const second = owner.claim(owner.createGrant("Second").code);
  const schedule = (device, text, dueAt) => app.request("/api/mobilecodex/admin/schedules", {
    method: "POST",
    headers: { "x-mobilelink-admin": device.token },
    body: JSON.stringify({ text, dueAt, threadId: "chat" }),
  });
  const denied = await (await schedule(first, "revoked operation", 200)).json();
  const allowed = await (await schedule(second, "scheduled operation", 201)).json();
  owner.revoke(first.id);
  clock = 250;
  await scheduler.deliver();
  await scheduler.deliver();
  const sent = await delivered.promise;
  assert.equal(sent.id, allowed.id);
  const response = await app.request("/api/mobilecodex/admin/schedules", {
    headers: { "x-mobilelink-admin": second.token },
  });
  const { prompts } = await response.json();
  assert.equal(prompts.find((task) => task.id === denied.id).status, "failed");
  assert.equal(prompts.find((task) => task.id === allowed.id).status, "sent");
});

test("active schedules remain cancellable after the history fills up", async (t) => {
  const { installAdminSchedules } = await import("./admin-schedules.mjs");
  const { DatabaseSync } = require("node:sqlite");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-schedule-history-"));
  const app = new Hono();
  app.use("*", (c, next) => {
    c.set("mobilelinkAdmin", { device: { id: "phone" } });
    return next();
  });
  const scheduler = installAdminSchedules(app, {
    state, workspaceForThread: async () => state, clock: () => 100, scheduleEnabled: () => false,
  });
  const db = new DatabaseSync(join(state, "scheduled-prompts.sqlite"));
  t.after(async () => { scheduler.close(); db.close(); await rm(state, { recursive: true, force: true }); });
  const path = "/api/mobilecodex/admin/schedules";
  const insert = db.prepare("INSERT INTO prompts (id, thread_id, device_id, text, due_at, status) VALUES (?, 'chat', 'phone', 'test', ?, ?)");
  insert.run("pending", 200, "scheduled");
  insert.run("in-flight", 201, "sending");
  for (let i = 0; i < 100; ++i) insert.run("history-" + i, 300 + i, "cancelled");
  const { prompts } = await (await app.request(path)).json();
  assert.equal(prompts.length, 100);
  assert.deepEqual(prompts.slice(0, 2).map((prompt) => prompt.id), ["pending", "in-flight"]);
  assert.equal((await app.request(path + "/pending", { method: "DELETE" })).status, 204);
});
