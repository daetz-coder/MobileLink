import { applyCodexPermissions, codexMode, codexPermissions, observeCodexPermissions } from "./codex-permissions.mjs";
import { createTurnReceipts } from "./turn-receipts.mjs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { desktopImageAttachments, desktopToolOutput } from "./thread-media.mjs";
import { withAttachmentPaths } from "./thread-uploads.mjs";

const iso = (seconds) => new Date((seconds ?? 0) * 1000).toISOString();
const source = { createdBy: "user", creationSource: "provider" };
const agentParentId = (thread) =>
  thread.parentThreadId ?? thread.source?.subAgent?.thread_spawn?.parent_thread_id ?? null;
const projectId = (cwd) =>
  createHash("sha256")
    .update(cwd || homedir())
    .digest("hex");
let sequence = Date.now();
export const nextSequence = () => ++sequence;

// Request-only callers share one long-lived client of the already-running Mac daemon; callers
// that subscribe to events keep a dedicated socket.
const desktopPoolKey = Symbol("desktopPoolKey");
let pooledDesktop;
export function desktopClient(onEvent, onClosed) {
  if (onEvent === undefined && onClosed === undefined) return acquireDesktop();
  return createDesktopConnection(onEvent ?? (() => {}), onClosed ?? (() => {}));
}

export function acquireDesktop() {
  if (!pooledDesktop || pooledDesktop.closed) {
    const state = { closed: false, leases: 0, idle: undefined, connection: undefined };
    state.connection = createDesktopConnection(() => {}, () => {
      state.closed = true;
      if (pooledDesktop === state) pooledDesktop = undefined;
    });
    pooledDesktop = state;
  }
  const state = pooledDesktop;
  state.leases += 1;
  let released = false;
  return {
    [desktopPoolKey]: state.connection,
    call: (method, params, options) => state.connection.call(method, params, options),
    respond: (id, result) => state.connection.respond(id, result),
    close: () => {
      if (released) return;
      released = true;
      state.leases -= 1;
      if (state.leases > 0) return;
      clearTimeout(state.idle);
      state.idle = setTimeout(() => {
        if (state.leases > 0) return;
        state.connection.close();
        state.closed = true;
        if (pooledDesktop === state) pooledDesktop = undefined;
      }, 60_000);
      state.idle.unref?.();
    },
  };
}

function createDesktopConnection(onEvent, onClosed) {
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
  function send(method, params, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      // ws buffers silently on a closed socket, which would leave the caller
      // waiting for the 45 s timeout. Nothing was sent, so fail fast and let
      // queue retries treat it as unsent work.
      if (socket.readyState !== WebSocket.OPEN) {
        reject(Object.assign(Error("Mac disconnected"), { deliveryUnsent: true }));
        return;
      }
      const requestId = ++id;
      const delay = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45000;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(Error("Mac request timed out: " + method));
      }, delay);
      timer.unref?.();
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
    socket.on("error", (error) => {
      reject(error);
      socket.terminate();
    });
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
  ready.catch(() => {
    // A failed initialize leaves the socket open, so the pooled client would keep
    // handing out a connection that rejects every call. Closing it notifies onClosed
    // and lets the next acquire start a fresh connection.
    try { socket.terminate() } catch {}
  });
  socket.on("message", (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      socket.terminate();
      return;
    }
    if (m?.method) {
      try {
        if (m.method === "thread/settings/updated")
          observeCodexPermissions(m.params.threadId, m.params.threadSettings);
        onEvent(m);
      } catch (error) {
        console.error("Desktop event handler failed:", error);
      }
      return;
    }
    const p = pending.get(m?.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(m.id);
    if (m.error) p.reject(Object.assign(Error(m.error.message || "RPC error"), { rpcError: true }));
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
    call: async (method, params, options) => {
      try {
        await ready;
      } catch (error) {
        // Nothing was written for this request yet, so callers can retry it as new work.
        if (error && typeof error === "object") error.deliveryUnsent = true;
        throw error;
      }
      const result = await send(method, params, options?.timeoutMs);
      if (method === "thread/list") applyCodexPermissions(result.data);
      if (method === "thread/read" && result.thread) applyCodexPermissions([result.thread]);
      if (method === "thread/resume" || method === "thread/start")
        observeCodexPermissions(result.thread?.id, result);
      return result;
    },
    close: () => socket.terminate(),
    respond: (id, result) => {
      if (socket.readyState !== WebSocket.OPEN) throw Error("Mac disconnected");
      socket.send(JSON.stringify({ id, result }));
    },
  };
}

