import { randomBytes } from "node:crypto";
import { bodyLimit } from "hono/body-limit";

export const scopes = ["orchestration:read", "orchestration:operate", "diagnostics:read"];
export const auth = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "mc_owner",
};
export const tokenType = "urn:ietf:params:oauth:token-type:access_token";

export function installAuthRoutes(app, { key, matches, nativeToken, environment }) {
  const tickets = new Map();
  const tokenAttempts = new Map();
  const publicEnvironment = { ...environment, label: "Mac" };
  app.get("/.well-known/t3/environment", (c) => c.json(publicEnvironment));
  app.use("/oauth/token", bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json({ error: "invalid_request" }, 413),
  }));
  app.post("/oauth/token", async (c) => {
    c.header("Cache-Control", "no-store");
    const now = Date.now();
    const address = (c.req.header("x-forwarded-for") || "").split(",")[0].trim() ||
      c.env?.incoming?.socket?.remoteAddress || "local";
    const attempts = (tokenAttempts.get(address) ?? []).filter((time) => time > now - 60_000);
    if (attempts.length >= 30) {
      tokenAttempts.set(address, attempts);
      return c.json({ error: "too_many_requests" }, 429);
    }
    attempts.push(now);
    tokenAttempts.delete(address);
    tokenAttempts.set(address, attempts);
    if (tokenAttempts.size > 512) tokenAttempts.delete(tokenAttempts.keys().next().value);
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
