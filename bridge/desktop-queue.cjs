"use strict";

const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { accessSync, constants, existsSync } = require("node:fs");
const { mkdir, readFile, stat, unlink, writeFile } = require("node:fs/promises");
const { homedir } = require("node:os");
const { delimiter, isAbsolute, join } = require("node:path");
const { createInterface } = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const { createQueueSubmissions, SubmissionConflict } = require("./queue-submissions.cjs");

const fallbackCodex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
function resolveCodexBinary() {
  const current = join(homedir(), ".mobilelink");
  const legacy = join(homedir(), ".mobilecodex");
  const state = process.env.MOBILELINK_STATE || process.env.MOBILECODEX_STATE ||
    (!existsSync(current) && existsSync(legacy) ? legacy : current);
  const candidates = [
    process.env.MOBILELINK_CODEX_BIN ?? process.env.MOBILECODEX_CODEX_BIN,
    join(state, "managed-engines", "bin", "codex"),
    ...(process.env.PATH || "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, "codex")),
    fallbackCodex,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return fallbackCodex;
}
const desktopCodex = resolveCodexBinary();
const threadIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const queueChanged = "The queued message changed or has already started. Refresh the queue and try again.";

class QueueConflict extends Error {}

function createQueueClient({ command = desktopCodex, env = process.env } = {}) {
  let connection;
  let nextId = 0;

  function connect() {
    // This process opens the same native queue as Desktop. It never resumes
    // a thread, so Desktop retains ownership of all execution and dispatch.
    const child = spawn(command, ["app-server", "--listen", "stdio://"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const pending = new Map();
    let idleTimer;

    let closed = false;
    function close(error) {
      if (closed) return;
      closed = true;
      if (connection?.child === child) connection = undefined;
      clearTimeout(idleTimer);
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      pending.clear();
      child.stdin.end();
      child.kill();
    }

    const unsent = (error) => Object.assign(error instanceof Error ? error : new Error(String(error)), { deliveryUnsent: true });
    child.once("error", (error) => close(unsent(error)));
    child.stdin.once("error", close);
    child.once("exit", () => close(new Error("Codex queue connection closed.")));
    const reader = createInterface({ input: child.stdout });
    reader.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      // Server-initiated requests are not responses to our calls.
      if (!message || typeof message !== "object" || message.method) return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(Object.assign(new Error(message.error.message), { rpcError: true }));
      else request.resolve(message.result);
      if (!pending.size) {
        idleTimer = setTimeout(() => close(new Error("Idle queue connection.")), 20_000);
        idleTimer.unref();
      }
    });

    function request(method, params) {
      if (closed) return Promise.reject(unsent(new Error("Codex queue connection closed.")));
      clearTimeout(idleTimer);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => close(new Error("Codex queue request timed out.")), 8_000);
        pending.set(id, { resolve, reject, timer });
        try {
          child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(unsent(error));
        }
      });
    }

    const ready = request("initialize", {
      clientInfo: { name: "mobilecodex_queue", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    }).then(() => {
      child.stdin.write('{"method":"initialized"}\n');
    }).catch((error) => {
      throw unsent(error);
    });
    ready.catch(() => {});
    return { child, ready, request, close: (error) => { reader.close(); close(error); } };
  }

  return {
    async request(method, params) {
      const current = connection ??= connect();
      await current.ready;
      return current.request(method, params);
    },
    close() {
      connection?.close(new Error("Codex queue connection closed."));
    },
  };
}

function getQueueMessage(item) {
  const textInputs = item.input.filter((part) => part.type === "text");
  const images = item.input.filter((part) => part.type === "localImage" && typeof part.path === "string");
  const text = textInputs.map((part) => part.text).join("\n");
  return {
    id: item.id,
    ...(item.clientUserMessageId ? { clientUserMessageId: item.clientUserMessageId } : {}),
    text: text || (images.length ? (images.length === 1 ? "[图片]" : `[图片 ×${images.length}]`) : ""),
    revision: createHash("sha256").update(JSON.stringify(item.input)).digest("hex"),
    editable: textInputs.length === 1 && !textInputs[0].text_elements?.length,
    deletable: true,
  };
}

