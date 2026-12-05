import { createHash } from "node:crypto";
import { compress } from "hono/compress";
import { hostname } from "node:os";
import { createPrivateEndpoints } from "./tailscale-endpoint.mjs";
import { isHarnessThread } from "./harness-conversations.mjs";
import { isClaudeThread } from "./claude-conversations.mjs";
import { isAntigravityThread } from "./antigravity-conversations.mjs";
import { mobileRequests } from "./t3-requests.mjs";
import { installSignedThreadAssets, installThreadAssetResolver } from "./thread-assets.mjs";
import { usageSummaryReader } from "./usage-history.mjs";
import { usageAccountReader } from "./usage-accounts.mjs";
import { installThreadFilePreview } from "./thread-file-preview.mjs";
import { installThreadGitReview } from "./thread-git-review.mjs";
import { threadSearchReader } from "./thread-search.mjs";
import { codexThreadPins } from "./codex-thread-pins.mjs";
import { installMacAdmin } from "./mac-admin.mjs";
import { installAdminSchedules } from "./admin-schedules.mjs";
import { installTaskPush } from "./task-push.mjs";
import { desktopClient, dispatch } from "./t3-desktop.mjs";
import { auth, installAuthRoutes, scopes } from "./native-host/auth.mjs";
import { createCatalogSync } from "./native-host/catalog.mjs";
import { createCodexModels } from "./native-host/codex-models.mjs";
import { createDetailFingerprints } from "./native-host/detail-fingerprints.mjs";
import { createRpcSocket } from "./native-host/rpc.mjs";
import { installThreadRoutes } from "./native-host/thread-routes.mjs";
import { installUsageRoutes } from "./native-host/usage.mjs";
import { createThreadViews } from "./native-host/views.mjs";

export function installNativeHost(app, { key, matches, nativeToken, queue, harness, claude, antigravity, openDesktop = desktopClient, signedAssets = installSignedThreadAssets(app, key),
  uploads, state,
  readUsage = usageSummaryReader({ ...(state ? { antigravityState: state } : {}) }), usageAccounts = usageAccountReader({ openDesktop, claude, harness, antigravity }),
}) {
  const bridgeFor = (id) =>
    isHarnessThread(id) ? harness
    : isClaudeThread(id) ? claude
    : isAntigravityThread(id) ? antigravity
    : null;
  const isBridgeThread = (id) => isHarnessThread(id) || isClaudeThread(id) || isAntigravityThread(id);
  const claudeProvider = claude?.providerInfo();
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
  const { takeTicket } = installAuthRoutes(app, { key, matches, nativeToken, environment });
  const configWatchers = new Set();
  const requestSources = new Map();

  const codexModels = createCodexModels();
  const views = createThreadViews({
    openDesktop, queue, pins, harness, claude, antigravity, bridgeFor, isBridgeThread,
    defaultModel: codexModels.defaultModel,
  });
  const catalogs = createCatalogSync({
    openDesktop, requestSources, readCatalogShell: views.readDesktopShell,
    harness, claude, antigravity, configWatchers,
  });
  const usage = installUsageRoutes(app, {
    readUsage, usageAccounts,
    onAccountsRefreshed: () => {
      for (const notify of configWatchers) notify(catalogs.harnessProvider());
    },
  });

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

  const threadSearch = threadSearchReader((id, client, cursor) => views.detail(client, id, { cursor, bounded: true, deferMedia: true }));
  async function sendScheduledPrompt(task) {
    const client = openDesktop();
    try {
      const snapshot = await views.detail(client, task.threadId, { bounded: true, deferMedia: true });
      const thread = snapshot.projection.thread;
      if (thread.archivedAt || thread.deletedAt) throw Error("The scheduled chat was archived or deleted.");
      const running = Boolean(thread.activeRunId);
      const payload = { type: "message.dispatch", threadId: task.threadId,
        commandId: task.id, messageId: task.id, text: task.text,
        dispatchMode: { type: running ? "queue_after_active" : "start_immediately" } };
      if (isBridgeThread(task.threadId)) await bridgeFor(task.threadId).dispatch(payload);
      else await dispatch(client, queue, payload);
      catalogs.refreshRequestWatchers(task.threadId);
    } finally {
      client.close();
    }
  }

  let pushDesktop;
  if (state) {
    const taskPush = installTaskPush(app, {
      state, environmentId: environment.environmentId, readCatalog: catalogs.readCatalog,
      watchRequests(enabled) {
        if (!enabled) {
          pushDesktop?.close();
          return;
        }
        if (pushDesktop) return;
        const source = mobileRequests();
        const client = openDesktop((event) => {
          const threadId = source.observe(event);
          if (threadId) catalogs.refreshRequestWatchers(threadId);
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

  const host = {
    openDesktop, queue, harness, claude, antigravity, bridgeFor, isBridgeThread, workspaceForThread,
    environment, auth, scopes, privateEndpoints, signedAssets, uploads, takeTicket,
    readUsage, usageError: usage.usageError, refreshUsageAccounts: usage.refreshUsageAccounts,
    withUsageLimits: usage.withUsageLimits,
    models: codexModels.models, withCodexModelSettings: codexModels.withCodexModelSettings,
    invalidateModels: codexModels.invalidate,
    pins, configWatchers, requestSources, claudeProvider,
    catalog: catalogs.catalog, readCatalog: catalogs.readCatalog, knownWorkspace: catalogs.knownWorkspace,
    catalogWatchers: catalogs.catalogWatchers, refreshCatalogWatchers: catalogs.refreshCatalogWatchers,
    detailWatchers: catalogs.detailWatchers,
    refreshRequestWatchers: catalogs.refreshRequestWatchers, refreshHarnessProvider: catalogs.refreshHarnessProvider,
    harnessProvider: catalogs.harnessProvider,
    shell: views.shell, detail: views.detail, withDesktop: views.withDesktop, compactSnapshot: views.compactSnapshot,
    ...createDetailFingerprints({ compactSnapshot: views.compactSnapshot }),
    threadSearch, dispatch,
  };
  installThreadRoutes(app, host);
  const rpc = createRpcSocket(host);
  const upgrade = rpc.upgrade;
  upgrade.close = () => {
    rpc.close();
    for (const close of closers) {
      try { close(); } catch {}
    }
  };
  return upgrade;
}
