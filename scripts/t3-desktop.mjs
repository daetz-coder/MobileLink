import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { WebSocket } from "ws";

const iso = (seconds) => new Date((seconds ?? 0) * 1000).toISOString();
const source = { createdBy: "user", creationSource: "provider" };
const projectId = (cwd) =>
  createHash("sha256")
    .update(cwd || homedir())
    .digest("hex");
let sequence = Date.now();
export const nextSequence = () => ++sequence;

// Each mobile connection owns a regular client of the already-running Mac daemon.
export function desktopClient(onEvent = () => {}, onClosed = () => {}) {
  const path = join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "app-server-control",
    "app-server-control.sock",
  );
  const socket = new WebSocket("ws+unix://localhost" + path + ":/rpc", {
    maxPayload: 256 * 1024 * 1024,
    handshakeTimeout: 5000,
  });
  let id = 0;
  const pending = new Map();
  function send(method, params) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Error("Mac request timed out: " + method));
      }, 45000);
      pending.set(requestId, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ id: requestId, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(error);
      }
    });
  }
  const ready = new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("close", () => reject(Error("Mac disconnected")));
    socket.once("open", () =>
      send("initialize", {
        clientInfo: { name: "mobilecodex_t3", version: "1" },
        capabilities: { experimentalApi: true },
      }).then(() => {
        socket.send(JSON.stringify({ method: "initialized" }));
        resolve();
      }, reject),
    );
  });
  ready.catch(() => {});
  socket.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.method) {
      onEvent(m);
      return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    if (m.error) p.reject(Object.assign(Error(m.error.message), { rpcError: true }));
    else p.resolve(m.result);
  });
  socket.on("close", () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error("Mac disconnected"));
    }
    pending.clear();
    onClosed();
  });
  return {
    call: async (method, params) => {
      await ready;
      return send(method, params);
    },
    close: () => socket.terminate(),
    respond: (id, result) => socket.send(JSON.stringify({ id, result })),
  };
}

export function threadShell(t, archived = false, defaultModel = "default") {
  const active = t.status?.type === "active";
  const providerInstanceId = t.providerInstanceId || "codex";
  return {
    ...source,
    id: t.id,
    projectId: projectId(t.cwd),
    title: t.name || t.preview?.trim() || t.id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: t.model || defaultModel },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: t.gitInfo?.branch || null,
    worktreePath: t.cwd || null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: t.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: null,
    status: active ? "running" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: iso(t.updatedAt),
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: iso(t.createdAt),
    updatedAt: iso(t.updatedAt),
    archivedAt: archived ? iso(t.updatedAt) : null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}

// Terminal turn times are immutable until the desktop reports new activity.
const recentTurnTimes = new Map();

