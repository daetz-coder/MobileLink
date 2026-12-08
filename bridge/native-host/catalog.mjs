import { isDeepStrictEqual } from "node:util";
import { realpath } from "node:fs/promises";
import { createShellSync } from "../shell-sync.mjs";
import { mergeShellCatalogs } from "../harness-conversations.mjs";
import { nextSequence } from "../t3-desktop.mjs";

// Merges the Codex desktop, Harness, Claude Code, and Antigravity catalogs behind one snapshot.
export function createCatalogSync({ openDesktop, requestSources, readCatalogShell, readArchivedShell, harness, claude, antigravity, configWatchers }) {
  let catalogPollTimer = null;
  function syncCatalogPolling() {
    if (catalogWatchers.size > 0 && !catalogPollTimer) {
      catalogPollTimer = setInterval(() => {
        if (catalogWatchers.size === 0) {
          clearInterval(catalogPollTimer);
          catalogPollTimer = null;
          return;
        }
        void readCatalog().catch(() => {});
      }, 2_000);
      catalogPollTimer.unref?.();
    } else if (catalogWatchers.size === 0 && catalogPollTimer) {
      clearInterval(catalogPollTimer);
      catalogPollTimer = null;
    }
  }
  const catalogWatchers = new Set();
  for (const method of ["add", "delete", "clear"]) {
    const original = catalogWatchers[method].bind(catalogWatchers);
    catalogWatchers[method] = (...args) => {
      const result = original(...args);
      syncCatalogPolling();
      return result;
    };
  }
  const detailWatchers = new Map();
  // Engine scans are expensive; only keep the short interval while a client actually watches.
  const refreshDelay = (active, idle) =>
    catalogWatchers.size > 0 || detailWatchers.size > 0 ? active : idle;
  const refreshCatalogWatchers = () => {
    for (const schedule of catalogWatchers) schedule();
  };
  function refreshRequestWatchers(threadId) {
    refreshCatalogWatchers();
    for (const notify of detailWatchers.get(threadId) ?? []) notify();
  }
  claude?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  antigravity?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  antigravity?.onProviderChange?.((provider) => {
    for (const notify of configWatchers) notify({ antigravity: provider });
  });
  let harnessCatalog, harnessCatalogRead, harnessProvider, harnessProviderRead;
  let claudeCatalog, claudeCatalogRead, claudeRevision, refreshClaudeAfter = 0;
  let antigravityCatalog, antigravityCatalogRead, antigravityRevision, refreshAntigravityAfter = 0;
  let refreshHarnessAfter = 0, scanDesktopAfter;

  function refreshHarnessProvider() {
    if (!harness) return;
    harnessProviderRead ??= harness.providerInfo().then((provider) => {
      if (!provider || provider.checkedAt === harnessProvider?.checkedAt) return;
      harnessProvider = provider;
      for (const notify of configWatchers) notify({ dsh: provider });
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
      const snapshot = await readCatalogShell(client, false, { indexed });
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
        { ...snapshot, threads },
        harnessCatalog,
        claudeCatalog,
        antigravityCatalog,
      );
    } finally {
      client.close();
    }
  }, nextSequence);

  function readCatalog() {
    const pendingRevisions = [];
    const claudeStale = Boolean(claude && claudeRevision !== claude.revision());
    if (claude && !claudeCatalogRead &&
        (Date.now() >= refreshClaudeAfter || claudeStale)) {
      const revision = claude.revision();
      claudeCatalogRead = claude.catalog().then((snapshot) => {
        if (!claudeCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, claudeCatalog)) return;
        claudeCatalog = snapshot;
        catalog.invalidate?.();
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        claudeRevision = revision;
        refreshClaudeAfter = Date.now() + refreshDelay(1_800, 30_000);
        claudeCatalogRead = undefined;
      });
    }
    if (claudeStale && claudeCatalogRead) pendingRevisions.push(claudeCatalogRead);
    const antigravityStale = Boolean(antigravity && antigravityRevision !== antigravity.revision());
    if (antigravity && !antigravityCatalogRead &&
        (Date.now() >= refreshAntigravityAfter || antigravityStale)) {
      const revision = antigravity.revision();
      antigravityCatalogRead = antigravity.catalog().then((snapshot) => {
        if (!antigravityCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, antigravityCatalog)) return;
        antigravityCatalog = snapshot;
        catalog.invalidate?.();
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        antigravityRevision = revision;
        refreshAntigravityAfter = Date.now() + refreshDelay(1_800, 30_000);
        antigravityCatalogRead = undefined;
      });
    }
    if (antigravityStale && antigravityCatalogRead) pendingRevisions.push(antigravityCatalogRead);
    if (harness && !harnessCatalogRead && Date.now() >= refreshHarnessAfter) {
      refreshHarnessProvider();
      harnessCatalogRead = harness.merge({ threads: [], projects: [] }).then((snapshot) => {
        if (!harnessCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, harnessCatalog)) return;
        harnessCatalog = snapshot;
        catalog.invalidate?.();
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        refreshHarnessAfter = Date.now() + refreshDelay(2_000, 15_000);
        harnessCatalogRead = undefined;
      });
    }
    const readFresh = () => catalog.read().then((snapshot) => {
      lastCatalogSnapshot = snapshot;
      return snapshot;
    });
    return pendingRevisions.length ? Promise.all(pendingRevisions).then(readFresh) : readFresh();
  }

  let lastCatalogSnapshot;
  const realpathCache = new Map();
  async function cachedRealpath(cwd) {
    const cached = realpathCache.get(cwd);
    if (cached && Date.now() - cached.at < 30_000) return cached.value;
    const value = await realpath(cwd);
    if (realpathCache.size >= 128) realpathCache.delete(realpathCache.keys().next().value);
    realpathCache.set(cwd, { value, at: Date.now() });
    return value;
  }

  function hasWorkspace(snapshot, cwd) {
    return Boolean(
      snapshot &&
        (snapshot.projects.some((project) => project.workspaceRoot === cwd) ||
          snapshot.threads.some((thread) => thread.worktreePath === cwd)),
    );
  }

  let lastArchivedSnapshot;
  let archivedSnapshotAt = 0;
  async function loadArchivedSnapshot() {
    if (lastArchivedSnapshot && Date.now() - archivedSnapshotAt < 15_000) return lastArchivedSnapshot;
    if (readArchivedShell) {
      const client = openDesktop();
      try {
        lastArchivedSnapshot = await readArchivedShell(client);
      } finally {
        client.close();
      }
    } else {
      const [claudeArchived, antigravityArchived] = await Promise.all([
        claude?.catalog(true).catch(() => undefined),
        antigravity?.catalog(true).catch(() => undefined),
      ]);
      lastArchivedSnapshot = mergeShellCatalogs({ threads: [], projects: [] }, claudeArchived, antigravityArchived);
    }
    archivedSnapshotAt = Date.now();
    return lastArchivedSnapshot;
  }

  async function knownWorkspace(cwd) {
    if (typeof cwd !== "string" || !cwd.startsWith("/")) throw Error("Workspace is unavailable.");
    if (!hasWorkspace(lastCatalogSnapshot, cwd) && !hasWorkspace(lastArchivedSnapshot, cwd)) {
      lastCatalogSnapshot = await readCatalog();
      if (!hasWorkspace(lastCatalogSnapshot, cwd)) {
        const archived = await loadArchivedSnapshot().catch(() => null);
        if (!hasWorkspace(archived, cwd)) throw Error("Workspace is unavailable.");
      }
    }
    return cachedRealpath(cwd);
  }

  function close() {
    if (catalogPollTimer) {
      clearInterval(catalogPollTimer);
      catalogPollTimer = null;
    }
  }

  return {
    catalog, readCatalog, knownWorkspace, catalogWatchers, detailWatchers,
    refreshCatalogWatchers, refreshRequestWatchers, refreshHarnessProvider,
    harnessProvider: () => harnessProvider,
    close,
  };
}
