import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function installAdminSchedules(app, { state, sendPrompt, workspaceForThread, hasDevice, scheduleEnabled = () => true, clock = Date.now }) {
  const path = join(state, "scheduled-prompts.sqlite");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec("PRAGMA busy_timeout = 3500");
  db.exec("CREATE TABLE IF NOT EXISTS prompts (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, device_id TEXT NOT NULL, text TEXT NOT NULL, due_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, claimed_at INTEGER)");
  db.exec("CREATE INDEX IF NOT EXISTS prompts_status_due ON prompts (status, due_at)");
  const view = "id, thread_id AS threadId, text, due_at AS dueAt, status, error";
  const active = "status IN ('scheduled', 'sending')";
  const listActive = db.prepare("SELECT " + view + " FROM prompts WHERE " + active + " ORDER BY due_at, id");
  const listHistory = db.prepare("SELECT " + view + " FROM prompts WHERE NOT (" + active + ") ORDER BY due_at DESC, id LIMIT ?");
  const create = db.prepare("INSERT INTO prompts (id, thread_id, device_id, text, due_at, status) VALUES (?, ?, ?, ?, ?, 'scheduled')");
  const find = db.prepare("SELECT " + view + " FROM prompts WHERE id = ?");
  const pendingCount = db.prepare("SELECT COUNT(*) AS count FROM prompts WHERE " + active);
  const claim = db.prepare("UPDATE prompts SET status = 'sending', claimed_at = ? WHERE id = (SELECT id FROM prompts WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at LIMIT 1) RETURNING device_id AS deviceId, " + view);
  const expire = db.prepare("UPDATE prompts SET status = 'failed', error = 'Delivery was interrupted. Check the chat and schedule again.' WHERE status = 'sending' AND claimed_at < ?");
  const finish = db.prepare("UPDATE prompts SET status = ?, error = ? WHERE id = ?");
  const cancel = db.prepare("UPDATE prompts SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'");
  const prune = db.prepare("DELETE FROM prompts WHERE NOT (" + active + ") AND due_at < ?");
  const retention = 30 * 24 * 60 * 60 * 1000;
  const pruneHistory = () => {
    try { prune.run(clock() - retention); } catch {}
  };
  pruneHistory();
  const pruneTimer = setInterval(pruneHistory, 24 * 60 * 60 * 1000);
  pruneTimer.unref();
  let delivering = false;
  let closed = false;
  async function deliver() {
    if (closed || delivering || !scheduleEnabled()) return;
    delivering = true;
    try {
      const time = clock();
      expire.run(time - 5 * 60 * 1000);
      const task = claim.get(time, time);
      if (!task) return;
      try {
        if (!hasDevice(task.deviceId)) throw Error("The administrator device was revoked before delivery.");
        await sendPrompt(task);
        finish.run("sent", null, task.id);
      } catch (error) {
        finish.run("failed", String(error?.message || "The Mac could not send this prompt.").slice(0, 350), task.id);
      }
    } finally {
      delivering = false;
      if (closed) {
        try { db.close(); } catch {}
      }
    }
  }

  const timer = setInterval(() => {
    void deliver().catch(() => console.error("MobileLink scheduled prompt delivery failed"));
  }, 1500);
  timer.unref();
  app.get("/api/mobilecodex/admin/schedules", (c) => {
    const prompts = listActive.all();
    return c.json({ prompts: [...prompts, ...listHistory.all(Math.max(0, 100 - prompts.length))] });
  });
  app.post("/api/mobilecodex/admin/schedules", async (c) => {
    const payload = await c.req.json().catch(() => null);
    if (typeof payload?.threadId !== "string" || payload.threadId.length > 150 ||
        typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > 20_000 ||
        !Number.isSafeInteger(payload.dueAt) || payload.dueAt <= clock()) {
      return c.json({ error: "Choose a chat, a future time, and a prompt." }, 400);
    }
    if (!await workspaceForThread(payload.threadId).catch(() => null)) {
      return c.json({ error: "Conversation is unavailable." }, 404);
    }
    if (pendingCount.get().count >= 100) return c.json({ error: "Cancel an older scheduled prompt first." }, 409);
    const id = randomUUID();
    create.run(id, payload.threadId, c.get("mobilelinkAdmin").device.id, payload.text.trim(), payload.dueAt);
    return c.json(find.get(id), 201);
  });
  app.delete("/api/mobilecodex/admin/schedules/:id", (c) => {
    if (!cancel.run(c.req.param("id")).changes) return c.json({ error: "This prompt is no longer scheduled." }, 409);
    return c.body(null, 204);
  });
  return {
    deliver,
    close() {
      clearInterval(timer);
      clearInterval(pruneTimer);
      closed = true;
      if (!delivering) {
        try { db.close(); } catch {}
      }
    },
  };
}
