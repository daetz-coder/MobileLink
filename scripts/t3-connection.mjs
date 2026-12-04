import { isDeepStrictEqual } from "node:util";
import { randomBytes, createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { compress } from "hono/compress";
import { homedir, hostname } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { createPrivateEndpoints } from "./tailscale-endpoint.mjs";
import { createShellSync } from "./shell-sync.mjs";
import { isHarnessThread, mergeShellCatalogs } from "./harness-conversations.mjs";
import { isClaudeThread } from "./claude-conversations.mjs";
import { isAntigravityThread } from "./antigravity-conversations.mjs";
import { mobileRequests } from "./t3-requests.mjs";
import { installSignedThreadAssets, installThreadAssetResolver } from "./thread-assets.mjs";
import { usageSummaryReader } from "./usage-history.mjs";
import { usageAccountReader } from "./usage-accounts.mjs";
import { installThreadFilePreview } from "./thread-file-preview.mjs";
import { installThreadGitReview, readGitBranch, readGitRefs, readGitStatus } from "./thread-git-review.mjs";
import { threadSearchReader } from "./thread-search.mjs";
import { withMobileContext } from "./thread-uploads.mjs";
import { codexThreadPins } from "./codex-thread-pins.mjs";
import { installMacAdmin } from "./mac-admin.mjs";
import { installAdminSchedules } from "./admin-schedules.mjs";
import { installTaskPush } from "./task-push.mjs";
import { threadResult } from "./thread-result.mjs";
import {
  desktopClient,
  shellSnapshot,
  detailSnapshot,
  dispatch,
  nextSequence,
} from "./t3-desktop.mjs";

const scopes = ["orchestration:read", "orchestration:operate", "diagnostics:read"];
const auth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "mc_owner",
};
const tokenType = "urn:ietf:params:oauth:token-type:access_token";

