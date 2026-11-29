import { randomBytes, createHash } from "node:crypto";
import { compress } from "hono/compress";
import { homedir } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { createPrivateEndpoints } from "./tailscale-endpoint.mjs";
import { createShellSync } from "./shell-sync.mjs";
import { isHarnessThread } from "./harness-conversations.mjs";
import { mobileRequests } from "./t3-requests.mjs";
import {
  desktopClient,
  shellSnapshot,
  detailSnapshot,
  dispatch,
  nextSequence,
} from "./t3-desktop.mjs";

const scopes = ["orchestration:read", "orchestration:operate"];
const auth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "mc_owner",
};
const tokenType = "urn:ietf:params:oauth:token-type:access_token";

export function installNativeHost(app, { key, matches, nativeToken, queue, harness }) {
  const environment = {
    environmentId: "mobilecodex-" + createHash("sha256").update(key).digest("hex").slice(0, 16),
    label: "MobileCodex · Mac",
    platform: { os: process.platform, arch: process.arch },
    serverVersion: "0.1.0",
    orchestrationProtocolVersion: 2,
    capabilities: { connectionProbe: true, ...(harness ? { harnessChats: true } : {}) },
  };
  app.use("/api/orchestration/*", compress());
  const privateEndpoints = createPrivateEndpoints(Number(process.env.PORT || 3773));
  const tickets = new Map();
  app.get("/.well-known/t3/environment", (c) => c.json(environment));
  app.post("/oauth/token", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = new URLSearchParams(await c.req.text());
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
    const until = Date.now() + 30000;
    for (const [k, v] of tickets) if (v < Date.now()) tickets.delete(k);
    tickets.set(ticket, until);
    return c.json({ ticket, expiresAt: new Date(until).toISOString() });
  };
  app.post("/api/auth/websocket-ticket", mint);
  app.post("/api/auth/websocket-ticket/rpc", mint);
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
            capabilities: null,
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
  async function withDesktop(c, fn) {
    const client = desktopClient();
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
    const snapshot = defaultModel(client).then((model) => shellSnapshot(client, archived, model, queue));
    return harness ? harness.merge(snapshot, archived) : snapshot;
  }
  async function detail(client, id, options) {
    if (isHarnessThread(id)) {
      if (!harness) throw Error("Harness bridge is unavailable");
      return harness.detail(id, options);
    }
    return detailSnapshot(client, queue, id, await defaultModel(client), options);
  }
  // Retried submissions share the in-flight operation and the resulting desktop thread.
  const creations = new Map();
  app.post("/api/mobilecodex/threads", async (c) => {
    const { projectId, text, requestId, engine = "codex" } = await c.req.json();
    if (
      !/^[a-f0-9]{64}$/.test(projectId) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId) ||
      (engine !== "codex" && engine !== "dsh") ||
      typeof text !== "string" ||
      !text.trim()
    )
      return c.json({ error: "Invalid thread request" }, 400);
    if (engine === "dsh" && !harness) return c.json({ error: "Harness bridge is unavailable" }, 503);
    const signature = createHash("sha256")
      .update(JSON.stringify([projectId, engine, text]))
      .digest("hex");
    const previous = creations.get(requestId);
    if (previous && previous.signature !== signature)
      return c.json({ error: "Request changed" }, 409);
    if (!previous) {
      const operation = (async () => {
        const client = desktopClient();
        try {
          const project = (await shell(client, false)).projects.find((p) => p.id === projectId);
          if (!project) throw Error("Project is unavailable");
          if (engine === "dsh") {
            const threadId = await harness.create(project.workspaceRoot, requestId);
            try {
              await harness.prompt(threadId, requestId, text);
            } catch (error) {
              return { threadId, warning: error.message };
            }
            return { threadId };
          }
          const { thread } = await client.call("thread/start", { cwd: project.workspaceRoot });
          try {
            await client.call("turn/start", {
              threadId: thread.id,
              clientUserMessageId: requestId,
              input: [{ type: "text", text }],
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
      return c.json(await (previous ?? creations.get(requestId)).operation);
    } catch (error) {
      return c.json({ error: error.message }, 503);
    }
  });
  const catalog = createShellSync(async () => {
    const client = desktopClient();
    try {
      return await shell(client, false);
    } finally {
      client.close();
    }
  }, nextSequence);
  app.get("/api/orchestration/shell", async (c) => {
    try {
      // The socket refreshes the catalog before it replays from this cursor.
      if (catalog.since(Number(c.req.query("resumeFrom"))) !== null) return c.json({ resumable: true });
      return c.json(await catalog.read());
    } catch (e) {
      return c.json({ error: e.message }, 503);
    }
  });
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
  app.get("/api/projects", (c) =>
    withDesktop(c, async (client) => ({
      projects: (await shell(client, false)).projects,
      updatedAt: new Date().toISOString(),
    })),
  );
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
    const requests = mobileRequests();
    const client = desktopClient((event) => {
      requests.observe(event);
      for (const s of streams.values())
        if (
          s.threadId === event.params?.threadId ||
          (!s.threadId &&
            ["thread/started", "thread/archived", "thread/name/updated", "turn/completed", "thread/queue/changed"].includes(
              event.method,
            ))
        )
          s.schedule();
    });
    function watch(id, threadId, read, completionMarker, cursor, compact) {
      let follow;
      let first = true;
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
        try {
          const data = await read(follow?.live());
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
        if (!timer) timer = setTimeout(refresh, 400);
      }
      const poll = setInterval(() => {
        follow?.connect();
        schedule();
      }, threadId ? 5000 : 20000);
      if (harness && isHarnessThread(threadId)) {
        follow = harness.follow(threadId, (shellChanged) => {
          schedule();
          if (shellChanged) for (const stream of streams.values()) if (!stream.threadId) stream.schedule();
        });
        follow.connect();
      }
      streams.set(id, {
        threadId,
        schedule,
        stop: () => {
          follow?.stop();
          clearInterval(poll);
          clearTimeout(timer);
        },
      });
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
          return;
        }
        if (r._tag !== "Request") return;
        const { id, tag, payload } = r;
        if (process.env.MOBILECODEX_TRACE_NATIVE) console.info("T3 RPC", tag);
        switch (tag) {
          case "subscribeServerConfig":
          case "server.getConfig":
          case "server.refreshProviders": {
            if (tag === "server.refreshProviders" && payload.refreshModels) modelsPromise = null;
            const [codexModels, harnessProvider] = await Promise.all([
              models(client), harness?.providerInfo(tag === "server.refreshProviders" && payload.refreshModels === true),
            ]);
            const provider = {
              instanceId: "codex",
              driver: "codex",
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "unknown" },
              checkedAt: new Date().toISOString(),
              models: codexModels,
            };
            const providers = harnessProvider ? [provider, harnessProvider] : [provider];
            if (tag === "server.refreshProviders") {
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
              directEndpoints: await privateEndpoints(),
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
              settings: harness ? { providerInstances: {
                codex: { driver: "codex", enabled: true },
                dsh: { driver: "dsh", enabled: true, displayName: "DeepSeek Harness" },
              } } : {},
              shellResumeCompletionMarker: true,
              threadResumeCompletionMarker: true,
              threadSnapshotPagination: true,
              serverTime: new Date().toISOString(),
            };
            if (tag === "server.getConfig") return result(id, config);
            chunk(id, { version: 1, type: "snapshot", config });
            return;
          }
          case "vcs.refreshStatus":
          case "vcs.refreshBranch":
          case "vcs.listRefs":
          case "subscribeVcsStatus":
          case "subscribeVcsBranch":
            return send({
              _tag: "Exit",
              requestId: id,
              exit: {
                _tag: "Failure",
                cause: [
                  {
                    _tag: "Fail",
                    error: {
                      _tag: "GitManagerError",
                      operation: tag,
                      cwd: payload.cwd,
                      detail: "当前连接提供 Codex 对话和队列操作。",
                    },
                  },
                ],
              },
            });
          case "server.probe":
            return result(id, { serverTime: new Date().toISOString() });
          case "orchestration.subscribeShell":
            return watch(
              id,
              null,
              () => catalog.read(),
              payload.requestCompletionMarker,
              payload.afterSequence,
            );
          case "orchestration.subscribeThread":
            return watch(
              id,
              payload.threadId,
              async (live) =>
                requests.project(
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
          case "orchestration.dispatchCommand":
            if (isHarnessThread(payload.threadId)) {
              if (!harness) throw Error("Harness bridge is unavailable");
              await harness.dispatch(payload);
            } else if (payload.type === "runtime-request.respond") requests.respond(client, payload);
            else await dispatch(client, queue, payload);
            for (const s of streams.values()) s.schedule();
            return result(id, { sequence: nextSequence() });
          default:
            throw Error("Unsupported MobileCodex RPC: " + tag);
        }
      } catch (e) {
        if (r?.id != null)
          failure(r.id, e, r.tag === "orchestration.dispatchCommand" ? r.payload : null);
        else ws.close(1008, "Invalid frame");
      }
    });
    ws.on("close", () => {
      for (const s of streams.values()) s.stop();
      streams.clear();
      client.close();
    });
    ws.on("error", () => ws.terminate());
  });
  return (req, socket, head) => {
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
}