export function threadShell(t, archived = false, defaultModel = "default") {
  const active = t.status?.type === "active";
  const providerInstanceId = t.providerInstanceId || "codex";
  const parentThreadId = agentParentId(t);
  return {
    ...source,
    id: t.id,
    projectId: projectId(t.cwd),
    title: t.name || t.agentNickname || t.preview?.trim() || t.id,
    providerInstanceId,
    modelSelection: {
      instanceId: providerInstanceId, model: t.model || defaultModel,
      ...(t.reasoningEffort ? { options: [{ id: "reasoningEffort", value: t.reasoningEffort }] } : {}),
    },
    runtimeMode: t.runtimeMode ?? codexMode(t) ?? "approval-required",
    ...(t.runtimeModeInherited ? { runtimeModeInherited: true } : {}),
    interactionMode: "default",
    branch: t.gitInfo?.branch || null,
    worktreePath: t.cwd || null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: parentThreadId ? (t.sessionId && t.sessionId !== t.id ? t.sessionId : parentThreadId) : t.id,
      parentThreadId, relationshipToParent: parentThreadId ? "subagent" : null,
    },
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
const timingAttempts = new Map();
const activeTimedThreads = new Set();
const activeTimedSince = new Map();
const subagentCountCache = new WeakMap();

async function applyActiveSubagentCounts(client, threads) {
  const listed = new Map(threads
    .filter((thread) => thread.lineage.relationshipToParent !== "subagent")
    .map((thread) => [thread.id, thread]));
  const cacheKey = client[desktopPoolKey] ?? client;
  const cached = subagentCountCache.get(cacheKey);
  const hasRunning = threads.some((thread) => thread.status === "running");
  const ttl = hasRunning ? 2_000 : 6_000;
  let children;
  if (cached && Date.now() - cached.at < ttl) {
    children = cached.children;
  } else {
    children = new Map();
    let cursor;
    do {
      // Codex's normal thread catalog omits its provider-native children.
      const page = await client.call("thread/loaded/list", { cursor, limit: 100 });
      const candidates = page.data.filter((id) => !listed.has(id));
      for (let index = 0; index < candidates.length; index += 16) {
        await Promise.all(candidates.slice(index, index + 16).map(async (threadId) => {
          const result = await client.call("thread/read", { threadId, includeTurns: false }).catch(() => null);
          if (result?.thread && agentParentId(result.thread)) children.set(threadId, result.thread);
        }));
      }
      cursor = page.nextCursor;
    } while (cursor);
    subagentCountCache.set(cacheKey, { at: Date.now(), children });
  }
  for (const child of children.values()) {
    if (child.status?.type !== "active") continue;
    const visited = new Set([child.id]);
    let parentId = agentParentId(child);
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = listed.get(parentId);
      if (parent) {
        parent.activeSubagentCount = (parent.activeSubagentCount ?? 0) + 1;
        parent.pendingBackgroundTasks = [
          ...(parent.pendingBackgroundTasks ?? []),
          {
            taskId: child.id,
            kind: "subagent",
            childThreadId: child.id,
            ...(child.name ? { description: child.name } : {}),
          },
        ];
        break;
      }
      const ancestor = children.get(parentId);
      parentId = ancestor ? agentParentId(ancestor) : child.sessionId;
    }
  }
}