export function installNativeHost(app, { key, matches, nativeToken, queue, harness, claude, antigravity, openDesktop = desktopClient, signedAssets = installSignedThreadAssets(app, key),
  uploads, state,
  readUsage = usageSummaryReader({ ...(state ? { antigravityState: state } : {}) }), usageAccounts = usageAccountReader({ openDesktop, claude, harness }),
}) {
  const bridgeFor = (id) =>
    isHarnessThread(id) ? harness
    : isClaudeThread(id) ? claude
    : isAntigravityThread(id) ? antigravity
    : null;
  const isBridgeThread = (id) => isHarnessThread(id) || isClaudeThread(id) || isAntigravityThread(id);
  const claudeProvider = claude?.providerInfo();
  const antigravityProvider = antigravity?.providerInfo();
  const pins = state ? codexThreadPins(state) : null;
  const environment = {
    environmentId: "mobilecodex-" + createHash("sha256").update(key).digest("hex").slice(0, 16),
    label: hostname().replace(/\.local$/i, "") || "Mac",
    platform: { os: process.platform, arch: process.arch },
    serverVersion: "0.1.0",
    orchestrationProtocolVersion: 2,
    capabilities: {
      connectionProbe: true,
      mobileCodexWorkspace: true,
      ...(state ? { mobileCodexAdmin: true } : {}),
      vcsBranchStatus: true,
      ...(pins ? { threadPinning: true } : {}),
      ...(uploads ? { attachmentUploads: true, fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 } } : {}),
      ...(harness ? { harnessChats: true } : {}),
      ...(claude ? { claudeChats: true } : {}),
      ...(antigravity ? { antigravityChats: true } : {}),
    },
  };
  app.use("/api/orchestration/*", compress());
  const privateEndpoints = createPrivateEndpoints(Number(process.env.PORT || 3773));
  const tickets = new Map();
  const tokenAttempts = [];
  app.get("/.well-known/t3/environment", (c) => c.json(environment));
  app.post("/oauth/token", async (c) => {
    c.header("Cache-Control", "no-store");
    const now = Date.now();
    while (tokenAttempts.length && tokenAttempts[0] < now - 60_000) tokenAttempts.shift();
    if (tokenAttempts.length >= 30) return c.json({ error: "too_many_requests" }, 429);
    tokenAttempts.push(now);
    const rawBody = await c.req.text();
    if (rawBody.length > 8192) return c.json({ error: "invalid_request" }, 413);
    const body = new URLSearchParams(rawBody);
    if (
      body.get("grant_type") !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
      body.get("subject_token_type") !== "urn:t3:params:oauth:token-type:environment-bootstrap" ||
      body.get("requested_token_type") !== tokenType ||
      !matches(body.get("subject_token"), key)
    )
      return c.json({ error: "invalid_grant" }, 403);
    return c.json({
      access_token: nativeToken,
      issued_token_type: tokenType,
      token_type: "Bearer",
      expires_in: 2592000,
      scope: scopes.join(" "),
    });
  });
  // The server registers these routes after its owner-authentication middleware.
  app.get("/api/auth/session", (c) =>
    c.json({
      auth,
      authenticated: true,
      sessionMethod: "bearer-access-token",
      scopes,
      permissions: scopes,
    }),
  );
  const mint = (c) => {
    const ticket = randomBytes(32).toString("base64url");
    const now = Date.now();
    const until = now + 30000;
    for (const [k, v] of tickets) if (v < now) tickets.delete(k);
    while (tickets.size >= 256) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket, until);
    return c.json({ ticket, expiresAt: new Date(until).toISOString() });
  };
  app.post("/api/auth/websocket-ticket", mint);
  app.post("/api/auth/websocket-ticket/rpc", mint);
  const usageError = (error) => ({
    _tag: "UsageReadError",
    reason: error.usageReason ?? "scanFailed",
    detail: error.usageReason ? error.message : "Could not read usage on this Mac.",
  });
  const refreshUsageAccounts = async () => {
    const accounts = await usageAccounts.refresh();
    for (const notify of configWatchers) notify(harnessProvider);
    return accounts;
  };
  const withUsageLimits = (providers) => {
    const accounts = usageAccounts.cached();
    return providers.map((provider) => {
      const limits = accounts[provider.instanceId];
      if (!limits) return provider;
      const subscription = limits.externalUsage?.label === "OpenCode Go" ? limits.externalUsage.label : undefined;
      return {
        ...provider, usageLimits: limits,
        ...(subscription ? { auth: { ...provider.auth, label: subscription } } : {}),
      };
    });
  };
  app.get("/api/mobilecodex/usage", async (c) => {
    try {
      const { sinceDay, untilDay, timeZone, refresh } = c.req.query();
      return c.json(await readUsage({ sinceDay, untilDay, timeZone, awaitRefresh: refresh === "1" }));
    } catch (error) {
      const { reason, detail } = usageError(error);
      return c.json({ error: detail }, reason === "invalidWindow" ? 400 : 503);
    }
  });
  app.get("/api/mobilecodex/usage/accounts", async (c) => c.json(await refreshUsageAccounts()));
  async function workspaceForThread(id) {
    if (isBridgeThread(id)) return bridgeFor(id)?.workspaceForThread(id);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return null;
    const client = openDesktop();
    try {
      const { thread } = await client.call("thread/read", { threadId: id, includeTurns: false });
      return thread.cwd;
    } finally {
      client.close();
    }
  }
  installThreadFilePreview(app, workspaceForThread);
  installThreadGitReview(app, workspaceForThread);
  const closers = [];
  if (state) {
    const admin = installMacAdmin(app, { state, workspaceForThread, harnessConfigured: Boolean(harness) });
    const schedules = installAdminSchedules(app, { state, workspaceForThread, hasDevice: admin.hasDevice,
      scheduleEnabled: admin.scheduleEnabled, sendPrompt: sendScheduledPrompt });
    closers.push(() => schedules?.close?.(), () => admin?.close?.());
  }
  installThreadAssetResolver(app, {
    openDesktop, workspaceForThread, signedAssets, uploads,
    bridgeDetail: async (threadId, itemId) => {
      const snapshot = await bridgeFor(threadId)?.detail(threadId, {});
      return snapshot?.projection.turnItems.find((item) => item.id === itemId);
    },
  });
  let modelsPromise;
  async function models(client) {
    if (!modelsPromise)
      modelsPromise = client
        .call("model/list", {})
        .then((r) =>
          r.data.map((m) => ({
            slug: m.model || m.id,
            name: m.displayName || m.id,
            isCustom: false,
            isDefault: m.isDefault,
            capabilities: m.supportedReasoningEfforts?.length ? { optionDescriptors: [{
              id: "reasoningEffort", label: "Reasoning", role: "reasoning", type: "select",
              options: m.supportedReasoningEfforts.map(({ reasoningEffort }) => ({
                id: reasoningEffort, label: reasoningEffort,
                isDefault: reasoningEffort === m.defaultReasoningEffort,
              })),
            }] } : null,
          })),
        )
        .catch((e) => {
          modelsPromise = null;
          throw e;
        });
    return modelsPromise;
  }
  async function defaultModel(client) {
    const list = await models(client);
    return (list.find((m) => m.isDefault) || list[0])?.slug;
  }
  async function withCodexModelSettings(client, command) {
    const selection = command.modelSelection;
    const mode = command.dispatchMode?.type;
    const startsTurn = command.type === "message.dispatch" && !command.explicitQueue &&
      command.deliveryIntent !== "steer" && (mode === "start_immediately" || mode === "restart_active");
    if (command.type !== "thread.model-selection.set" && (!startsTurn || !selection)) return command;
    const catalog = await models(client);
    const model = selection?.model === "default"
      ? (catalog.find((item) => item.isDefault) ?? catalog[0])
      : catalog.find((item) => item.slug === selection?.model);
    const options = model?.capabilities?.optionDescriptors[0]?.options;
    const requested = selection?.options?.find((option) => option.id === "reasoningEffort")?.value;
    if (selection?.instanceId !== "codex" || !model ||
        (requested !== undefined && !options?.some((option) => option.id === requested))) {
      throw Error("The selected Codex model or reasoning effort is unavailable.");
    }
    // Null or omitted effort leaves the native setting in place, so request the advertised default explicitly.
    const effort = requested ?? options?.find((option) => option.isDefault)?.id;
    return { ...command, modelSelection: {
      ...selection, model: model.slug,
      options: effort === undefined ? [] : [{ id: "reasoningEffort", value: effort }],
    } };
  }
  const desktopCatalogs = new Map();
  async function readDesktopShell(client, archived, options) {
    try {
      const snapshot = await shellSnapshot(client, archived, await defaultModel(client), queue, options);
      if (pins) for (const thread of snapshot.threads) pins.apply(thread);
      desktopCatalogs.set(Boolean(archived), snapshot);
      return snapshot;
    } catch (error) {
      if (!harness && !claude && !antigravity) throw error;
      return desktopCatalogs.get(Boolean(archived)) ?? {
        schemaVersion: 1, snapshotSequence: nextSequence(), threads: [], projects: [], archivedThreads: [],
      };
    }
  }
  async function withDesktop(c, fn) {
    const client = openDesktop();
    try {
      return c.json(await fn(client));
    } catch (e) {
      return c.json({ error: e.message }, 503);
    } finally {
      client.close();
    }
  }
  function compactSnapshot(snapshot, requested) {
    const p = snapshot.projection;
    if (
      !requested ||
      !p.turnItems.length ||
      p.turnItems.length !== p.visibleTurnItems.length ||
      !p.visibleTurnItems.every(
        (row, i) => row.visibility === "local" && row.item === p.turnItems[i],
      )
    )
      return snapshot;
    return { ...snapshot, projection: { ...p, turnItems: [] }, turnItemsOmitLocalVisible: true };
  }
  async function shell(client, archived) {
    const snapshot = readDesktopShell(client, archived);
    const [base, claudeSnapshot, antigravitySnapshot] = await Promise.all([
      harness ? harness.merge(snapshot, archived) : snapshot,
      claude?.catalog(archived).catch(() => undefined),
      antigravity?.catalog(archived).catch(() => undefined),
    ]);
    return mergeShellCatalogs(mergeShellCatalogs(base, claudeSnapshot), antigravitySnapshot);
  }
  async function detail(client, id, options) {
    if (isBridgeThread(id)) {
      const bridge = bridgeFor(id);
      if (!bridge) throw Error("Chat bridge is unavailable");
      return bridge.detail(id, options);
    }
    const snapshot = await detailSnapshot(client, queue, id, await defaultModel(client), options);
    pins?.apply(snapshot.projection.thread);
    return snapshot;
  }
  const threadSearch = threadSearchReader((id, client, cursor) => detail(client, id, { cursor, deferMedia: true }));
  async function sendScheduledPrompt(task) {
    const client = openDesktop();
    try {
      const snapshot = await detail(client, task.threadId, { bounded: true, deferMedia: true });
      const thread = snapshot.projection.thread;
      if (thread.archivedAt || thread.deletedAt) throw Error("The scheduled chat was archived or deleted.");
      const running = Boolean(thread.activeRunId);
      const payload = { type: "message.dispatch", threadId: task.threadId,
        commandId: task.id, messageId: task.id, text: task.text,
        dispatchMode: { type: running ? "queue_after_active" : "start_immediately" } };
      if (isBridgeThread(task.threadId)) await bridgeFor(task.threadId).dispatch(payload);
      else await dispatch(client, queue, payload);
      refreshRequestWatchers(task.threadId);
    } finally {
      client.close();
    }
  }
  // Retried submissions share the in-flight operation and the resulting desktop thread.
  const creations = new Map();
  const forks = new Map();
  app.post("/api/mobilecodex/threads/:threadId/fork", async (c) => {
    const source = c.req.param("threadId");
    const { requestId } = await c.req.json().catch(() => ({}));
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (!uuid.test(source) || typeof requestId !== "string" || !uuid.test(requestId)) return c.body(null, 400);
    const existing = forks.get(requestId);
    if (existing && existing.source !== source) return c.body(null, 409);
    if (!existing) {
      const operation = (async () => {
        const client = openDesktop();
        try {
          const { thread } = await client.call("thread/fork", { threadId: source, excludeTurns: true });
          if (typeof thread?.id !== "string" || !uuid.test(thread.id)) throw Error("Invalid fork result.");
          refreshCatalogWatchers();
          return thread.id;
        } finally {
          client.close();
        }
      })();
      forks.set(requestId, { source, operation });
      operation.then(() => setTimeout(() => forks.delete(requestId), 30 * 60_000).unref(), () => forks.delete(requestId));
    }
    try {
      return c.json({ threadId: await (existing ?? forks.get(requestId)).operation });
    } catch {
      return c.body(null, 503);
    }
  });
  app.post("/api/mobilecodex/threads", async (c) => {
    const payload = await c.req.json().catch(() => null);
    if (!payload || typeof payload !== "object") return c.json({ error: "Invalid thread request" }, 400);
    const { projectId, text, requestId, engine = "codex", model, effort, reviewSource } = payload;
    if (
      typeof projectId !== "string" || !/^[a-f0-9]{64}$/.test(projectId) ||
      typeof requestId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId) ||
      !["codex", "dsh", "claude", "antigravity"].includes(engine) ||
      (reviewSource !== undefined && (typeof reviewSource !== "string" || reviewSource.length > 240)) ||
      (model !== undefined && (typeof model !== "string" || !model)) ||
      (effort !== undefined && (typeof effort !== "string" || !effort || !model)) ||
      typeof text !== "string" ||
      !text.trim()
    )
      return c.json({ error: "Invalid thread request" }, 400);
    const bridge = engine === "dsh" ? harness : engine === "antigravity" ? antigravity : claude;
    if (engine !== "codex" && !bridge) return c.json({ error: "Chat bridge is unavailable" }, 503);
    const signature = createHash("sha256")
      .update(JSON.stringify([projectId, engine, text, model, effort, reviewSource]))
      .digest("hex");
    const previous = creations.get(requestId);
    if (previous && previous.signature !== signature)
      return c.json({ error: "Request changed" }, 409);
    if (!previous) {
      const operation = (async () => {
        const client = openDesktop();
        try {
          if (model !== undefined) {
            const available = engine === "codex" ? await models(client) : (await bridge.providerInfo()).models;
            const chosen = available.find((entry) => entry.slug === model);
            const reasoning = chosen?.capabilities?.optionDescriptors?.find((option) => option.role === "reasoning");
            if (!chosen || (effort !== undefined && !reasoning?.options.some((option) => option.id === effort)))
              return { invalidSelection: true };
          }
          const findProject = (snapshot) => snapshot.projects.find((p) => p.id === projectId);
          const current = await readCatalog();
          const project = findProject(current) ?? findProject(await shell(client, false));
          if (!project) throw Error("Project is unavailable");
          let cwd = project.workspaceRoot;
          if (reviewSource !== undefined) {
            const source = current.threads.find((thread) => thread.id === reviewSource &&
              thread.projectId === projectId && !thread.archivedAt && !thread.deletedAt);
            if (!source) throw Error("The source chat is unavailable in this project.");
            cwd = await workspaceForThread(source.id);
            if (!cwd) throw Error("The source workspace is unavailable.");
          }
          if (engine !== "codex") {
            const threadId = await bridge.create(cwd, requestId, { model, effort });
            if (engine === "dsh" && model !== undefined)
              await bridge.dispatch({
                type: "thread.model-selection.set", threadId,
                modelSelection: {
                  instanceId: "dsh", model,
                  ...(effort === undefined ? {} : { options: [{ id: "reasoning", value: effort }] }),
                },
              });
            try {
              await bridge.prompt(threadId, requestId, text);
              for (const schedule of catalogWatchers) schedule();
            } catch (error) {
              return { threadId, warning: error.message };
            }
            return { threadId };
          }
          const { thread } = await client.call("thread/start", {
            cwd, ...(model === undefined ? {} : { model }),
          });
          try {
            await client.call("turn/start", {
              threadId: thread.id,
              clientUserMessageId: requestId,
              input: [{ type: "text", text }],
              ...(model === undefined ? {} : { model }),
              ...(effort === undefined ? {} : { effort }),
            });
          } catch (error) {
            // Return the created thread so the user can inspect the outcome and continue there.
            return { threadId: thread.id, warning: error.message };
          }
          return { threadId: thread.id };
        } finally {
          client.close();
        }
      })();
      creations.set(requestId, { signature, operation });
      operation.then(
        () => setTimeout(() => creations.delete(requestId), 30 * 60_000).unref(),
        () => creations.delete(requestId),
      );
    }
    try {
      const result = await (previous ?? creations.get(requestId)).operation;
      return result.invalidSelection
        ? c.json({ error: "The selected model or reasoning effort is unavailable" }, 400)
        : c.json(result);
    } catch (error) {
      return c.json({ error: error.message }, 503);
    }
  });
  const catalogWatchers = new Set();
  const detailWatchers = new Map();
  const requestSources = new Map();
  const refreshCatalogWatchers = () => {
    for (const schedule of catalogWatchers) schedule();
  };
  function refreshRequestWatchers(threadId) {
    refreshCatalogWatchers();
    for (const notify of detailWatchers.get(threadId) ?? []) notify();
  }
  claude?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  antigravity?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  const configWatchers = new Set();
  let harnessCatalog, harnessCatalogRead, harnessProvider, harnessProviderRead;
  let claudeCatalog, claudeCatalogRead, claudeRevision, refreshClaudeAfter = 0;
  let antigravityCatalog, antigravityCatalogRead, antigravityRevision, refreshAntigravityAfter = 0;
  let refreshHarnessAfter = 0, scanDesktopAfter;

  function refreshHarnessProvider() {
    if (!harness) return;
    harnessProviderRead ??= harness.providerInfo().then((provider) => {
      if (!provider || provider.checkedAt === harnessProvider?.checkedAt) return;
      harnessProvider = provider;
      for (const notify of configWatchers) notify(provider);
    }).catch(() => {}).finally(() => { harnessProviderRead = undefined; });
  }

  const catalog = createShellSync(async () => {
    const client = openDesktop();
    try {
      const now = Date.now();
      const indexed = scanDesktopAfter === undefined || now < scanDesktopAfter;
      // Periodically give the desktop a chance to repair its index from session files.
      if (scanDesktopAfter === undefined) scanDesktopAfter = now + 20_000;
      else if (!indexed) scanDesktopAfter = now + 60_000;
      const snapshot = await readDesktopShell(client, false, { indexed });
      const pending = new Map();
      for (const source of requestSources.keys()) {
        for (const { threadId, request } of source.summaries()) {
          const current = pending.get(threadId);
          if (!current || request.createdAt < current.createdAt) pending.set(threadId, request);
        }
      }
      const threads = pending.size === 0 ? snapshot.threads : snapshot.threads.map((thread) => {
        const request = pending.get(thread.id);
        return request ? { ...thread, pendingRuntimeRequest: request } : thread;
      });
      return mergeShellCatalogs(
        mergeShellCatalogs(
          mergeShellCatalogs({ ...snapshot, threads }, harnessCatalog),
          claudeCatalog,
        ),
        antigravityCatalog,
      );
    } finally {
      client.close();
    }
  }, nextSequence);
  function readCatalog() {
    if (claude && !claudeCatalogRead &&
        (Date.now() >= refreshClaudeAfter || claudeRevision !== claude.revision())) {
      const revision = claude.revision();
      claudeCatalogRead = claude.catalog().then((snapshot) => {
        if (!claudeCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, claudeCatalog)) return;
        claudeCatalog = snapshot;
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        claudeRevision = revision;
        refreshClaudeAfter = Date.now() + 3_000;
        claudeCatalogRead = undefined;
      });
    }
    if (antigravity && !antigravityCatalogRead &&
        (Date.now() >= refreshAntigravityAfter || antigravityRevision !== antigravity.revision())) {
      const revision = antigravity.revision();
      antigravityCatalogRead = antigravity.catalog().then((snapshot) => {
        if (!antigravityCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, antigravityCatalog)) return;
        antigravityCatalog = snapshot;
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        antigravityRevision = revision;
        refreshAntigravityAfter = Date.now() + 3_000;
        antigravityCatalogRead = undefined;
      });
    }
    if (harness && !harnessCatalogRead && Date.now() >= refreshHarnessAfter) {
      refreshHarnessProvider();
      harnessCatalogRead = harness.merge({ threads: [], projects: [] }).then((snapshot) => {
        if (!harnessCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, harnessCatalog)) return;
        harnessCatalog = snapshot;
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        refreshHarnessAfter = Date.now() + 1_000;
        harnessCatalogRead = undefined;
      });
    }
    return catalog.read();
  }
  let pushDesktop;
  if (state) {
    const taskPush = installTaskPush(app, {
      state, environmentId: environment.environmentId, readCatalog,
      watchRequests(enabled) {
        if (!enabled) {
          pushDesktop?.close();
          return;
        }
        if (pushDesktop) return;
        const source = mobileRequests();
        const client = openDesktop((event) => {
          const threadId = source.observe(event);
          if (threadId) refreshRequestWatchers(threadId);
        }, () => {
          requestSources.delete(source);
          if (pushDesktop === client) pushDesktop = undefined;
        });
        pushDesktop = client;
        requestSources.set(source, client);
      },
    });
    closers.push(() => taskPush?.close?.(), () => pushDesktop?.close?.());
  }
  app.get("/api/mobilecodex/connection-check", async (c) => {
    try {
      const { snapshotSequence } = await readCatalog();
      return c.json({ catalog: true, snapshotSequence, checkedAt: new Date().toISOString() });
    } catch {
      return c.json({ catalog: false, checkedAt: new Date().toISOString() }, 503);
    }
  });
  async function knownWorkspace(cwd) {
    if (typeof cwd !== "string" || !cwd.startsWith("/")) throw Error("Workspace is unavailable.");
    const { projects, threads } = await readCatalog();
    if (!projects.some((project) => project.workspaceRoot === cwd) &&
        !threads.some((thread) => thread.worktreePath === cwd)) throw Error("Workspace is unavailable.");
    return realpath(cwd);
  }
  app.get("/api/orchestration/shell", async (c) => {
    try {
      // The socket refreshes the catalog before it replays from this cursor.
      if (catalog.since(Number(c.req.query("resumeFrom"))) !== null) return c.json({ resumable: true });
      return c.json(await readCatalog());
    } catch (e) {
      return c.json({ error: e.message }, 503);
    }
  });
  app.get("/api/mobilecodex/active-subagents", async (c) => {
    try {
      const { threads } = await readCatalog();
      return c.json(Object.fromEntries(threads
        .filter((thread) => thread.activeSubagentCount > 0)
        .map((thread) => [thread.id, thread.activeSubagentCount])));
    } catch (error) {
      return c.json({ error: error.message }, 503);
    }
  });
  app.get("/api/mobilecodex/thread-result/:threadId", (c) =>
    withDesktop(c, async (client) => {
      const id = c.req.param("threadId");
      const snapshot = await detail(client, id, { bounded: true, deferMedia: true });
      const workspacePath = snapshot.projection.thread.worktreePath;
      const workspace = typeof workspacePath === "string" ? workspacePath : await workspaceForThread(id);
      const branch = workspace ? await readGitBranch(workspace).catch(() => null) : null;
      return threadResult(snapshot, workspace, branch?.refName ?? snapshot.projection.thread.branch);
    }),
  );
  // Keep only fingerprints. A resume is valid for exactly the same thread window and content.
  const detailVersions = new Map();
  function detailHash(data) {
    const { snapshotSequence, ...body } = compactSnapshot(data, true);
    return createHash("sha256").update(JSON.stringify(body)).digest("hex");
  }
  function rememberDetail(snapshotSequence, hash) {
    detailVersions.set(snapshotSequence, hash);
    if (detailVersions.size > 512) detailVersions.delete(detailVersions.keys().next().value);
  }
  app.get("/api/projects", async (c) => {
    try {
      return c.json({ projects: (await readCatalog()).projects, updatedAt: new Date().toISOString() });
    } catch (error) {
      return c.json({ error: error.message }, 503);
    }
  });
  for (const suffix of ["", "/bounded", "/transcript"]) {
    app.get("/api/orchestration/threads/:threadId" + suffix, (c) =>
      withDesktop(c, async (client) => {
        const bounded = suffix === "/bounded";
        const s = await detail(client, c.req.param("threadId"), {
          bounded,
          deferMedia: bounded && c.req.query("deferWork") === "1",
        });
        if (suffix !== "/transcript") rememberDetail(s.snapshotSequence, detailHash(s));
        return suffix === "/transcript"
          ? {
              threadId: s.projection.thread.id,
              title: s.projection.thread.title,
              updatedAt: s.projection.updatedAt,
              items: s.projection.visibleTurnItems,
            }
          : compactSnapshot(s, bounded && c.req.query("compactTurnItems") === "1");
      }),
    );
  }
  app.get("/api/orchestration/threads/:threadId/history", (c) =>
    withDesktop(c, async (client) => {
      let cursor = c.req.query("cursor");
      if (!cursor) throw Error("Missing history cursor");
      const through = c.req.query("throughEntryId");
      const items = [];
      let page;
      do {
        page = await detail(client, c.req.param("threadId"), {
          bounded: true,
          cursor,
          deferMedia: c.req.query("deferWork") === "1",
        });
        items.unshift(...page.projection.visibleTurnItems);
        cursor = page.historyCursor;
      } while (
        cursor &&
        through &&
        !items.some((row) => row.sourceItemId === through || row.item.messageId === through)
      );
      return {
        items,
        snapshotSequence: page.snapshotSequence,
        nextCursor: cursor,
        hasMoreHistory: Boolean(cursor),
      };
    }),
  );
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: { threshold: 1024 },
    maxPayload: 1024 * 1024,
  });
  sockets.on("connection", (ws) => {
    const streams = new Map();
    const searches = new Map();
    const send = (m) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const chunk = (id, value) => send({ _tag: "Chunk", requestId: id, values: [value] });
    const result = (id, value) =>
      send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
    const failure = (id, e, c) =>
      send({
        _tag: "Exit",
        requestId: id,
        exit: {
          _tag: "Failure",
          cause: [
            c
              ? {
                  _tag: "Fail",
                  error: {
                    _tag: "OrchestrationV2DispatchCommandError",
                    commandId: c.commandId,
                    commandType: c.type,
                    message: e.message,
                  },
                }
              : { _tag: "Die", defect: e.message },
          ],
        },
      });
    let requests = mobileRequests();
    let desktop;
    function detachRequests(source) {
      if (!requestSources.delete(source)) return;
      for (const { threadId } of source.summaries()) refreshRequestWatchers(threadId);
    }
    function connectDesktop() {
      const source = requests;
      const connection = openDesktop((event) => {
        const changedThread = source.observe(event);
        if (changedThread) refreshRequestWatchers(changedThread);
        for (const s of streams.values())
          if (
            (s.threadId && s.threadId === event.params?.threadId) ||
            (s.threadId === null &&
              ["thread/started", "thread/archived", "thread/name/updated", "thread/settings/updated", "thread/status/changed", "turn/started", "turn/completed", "thread/queue/changed"].includes(
                event.method,
              ))
          )
            s.schedule();
      }, () => {
        detachRequests(source);
        if (desktop === connection) {
          desktop = undefined;
          requests = mobileRequests();
        }
      });
      desktop = connection;
      requestSources.set(source, connection);
      return connection;
    }
    const client = {
      call(method, params) {
        if (ws.readyState !== WebSocket.OPEN) return Promise.reject(Error("Mobile connection closed"));
        return (desktop ?? connectDesktop()).call(method, params);
      },
    };
    connectDesktop();
    function projectRequests(snapshot) {
      const projected = new Set();
      requests.project(snapshot, projected);
      for (const source of requestSources.keys()) {
        if (source !== requests) source.project(snapshot, projected);
      }
      return snapshot;
    }
    function watch(id, threadId, read, completionMarker, cursor, compact) {
      let follow;
      let first = true;
      let lastStarted = -Infinity;
      let timer,
        busy = false,
        dirty = false,
        previous = "";
      async function refresh() {
        timer = null;
        if (busy) {
          dirty = true;
          return;
        }
        busy = true;
        lastStarted = performance.now();
        try {
          const data = await read(follow?.live?.());
          if (!streams.has(id)) return;
          if (threadId) {
            const held = first ? detailVersions.get(cursor) : previous;
            const hash = detailHash(data);
            if (hash !== held) {
              rememberDetail(data.snapshotSequence, hash);
              chunk(id, { kind: "snapshot", ...compactSnapshot(data, compact) });
            }
            previous = hash;
          } else {
            const changes = catalog.since(cursor);
            if (changes === null) chunk(id, { kind: "snapshot", snapshot: data });
            else for (const change of changes) chunk(id, change);
            cursor = data.snapshotSequence;
          }
          if (first && completionMarker) chunk(id, { kind: "synchronized" });
          first = false;
        } catch (e) {
          if (streams.has(id)) {
            streams.get(id).stop();
            streams.delete(id);
            failure(id, e);
          }
        } finally {
          busy = false;
          if (dirty && streams.has(id)) {
            dirty = false;
            schedule();
          }
        }
      }
      function schedule() {
        if (!streams.has(id)) return;
        if (busy) {
          dirty = true;
          return;
        }
        if (timer) return;
        // Catalog readers share a 350 ms cache. Detail events can lead a burst immediately.
        const delay = threadId ? Math.max(0, 400 - (performance.now() - lastStarted)) : 400;
        timer = setTimeout(refresh, delay);
      }
      const poll = setInterval(() => {
        follow?.connect();
        schedule();
      }, threadId ? 5000 : 20000);
      const bridge = bridgeFor(threadId);
      if (bridge) {
        follow = bridge.follow(threadId, (shellChanged) => {
          schedule();
          if (shellChanged) for (const notify of catalogWatchers) notify();
        });
        follow.connect();
      }
      const detailSubscriptions = threadId ? (detailWatchers.get(threadId) ?? new Set()) : null;
      if (detailSubscriptions) {
        detailSubscriptions.add(schedule);
        detailWatchers.set(threadId, detailSubscriptions);
      }
      streams.get(id)?.stop();
      streams.set(id, {
        threadId,
        schedule,
        stop: () => {
          follow?.stop();
          catalogWatchers.delete(schedule);
          if (detailSubscriptions) {
            detailSubscriptions.delete(schedule);
            if (detailSubscriptions.size === 0) detailWatchers.delete(threadId);
          }
          clearInterval(poll);
          clearTimeout(timer);
        },
      });
      if (!threadId) catalogWatchers.add(schedule);
      void refresh();
    }
    ws.on("message", async (raw) => {
      let r;
      try {
        r = JSON.parse(raw);
        if (r._tag === "Ping") {
          send({ _tag: "Pong" });
          return;
        }
        if (r._tag === "Interrupt") {
          streams.get(r.requestId)?.stop();
          streams.delete(r.requestId);
          searches.get(r.requestId)?.abort();
          return;
        }
        if (r._tag !== "Request") return;
        const { id, tag, payload } = r;
        if (process.env.MOBILECODEX_TRACE_NATIVE) console.info("T3 RPC", tag);
        switch (tag) {
          case "server.getUsageSummary":
            try {
              return result(id, await readUsage(payload));
            } catch (error) {
              return send({
                _tag: "Exit", requestId: id, exit: {
                  _tag: "Failure", cause: [{ _tag: "Fail", error: usageError(error) }],
                },
              });
            }
          case "subscribeServerConfig":
          case "server.getConfig":
          case "server.refreshProviders": {
            const refreshing = tag === "server.refreshProviders";
            if (refreshing && payload?.limitsOnly) {
              await refreshUsageAccounts();
              if (payload.omitProviders) return result(id, { providers: [] });
            }
            let notify;
            const configStream = {
              schedule() {},
              stop() { if (notify) configWatchers.delete(notify); },
            };
            if (tag === "subscribeServerConfig") {
              streams.get(id)?.stop();
              streams.set(id, configStream);
            }
            if (refreshing && payload.refreshModels) modelsPromise = null;
            if (!refreshing) refreshHarnessProvider();
            const [codexModels, providerInfo, directEndpoints] = await Promise.all([
              models(client).catch((error) => {
                if (!harness && !claude && !antigravity) throw error;
                return [];
              }),
              refreshing ? harness?.providerInfo(payload.refreshModels === true) : undefined,
              refreshing ? undefined : privateEndpoints(),
            ]);
            const provider = {
              instanceId: "codex",
              driver: "codex",
              enabled: true,
              installed: true,
              version: null,
              status: codexModels.length ? "ready" : "warning",
              auth: { status: "unknown" },
              checkedAt: new Date().toISOString(),
              models: codexModels,
            };
            const dsh = providerInfo ?? harnessProvider;
            const providers = withUsageLimits([
              provider,
              ...(dsh ? [dsh] : []),
              ...(claudeProvider ? [claudeProvider] : []),
              ...(antigravityProvider ? [antigravityProvider] : []),
            ]);
            if (refreshing) {
              const workspaceSnapshots = payload.cwd
                ? [
                    {
                      cwd: payload.cwd,
                      checkedAt: provider.checkedAt,
                      slashCommands: [],
                      skills: [],
                    },
                  ]
                : [];
              return result(id, {
                providers:
                  payload.omitProviders && !payload.cwd
                    ? []
                    : providers.map((item) => ({ ...item, workspaceSnapshots })),
              });
            }
            const config = {
              environment,
              auth,
              cwd: homedir(),
              directEndpoints,
              keybindingsConfigPath: "~/.codex",
              keybindings: [],
              issues: [],
              providers,
              availableEditors: [],
              observability: {
                logsDirectoryPath: "~/.codex/log",
                localTracingEnabled: false,
                otlpTracesEnabled: false,
                otlpMetricsEnabled: false,
              },
              settings: harness || claude || antigravity ? { providerInstances: {
                codex: { driver: "codex", enabled: true },
                ...(harness ? { dsh: { driver: "dsh", enabled: true, displayName: "DeepSeek Harness" } } : {}),
                ...(claude ? { claudeAgent: { driver: "claudeAgent", enabled: true, displayName: "Claude Code" } } : {}),
                ...(antigravity ? { antigravity: { driver: "antigravity", enabled: true, displayName: "Antigravity" } } : {}),
              } } : {},
              shellResumeCompletionMarker: true,
              threadResumeCompletionMarker: true,
              threadSnapshotPagination: true,
              serverTime: new Date().toISOString(),
            };
            if (tag === "server.getConfig") return result(id, config);
            if (streams.get(id) !== configStream) return;
            chunk(id, { version: 1, type: "snapshot", config });
            notify = (dsh) => chunk(id, {
              version: 1,
              type: "providerStatuses",
              payload: { providers: withUsageLimits([
                provider,
                ...(dsh ? [dsh] : []),
                ...(claudeProvider ? [claudeProvider] : []),
                ...(antigravityProvider ? [antigravityProvider] : []),
              ]) },
            });
            configWatchers.add(notify);
            return;
          }
          case "vcs.refreshStatus": {
            const { local, remote } = await readGitStatus(await knownWorkspace(payload.cwd));
            return result(id, { ...local, ...remote });
          }
          case "vcs.refreshBranch": {
            const cwd = await knownWorkspace(payload.cwd);
            for (const stream of streams.values()) {
              if (stream.cwd === cwd) stream.schedule();
            }
            return result(id, undefined);
          }
          case "vcs.listRefs":
            return result(id, await readGitRefs(await knownWorkspace(payload.cwd), payload));
          case "subscribeVcsStatus":
          case "subscribeVcsBranch": {
            const placeholder = { schedule() {}, stop() {} };
            streams.get(id)?.stop();
            streams.set(id, placeholder);
            const cwd = await knownWorkspace(payload.cwd);
            if (ws.readyState !== WebSocket.OPEN || streams.get(id) !== placeholder) return;
            let busy = false;
            let previous;
            const schedule = async () => {
              if (busy) return;
              busy = true;
              try {
                const value = tag === "subscribeVcsBranch" ? await readGitBranch(cwd) :
                  { _tag: "snapshot", ...await readGitStatus(cwd) };
                if (streams.get(id) === stream && !isDeepStrictEqual(previous, value)) {
                  previous = value;
                  chunk(id, value);
                }
              } catch (error) {
                if (streams.get(id) === stream) {
                  stream.stop();
                  streams.delete(id);
                  failure(id, error);
                }
              } finally {
                busy = false;
              }
            };
            const timer = setInterval(schedule, 5000);
            timer.unref();
            const stream = { cwd, schedule, stop() { clearInterval(timer); } };
            streams.set(id, stream);
            void schedule();
            return;
          }
          case "assets.createUrl": {
            const asset = await signedAssets.createUrl(payload.resource).catch(() => null);
            if (asset) return result(id, asset);
            return send({
              _tag: "Exit", requestId: id,
              exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: {
                _tag: payload.resource?._tag === "attachment"
                  ? "AssetAttachmentNotFoundError" : "AssetWorkspaceAssetNotFoundError",
                resource: payload.resource,
              } }] },
            });
          }
          case "attachments.createUploadUrl":
            if (!uploads) throw Error("Attachments are unavailable on this Mac.");
            return result(id, uploads.create(payload));
          case "attachments.delete":
            if (!uploads) throw Error("Attachments are unavailable on this Mac.");
            await uploads.remove(payload.attachmentId);
            return result(id, undefined);
          case "server.probe":
            return result(id, { serverTime: new Date().toISOString() });
          case "orchestration.subscribeShell":
            return watch(
              id,
              null,
              readCatalog,
              payload.requestCompletionMarker,
              payload.afterSequence,
            );
          case "orchestration.subscribeThread":
            return watch(
              id,
              payload.threadId,
              async (live) =>
                projectRequests(
                  await detail(client, payload.threadId, {
                    live,
                    bounded: payload.acceptBoundedSnapshot === true,
                    deferMedia: payload.acceptDeferredWork === true,
                  }),
                ),
              payload.requestCompletionMarker,
              payload.afterSequence,
              payload.acceptCompactTurnItems === true,
            );
          case "orchestration.getArchivedShellSnapshot":
            return result(id, await shell(client, true));
          case "orchestration.searchThreads": {
            const controller = new AbortController();
            searches.get(id)?.abort();
            searches.set(id, controller);
            try {
              const snapshot = await readCatalog();
              const found = await threadSearch.search(snapshot.threads, payload, controller.signal, client);
              if (!controller.signal.aborted) return result(id, found);
            } finally {
              if (searches.get(id) === controller) searches.delete(id);
            }
            return;
          }
          case "orchestration.searchThread":
          case "orchestration.searchThreadStream": {
            const snapshot = await readCatalog();
            const thread = snapshot.threads.find((thread) => thread.id === payload.threadId) ??
              { id: payload.threadId, status: "running" };
            const found = await threadSearch.find(thread, payload, nextSequence(), client);
            if (tag === "orchestration.searchThread") return result(id, found);
            chunk(id, found);
            return result(id, undefined);
          }
          case "orchestration.getThreadProjection":
            return result(id, (await detail(client, payload.threadId)).projection);
          case "orchestration.getTurnItem": {
            let cursor = null;
            do {
              const page = await detail(client, payload.threadId, { bounded: true, cursor });
              const item = page.projection.turnItems.find((row) => row.id === payload.itemId);
              if (item) return result(id, { item });
              if (page.historyCursor === cursor) break;
              cursor = page.historyCursor;
            } while (cursor);
            return result(id, { item: null });
          }
          case "orchestration.dispatchCommand": {
            const command = payload.type === "message.dispatch" && payload.context?.records?.length
              ? { ...payload, text: withMobileContext(payload.text, payload.context.records), context: undefined }
              : payload;
            const attachments = command.type === "message.dispatch" && uploads
              ? await uploads.inputs(payload.attachments)
              : undefined;
            if (isBridgeThread(payload.threadId)) {
              const bridge = bridgeFor(payload.threadId);
              if (!bridge) throw Error("Chat bridge is unavailable");
              await bridge.dispatch(command, attachments);
              for (const notify of catalogWatchers) notify();
            } else if (payload.type === "runtime-request.respond") {
              const source = requests.has(payload.threadId, payload.requestId)
                ? requests
                : [...requestSources.keys()].find((candidate) =>
                    candidate.has(payload.threadId, payload.requestId),
                  ) ?? requests;
              source.respond(requestSources.get(source), payload);
              for (const candidate of requestSources.keys()) {
                if (candidate.has(payload.threadId, payload.requestId)) {
                  candidate.observe({ method: "serverRequest/resolved", params: { requestId: payload.requestId } });
                }
              }
              refreshRequestWatchers(payload.threadId);
            }
            else if (pins && (command.type === "thread.pin" || command.type === "thread.unpin")) {
              const { thread } = await client.call("thread/read", { threadId: command.threadId, includeTurns: false });
              if (thread?.id !== command.threadId) throw Error("Conversation is unavailable.");
              const order = typeof command.orderKey === "string" && command.orderKey.length <= 200 ? command.orderKey : undefined;
              pins.change(command.threadId, command.type === "thread.pin"
                ? { pinnedAt: new Date().toISOString(), ...(order ? { pinOrderKey: order } : {}) }
                : null);
            } else {
              await dispatch(client, queue, await withCodexModelSettings(client, command), attachments);
              if (command.type === "thread.delete") pins?.change(command.threadId, null);
            }
            for (const s of streams.values()) s.schedule();
            return result(id, { sequence: nextSequence() });
          }
          default:
            throw Error("Unsupported MobileCodex RPC: " + tag);
        }
      } catch (e) {
        if (r?.tag === "subscribeServerConfig") {
          streams.get(r.id)?.stop();
          streams.delete(r.id);
        }
        if (r?.id != null)
          failure(r.id, e, r.tag === "orchestration.dispatchCommand" ? r.payload : null);
        else ws.close(1008, "Invalid frame");
      }
    });
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    ws.on("close", () => {
      for (const s of streams.values()) s.stop();
      for (const search of searches.values()) search.abort();
      streams.clear();
      searches.clear();
      detachRequests(requests);
      desktop?.close();
    });
    ws.on("error", () => ws.terminate());
  });
  const heartbeat = setInterval(() => {
    for (const client of sockets.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 45_000);
  heartbeat.unref();
  const upgrade = (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/ws") return false;
    const ticket = url.searchParams.get("wsTicket");
    const until = tickets.get(ticket);
    tickets.delete(ticket);
    if (!until || until < Date.now())
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    else sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws));
    return true;
  };
  upgrade.close = () => {
    clearInterval(heartbeat);
    for (const client of sockets.clients) client.terminate();
    for (const close of closers) {
      try { close(); } catch {}
    }
  };
  return upgrade;
}
