import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as S from "effect/Schema";
import {
  WsRpcGroup,
  ExecutionEnvironmentDescriptor,
  AuthSessionState,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
const origin = process.env.CHECK_HOST || "http://127.0.0.1:39773";
const url = (p) => origin + p;
const key = readFileSync(homedir() + "/.mobilecodex/pairing-key", "utf8").trim();
async function req(p, opts) {
  const r = await fetch(url(p), opts);
  if (!r.ok) throw Error(p + " " + r.status + " " + (await r.text()));
  return r.json();
}
const d = await req("/.well-known/t3/environment");
S.decodeUnknownSync(S.toCodecJson(ExecutionEnvironmentDescriptor))(d);
const token = await req("/oauth/token", {
  method: "POST",
  body: new URLSearchParams({
    subject_token: key,
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
  }),
});
const headers = { Authorization: "Bearer " + token.access_token };
S.decodeUnknownSync(S.toCodecJson(AuthSessionState))(await req("/api/auth/session", { headers }));
const ticket = await req("/api/auth/websocket-ticket/rpc", { method: "POST", headers });
const socket = Socket.layerWebSocket(
  url("/ws?wsTicket=" + ticket.ticket).replace(/^http/, "ws"),
).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
const transport = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
  Layer.provide(Layer.merge(socket, RpcSerialization.layerJson)),
);
await Effect.runPromise(
  Effect.gen(function* () {
    const rpc = yield* RpcClient.make(WsRpcGroup);
    const config = yield* Stream.runHead(rpc.subscribeServerConfig({}));
    if (config.value?.type !== "snapshot") throw Error("No server config");
    const rows = yield* Stream.runHead(rpc["orchestration.subscribeShell"]({}));
    if (rows.value?.kind !== "snapshot") throw Error("No live shell snapshot");
    const threadId = process.env.CHECK_THREAD || rows.value.snapshot.threads.at(-1)?.id;
    const thread = yield* Stream.runHead(
      rpc["orchestration.subscribeThread"]({
        threadId,
        acceptBoundedSnapshot: true,
        acceptDeferredWork: true,
        acceptCompactTurnItems: true,
      }),
    );
    if (thread.value?.projection.thread.id !== threadId) throw Error("Unexpected live thread");
  }).pipe(Effect.scoped, Effect.provide(transport), Effect.timeout("60 seconds")),
);
const shell = await req("/api/orchestration/shell", { headers });
S.decodeUnknownSync(S.toCodecJson(OrchestrationV2ShellHttpSnapshot))(shell);
const id = process.env.CHECK_THREAD || shell.threads.findLast((t) => t.id)?.id;
const detail = await req(
  "/api/orchestration/threads/" + id + "/bounded?deferWork=1&compactTurnItems=1",
  { headers },
);
S.decodeUnknownSync(S.toCodecJson(OrchestrationV2ThreadBoundedSnapshot))(detail);
const restored = boundedSnapshotProjection(detail);
if (restored.turnItems.length !== restored.visibleTurnItems.length)
  throw Error("Incomplete restored timeline");
for (const item of restored.turnItems) {
  if (
    item.type === "dynamic_tool" &&
    item.toolName === "imageGeneration" &&
    typeof item.output?.result === "string"
  )
    throw Error("Inline generated image in initial timeline");
}
const items = restored.visibleTurnItems.map((row) => row.sourceItemId);
let cursor = detail.historyCursor;
while (cursor) {
  const page = await req(
    "/api/orchestration/threads/" + id + "/history?cursor=" + encodeURIComponent(cursor),
    { headers },
  );
  S.decodeUnknownSync(S.toCodecJson(OrchestrationV2ThreadHistoryPage))(page);
  items.unshift(...page.items.map((row) => row.sourceItemId));
  cursor = page.nextCursor;
}
const full = await req("/api/orchestration/threads/" + id + "/transcript", { headers });
if (JSON.stringify(items) !== JSON.stringify(full.items.map((row) => row.sourceItemId)))
  throw Error("History page order differs from transcript");
console.log(
  "T3 schemas passed",
  shell.threads.length,
  "threads;",
  items.length,
  "items in history order",
);
