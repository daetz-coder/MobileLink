import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const endpoint = "https://exp.host/--/api/v2/push/send";
const completionChannelId = "task-completions";
const tokenPattern = /^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{10,100}\]$/;
const threadPattern = /^[A-Za-z0-9:_-]{1,240}$/;
const titles = {
  approval: ["Approval needed", "需要审批"],
  input: ["User input needed", "需要你回答"],
  failed: ["Task failed", "任务失败"],
  completed: ["Followed task finished", "关注的任务已完成"],
};

function noticesFor(thread) {
  if (thread.archivedAt || thread.deletedAt || thread.lineage?.relationshipToParent === "subagent") return [];
  const result = [];
  const request = thread.pendingRuntimeRequest;
  if (request?.id && request.kind !== "auth_refresh") {
    result.push({
      kind: request.kind === "user_input" ? "input" : "approval",
      id: "request:" + thread.id + ":" + request.id,
      at: Date.parse(request.createdAt),
    });
  }
  if (thread.latestRunId && (thread.status === "completed" || thread.status === "failed")) {
    result.push({
      kind: thread.status, id: thread.status + ":" + thread.id + ":" + thread.latestRunId,
      at: Date.parse(thread.latestRunCompletedAt ?? thread.updatedAt),
    });
  }
  return result;
}

function configuredToken(state) {
  if (process.env.MOBILELINK_EXPO_PUSH_ACCESS_TOKEN) return process.env.MOBILELINK_EXPO_PUSH_ACCESS_TOKEN;
  try {
    return readFileSync(join(state, "expo-push-access-token"), "utf8").trim();
  } catch {
    return undefined;
  }
}

export function installTaskPush(app, {
  state, environmentId, readCatalog, watchRequests,
  accessToken = configuredToken(state), fetchPush = fetch,
}) {
  const path = join(state, "task-push.json");
  let devices = {};
  if (accessToken) {
    try { devices = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Failed to parse task-push state, resetting:", error.message);
        devices = {};
      }
    }
  }
  if (!devices || typeof devices !== "object" || Array.isArray(devices)) devices = {};
  const save = (next) => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(path + ".tmp", JSON.stringify(next), { mode: 0o600 });
    renameSync(path + ".tmp", path);
    devices = next;
  };
  let busy = false;
  let closed = false;
  let nextAttempt = 0;
  let timer = null;
  let hasActiveWork = false;
  function scheduleNext() {
    if (!accessToken || closed || timer || Object.keys(devices).length === 0) return;
    const delay = hasActiveWork ? 4_000 : 15_000;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delay);
    timer.unref?.();
  }
  async function tick() {
    if (busy || closed) return;
    if (Date.now() < nextAttempt) {
      scheduleNext();
      return;
    }
    if (Object.keys(devices).length === 0) {
      watchRequests(false);
      return;
    }
    busy = true;
    try {
      watchRequests(true);
      const { threads } = await readCatalog();
      hasActiveWork = threads.some((thread) =>
        !thread.archivedAt && !thread.deletedAt &&
        (thread.status === "running" || Boolean(thread.pendingRuntimeRequest?.id)),
      );
      const messages = [];
      const now = Date.now();
      for (const thread of threads) {
        for (const notice of noticesFor(thread)) {
          for (const [token, device] of Object.entries(devices)) {
            if (!Number.isFinite(notice.at) || notice.at < device.since ||
                now - notice.at > 24 * 60 * 60_000 || device.sent[notice.id] ||
                (notice.kind === "completed" && !(device.followed[thread.id] <= notice.at))) continue;
            messages.push({ token, notice, title: titles[notice.kind][device.zh ? 1 : 0], thread });
          }
        }
      }
      if (!messages.length) return;
      const batch = messages.slice(0, 100);
      const response = await fetchPush(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        signal: AbortSignal.timeout(8_000),
        body: JSON.stringify(batch.map(({ token, title, thread, notice }) => ({
          to: token, title, priority: "high",
          channelId: notice.kind === "completed" && devices[token].completionChannel === completionChannelId
            ? completionChannelId : "agent-alerts",
          data: { environmentId, threadId: thread.id, mobilelinkTaskKind: notice.kind },
        }))),
      });
      if (!response.ok) throw Error("Push gateway unavailable");
      const { data } = await response.json();
      if (!Array.isArray(data) || data.length !== batch.length) throw Error("Invalid push tickets");
      const next = { ...devices };
      let retry = false;
      for (const [i, { token, notice }] of batch.entries()) {
        if (!next[token]) continue;
        const ticket = data[i];
        if (ticket?.details?.error === "DeviceNotRegistered") delete next[token];
        else if (ticket?.status === "ok") {
          const device = next[token];
          const sent = Object.fromEntries(Object.entries(device.sent).filter(([, at]) => now - at < 24 * 60 * 60_000));
          next[token] = { ...device, sent: { ...sent, [notice.id]: now } };
        } else retry = true;
      }
      save(next);
      if (retry) nextAttempt = Date.now() + 30_000;
    } catch (error) {
      console.error("MobileLink task push tick failed:", error?.message || error);
      nextAttempt = Date.now() + 15_000;
    } finally {
      busy = false;
      scheduleNext();
    }
  }

  app.post("/api/mobilecodex/task-push", async (c) => {
    if (!accessToken) return c.json({ error: "Push is not configured on this Mac" }, 503);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.token !== "string" || !tokenPattern.test(body.token) ||
        (body.threadId !== undefined && (typeof body.threadId !== "string" || !threadPattern.test(body.threadId))) ||
        (body.follow !== undefined && (typeof body.follow !== "boolean" || !body.threadId))) {
      return c.json({ error: "Invalid push registration" }, 400);
    }
    const { token, threadId, follow } = body;
    if (body.remove === true) {
      if (devices[token]) {
        const next = { ...devices };
        delete next[token];
        save(next);
      }
      if (Object.keys(devices).length === 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        watchRequests(false);
      }
      return c.json({ registered: false });
    }
    if (!devices[token] && Object.keys(devices).length >= 16) return c.json({ error: "Push device limit reached" }, 409);
    const device = devices[token] ?? { since: Date.now(), followed: {}, sent: {} };
    const followed = Object.assign(Object.create(null), device.followed);
    if (follow === true) followed[threadId] ??= Date.now();
    if (follow === false) delete followed[threadId];
    const zh = typeof body.zh === "boolean" ? body.zh : device.zh;
    // Older clients have only created agent-alerts. Expo drops pushes to unknown channels.
    const completionChannel = body.completionChannel === completionChannelId ? completionChannelId : undefined;
    const prevFollowed = threadId && device.followed && Object.hasOwn(device.followed, threadId)
      ? device.followed[threadId] : undefined;
    if (!devices[token] || device.zh !== zh || device.completionChannel !== completionChannel ||
        (threadId && prevFollowed !== followed[threadId])) {
      save({ ...devices, [token]: { ...device, zh, completionChannel, followed: { ...followed } } });
    }
    void tick();
    return c.json({ registered: true, following: threadId ? Object.hasOwn(followed, threadId) : false });
  });
  void tick();
  return {
    tick,
    close() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      watchRequests(false);
    },
  };
}