function createDesktopQueue({
  client = createQueueClient(),
  statePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), ".codex-global-state.json"),
  submissionsPath = join(process.env.YEP_DATA_DIR || join(homedir(), ".yep-anywhere"), "desktop-queue-submissions"),
} = {}) {
  const mutations = new Map();
  const countCache = new Map();
  let backgroundCounts, closed = false;
  const idleCountTtlMs = 20_000;
  let legacyCache, settingsDatabase, settingsStatement, sqliteCache;

  async function nativeItems(threadId) {
    const items = [];
    let cursor;
    do {
      const page = await client.request("thread/queue/list", { threadId, cursor });
      items.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  const submissions = createQueueSubmissions({ directory: submissionsPath, client, nativeItems });

  function promotionReceiptPath(threadId, itemId) {
    return join(
      submissionsPath + "-promotions",
      createHash("sha256").update(threadId + ":" + itemId).digest("hex") + ".json",
    );
  }
  const promotionSavedMessage = (path) =>
    "Delivery could not be confirmed. Check the Mac conversation and queue before resending. A copy is saved on the Mac at " + path;

  async function promote(threadId, item, targetRunId) {
    const { data: [active] } = await client.request("thread/turns/list", { threadId, limit: 1 });
    if (active?.id !== targetRunId || active.status !== "inProgress") {
      throw new QueueConflict("The running turn has changed. Refresh the queue and try again.");
    }
    const directory = submissionsPath + "-promotions";
    const path = promotionReceiptPath(threadId, item.id);
    const uncertain = () => new QueueConflict(promotionSavedMessage(path));
    const clear = () => unlink(path).catch(() => {});
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, JSON.stringify({ threadId, targetRunId, item }), { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      if (error.code === "EEXIST") throw uncertain();
      throw error;
    }
    // Codex can drain the native queue as soon as the current turn ends.
    const removed = await client.request("thread/queue/delete", { threadId, queuedSubmissionId: item.id })
      .catch(async (error) => {
        if (!error.rpcError) throw uncertain();
        await clear();
        throw error;
      });
    if (!removed.deleted) {
      await clear();
      throw new QueueConflict(queueChanged);
    }
    const message = {
      threadId,
      clientUserMessageId: item.clientUserMessageId || item.id,
      input: item.input,
      ...(item.responsesapiClientMetadata ? { responsesapiClientMetadata: item.responsesapiClientMetadata } : {}),
    };
    try {
      await client.request("turn/steer", { ...message, expectedTurnId: targetRunId });
    } catch (error) {
      if (!error.rpcError) throw uncertain();
      // A rejected steer can be restored. An ambiguous result must never be sent again automatically.
      await client.request("thread/queue/add", message).catch(() => { throw uncertain(); });
      await clear();
      throw error;
    }
    await clear();
  }

  let settingsDatabaseIno;
  async function legacyQueue() {
    // Current Desktop persists paused legacy follow-ups in its settings database.
    // Read the same key without modifying the desktop's cached state.
    const sqlitePath = statePath.replace(/\.json$/, ".sqlite");
    if (sqlitePath !== statePath) {
      try {
        const [info, wal] = await Promise.all([
          stat(sqlitePath).catch(() => null),
          stat(sqlitePath + "-wal").catch(() => null),
        ]);
        if (info) {
          const version = `${info.ino}:${info.mtimeMs}:${info.size}|${wal ? `${wal.ino}:${wal.mtimeMs}:${wal.size}` : ""}`;
          if (sqliteCache?.version === version) return sqliteCache.value;
          if (settingsDatabase && settingsDatabaseIno !== info.ino) {
            try { settingsDatabase.close(); } catch {}
            settingsDatabase = undefined;
            settingsStatement = undefined;
          }
          if (!settingsDatabase) {
            const db = new DatabaseSync(sqlitePath, { readOnly: true });
            try {
              const stmt = db.prepare(
                "SELECT value FROM settings WHERE scope = 'global' AND key = 'queued-follow-ups'",
              );
              settingsDatabase = db;
              settingsDatabaseIno = info.ino;
              settingsStatement = stmt;
            } catch (error) {
              try { db.close(); } catch {}
              throw error;
            }
          }
          const stored = settingsStatement.get();
          const value = stored ? JSON.parse(stored.value) : {};
          sqliteCache = { version, value };
          return value;
        }
      } catch {
        sqliteCache = undefined;
        // A version without the SQLite settings table can still use the JSON state.
      }
    }
    const file = await stat(statePath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!file) return {};
    const version = `${file.ino}:${file.mtimeMs}:${file.size}`;
    if (legacyCache?.version !== version) {
      legacyCache = {
        version,
        queue: readFile(statePath, "utf8").then((raw) => {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed["queued-follow-ups"] : undefined;
        }),
      };
    }
    const cache = legacyCache;
    return (await cache.queue.catch((error) => {
      if (legacyCache === cache) legacyCache = undefined;
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    })) ?? {};
  }

  function legacyItems(queue, threadId) {
    const items = queue?.[threadId];
    if (!Array.isArray(items)) return [];
    return items
      .filter((item) => typeof item?.id === "string" && typeof item.text === "string")
      .map(({ id, text }) => ({ id, text, editable: false, deletable: false, legacy: true }));
  }

  async function list(threadId, legacyState) {
    const [native, state] = await Promise.all([
      nativeItems(threadId).catch(error => {
        if (!/is archived/.test(error.message)) throw error;
        return [];
      }),
      legacyState ?? legacyQueue(),
    ]);
    const nativeIds = new Set(native.flatMap(({ id, clientUserMessageId }) => [id, clientUserMessageId]));
    return [...native.map(getQueueMessage), ...legacyItems(state, threadId).filter(({ id }) => !nativeIds.has(id))];
  }

  function invalidate(threadId) {
    if (threadId) countCache.delete(threadId);
    else countCache.clear();
  }

  return {
    async add(threadId, clientUserMessageId, input) {
      try {
        return await submissions.add(threadId, clientUserMessageId, input);
      } finally {
        countCache.delete(threadId);
      }
    },
    invalidate,
    list: (threadId) => list(threadId),
    async counts(threadIds, { activeIds, onDeferredCounts } = {}) {
      const legacy = await legacyQueue();
      const counts = new Map();
      const now = Date.now();
      const toQuery = [], deferred = [];
      if (activeIds instanceof Set) {
        for (const threadId of threadIds) {
          const cached = countCache.get(threadId);
          if (activeIds.has(threadId) || !cached || cached.count > 0 || now - cached.at >= idleCountTtlMs) {
            if (onDeferredCounts && toQuery.length >= 12 && !activeIds.has(threadId) && !cached?.count) {
              deferred.push(threadId);
              const legacyCount = legacyItems(legacy, threadId).length;
              if (legacyCount) counts.set(threadId, legacyCount);
            } else toQuery.push(threadId);
          } else {
            const legacyCount = legacyItems(legacy, threadId).length;
            if (legacyCount) counts.set(threadId, legacyCount);
          }
        }
      } else {
        toQuery.push(...threadIds);
      }
      // Limit concurrent requests on the desktop's shared connection.
      for (let start = 0; start < toQuery.length; start += 12) {
        await Promise.all(toQuery.slice(start, start + 12).map(async threadId => {
          try {
            const length = (await list(threadId, legacy)).length;
            countCache.set(threadId, { count: length, at: Date.now() });
            if (countCache.size > 1024) countCache.delete(countCache.keys().next().value);
            if (length) counts.set(threadId, length);
          } catch (error) {
            if (!/thread not found|ephemeral thread|queue is unavailable/i.test(error.message)) throw error;
            countCache.set(threadId, { count: 0, at: Date.now() });
          }
        }));
      }
      // Fill cold, older badges off the critical path. Never mutate a returned count map.
      if (deferred.length && !backgroundCounts && !closed) {
        backgroundCounts = (async () => {
          let changed = false;
          for (let i = 0; i < deferred.length && !closed; i += 6) {
            await Promise.all(deferred.slice(i, i + 6).map(async id => {
              const prior = countCache.get(id);
              try {
                const count = (await list(id, legacy)).length;
                if (countCache.get(id) !== prior || closed) return;
                countCache.set(id, { count, at: Date.now() });
                if (countCache.size > 1024) countCache.delete(countCache.keys().next().value);
                if (count !== (counts.get(id) ?? 0)) changed = true;
              } catch { /* A later catalog poll retries unavailable threads. */ }
            }));
          }
          if (changed && !closed) onDeferredCounts();
        })().finally(() => { backgroundCounts = undefined; });
      }
      return counts;
    },
    async change(threadId, id, revision, text, send) {
      countCache.delete(threadId);
      const previous = mutations.get(threadId);
      const mutation = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
        const item = (await nativeItems(threadId)).find((entry) => entry.id === id);
        if (!item) {
          // A promotion deletes the native item before steering. If that steer was
          // interrupted, the retry cannot find the item; point at the saved copy
          // instead of reporting that the queue merely changed.
          const receipt = promotionReceiptPath(threadId, id);
          if (send?.kind === "steer" && await stat(receipt).then(() => true, () => false))
            throw new QueueConflict(promotionSavedMessage(receipt));
          throw new QueueConflict(queueChanged);
        }
        if (getQueueMessage(item).revision !== revision) throw new QueueConflict(queueChanged);
        const params = { threadId, queuedSubmissionId: id };
        if (send?.kind === "start") {
          await client.request("thread/queue/start", params);
        } else if (send?.kind === "steer") {
          await promote(threadId, item, send.targetRunId);
        } else if (text === undefined) {
          const result = await client.request("thread/queue/delete", params);
          if (!result.deleted) throw new QueueConflict(queueChanged);
        } else {
          if (!getQueueMessage(item).editable) throw new QueueConflict("Edit this message on the Mac to preserve its formatting.");
          const input = item.input.map((part) => part.type === "text" ? { ...part, text } : part);
          await client.request("thread/queue/update", { ...params, input });
        }
      });
      mutations.set(threadId, mutation);
      try {
        await mutation;
      } finally {
        if (mutations.get(threadId) === mutation) mutations.delete(threadId);
      }
    },
    close() {
      closed = true;
      if (settingsDatabase) {
        try { settingsDatabase.close(); } catch {}
        settingsDatabase = undefined;
        settingsStatement = undefined;
        settingsDatabaseIno = undefined;
      }
    },
  };
}

