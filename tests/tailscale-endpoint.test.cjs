const { test } = require("node:test");
const assert = require("node:assert/strict");
test("advertise only this live, private Tailscale Serve endpoint", async () => {
  const { privateEndpoint } = await import("../bridge/tailscale-endpoint.mjs");
  const status = { BackendState: "Running", Self: { DNSName: "mac.example.ts.net." } };
  const host = "mac.example.ts.net:8443";
  const config = {
    TCP: { 8443: { HTTPS: true } },
    Web: { [host]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } } },
  };
  assert.deepEqual(privateEndpoint(status, config, 3773), [
    { kind: "tailnet", httpBaseUrl: "https://" + host + "/" },
  ]);
  assert.deepEqual(privateEndpoint(status, config, 9999), []);
  assert.deepEqual(privateEndpoint(status, { ...config, AllowFunnel: { [host]: true } }, 3773), []);
  assert.deepEqual(privateEndpoint({ ...status, BackendState: "NeedsLogin" }, config, 3773), []);
});
