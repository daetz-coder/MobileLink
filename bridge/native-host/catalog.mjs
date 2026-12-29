import { isDeepStrictEqual } from "node:util";
import { realpath } from "node:fs/promises";
import { createShellSync } from "../shell-sync.mjs";
import { mergeShellCatalogs } from "../chat-bridge-core.mjs";
import { nextSequence } from "../t3-desktop.mjs";

// Merges the Codex desktop, Claude Code, and Antigravity catalogs behind one snapshot.
export function createCatalogSync({ openDesktop, requestSources, readCatalogShell, readArchivedShell, visits, claude, antigravity, gemini, configWatchers }) {
  let catalogPollTimer = null;
  let catalogPollRunning = false;
  function catalogPollInterval() {
    const hasRunning = lastCatalogSnapshot?.threads?.some((thread) => thread.status === "running");
    return hasRunning ? 4_000 : 10_000;
  }
  function scheduleCatalogPoll() {
    if (catalogWatchers.size === 0 || catalogPollTimer || catalogPollRunning) return;
    catalogPollTimer = setTimeout(() => {
      catalogPollTimer = null;
      if (catalogWatchers.size === 0) return;
      catalogPollRunning = true;
      void readCatalog().catch(() => {}).finally(() => {
        catalogPollRunning = false;
        scheduleCatalogPoll();
      });
    }, catalogPollInterval());
    catalogPollTimer.unref?.();
  }
  function syncCatalogPolling() {
    if (catalogWatchers.size > 0) {
      scheduleCatalogPoll();
    } else if (catalogPollTimer) {
      clearTimeout(catalogPollTimer);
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
  gemini?.onCatalogChange(() => {
    catalog.invalidate();
    refreshCatalogWatchers();
  });
  claude?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  antigravity?.onCatalogChange(() => { for (const schedule of catalogWatchers) schedule(); });
  antigravity?.onProviderChange?.((provider) => {
    for (const notify of configWatchers) notify({ antigravity: provider });
  });
  let claudeCatalog, claudeCatalogRead, claudeAttemptedRevision, refreshClaudeAfter = 0;
  let antigravityCatalog, antigravityCatalogRead, antigravityAttemptedRevision, refreshAntigravityAfter = 0;
  let scanDesktopAfter;
  let lastGeminiCatalog;
  const sourceReads = new Map();
  function loadSource(provider, fallback) {
    if (!provider) return undefined;
    let job = sourceReads.get(provider);
    if (!job) {
      job = provider.catalog().catch(() => fallback)
        .finally(() => sourceReads.delete(provider));
      sourceReads.set(provider, job);
    }
    return job;
  }

  const catalog = createShellSync(async () => {
    const client = openDesktop();
    try {
      const now = Date.now();
      const indexed = scanDesktopAfter === undefined || now < scanDesktopAfter;
      // Periodically give the desktop a chance to repair its index from session files.
      if (scanDesktopAfter === undefined) scanDesktopAfter = now + 20_000;
      else if (!indexed) scanDesktopAfter = now + 60_000;
      const [snapshot, geminiCatalog] = await Promise.all([
        readCatalogShell(client, false, { indexed, onDeferredCounts() {
          catalog.invalidate();
          refreshCatalogWatchers();
        } }),
        loadSource(gemini, lastGeminiCatalog),
        claudeCatalogRead,
        antigravityCatalogRead,
      ]);
      lastGeminiCatalog = geminiCatalog;
      const pending = new Map();
      for (const source of requestSources.keys()) {
        for (const { threadId, request } of source.summaries()) {
          const current = pending.get(threadId);
          if (!current || request.createdAt < current.createdAt) pending.set(threadId, request);
        }
      }
      const threads = pending.size === 0 ? snapshot.threads : snapshot.threads.map((thread) => {
        if (thread.desktopOfflineSince) return thread;
        const request = pending.get(thread.id);
        // The native catalog may omit child shells. Surface the oldest child
        // request separately so the parent never answers a child's RPC.
        let childRequest;
        for (const task of thread.pendingBackgroundTasks ?? []) {
          if (task.kind !== "subagent" || !task.childThreadId) continue;
          const candidate = pending.get(task.childThreadId);
          if (candidate && (!childRequest || candidate.createdAt < childRequest.createdAt))
            childRequest = candidate;
        }
        if (!request && !childRequest) return thread;
        return {
          ...thread,
          ...(request ? { pendingRuntimeRequest: request } : {}),
          ...(childRequest ? { pendingChildRequest: childRequest } : {}),
        };
      });
      const geminiProjectRoots = [
        ...snapshot.projects,
        ...(claudeCatalog?.projects ?? []),
        ...(antigravityCatalog?.projects ?? []),
      ].map((project) => project.workspaceRoot).filter(Boolean);
      void gemini?.syncSidebarWorkspaces?.(geminiProjectRoots)?.catch(() => {});
      const merged = mergeShellCatalogs(
        { ...snapshot, threads },
        claudeCatalog,
        antigravityCatalog,
        geminiCatalog,
      );
      if (!visits) return merged;
      return { ...merged, threads: merged.threads.map((thread) => visits.apply(thread)) };
    } finally {
      client.close();
    }
  }, nextSequence);

  function readCatalog() {

    const claudeStale = Boolean(claude && claudeAttemptedRevision !== claude.revision());
    if (claude && !claudeCatalogRead &&
        (Date.now() >= refreshClaudeAfter || claudeStale)) {
      if (claudeStale) catalog.invalidate();
      claudeAttemptedRevision = claude.revision();
      claudeCatalogRead = claude.catalog().then((snapshot) => {
        if (!claudeCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, claudeCatalog)) return;
        claudeCatalog = snapshot;
        if (!claudeStale) catalog.invalidate();
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        refreshClaudeAfter = Date.now() + refreshDelay(1_800, 30_000);
        claudeCatalogRead = undefined;
      });
    }

    const antigravityStale = Boolean(antigravity && antigravityAttemptedRevision !== antigravity.revision());
    if (antigravity && !antigravityCatalogRead &&
        (Date.now() >= refreshAntigravityAfter || antigravityStale)) {
      if (antigravityStale) catalog.invalidate();
      antigravityAttemptedRevision = antigravity.revision();
      antigravityCatalogRead = antigravity.catalog().then((snapshot) => {
        if (!antigravityCatalog && snapshot.threads.length === 0) return;
        if (isDeepStrictEqual(snapshot, antigravityCatalog)) return;
        antigravityCatalog = snapshot;
        if (!antigravityStale) catalog.invalidate();
        for (const schedule of catalogWatchers) schedule();
      }).catch(() => {}).finally(() => {
        refreshAntigravityAfter = Date.now() + refreshDelay(1_800, 30_000);
        antigravityCatalogRead = undefined;
      });
    }

    const readFresh = () => catalog.read().then((snapshot) => {
      lastCatalogSnapshot = snapshot;
      return snapshot;
    });
    return readFresh();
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
      const [claudeArchived, antigravityArchived, geminiArchived] = await Promise.all([
        claude?.catalog(true).catch(() => undefined),
        antigravity?.catalog(true).catch(() => undefined),
        gemini?.catalog(true).catch(() => undefined),
      ]);
      lastArchivedSnapshot = mergeShellCatalogs({ threads: [], projects: [] }, claudeArchived, antigravityArchived, geminiArchived);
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
      clearTimeout(catalogPollTimer);
      catalogPollTimer = null;
    }
  }

  return {
    catalog, readCatalog, knownWorkspace, catalogWatchers, detailWatchers,
    refreshCatalogWatchers, refreshRequestWatchers,
    close,
  };
}
