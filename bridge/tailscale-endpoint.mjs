import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Advertise only the authenticated machine's own private HTTPS proxy to this bridge.
export function privateEndpoint(status, config, port) {
  if (status?.BackendState !== "Running") return [];
  const name = status.Self?.DNSName?.replace(/\.$/, "").toLowerCase();
  if (!name || !/^(?:[a-z0-9-]+\.)+ts\.net$/.test(name)) return [];
  const host = name + ":8443";
  const handlers = config?.Web?.[host]?.Handlers;
  if (
    !config?.TCP?.["8443"]?.HTTPS ||
    config.AllowFunnel?.[host] ||
    !handlers ||
    Object.keys(handlers).length !== 1 ||
    handlers["/"]?.Proxy?.replace(/\/$/, "") !== "http://127.0.0.1:" + port
  )
    return [];
  return [{ kind: "tailnet", httpBaseUrl: "https://" + host + "/" }];
}

export function createPrivateEndpoints(port) {
  let expires = 0,
    pending;
  async function read() {
    const cli = [
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ].find(existsSync);
    if (!cli) return [];
    const socket = [
      join(homedir(), ".mobilelink/tailscale/socket"),
      join(homedir(), ".mobilecodex/tailscale/socket"),
    ].find(existsSync);
    const args = socket ? ["--socket=" + socket] : [];
    const json = async (...command) =>
      JSON.parse(
        (await execute(cli, [...args, ...command], { timeout: 1200, maxBuffer: 1024 * 1024 }))
          .stdout,
      );
    const status = await json("status", "--json", "--peers=false");
    return status.BackendState === "Running"
      ? privateEndpoint(status, await json("serve", "status", "--json"), port)
      : [];
  }
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now() + 30000;
      pending = read().catch(() => []);
    }
    return pending;
  };
}
