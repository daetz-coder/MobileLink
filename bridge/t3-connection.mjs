import { createTurnReceipts } from "./turn-receipts.mjs";
import manifest from "../package.json" with { type: "json" };
import { createHash } from "node:crypto";
import { compress } from "hono/compress";
import { hostname } from "node:os";
import { createPrivateEndpoints } from "./tailscale-endpoint.mjs";
import { isClaudeThread } from "./claude-conversations.mjs";
import { isGeminiThread } from "./gemini-conversations.mjs";
import { isAntigravityThread } from "./antigravity-conversations.mjs";
import { mobileRequests } from "./t3-requests.mjs";
import { installSignedThreadAssets, installThreadAssetResolver } from "./thread-assets.mjs";
import { usageSummaryReader } from "./usage-history.mjs";
import { usageAccountReader } from "./usage-accounts.mjs";
import { installThreadFilePreview } from "./thread-file-preview.mjs";
import { installThreadGitReview } from "./thread-git-review.mjs";
import { threadSearchReader } from "./thread-search.mjs";
import { codexThreadPins } from "./codex-thread-pins.mjs";
import { threadVisits } from "./thread-visits.mjs";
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

export function installNativeHost(app, { key, matches, nativeToken, queue, claude, antigravity, gemini, openDesktop = desktopClient, signedAssets = installSignedThreadAssets(app, key),
  uploads, state,
  readUsage: providedReadUsage, usageAccounts = usageAccountReader({ openDesktop, claude, antigravity, gemini }),
}) {
  const bridgeFor = (id) =>
    isClaudeThread(id) ? claude
    : isGeminiThread(id) ? gemini
    : isAntigravityThread(id) ? antigravity
    : null;
  const isBridgeThread = (id) => isClaudeThread(id) || isAntigravityThread(id) || isGeminiThread(id);
  const pins = state ? codexThreadPins(state) : null;
  const visits = state ? threadVisits(state) : null;
  const environment = {
    environmentId: "mobilecodex-" + createHash("sha256").update(key).digest("hex").slice(0, 16),
    label: process.env.MOBILELINK_HOST_LABEL?.trim() || hostname().replace(/\.local$/i, "") || "Mac",
    platform: { os: process.platform, arch: process.arch },
    serverVersion: manifest.version,
    orchestrationProtocolVersion: 2,
    capabilities: {
      connectionProbe: true,
      // Explicit flags let mobile request the catalog while the socket is opening.
      shellThreadFamilies: false,
      shellOlderSettled: false,
      mobileCodexWorkspace: true,
      threadRuntimeModes: true,
      vcsBranchStatus: true,
      ...(pins ? { threadPinning: true } : {}),
      ...(uploads ? { attachmentUploads: true, fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 } } : {}),
      ...(claude ? { claudeChats: true } : {}),
      ...(gemini ? { geminiChats: true } : {}),
      ...(antigravity ? { antigravityChats: true } : {}),
    },
  };
  // The pairing-derived environment id is stable per Mac and differs between Macs
  // that report the same hostname, so usage sources merge instead of collapsing.
  const readUsage = providedReadUsage ?? usageSummaryReader({
    ...(state ? { antigravityState: state } : {}),
    machineId: environment.environmentId,
  });
  app.use("/api/orchestration/*", compress());
  const privateEndpoints = createPrivateEndpoints(Number(process.env.PORT || 3773));
  const { takeTicket } = installAuthRoutes(app, { key, matches, nativeToken, environment });
  const configWatchers = new Set();
  const requestSources = new Map();

  const codexModels = createCodexModels();
  const views = createThreadViews({
    openDesktop, queue, pins, visits, claude, antigravity, gemini, bridgeFor, isBridgeThread,
    defaultModel: codexModels.defaultModel,
  });
  const catalogs = createCatalogSync({
    openDesktop, requestSources, readCatalogShell: views.readDesktopShell,
    readArchivedShell: (client) => views.shell(client, true),
    visits, claude, antigravity, gemini, configWatchers,
  });
  const usage = installUsageRoutes(app, {
    readUsage, usageAccounts,
    onAccountsRefreshed: () => {
      for (const notify of configWatchers) notify();
    },
  });

  async function workspaceForThread(id) {
    if (isBridgeThread(id)) return bridgeFor(id)?.workspaceForThread(id);
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return null;
    const client = openDesktop();
    try {
      const { thread } = await client.call("thread/read", { threadId: id, includeTurns: false });
      return thread?.cwd ?? null;
    } finally {
      client.close();
    }
  }
  installThreadFilePreview(app, workspaceForThread);
  installThreadGitReview(app, workspaceForThread);
  const closers = [() => catalogs.close?.()];
  installThreadAssetResolver(app, {
    openDesktop, workspaceForThread, signedAssets, uploads,
    bridgeDetail: async (threadId, itemId) => {
      const snapshot = await bridgeFor(threadId)?.detail(threadId, {});
      return snapshot?.projection.turnItems.find((item) => item.id === itemId);
    },
  });

  const threadSearch = threadSearchReader((id, client, cursor) => views.detail(client, id, { cursor, bounded: true, deferMedia: true }));

  let pushDesktop;
  if (state) {
    const taskPush = installTaskPush(app, {
      state, environmentId: environment.environmentId, readCatalog: catalogs.readCatalog,
      pendingRequests: () => [...requestSources.keys()].flatMap(source => source.summaries()),
      watchRequests(enabled) {
        if (!enabled) {
          const prev = pushDesktop;
          pushDesktop = undefined;
          prev?.close();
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
    openDesktop, queue, claude, antigravity, gemini, bridgeFor, isBridgeThread, workspaceForThread,
    environment, auth, scopes, privateEndpoints, signedAssets, uploads, takeTicket,
    readUsage, usageError: usage.usageError, refreshUsageAccounts: usage.refreshUsageAccounts,
    withUsageLimits: usage.withUsageLimits,
    models: codexModels.models, withCodexModelSettings: codexModels.withCodexModelSettings,
    invalidateModels: codexModels.invalidate,
    pins, visits, configWatchers, requestSources,
    catalog: catalogs.catalog, readCatalog: catalogs.readCatalog, knownWorkspace: catalogs.knownWorkspace,
    catalogWatchers: catalogs.catalogWatchers, refreshCatalogWatchers: catalogs.refreshCatalogWatchers,
    detailWatchers: catalogs.detailWatchers,
    refreshRequestWatchers: catalogs.refreshRequestWatchers,
    pageForItem: views.pageForItem,
    shell: views.shell, detail: views.detail, withDesktop: views.withDesktop, compactSnapshot: views.compactSnapshot,
    ...createDetailFingerprints({ compactSnapshot: views.compactSnapshot, state }),
    threadSearch, dispatch, turnReceipts: createTurnReceipts(state),
  };
  installThreadRoutes(app, host);
  const rpc = createRpcSocket(host);
  const upgrade = rpc.upgrade;
  upgrade.refreshUsageAccounts = usage.refreshUsageAccounts;
  upgrade.warmCatalog = catalogs.readCatalog;
  upgrade.flushFingerprints = host.flushFingerprints;
  upgrade.close = () => {
    rpc.close();
    const flushed = host.flushFingerprints();
    for (const close of closers) {
      try { close(); } catch {}
    }
    return flushed;
  };
  return upgrade;
}
