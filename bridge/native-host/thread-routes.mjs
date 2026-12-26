import { codexPermissions } from "../codex-permissions.mjs";
import { workCursorPrefix, workPage } from "./deferred-work.mjs";
import { createHash } from "node:crypto";
import { readGitBranch } from "../thread-git-review.mjs";
import { threadResult } from "../thread-result.mjs";

export function installThreadRoutes(app, host) {
  const {
    openDesktop, models, claude, antigravity, gemini, workspaceForThread,
    readCatalog, catalog, shell, detail, withDesktop, compactSnapshot,
    catalogWatchers, refreshCatalogWatchers, detailHash, detailFingerprint, rememberDetail,
  } = host;
  // Retried submissions share the in-flight operation and the resulting desktop thread.
  if (gemini) {
    app.get("/api/mobilecodex/gemini/chats", async (c) => {
      try { return c.json(await gemini.desktopInfo()); }
      catch (error) { return c.json({ error: error.message }, 503); }
    });
    app.post("/api/mobilecodex/threads/:threadId/gemini-sync", async (c) => {
      const threadId = c.req.param("threadId");
      try {
        const result = await gemini.syncHistory(threadId);
        catalog?.invalidate?.();
        refreshCatalogWatchers?.();
        return c.json(result);
      } catch (error) {
        return c.json({ error: error.message }, 503);
      }
    });
  }
  const maxInflightRecords = 256;
  const setBounded = (map, key, value) => {
    map.set(key, value);
    if (map.size > maxInflightRecords) map.delete(map.keys().next().value);
  };
  const creations = new Map();
  const forks = new Map();
  app.post("/api/mobilecodex/threads/:threadId/fork", async (c) => {
    const source = c.req.param("threadId");
    const body = await c.req.json().catch(() => ({}));
    if (!body || typeof body !== "object") return c.body(null, 400);
    const { requestId } = body;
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
      setBounded(forks, requestId, { source, operation });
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
    const { projectId, text, requestId, engine = "codex", model, effort, runtimeMode, reviewSource, desktopId } = payload;
    if (
      typeof projectId !== "string" || !/^[a-f0-9]{64}$/.test(projectId) ||
      typeof requestId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId) ||
      !["codex", "claude", "antigravity", "gemini"].includes(engine) ||
      (runtimeMode !== undefined && (engine === "gemini" ||
        !["approval-required", "auto-accept-edits", "auto", "full-access"].includes(runtimeMode))) ||
      (reviewSource !== undefined && (typeof reviewSource !== "string" || reviewSource.length > 240)) ||
      (model !== undefined && (typeof model !== "string" || !model)) ||
      (effort !== undefined && (typeof effort !== "string" || !effort || !model)) ||
      typeof text !== "string" ||
      (desktopId !== undefined && (engine !== "gemini" || typeof desktopId !== "string" || !desktopId.startsWith("sidebar.conversation."))) ||
      (!text.trim() && !desktopId)
    )
      return c.json({ error: "Invalid thread request" }, 400);
    const bridge = engine === "gemini" ? gemini : engine === "antigravity" ? antigravity : claude;
    if (engine !== "codex" && !bridge) return c.json({ error: "Chat bridge is unavailable" }, 503);
    const signature = createHash("sha256")
      .update(JSON.stringify([projectId, engine, text, model, effort, runtimeMode, reviewSource, desktopId]))
      .digest("hex");
    const previous = creations.get(requestId);
    if (previous && previous.signature !== signature)
      return c.json({ error: "Request changed" }, 409);
    if (!previous) {
      const operation = (async () => {
        let client;
        const desktop = () => client ??= openDesktop();
        try {
          if (model !== undefined) {
            const matches = (available) => {
              const chosen = available.find(entry => entry.slug === model);
              const reasoning = chosen?.capabilities?.optionDescriptors?.find(option => option.role === "reasoning");
              return chosen && (effort === undefined || reasoning?.options?.some(option => option.id === effort));
            };
            const list = async refresh => {
              if (engine === "codex") return models(desktop(), refresh);
              if (refresh && engine === "claude") await bridge.refreshModels?.();
              return (await bridge.providerInfo(refresh)).models;
            };
            if (!matches(await list(false)) && (engine === "gemini" || !matches(await list(true))))
              return { invalidSelection: true };
          }
          const findProject = (snapshot) => snapshot.projects.find((p) => p.id === projectId);
          const current = await readCatalog();
          const project = findProject(current) ?? findProject(await shell(desktop(), false));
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
            const threadId = await bridge.create(cwd, requestId, { model, effort, ...(runtimeMode ? { runtimeMode } : {}), ...(desktopId ? { desktopId } : {}) });
            if (desktopId && !text.trim()) return { threadId };
            try {
              await bridge.prompt(threadId, requestId, text);
              for (const schedule of catalogWatchers) schedule();
            } catch (error) {
              return { threadId, warning: error.message };
            }
            return { threadId };
          }
          const { thread } = await desktop().call("thread/start", {
            cwd, ...(model === undefined ? {} : { model }),
            ...(runtimeMode ? codexPermissions(runtimeMode) : {}),
          });
          try {
            await desktop().call("turn/start", {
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
          client?.close();
        }
      })();
      setBounded(creations, requestId, { signature, operation });
      operation.then(
        (result) => {
          if (creations.get(requestId)?.operation !== operation) return;
          if (result.invalidSelection) creations.delete(requestId);
          else setTimeout(() => {
            if (creations.get(requestId)?.operation === operation) creations.delete(requestId);
          }, 30 * 60_000).unref();
        },
        () => {
          if (creations.get(requestId)?.operation === operation) creations.delete(requestId);
        },
      );
    }
    try {
      const result = await (previous ?? creations.get(requestId)).operation;
      return result.invalidSelection
        ? c.json({ error: "The selected model or reasoning effort is unavailable: " + [model, effort].filter(Boolean).join(" / ") }, 400)
        : c.json(result);
    } catch (error) {
      return c.json({ error: error.message }, 503);
    }
  });
  app.get("/api/orchestration/shell", async (c) => {
    try {
      // The socket refreshes the catalog before it replays from this cursor.
      if (catalog.since(Number(c.req.query("resumeFrom"))) !== null) return c.json({ resumable: true });
      return c.json(await readCatalog());
    } catch (e) {
      return c.json({ error: e.message }, 503);
    }
  });
  app.get("/api/mobilecodex/connection-check", async (c) => {
    try {
      const { snapshotSequence } = await readCatalog();
      return c.json({ catalog: true, snapshotSequence, checkedAt: new Date().toISOString() });
    } catch {
      return c.json({ catalog: false, checkedAt: new Date().toISOString() }, 503);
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
        const compact = bounded && c.req.query("compactTurnItems") === "1";
        const s = await detail(client, c.req.param("threadId"), {
          bounded,
          deferWork: bounded && c.req.query("deferWork") === "1",
          deferMedia: bounded && c.req.query("deferWork") === "1",
          // The app's first paint already asks for the compacted shape, so it can take a
          // slightly stale history while the bridge replays the current one.
          allowStale: compact,
        });
        if (suffix === "/transcript") {
          return {
            threadId: s.projection.thread.id,
            title: s.projection.thread.title,
            updatedAt: s.projection.updatedAt,
            items: s.projection.visibleTurnItems,
          };
        }
        if (detailFingerprint) {
          const { hash, snapshot } = detailFingerprint(s, compact);
          rememberDetail(s.snapshotSequence, hash);
          return snapshot;
        }
        rememberDetail(s.snapshotSequence, detailHash(s));
        return compactSnapshot(s, compact);
      }),
    );
  }
  app.get("/api/orchestration/threads/:threadId/history", (c) =>
    withDesktop(c, async (client) => {
      let cursor = c.req.query("cursor");
      if (!cursor) throw Error("Missing history cursor");
      const through = c.req.query("throughEntryId");
      if (c.req.query("view") === "work" && cursor.startsWith(workCursorPrefix))
        return workPage(detail, client, c.req.param("threadId"), cursor, through);
      const pages = [];
      let page;
      let found = false;
      do {
        page = await detail(client, c.req.param("threadId"), {
          bounded: true,
          cursor,
          deferWork: !through && c.req.query("deferWork") === "1",
          deferMedia: c.req.query("deferWork") === "1",
        });
        const pageItems = page.projection.visibleTurnItems;
        pages.push(pageItems);
        if (through && !found) {
          found = pageItems.some((row) => row.sourceItemId === through || row.item.messageId === through);
        }
        const next = page.historyCursor;
        // A daemon that repeats its cursor cannot make progress; stop instead of
        // walking the thread forever, and cap the walk for a stale item id.
        if (next === cursor) {
          cursor = null;
          break;
        }
        cursor = next;
      } while (cursor && through && !found && pages.length < 50);
      pages.reverse();
      const items = pages.length === 1 ? pages[0] : pages.flat();
      return {
        items,
        snapshotSequence: page.snapshotSequence,
        nextCursor: cursor,
        hasMoreHistory: Boolean(cursor),
      };
    }),
  );
}