export async function shellSnapshot(client, archived = false, defaultModel, queue) {
  const threads = [],
    projects = new Map();
  let cursor;
  do {
    const page = await client.call("thread/list", {
      cursor,
      limit: 100,
      archived,
      sortKey: "updated_at",
    });
    for (const t of page.data) {
      const row = threadShell(t, archived, defaultModel);
      threads.push(row);
      if (!projects.has(row.projectId))
        projects.set(row.projectId, {
          id: row.projectId,
          title: basename(t.cwd || homedir()) || "/",
          workspaceRoot: t.cwd || homedir(),
          defaultModelSelection: null,
          scripts: [],
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
    }
    cursor = page.nextCursor;
  } while (cursor);
  // thread/list is ordered by last activity. Request timestamps without message bodies.
  const timedRows = threads.filter(
    (row, index) => row.status === "running" || (!archived && index < 10),
  );
  await Promise.all([
    queue?.counts(threads.map(thread => thread.id)).then(counts => {
      for (const thread of threads) {
        const count = counts.get(thread.id);
        if (count !== undefined) thread.queuedMessageCount = count;
      }
    }).catch(() => {}),
    ...timedRows.map(async (row) => {
      const cached = recentTurnTimes.get(row.id);
      if (row.status === "idle" && cached?.updatedAt === row.updatedAt) {
        Object.assign(row, cached.timing);
        return;
      }
      const page = await client
        .call("thread/turns/list", {
          threadId: row.id,
          limit: 1,
          itemsView: "notLoaded",
        })
        .catch(() => null);
      const turn = page?.data[0];
      if (!turn) return;
      const active = turn.status === "inProgress";
      const terminal = ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(turn.status);
      const timing = {
        ...(row.status === "idle" && terminal ? { status: turn.status } : {}),
        latestRunId: turn.id,
        latestRunStartedAt: turn.startedAt == null ? null : iso(turn.startedAt),
        latestRunCompletedAt: turn.completedAt == null ? null : iso(turn.completedAt),
      };
      const cacheable = !active && row.status === "idle";
      Object.assign(row, timing);
      if (active && row.status === "running") row.activeRunId = turn.id;
      if (cacheable) {
        recentTurnTimes.set(row.id, { updatedAt: row.updatedAt, timing });
        if (recentTurnTimes.size > 32) recentTurnTimes.delete(recentTurnTimes.keys().next().value);
      } else recentTurnTimes.delete(row.id);
    }),
  ]);
  return {
    schemaVersion: 1,
    snapshotSequence: nextSequence(),
    threads,
    projects: [...projects.values()],
    archivedThreads: [],
  };
}

export function queueRunId(q) {
  // Bind a queued edit to precisely the revision displayed on the handset.
  return "queue:" + q.id + ":" + (q.revision || "legacy");
}

export function projectTurns(t, turns, queued, defaultModel, { deferMedia = false } = {}) {
  const thread = threadShell(t, false, defaultModel);
  const p = { thread, updatedAt: thread.updatedAt };
  for (const key of [
    "runs",
    "attempts",
    "nodes",
    "subagents",
    "providerSessions",
    "providerThreads",
    "providerTurns",
    "runtimeRequests",
    "messages",
    "plans",
    "turnItems",
    "checkpointScopes",
    "checkpoints",
    "contextHandoffs",
    "contextTransfers",
    "visibleTurnItems",
  ])
    p[key] = [];
  function run(id, status, userMessageId, startedAt, completedAt, extra = {}) {
    p.runs.push({
      id,
      threadId: t.id,
      ordinal: p.runs.length + 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: startedAt,
      startedAt,
      completedAt,
      checkpointId: null,
      contextHandoffId: null,
      ...extra,
    });
  }
  for (const turn of turns) {
    const started = turn.startedAt == null ? thread.createdAt : iso(turn.startedAt);
    const ended = turn.completedAt == null ? null : iso(turn.completedAt);
    const status = turn.status === "inProgress" ? "running" : turn.status;
    run(
      turn.id,
      status,
      turn.items.find((i) => i.type === "userMessage")?.clientId ||
        turn.items.find((i) => i.type === "userMessage")?.id ||
        turn.id,
      started,
      ended,
    );
    thread.latestRunId = turn.id;
    thread.activeRunId = status === "running" ? turn.id : null;
    for (const raw of turn.items) {
      const ordinal = p.turnItems.length;
      const base = {
        id: raw.id,
        threadId: t.id,
        runId: turn.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: raw.nativeItemRef ?? null,
        parentItemId: null,
        ordinal,
        status:
          raw.status === "failed"
            ? "failed"
            : raw.status === "inProgress"
              ? "running"
              : "completed",
        title: null,
        startedAt: started,
        completedAt: ended,
        updatedAt: ended || started,
      };
      let item;
      if (raw.type === "userMessage" || raw.type === "agentMessage") {
        const user = raw.type === "userMessage";
        const text = user
          ? raw.content.map((x) => (x.type === "text" ? x.text : JSON.stringify(x))).join("\n")
          : raw.text;
        const streaming = raw.streaming ?? (!user && status === "running" && raw === turn.items.at(-1));
        const messageId = (user && raw.clientId) || raw.id;
        const msg = {
          ...source,
          id: messageId,
          threadId: t.id,
          runId: turn.id,
          nodeId: null,
          role: user ? "user" : "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: started,
          updatedAt: ended || started,
        };
        p.messages.push(msg);
        item = {
          ...base,
          ...source,
          type: user ? "user_message" : "assistant_message",
          messageId,
          text,
          attachments: [],
          streaming,
          inputIntent: "turn_start",
        };
      } else if (raw.type === "reasoning") {
        item = {
          ...base,
          type: "reasoning",
          text: [...(raw.summary || []), ...(raw.content || [])].join("\n"),
          streaming: false,
        };
      } else if (raw.type === "commandExecution") {
        item = {
          ...base,
          type: "command_execution",
          input: raw.command || "",
          output: raw.aggregatedOutput || "",
          ...(Number.isInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
        };
      } else if (raw.type === "fileChange" && raw.changes?.length) {
        item = {
          ...base,
          type: "file_change",
          fileName: raw.changes[0].path,
          changes: raw.changes.map((change) => ({
            path: change.path,
            operation: change.kind?.type || "update",
          })),
          diffStr: raw.changes.map((change) => change.diff || "").join("\n"),
          ...(typeof raw.oldStr === "string" ? { oldStr: raw.oldStr } : {}),
          ...(typeof raw.newStr === "string" ? { newStr: raw.newStr } : {}),
        };
      } else {
        let output = raw.type === "harnessTool" ? raw.output : raw;
        if (deferMedia && raw.type === "imageGeneration" && typeof raw.result === "string") {
          // Keep the tool record and saved-file reference. Full transcripts retain the image bytes.
          const { result, ...metadata } = raw;
          output = metadata;
        }
        item = {
          ...base,
          type: "dynamic_tool",
          toolName: raw.tool || raw.type,
          input: raw.arguments || {},
          output,
        };
      }
      p.turnItems.push(item);
      p.visibleTurnItems.push({
        position: ordinal,
        visibility: "local",
        sourceThreadId: t.id,
        sourceItemId: item.id,
        item,
      });
    }
  }
  for (const [i, q] of queued.entries()) {
    const id = queueRunId(q);
    const messageId = q.clientUserMessageId || "queued-message:" + q.id;
    run(id, "queued", messageId, thread.updatedAt, null, { queuePosition: i + 1, startedAt: null });
    p.messages.push({
      ...source,
      id: messageId,
      threadId: t.id,
      runId: id,
      nodeId: null,
      role: "user",
      text: q.text,
      attachments: [],
      streaming: false,
      createdAt: thread.updatedAt,
      updatedAt: thread.updatedAt,
    });
  }
  return p;
}

export async function detailSnapshot(
  client,
  queue,
  id,
  defaultModel,
  { bounded = false, cursor = null, deferMedia = false } = {},
) {
  function readPage(pageCursor) {
    // Modern phones open at the newest turn; history requests amortize transport over four.
    const limit = !bounded ? 16 : deferMedia && !pageCursor ? 1 : 4;
    return client.call("thread/turns/list", {
      threadId: id, cursor: pageCursor, itemsView: "full", limit,
    }).catch(async (error) => {
      if (pageCursor || !/list_turns is not supported|method not found/i.test(error.message))
        throw error;
      const { thread: legacy } = await client.call("thread/read", {
        threadId: id, includeTurns: true,
      });
      return { data: [...legacy.turns].reverse(), nextCursor: null };
    });
  }
  const [{ thread }, queued, firstPage] = await Promise.all([
    client.call("thread/read", { threadId: id, includeTurns: false }),
    queue.list(id),
    readPage(cursor),
  ]);
  const turns = [...firstPage.data];
  cursor = firstPage.nextCursor;
  while (!bounded && cursor) {
    const page = await readPage(cursor);
    turns.push(...page.data);
    cursor = page.nextCursor;
  }
  const projection = projectTurns(thread, turns.reverse(), queued, defaultModel, { deferMedia });
  return {
    snapshotSequence: nextSequence(),
    projection,
    historyCursor: cursor || null,
    hasMoreHistory: Boolean(cursor),
    latestLocalTurnOrdinal: projection.turnItems.at(-1)?.ordinal ?? null,
  };
}

export async function dispatch(client, queue, c) {
  const { threadId } = c;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(threadId))
    throw Error("Invalid thread ID");
  if (c.type === "thread.visit") return;
  if (c.type === "queued-run.edit" || c.type === "queued-run.cancel") {
    const match = /^queue:(.+):([a-f0-9]{64})$/.exec(c.runId);
    if (!match) throw Error("This queue item is read-only.");
    if (c.type === "queued-run.edit" && (!c.text?.trim() || c.attachments?.length))
      throw Error("A text edit is required.");
    await queue.change(
      threadId,
      match[1],
      match[2],
      c.type === "queued-run.edit" ? c.text : undefined,
    );
  } else if (c.type === "message.dispatch") {
    if (c.attachments?.length || c.context?.records?.length)
      throw Error("This connection supports text messages only.");
    if (!c.text?.trim()) throw Error("Message is empty.");
    const input = [{ type: "text", text: c.text }];
    if (c.dispatchMode.type === "queue_after_active" || c.explicitQueue) {
      await queue.add(threadId, c.messageId, input);
    } else {
      await client.call("thread/resume", { threadId, excludeTurns: true });
      if (c.dispatchMode.type === "steer_active")
        await client.call("turn/steer", {
          threadId,
          expectedTurnId: c.dispatchMode.targetRunId,
          input,
        });
      else if (c.dispatchMode.type === "start_immediately") {
        if (c.deliveryIntent === "steer") {
          const active = (await client.call("thread/turns/list", { threadId, limit: 1 })).data.find(
            (t) => t.status === "inProgress",
          );
          if (!active) throw Error("The turn has ended. Send a new message instead.");
          await client.call("turn/steer", { threadId, expectedTurnId: active.id, input });
        } else {
          if (c.deliveryIntent === "restart" || c.freshContext)
            throw Error("This action needs the desktop client.");
          await client.call("turn/start", {
            threadId,
            input,
            clientUserMessageId: c.messageId,
            ...(c.modelSelection?.model && c.modelSelection.model !== "default"
              ? { model: c.modelSelection.model }
              : {}),
          });
        }
      } else throw Error("Unsupported delivery mode: " + c.dispatchMode.type);
    }
  } else if (c.type === "run.interrupt" || c.type === "thread.stop") {
    const turnId =
      c.runId ||
      (await client.call("thread/turns/list", { threadId, limit: 1 })).data.find(
        (t) => t.status === "inProgress",
      )?.id;
    if (turnId) await client.call("turn/interrupt", { threadId, turnId });
  } else if (c.type === "thread.archive" || c.type === "thread.unarchive") {
    await client.call(c.type.replace(".", "/"), { threadId });
  } else if (c.type === "thread.metadata.update" && c.title?.trim()) {
    await client.call("thread/name/set", { threadId, name: c.title.trim() });
  } else throw Error("Unsupported desktop operation: " + c.type);
}