export async function shellSnapshot(client, archived = false, defaultModel, queue, { indexed = false, onDeferredCounts } = {}) {
  const threads = [],
    projects = new Map();
  let cursor;
  do {
    const page = await client.call("thread/list", {
      cursor,
      limit: 100,
      archived,
      sortKey: "updated_at",
      // Omission limits the list to the daemon's current model provider.
      modelProviders: [],
      ...(indexed ? { useStateDbOnly: true } : {}),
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
  // Probe a bounded batch of uncached rows on every refresh. A failed probe
  // must not permanently starve later rows, even on a busy desktop.
  let extra = 0;
  const timedRows = threads.filter((row, index) => {
    if (row.status === "running") {
      activeTimedThreads.add(row.id);
      if (activeTimedThreads.size > 1024) activeTimedThreads.delete(activeTimedThreads.values().next().value);
      return true;
    }
    if (activeTimedThreads.has(row.id)) return true;
    const cached = recentTurnTimes.get(row.id);
    if (cached?.updatedAt === row.updatedAt) {
      Object.assign(row, cached.timing);
      return false;
    }
    if (archived) return false;
    if (index < 10) return true;
    // Recent failures need timely notifications. Backfill older history more
    // slowly, and bound it to the size of the timing cache to avoid churn.
    if (index >= 1024) return false;
    if (Date.parse(row.updatedAt) < Date.now() - 86400_000 && extra >= 2) return false;
    const lastAttempt = timingAttempts.get(row.id);
    if (lastAttempt && Date.now() - lastAttempt < 30_000) return false;
    if (extra++ >= 12) return false;
    timingAttempts.set(row.id, Date.now());
    if (timingAttempts.size > 2048) timingAttempts.delete(timingAttempts.keys().next().value);
    return true;
  });
  const activeQueueIds = new Set(threads.filter((row) => row.status === "running").map((row) => row.id));
  let timedIndex = 0;
  const timedConcurrency = Math.min(6, timedRows.length);
  async function loadTimedRows() {
    while (timedIndex < timedRows.length) {
      const row = timedRows[timedIndex++];
      const page = await client
        .call("thread/turns/list", {
          threadId: row.id,
          limit: 1,
          itemsView: "notLoaded",
        })
        .catch(() => null);
      if (!page) {
        const since = activeTimedSince.get(row.id);
        if (since == null) activeTimedSince.set(row.id, Date.now());
        else if (Date.now() - since > 10 * 60_000) {
          activeTimedThreads.delete(row.id);
          activeTimedSince.delete(row.id);
        }
        continue;
      }
      activeTimedSince.delete(row.id);
      const turn = page.data[0];
      if (!turn) continue;
      timingAttempts.delete(row.id);
      const active = turn.status === "inProgress";
      const terminal = ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(turn.status);
      const timing = {
        ...(active ? { status: "running" } : row.status === "idle" && terminal ? { status: turn.status } : {}),
        ...(turn.status === "failed" && turn.error?.message ? { lastError: turn.error.message } : {}),
        latestRunId: turn.id,
        latestRunStartedAt: turn.startedAt == null ? null : iso(turn.startedAt),
        latestRunCompletedAt: active || turn.completedAt == null ? null : iso(turn.completedAt),
      };
      const cacheable = !active && row.status === "idle";
      Object.assign(row, timing);
      if (active) row.activeRunId = turn.id;
      if (!active && row.status !== "running") {
        activeTimedThreads.delete(row.id);
        activeTimedSince.delete(row.id);
      }
      if (cacheable) {
        recentTurnTimes.set(row.id, { updatedAt: row.updatedAt, timing });
        if (recentTurnTimes.size > 1024) recentTurnTimes.delete(recentTurnTimes.keys().next().value);
      } else recentTurnTimes.delete(row.id);
    }
  }
  await Promise.all([
    !archived && threads.length > 0 && applyActiveSubagentCounts(client, threads).catch(() => {}),
    queue?.counts(threads.map(thread => thread.id), { activeIds: activeQueueIds, onDeferredCounts }).then(counts => {
      for (const thread of threads) {
        const count = counts.get(thread.id);
        if (count !== undefined) thread.queuedMessageCount = count;
      }
    }).catch(() => {}),
    ...Array.from({ length: timedConcurrency }, () => loadTimedRows()),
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

const agentStatuses = {
  pendingInit: "pending", pending_init: "pending", pending: "pending",
  started: "running", running: "running", inProgress: "running", in_progress: "running", working: "running",
  waiting: "waiting",
  completed: "completed", interrupted: "interrupted", errored: "failed",
  failed: "failed", shutdown: "cancelled", notFound: "cancelled",
};

function subagentUpdates(raw) {
  if (raw.type === "subAgentActivity") {
    return [{
      id: raw.agentThreadId, childThreadId: raw.agentThreadId, title: raw.agentPath,
      status: agentStatuses[raw.kind], model: raw.model, effort: raw.reasoningEffort,
    }];
  }
  if (raw.type === "collabAgentToolCall") {
    const isSpawn = raw.tool === "spawnAgent";
    const receivers = new Set([...(raw.receiverThreadIds ?? []), ...Object.keys(raw.agentsStates ?? {})]);
    receivers.delete(raw.senderThreadId);
    if (isSpawn && !receivers.size) receivers.add(null);
    return [...receivers].map((id) => {
      const state = raw.agentsStates?.[id];
      return {
        id: id ?? raw.id, childThreadId: id,
        ...(isSpawn ? { prompt: raw.prompt, model: raw.model, effort: raw.reasoningEffort } : {}),
        status: agentStatuses[state?.status] ??
          (isSpawn
            ? raw.status === "failed" ? "failed" : id ? "running" : "pending"
            : raw.status === "inProgress" ? "running" : raw.status === "failed" ? "failed" : undefined),
        result: state?.message,
      };
    });
  }
  return raw.type === "providerSubagent" ? [{
    id: raw.id, childThreadId: raw.childThreadId ?? null, title: raw.title, prompt: raw.prompt, model: raw.model,
    status: raw.status === "inProgress" ? "running" : raw.status, result: raw.output,
  }] : null;
}

export function projectTurns(t, turns, queued, defaultModel) {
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
  const agents = new Map();
  for (const turn of turns) {
    const started = turn.startedAt == null ? thread.createdAt : iso(turn.startedAt);
    const ended = turn.completedAt == null ? null : iso(turn.completedAt);
    const status = turn.status === "inProgress" ? "running" : turn.status;
    const userMsg = turn.items.find((i) => i.type === "userMessage");
    run(
      turn.id,
      status,
      userMsg?.clientId || userMsg?.id || turn.id,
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
            : raw.status === "interrupted"
              ? "interrupted"
              : raw.status === "inProgress"
                ? "running"
                : "completed",
        title: null,
        startedAt: raw.at ?? started,
        completedAt: ended,
        updatedAt: raw.at ?? ended ?? started,
      };
      const updates = subagentUpdates(raw);
      if (updates !== null) {
        for (const update of updates) {
          if (!update.id || (update.childThreadId &&
              [t.id, thread.lineage.parentThreadId].includes(update.childThreadId))) continue;
          let agent = agents.get(update.id);
          const childThreadId = update.childThreadId ?? null;
          if (!agent && childThreadId && raw.type !== "providerSubagent") {
            const pending = [...agents.entries()].find(([, entry]) =>
              entry.record.runId === turn.id && entry.record.childThreadId === null &&
              (!update.prompt || !entry.record.prompt || entry.record.prompt === update.prompt));
            if (pending) {
              const [oldKey, existing] = pending;
              agents.delete(oldKey);
              agents.set(update.id, existing);
              agent = existing;
            }
          }
          const at = raw.at ?? base.updatedAt;
          const itemStart = Number.isFinite(raw.startedAtMs) ? new Date(raw.startedAtMs).toISOString() : started;
          const itemEnd = Number.isFinite(raw.completedAtMs) ? new Date(raw.completedAtMs).toISOString() : at;
          if (!agent) {
            // A bounded page may start with an interaction, after the spawn.
            if (!update.status && raw.type === "subAgentActivity" && raw.kind === "interacted")
              update.status = "idle";
            if (!update.status) continue;
            const itemId = raw.id + ":subagent:" + update.id;
            const provider = thread.providerInstanceId;
            const record = {
              id: "subagent:" + update.id, threadId: t.id, runId: turn.id,
              parentNodeId: turn.id, createdBy: "agent", origin: "provider_native",
              driver: provider, providerInstanceId: provider, providerThreadId: null,
              childThreadId, nativeTaskRef: null, model: null, title: null,
              prompt: "", result: null, startedAt: itemStart, completedAt: null,
            };
            const item = {
              ...base, id: itemId, ordinal: p.turnItems.length, type: "subagent",
              subagentId: record.id, origin: record.origin, driver: provider,
              providerInstanceId: provider, childThreadId, startedAt: itemStart,
            };
            agent = { record, item };
            agents.set(update.id, agent);
            p.subagents.push(record);
            p.turnItems.push(item);
            p.visibleTurnItems.push({
              position: item.ordinal, visibility: "local", sourceThreadId: t.id, sourceItemId: itemId, item,
            });
          }
          const { record, item } = agent;
          const agentStatus = update.status ?? record.status;
          const running = ["pending", "running", "waiting"].includes(agentStatus);
          const completedAt = running || agentStatus === "idle" ? null :
            record.status === agentStatus ? record.completedAt : itemEnd;
          Object.assign(record, {
            childThreadId: childThreadId ?? record.childThreadId,
            title: update.title || record.title,
            model: update.model || record.model,
            prompt: update.prompt || record.prompt,
            result: update.result || record.result,
            status: agentStatus, updatedAt: at,
            completedAt,
          });
          if (record.model && update.effort) record.modelSelection = {
            instanceId: thread.providerInstanceId, model: record.model,
            options: [{ id: "reasoningEffort", value: update.effort }],
          };
          Object.assign(item, {
            childThreadId: record.childThreadId,
            title: record.title, prompt: record.prompt, result: record.result,
            status: record.status,
            completedAt: record.completedAt, updatedAt: at,
          });
        }
        continue;
      }
      let item;
      const attachments = desktopImageAttachments(t.id, turn.id, raw);
      if (raw.type === "userMessage" || raw.type === "agentMessage" ||
          (raw.type === "imageGeneration" && attachments.length > 0)) {
        const user = raw.type === "userMessage";
        const text = user
          ? (Array.isArray(raw.content) ? raw.content : []).flatMap((part) =>
              part.type === "text" ? [part.text] :
                ["image", "localImage"].includes(part.type) ? [] : [JSON.stringify(part)],
            ).join("\n")
          : raw.text ?? "";
        const streaming = raw.type !== "imageGeneration" &&
          (raw.streaming ?? (!user && status === "running" && raw === turn.items.at(-1)));
        const messageId = (user && raw.clientId) || raw.id;
        const msg = {
          ...source,
          id: messageId,
          threadId: t.id,
          runId: turn.id,
          nodeId: null,
          role: user ? "user" : "assistant",
          text,
          attachments,
          streaming,
          createdAt: raw.at ?? started,
          updatedAt: raw.at ?? ended ?? started,
        };
        p.messages.push(msg);
        item = {
          ...base,
          ...source,
          type: user ? "user_message" : "assistant_message",
          messageId,
          text,
          attachments,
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
        const { result, ...imageMetadata } = raw.type === "imageGeneration" ? raw : {};
        item = {
          ...base,
          type: "dynamic_tool",
          toolName: raw.type === "imageView" ? "view_image" :
            raw.server && raw.tool ? `${raw.server}.${raw.tool}` : raw.tool || raw.type,
          input: raw.arguments || {},
          ...(raw.type === "imageView" && typeof raw.path === "string" && raw.path.trim()
            ? { viewedImagePath: raw.path } : {}),
          output: raw.type === "imageGeneration" ? imageMetadata : desktopToolOutput(raw),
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
  const childRun = thread.lineage.relationshipToParent === "subagent" ? p.runs.at(-1) : null;
  if (childRun) {
    const id = "native-root:" + childRun.id;
    p.nodes.push({
      id, rootNodeId: id, threadId: t.id, runId: null, parentNodeId: null,
      kind: "root_turn", status: childRun.status, countsForRun: false,
      providerThreadId: null, providerTurnId: null, nativeItemRef: null,
      runtimeRequestId: null, checkpointScopeId: null,
      startedAt: childRun.startedAt, completedAt: childRun.completedAt,
    });
  }
  for (const [i, q] of queued.entries()) {
    const id = queueRunId(q);
    const messageId = q.clientUserMessageId || "queued-message:" + q.id;
    const requestedAt = q.requestedAt ?? thread.updatedAt;
    run(id, "queued", messageId, requestedAt, null, {
      queuePosition: i + 1,
      startedAt: null,
      queueCanEdit: q.editable,
      queueCanSteer: q.canSteer,
    });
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
      createdAt: requestedAt,
      updatedAt: requestedAt,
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
    // Include the preceding exchange on mobile; history requests amortize transport over four.
    const limit = !bounded ? 16 : deferMedia && !pageCursor ? 2 : 4;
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
    queue.list(id).catch(() => []),
    readPage(cursor),
  ]);
  const turns = [...firstPage.data];
  const seen = new Set([cursor]);
  cursor = firstPage.nextCursor;
  while (!bounded && cursor) {
    if (seen.has(cursor)) throw Error("Codex repeated a thread history cursor");
    seen.add(cursor);
    const page = await readPage(cursor);
    turns.push(...page.data);
    cursor = page.nextCursor;
  }
  const projection = projectTurns(thread, turns.reverse(), queued, defaultModel);
  return {
    snapshotSequence: nextSequence(),
    projection,
    historyCursor: cursor || null,
    hasMoreHistory: Boolean(cursor),
    latestLocalTurnOrdinal: projection.turnItems.at(-1)?.ordinal ?? null,
  };
}

const defaultReceipts = createTurnReceipts();

export async function dispatch(client, queue, c, attachments, receipts = defaultReceipts) {
  const { threadId } = c;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(threadId))
    throw Error("Invalid thread ID");
  if (c.type === "thread.visit") return;
  if (c.type === "thread.model-selection.set" || c.type === "thread.runtime-mode.set") {
    const permissions = c.type === "thread.runtime-mode.set" ? codexPermissions(c.runtimeMode) : null;
    const { thread } = await client.call("thread/read", { threadId, includeTurns: false });
    if (thread?.id !== threadId) throw Error("Conversation is unavailable.");
    if (thread.status?.type === "notLoaded") {
      await client.call("thread/resume", { threadId, excludeTurns: true });
    }
    if (permissions) {
      await client.call("thread/settings/update", { threadId, ...permissions });
      return;
    }
    const { model, options } = c.modelSelection;
    const effort = options?.find((option) => option.id === "reasoningEffort")?.value;
    await client.call("thread/settings/update", { threadId, model, effort });
    return;
  }
  if (
    ["queued-run.edit", "queued-run.cancel", "queued-run.start", "queued-message.promote-to-steer"].includes(c.type)
  ) {
    const promote = c.type === "queued-message.promote-to-steer";
    const match = /^queue:(.+):([a-f0-9]{64})$/.exec(promote ? c.queuedRunId : c.runId);
    if (!match) throw Error("This queue item is read-only.");
    if (c.type === "queued-run.edit" && (!c.text?.trim() || c.attachments?.length))
      throw Error("A text edit is required.");
    if (promote && !c.targetRunId) throw Error("This message needs an active turn.");
    await queue.change(
      threadId,
      match[1],
      match[2],
      c.type === "queued-run.edit" ? c.text : undefined,
      promote
        ? { kind: "steer", targetRunId: c.targetRunId }
        : c.type === "queued-run.start" ? { kind: "start" } : undefined,
    );
  } else if (c.type === "message.dispatch") {
    if (c.freshContext) throw Error("Starting a fresh provider session here requires the desktop client.");
    if ((c.attachments?.length && !attachments) || c.context?.records?.length)
      throw Error("This connection cannot send these attachments or context records.");
    const text = withAttachmentPaths(c.text, attachments?.files);
    const input = [
      ...(text?.trim() ? [{ type: "text", text }] : []),
      ...(attachments?.images ?? []).map(({ path }) => ({ type: "localImage", path })),
    ];
    if (!input.length) throw Error("Message is empty.");
    const mode = c.dispatchMode?.type;
    const latestTurn = async () => (await client.call("thread/turns/list", { threadId, limit: 1 }))?.data?.[0];
    // A retry can follow a lost response for a turn the daemon already started.
    const messageInTurn = (turn) => typeof c.messageId === "string" && c.messageId.length > 0 &&
      Array.isArray(turn?.items) && turn.items.some(
        (item) => item?.type === "userMessage" &&
          (item.clientId === c.messageId || item.id === c.messageId),
      );
    const effort = c.modelSelection?.options?.find((option) => option.id === "reasoningEffort")?.value;
    const deliver = (method, payload) => receipts(client, c, () => client.call(method, payload));
    const startMessage = async () => {
      await deliver("turn/start", {
        threadId,
        input,
        clientUserMessageId: c.messageId,
        ...(c.modelSelection?.model && c.modelSelection.model !== "default" ? { model: c.modelSelection.model } : {}),
        ...(typeof effort === "string" ? { effort } : {}),
      });
    };
    if (mode === "queue_after_active" || c.explicitQueue) {
      const requestedModel = c.modelSelection?.model && c.modelSelection.model !== "default"
        ? c.modelSelection.model : null;
      if (requestedModel || typeof effort === "string") {
        const { thread } = await client.call("thread/read", { threadId, includeTurns: false });
        if (requestedModel && thread?.model && thread.model !== requestedModel)
          throw Error("Queued messages cannot change the model. Send this message immediately instead.");
        if (typeof effort === "string" && effort !== thread?.reasoningEffort)
          throw Error("Queued messages cannot change reasoning effort. Send this message immediately instead.");
      }
      await queue.add(threadId, c.messageId, input);
    } else {
      if (!["steer_active", "restart_active", "start_immediately"].includes(mode))
        throw Error("Unsupported delivery mode: " + (mode ?? "missing"));
      await client.call("thread/resume", { threadId, excludeTurns: true });
      if (c.dispatchMode?.type === "steer_active") {
        if (messageInTurn(await latestTurn())) return;
        await deliver("turn/steer", {
          threadId,
          expectedTurnId: c.dispatchMode.targetRunId,
          clientUserMessageId: c.messageId,
          input,
        });
      }
      else if (c.dispatchMode?.type === "restart_active") {
        const target = c.dispatchMode.targetRunId;
        const current = await latestTurn();
        if (messageInTurn(current)) return;
        if (current?.status !== "inProgress" || current.id !== target) throw Error("The running turn has changed.");
        await client.call("turn/interrupt", { threadId, turnId: target });
        const deadline = Date.now() + 15_000;
        for (;;) {
          const latest = await latestTurn();
          if (latest?.status !== "inProgress") break;
          if (latest.id !== target) throw Error("Another turn has already started.");
          if (Date.now() >= deadline) throw Error("The Mac has not confirmed that the turn stopped.");
          await wait(250);
        }
        await startMessage();
      } else if (c.dispatchMode?.type === "start_immediately") {
        if (c.deliveryIntent === "steer") {
          const latest = await latestTurn();
          if (messageInTurn(latest)) return;
          const active = latest?.status === "inProgress" ? latest : undefined;
          if (!active) throw Error("The turn has ended. Send a new message instead.");
          await deliver("turn/steer", {
            threadId, expectedTurnId: active.id, clientUserMessageId: c.messageId, input,
          });
        } else {
          if (c.deliveryIntent === "restart") {
            const latest = await latestTurn();
            if (messageInTurn(latest)) return;
            if (latest?.status === "inProgress") throw Error("Stop the running turn before retrying.");
          } else if (messageInTurn(await latestTurn())) return;
          await startMessage();
        }
      } else throw Error("Unsupported delivery mode: " + (c.dispatchMode?.type ?? "missing"));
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
  } else if (c.type === "thread.delete") {
    if (c.onlyIfUnused === true) {
      const { thread } = await client.call("thread/read", { threadId, includeTurns: true });
      if (thread?.turns?.length) return;
    }
    await client.call("thread/delete", { threadId });
  } else if (c.type === "thread.metadata.update" && c.title?.trim()) {
    await client.call("thread/name/set", { threadId, name: c.title.trim() });
  } else throw Error("Unsupported desktop operation: " + c.type);
}
