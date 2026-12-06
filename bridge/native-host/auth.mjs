import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { setCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";

export const scopes = ["orchestration:read", "orchestration:operate", "diagnostics:read"];
export const auth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "mc_owner",
};
export const tokenType = "urn:ietf:params:oauth:token-type:access_token";

function attemptLimiter(limit) {
  const attemptsByAddress = new Map();
  const trustLoopbackProxy = (process.env.MOBILELINK_TRUST_LOOPBACK_PROXY ?? process.env.MOBILECODEX_TRUST_LOOPBACK_PROXY) === "1";
  return (c) => {
    const peer = c.env?.incoming?.socket?.remoteAddress;
    const forwarded = trustLoopbackProxy && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer)
      ? c.req.header("x-forwarded-for")?.split(",").at(-1).trim()
      : undefined;
    const address = forwarded && isIP(forwarded) ? forwarded : peer || "local";
    const now = Date.now();
    const cutoff = now - 60_000;
    const attempts = (attemptsByAddress.get(address) ?? []).filter((time) => time > cutoff);
    if (attempts.length >= limit) return false;
    if (!attemptsByAddress.has(address) && attemptsByAddress.size >= 512) {
      for (const [key, times] of attemptsByAddress) {
        if (times.at(-1) <= cutoff) attemptsByAddress.delete(key);
      }
      if (attemptsByAddress.size >= 512) return false;
    }
    attempts.push(now);
    attemptsByAddress.set(address, attempts);
    return true;
  };
}

export function installPairRoute(app, { key, matches, nativeToken, cookie, requestOrigin }) {
  const allowAttempt = attemptLimiter(20);
  app.use('/api/pair', bodyLimit({ maxSize: 4096, onError: c => c.json({error:'请求过大'},413) }))
  app.post('/api/pair', async c => {
    if (!allowAttempt(c)) return c.json({error:'尝试过于频繁，请稍后再试'},429)
    const raw = await c.req.text()
    if (raw.length > 4096) return c.json({error:'请求过大'},413)
    let body
    try { body = JSON.parse(raw) } catch { return c.json({error:'请求格式无效'},400) }
    if (!body || typeof body !== 'object' || !matches(body.key,key)) return c.json({error:'配对码无效'},403)
    if (body.client === 'native') return c.json({token:nativeToken})
    const origin = requestOrigin(c.req.header('host'), c.req.header('x-forwarded-proto'))
    setCookie(c,'mc_owner',cookie,{httpOnly:true, secure: origin.startsWith('https:'), sameSite:'Strict', path:'/',maxAge:2592000})
    return c.json({ok:true})
  })
}

export function installAuthRoutes(app, { key, matches, nativeToken, environment }) {
  const tickets = new Map();
  const allowAttempt = attemptLimiter(30);
  const publicEnvironment = { ...environment, label: "Mac" };
  app.get("/.well-known/t3/environment", (c) => c.json(publicEnvironment));
  app.use("/oauth/token", bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json({ error: "invalid_request" }, 413),
  }));
  app.post("/oauth/token", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!allowAttempt(c)) return c.json({ error: "too_many_requests" }, 429);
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
  return {
    takeTicket(ticket) {
      const until = tickets.get(ticket);
      tickets.delete(ticket);
      return until != null && until >= Date.now();
    },
  };
}