function installDesktopQueueRoutes(app, { queue = createDesktopQueue() } = {}) {
  const path = "/api/mobilecodex/desktop-queue/:threadId";
  const authorize = async (c, next) => {
    // Only the host owner's authenticated session can access the Mac queue.
    if (c.get("yaPrincipal")?.kind !== "superuser") return c.json({ error: "Forbidden" }, 403);
    if (!threadIdPattern.test(c.req.param("threadId"))) return c.json({ error: "Invalid conversation ID" }, 400);
    await next();
  };
  const respond = async (c, action) => {
    try {
      return c.json(await action());
    } catch (error) {
      if (error instanceof SubmissionConflict) return c.json({ error: error.message }, 409);
      if (error instanceof QueueConflict) {
        return c.json({ error: error.message || queueChanged }, 409);
      }
      if (/queued submission not found/i.test(error.message)) {
        return c.json({ error: queueChanged }, 409);
      }
      if (/thread not found|thread .* is archived|ephemeral thread|user message queue is unavailable/i.test(error.message)) {
        return c.json({ error: "This conversation has no available Mac queue." }, 404);
      }
      return c.json({ error: "The Mac queue could not be reached." }, 503);
    }
  };
  app.get(path, authorize, (c) => respond(c, async () => ({
    messages: await queue.list(c.req.param("threadId")),
    canAdd: true,
  })));
  app.post(path, authorize, async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.clientUserMessageId !== "string" || !threadIdPattern.test(body.clientUserMessageId)
      || typeof body.text !== "string" || !body.text.trim() || body.text.length > 100_000) {
      return c.json({ error: "Invalid queue submission." }, 400);
    }
    return respond(c, () => queue.add(c.req.param("threadId"), body.clientUserMessageId, [{ type: "text", text: body.text }]));
  });
  app.patch(path, authorize, async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.id !== "string" || body.id.length > 128
      || typeof body.revision !== "string" || !/^[0-9a-f]{64}$/.test(body.revision)
      || (body.text !== null && (typeof body.text !== "string" || !body.text.trim() || body.text.length > 100_000))) {
      return c.json({ error: "Invalid queue change." }, 400);
    }
    return respond(c, async () => {
      await queue.change(c.req.param("threadId"), body.id, body.revision, body.text ?? undefined);
      return { updated: true };
    });
  });
}

module.exports = { createQueueClient, createDesktopQueue, installDesktopQueueRoutes, resolveCodexBinary, getQueueMessage };
