import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { WebSocketServer, WebSocket } from "ws";
import { mobileRequests } from "../t3-requests.mjs";
import { nextSequence, dispatch } from "../t3-desktop.mjs";
import { readGitBranch, readGitRefs, readGitStatus } from "../thread-git-review.mjs";
import { withMobileContext } from "../thread-uploads.mjs";
import { diffThreadProjection, threadEvent } from "./thread-deltas.mjs";

// Authenticated RPC socket for the mobile and web clients.
export function createRpcSocket(host) {
  const {
    openDesktop, requestSources, bridgeFor, isBridgeThread, readUsage, usageError,
    refreshUsageAccounts, models, invalidateModels, claude, antigravity, gemini,
    withUsageLimits, privateEndpoints, knownWorkspace,
    signedAssets, uploads, pins, visits, queue, withCodexModelSettings, threadSearch, catalog,
    readCatalog, catalogWatchers, refreshCatalogWatchers, detailWatchers, configWatchers, refreshRequestWatchers,
    detailVersions, detailHash, detailFingerprint, rememberDetail,
    compactSnapshot, shell, detail, environment, auth, takeTicket,
  } = host;
  let probeInFlight;
  // A response can be lost after the Mac accepted a dispatch command. Replay
  // the accepted result for a repeated commandId instead of running it again.
  const commandReceipts = new Map();
  const maxCommandReceipts = 512;
  function probeGemini() {
    if (!gemini) return;
    return probeInFlight ??= Promise.resolve().then(() => gemini.probe())
      .catch(() => {}).finally(() => { probeInFlight = undefined; });
  }
  async function codexProvider(client) {
    const codexModels = await models(client).catch((error) => {
      if (!claude && !antigravity && !gemini) throw error;
      return [];
    });
    return {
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
  }
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: { threshold: 16384 },
    maxPayload: 1024 * 1024,
  });
  sockets.on("connection", (ws) => {
    const streams = new Map();
    const vcsSchedules = new Set();
    const searches = new Map();
    const send = (m) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const chunk = (id, value) => send({ _tag: "Chunk", requestId: id, values: [value] });
    const chunkMany = (id, values) => send({ _tag: "Chunk", requestId: id, values });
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
        if (event.method === "thread/settings/updated") catalog.invalidate?.();
        if (event.method === "thread/queue/changed") {
          queue?.invalidate?.(event.params?.threadId);
        }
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
        // Git state only changes with a finished turn (or an explicit refresh request), so
        // refresh VCS streams from desktop events instead of polling every five seconds.
        if (event.method === "turn/completed")
          for (const refreshVcs of vcsSchedules) refreshVcs();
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
      // Concurrent subscriptions may share the desktop read. Request cards belong to this projection.
      const p = snapshot.projection;
      if (![requests, ...requestSources.keys()].some(source =>
        source.summaries().some(row => row.threadId === p.thread.id))) return snapshot;
      snapshot = { ...snapshot, projection: {
        ...p, runtimeRequests: [...(p.runtimeRequests ?? [])],
        turnItems: [...p.turnItems], visibleTurnItems: [...(p.visibleTurnItems ?? [])],
      } };
      const projected = new Set();
      requests.project(snapshot, projected);
      for (const source of requestSources.keys()) {
        if (source !== requests) source.project(snapshot, projected);
      }
      return snapshot;
    }
    function watch(id, threadId, read, completionMarker, cursor, compact) {
      if (!streams.has(id) && streams.size >= 32) throw Error("Too many subscriptions");
      let follow;
      // Every asynchronous step checks this object, not just the request id: a
      // replacement subscription may reuse the id while the old read is in flight.
      let stream;
      let first = true;
      let lastStarted = -Infinity;
      let timer,
        busy = false,
        dirty = false,
        previous = "",
        previousProjection,
        previousSequence = 0,
        deltaEnabled = Boolean(detailFingerprint);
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
          if (!stream || streams.get(id) !== stream) return;
          if (threadId) {
            // Streaming updates reuse the client's projection reducer: unchanged reads send
            // nothing, same-entity changes send domain events, structural changes fall back to a
            // compacted snapshot.
            if (!detailFingerprint) {
              const held = first ? detailVersions.get(cursor) : previous;
              const hash = detailHash(data);
              if (hash !== held) {
                rememberDetail(data.snapshotSequence, hash);
                chunk(id, { kind: "snapshot", ...compactSnapshot(data, compact) });
              }
              previous = hash;
            } else if (deltaEnabled && !first) {
              const delta = diffThreadProjection(previousProjection, data.projection);
              if (delta.kind === "events") {
                let sequence = previousSequence;
                const occurredAt =
                  data.projection?.updatedAt ??
                  data.projection?.thread?.updatedAt ??
                  new Date().toISOString();
                chunkMany(
                  id,
                  delta.events.map((event) => {
                    sequence = Math.max(sequence + 1, nextSequence());
                    return {
                      kind: "event",
                      sequence,
                      event: threadEvent(data.projection.thread.id, event, occurredAt),
                    };
                  }),
                );
                // Only the final event in a batch represents the complete projection.
                if (delta.events.length) rememberDetail(sequence, detailFingerprint(data, compact).hash);
                previousSequence = sequence;
              } else if (delta.kind === "snapshot") {
                const { hash, snapshot } = detailFingerprint(data, compact);
                rememberDetail(data.snapshotSequence, hash);
                chunk(id, { kind: "snapshot", ...snapshot });
                previousSequence = data.snapshotSequence;
              }
              previousProjection = data.projection;
            } else {
              const { hash, snapshot } = detailFingerprint(data, compact);
              const held = first
                ? cursor === undefined
                  ? undefined
                  : detailVersions.get(cursor)
                : previous;
              if (hash !== held) {
                rememberDetail(data.snapshotSequence, hash);
                chunk(id, { kind: "snapshot", ...snapshot });
                previousSequence = data.snapshotSequence;
              } else {
                previousSequence = Math.max(previousSequence, cursor ?? 0);
              }
              previous = hash;
              previousProjection = data.projection;
            }
          } else {
            const changes = catalog.since(cursor);
            if (changes === null) chunk(id, { kind: "snapshot", snapshot: data });
            else for (const change of changes) chunk(id, change);
            cursor = data.snapshotSequence;
          }
          if (first && completionMarker) chunk(id, { kind: "synchronized" });
          first = false;
        } catch (e) {
          if (stream && streams.get(id) === stream) {
            streams.delete(id);
            stream.stop();
            failure(id, e);
          }
        } finally {
          busy = false;
          if (dirty && stream && streams.get(id) === stream) {
            dirty = false;
            schedule();
          }
        }
      }
      function schedule() {
        if (!stream || streams.get(id) !== stream) return;
        if (busy) {
          dirty = true;
          return;
        }
        if (timer) return;
        // Catalog readers share a 350 ms cache. Detail events can lead a burst immediately.
        const delay = threadId ? Math.max(0, 120 - (performance.now() - lastStarted)) : 400;
        timer = setTimeout(refresh, delay);
      }
      // Desktop events drive normal updates; this interval is only a reconnect and
      // missed-event fallback, so keep it far below the old five-second cadence.
      // Gemini Desktop runs its own 5s detail poll while watched; keep RPC fallback lighter.
      const poll = setInterval(() => {
        follow?.connect();
        schedule();
      }, threadId?.startsWith('gemini:') ? 15_000 : threadId ? 30_000 : 60_000);
      let detailSubscriptions = null;
      try {
        const bridge = bridgeFor(threadId);
        if (bridge) {
          follow = bridge.follow(threadId, (shellChanged) => {
            schedule();
            if (shellChanged) {
              for (const refreshVcs of vcsSchedules) refreshVcs();
              for (const notify of catalogWatchers) notify();
            }
          });
          follow.connect();
        }
        if (threadId) {
          detailSubscriptions = detailWatchers.get(threadId) ?? new Set();
          detailSubscriptions.add(schedule);
          detailWatchers.set(threadId, detailSubscriptions);
        }
        streams.get(id)?.stop();
        stream = {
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
        };
        streams.set(id, stream);
        if (!threadId) catalogWatchers.add(schedule);
      } catch (error) {
        clearInterval(poll);
        follow?.stop();
        if (detailSubscriptions) {
          detailSubscriptions.delete(schedule);
          if (detailSubscriptions.size === 0) detailWatchers.delete(threadId);
        }
        throw error;
      }
      void refresh();
    }
    ws.on("message", async (raw) => {
      let r;
      let ownedConfigStream = null;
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
        if (process.env.MOBILELINK_TRACE_NATIVE ?? process.env.MOBILECODEX_TRACE_NATIVE) console.info("T3 RPC", tag);
        switch (tag) {
          case "server.getProviderRuntimeModeLimits":
            return result(id, { limits: [] });
          case "server.refreshUsageRates":
            return result(id, readUsage.refreshRates?.() ?? {
              status: "unavailable", source: "MobileLink", fetchedAt: null, knownModels: 0,
            });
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
              await refreshUsageAccounts(payload.fresh !== false, payload.instanceId);
              if (payload.omitProviders) return result(id, { providers: [] });
            }
            let notify;
            const configStream = {
              schedule() {},
              stop() { if (notify) configWatchers.delete(notify); },
            };
            if (tag === "subscribeServerConfig") {
              if (!streams.has(id) && streams.size >= 32) throw Error("Too many subscriptions");
              streams.get(id)?.stop();
              streams.set(id, configStream);
              ownedConfigStream = configStream;
            }
            if (refreshing && payload?.refreshModels) invalidateModels();
            // Accessibility may take seconds. The subscription refreshes statuses after the initial config.
            const probe = probeGemini();
            const [provider, antigravityProvider, directEndpoints] = await Promise.all([
              codexProvider(client),
              antigravity?.providerInfo(refreshing && payload?.refreshModels === true),
              refreshing ? undefined : privateEndpoints(),
              refreshing ? probe : undefined,
              refreshing && payload?.refreshModels ? claude?.refreshModels?.() : undefined,
            ]);
            const providers = withUsageLimits([
              provider,
              ...(claude ? [claude.providerInfo()] : []),
              ...(gemini ? [gemini.providerInfo()] : []),
              ...(antigravityProvider ? [antigravityProvider] : []),
            ]);
            if (refreshing) {
              if (payload?.refreshModels) {
                for (const watcher of configWatchers) watcher({ antigravity: antigravityProvider });
              }
              const workspaceSnapshots = payload?.cwd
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
                  payload?.omitProviders && !payload?.cwd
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
              settings: claude || antigravity || gemini ? { providerInstances: {
                codex: { driver: "codex", enabled: true },
                ...(claude ? { claudeAgent: { driver: "claudeAgent", enabled: true, displayName: "Claude Code" } } : {}),
                ...(gemini ? { gemini: { driver: "gemini", enabled: true, displayName: "Gemini Desktop" } } : {}),
                ...(antigravity ? { antigravity: { driver: "antigravity", enabled: true, displayName: "Antigravity" } } : {}),
              } } : {},
              shellThreadFamilies: false,
              shellOlderSettled: false,
              shellResumeCompletionMarker: true,
              threadResumeCompletionMarker: true,
              threadSnapshotPagination: true,
              serverTime: new Date().toISOString(),
            };
            if (tag === "server.getConfig") return result(id, config);
            if (streams.get(id) !== configStream) return;
            chunk(id, { version: 1, type: "snapshot", config });
            let currentAntigravity = antigravityProvider;
            let notification = 0;
            notify = (update) => {
              if (update?.antigravity) currentAntigravity = update.antigravity;
              else if (update?.instanceId === "antigravity") currentAntigravity = update;
              const version = ++notification;
              void codexProvider(client).then((latestCodex) => {
                if (notification !== version || streams.get(id) !== configStream) return;
                chunk(id, {
                  version: 1,
                  type: "providerStatuses",
                  payload: { providers: withUsageLimits([
                    latestCodex,
                    ...(claude ? [claude.providerInfo()] : []),
                    ...(gemini ? [gemini.providerInfo()] : []),
                    ...(currentAntigravity ? [currentAntigravity] : []),
                  ]) },
                });
              }).catch(() => {});
            };
            configWatchers.add(notify);
            if (probe) void probe.then(() => {
              if (streams.get(id) === configStream && configWatchers.has(notify)) notify();
            });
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
            if (!streams.has(id) && streams.size >= 32) throw Error("Too many subscriptions");
            const placeholder = { schedule() {}, stop() {} };
            streams.get(id)?.stop();
            streams.set(id, placeholder);
            let cwd;
            try {
              cwd = await knownWorkspace(payload.cwd);
            } catch (error) {
              if (streams.get(id) === placeholder) streams.delete(id);
              throw error;
            }
            if (ws.readyState !== WebSocket.OPEN || streams.get(id) !== placeholder) return;
            let busy = false;
            let dirty = false;
            let previous;
            const schedule = async () => {
              if (busy) {
                dirty = true;
                return;
              }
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
                if (dirty && streams.get(id) === stream && ws.readyState === WebSocket.OPEN) {
                  dirty = false;
                  void schedule();
                }
              }
            };
            const stream = { cwd, schedule, stop() { vcsSchedules.delete(schedule); } };
            streams.set(id, stream);
            vcsSchedules.add(schedule);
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
            if (typeof payload?.threadId !== "string" || !payload.threadId.trim()) {
              throw Error("Invalid thread subscription");
            }
            return watch(
              id,
              payload.threadId,
              async (live) =>
                projectRequests(
                  await detail(client, payload.threadId, {
                    live,
                    bounded: payload.acceptBoundedSnapshot === true,
                    deferWork: payload.acceptDeferredWork === true,
                    deferMedia: payload.acceptDeferredWork === true,
                    allowStale: payload.acceptCompactTurnItems === true &&
                      payload.acceptBoundedSnapshot === true,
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
            const { threadId, itemId } = payload;
            const hint = host.pageForItem?.(threadId, itemId);
            if (hint) {
              const hinted = await detail(client, threadId, { bounded: true, cursor: hint }).catch(() => null);
              const item = hinted?.projection.turnItems.find(row => row.id === itemId);
              if (item) return result(id, { item });
            }
            let cursor = null;
            const seen = new Set();
            const deadline = performance.now() + 20_000;
            do {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (seen.has(cursor) || performance.now() >= deadline)
                throw Error("History lookup interrupted. Refresh the conversation and retry.");
              seen.add(cursor);
              const page = await detail(client, threadId, { bounded: true, cursor });
              const item = page.projection.turnItems.find(row => row.id === itemId);
              if (item) return result(id, { item });
              cursor = page.historyCursor;
            } while (cursor);
            return result(id, { item: null });
          }
          case "orchestration.dispatchCommand": {
            const commandId = payload.type === "message.dispatch" &&
              typeof payload.commandId === "string" && payload.commandId ? payload.commandId : null;
            const previousReceipt = commandId && commandReceipts.get(commandId);
            if (previousReceipt) {
              const outcome = await previousReceipt;
              if (!outcome.ok) throw outcome.error;
              return result(id, outcome.value);
            }
            const run = (async () => {
              const command = payload.type === "message.dispatch" && payload.context?.records?.length
                ? { ...payload, text: withMobileContext(payload.text, payload.context.records), context: undefined }
                : payload;
              if (command.type === "thread.visit") {
                visits?.record(command.threadId, command.visitedAt);
                catalog.invalidate?.();
                refreshCatalogWatchers?.();
                for (const notify of detailWatchers.get(command.threadId) ?? []) notify();
                return { sequence: nextSequence() };
              }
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
                const targetConnection = requestSources.get(source);
                if (!targetConnection) throw Error("This request has already closed.");
                source.respond(targetConnection, payload);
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
                catalog.invalidate?.();
                refreshCatalogWatchers?.();
                for (const notify of detailWatchers.get(command.threadId) ?? []) notify();
              } else {
                await dispatch(client, queue, await withCodexModelSettings(client, command), attachments, host.turnReceipts);
                if (command.type === "thread.delete") {
                  pins?.change(command.threadId, null);
                  visits?.clear(command.threadId);
                }
              }
              if (command.type === "thread.runtime-mode.set" || command.type === "thread.model-selection.set") {
                catalog.invalidate?.();
                refreshRequestWatchers(command.threadId);
              }
              const commandThreadId = command.threadId;
              const affectsWorkspace =
                command.type === "message.dispatch" ||
                command.type === "run.interrupt" ||
                command.type === "thread.turn.start" ||
                command.type === "thread.turn.interrupt" ||
                command.type === "thread.stop";
              for (const s of streams.values()) {
                if (s.cwd !== undefined) {
                  if (affectsWorkspace) s.schedule();
                } else if (!commandThreadId || !s.threadId || s.threadId === commandThreadId) {
                  s.schedule();
                }
              }
              return { sequence: nextSequence() };
            })();
            const receipt = run.then(
              (value) => ({ ok: true, value }),
              (error) => ({ ok: false, error }),
            );
            if (commandId) {
              commandReceipts.set(commandId, receipt);
              if (commandReceipts.size > maxCommandReceipts)
                commandReceipts.delete(commandReceipts.keys().next().value);
              receipt.then((outcome) => {
                if (!outcome.ok && commandReceipts.get(commandId) === receipt)
                  commandReceipts.delete(commandId);
              });
            }
            const outcome = await receipt;
            if (!outcome.ok) throw outcome.error;
            return result(id, outcome.value);
          }
          default:
            throw Error("Unsupported MobileLink RPC: " + tag);
        }
      } catch (e) {
        if (ownedConfigStream && streams.get(r?.id) === ownedConfigStream) {
          ownedConfigStream.stop();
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
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return true;
    }
    if (url.pathname !== "/ws") return false;
    if (!takeTicket(url.searchParams.get("wsTicket")))
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    else sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws));
    return true;
  };
  function close() {
    clearInterval(heartbeat);
    for (const client of sockets.clients) client.terminate();
  }
  return { upgrade, close };
}
