import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, realpath } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adminDeviceStore } from "./admin-devices.mjs";

const ptyDriver = fileURLToPath(new URL("./admin-pty.py", import.meta.url));
const maxBacklog = 256 * 1024;
const providers = {
  codex: { label: "Codex", package: "@openai/codex", command: "codex" },
  claude: { label: "Claude Code", package: "@anthropic-ai/claude-code", command: "claude" },
};

export function installMacAdmin(app, { state, workspaceForThread, harnessConfigured,
  terminalCommand = ["/bin/zsh", "-l"], home = homedir(),
}) {
  const devices = adminDeviceStore(state);
  const sessions = new Map();
  const managed = join(state, "managed-engines");

  async function binary(name) {
    const directories = [join(managed, "bin"), join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
      ...(process.env.PATH || "").split(delimiter), "/usr/bin"];
    const paths = directories.filter(isAbsolute).map((directory) => join(directory, name));
    if (name === "codex") paths.push("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
    for (const path of paths) {
      if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
    }
    return null;
  }

  function stop(session) {
    if (!session.exited) {
      session.child.stdin.end();
      session.child.kill("SIGTERM");
    }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    const idleMs = devices.settings().terminalIdleMinutes * 60 * 1000;
    for (const [id, session] of sessions) {
      if (!devices.authenticate(session.credential) || now - session.touched > idleMs) {
        stop(session);
        sessions.delete(id);
      }
    }
  }, 5000);
  sweep.unref();

  function authorize(c) {
    const credential = c.req.header("X-MobileLink-Admin");
    const device = devices.authenticate(credential);
    return device ? { device, credential } : null;
  }

  async function start(c, auth, cwd, command, label, kind, engine) {
    const python = await binary("python3");
    if (!python) return c.json({ error: "Python 3 is unavailable on this Mac." }, 503);
    if (!devices.authenticate(auth.credential)) return c.body(null, 403);
    if ([...sessions.values()].filter(s => !s.exited).length >= 12 || [...sessions.values()].filter(s => s.deviceId === auth.device.id && !s.exited).length >= 3) {
      return c.json({ error: "Close another administrator session first." }, 429);
    }
    if (kind === "engine" && [...sessions.values()].some(s => !s.exited && s.engine === engine)) {
      return c.json({ error: "An operation for this engine is already running." }, 409);
    }
    const id = randomUUID();
    const path = [dirname(command[0]), join(managed, "bin"), process.env.PATH || "/usr/bin:/bin"].join(delimiter);
    const child = spawn(python, [ptyDriver, ...command], {
      cwd, env: { ...process.env, PATH: path }, stdio: ["pipe", "pipe", "pipe"],
    });
    const session = {
      child, deviceId: auth.device.id, credential: auth.credential, touched: Date.now(),
      backlog: Buffer.alloc(0), offset: 0, exited: false, exitCode: null, label, kind, engine,
    };
    function write(chunk) {
      const full = Buffer.concat([session.backlog, chunk]);
      const trimmed = Math.max(0, full.length - maxBacklog);
      session.backlog = full.subarray(trimmed);
      session.offset += trimmed;
    }
    child.stdout.on("data", write);
    child.stderr.on("data", write);
    child.stdin.on("error", () => {});
    child.once("error", error => write(Buffer.from("Could not start: " + error.code + "\r\n")));
    child.once("close", code => {
      session.exited = true;
      session.exitCode = code;
    });
    sessions.set(id, session);
    return c.json({ id, label });
  }

  const claimAttempts = [];
  app.post("/api/mobilecodex/admin/claim", async (c) => {
    const now = Date.now();
    while (claimAttempts.length && claimAttempts[0] < now - 60_000) claimAttempts.shift();
    if (claimAttempts.length >= 20) return c.json({ error: "Too many administrator claim attempts." }, 429);
    claimAttempts.push(now);
    const payload = await c.req.json().catch(() => ({}));
    const result = devices.claim(payload?.code);
    return result ? c.json(result) : c.json({ error: "The administrator code is invalid or has expired." }, 403);
  });
  app.use("/api/mobilecodex/admin/*", async (c, next) => {
    const auth = authorize(c);
    if (!auth) return c.json({ error: "This device requires administrator authorization from the Mac." }, 403);
    c.set("mobilelinkAdmin", auth);
    return next();
  });

  app.get("/api/mobilecodex/admin/status", async (c) => {
    const engines = await Promise.all(Object.entries(providers).map(async ([id, provider]) => {
      const path = await binary(provider.command);
      return { id, label: provider.label, available: path !== null,
        managed: Boolean(path?.startsWith(join(managed, "bin") + "/")) };
    }));
    return c.json({
      device: c.get("mobilelinkAdmin").device,
      hostname: hostname(),
      engines,
      harnessConfigured,
      settings: devices.settings(),
      activeSessions: Array.from(sessions, ([id, session]) => ({ id, ...session }))
        .filter(session => session.kind === "engine" && session.deviceId === c.get("mobilelinkAdmin").device.id)
        .map(({ id, label }) => ({ id, label })),
    });
  });
  app.post("/api/mobilecodex/admin/settings", async (c) => {
    const payload = await c.req.json().catch(() => null);
    const minutes = payload?.terminalIdleMinutes;
    const schedule = payload?.scheduledPromptsEnabled;
    if ((minutes === undefined && schedule === undefined) ||
        (minutes !== undefined && ![5, 20, 60].includes(minutes)) ||
        (schedule !== undefined && typeof schedule !== "boolean")) {
      return c.json({ error: "Invalid Mac bridge settings." }, 400);
    }
    return c.json(devices.updateSettings({ ...devices.settings(),
      ...(minutes === undefined ? {} : { terminalIdleMinutes: minutes }),
      ...(schedule === undefined ? {} : { scheduledPromptsEnabled: schedule }) }));
  });

  app.post("/api/mobilecodex/admin/terminal", async (c) => {
    const payload = await c.req.json().catch(() => ({}));
    try {
      const path = typeof payload?.threadId === "string" ? await workspaceForThread(payload.threadId) : home;
      if (!path || !isAbsolute(path)) return c.json({ error: "Workspace is unavailable." }, 404);
      const cwd = await realpath(path);
      return start(c, c.get("mobilelinkAdmin"), cwd, terminalCommand, "Mac terminal", "terminal");
    } catch {
      return c.json({ error: "Workspace is unavailable." }, 404);
    }
  });

  app.post("/api/mobilecodex/admin/engine", async (c) => {
    const payload = await c.req.json().catch(() => ({}));
    if (!Object.hasOwn(providers, payload?.engine)) return c.json({ error: "This engine is managed on the Mac." }, 400);
    const provider = providers[payload.engine];
    if (payload.action === "login") {
      const executable = await binary(provider.command);
      if (!executable) return c.json({ error: "Install the engine first." }, 409);
      const action = payload.engine === "codex" ? ["login", "--device-auth"] : ["auth", "login"];
      return start(c, c.get("mobilelinkAdmin"), home, [executable, ...action], provider.label + " sign-in", "engine", payload.engine);
    }
    if (!["install", "remove"].includes(payload.action)) return c.body(null, 400);
    const npm = await binary("npm");
    if (!npm) return c.json({ error: "npm is unavailable on this Mac." }, 503);
    if (payload.action === "remove" &&
        !await access(join(managed, "bin", provider.command), constants.X_OK).then(() => true, () => false)) {
      return c.json({ error: "Only engines installed by MobileLink can be removed here." }, 409);
    }
    await mkdir(managed, { recursive: true, mode: 0o700 });
    const command = [npm, payload.action === "install" ? "install" : "uninstall", "--global", "--prefix",
      managed, "--no-audit", "--no-fund", provider.package];
    return start(c, c.get("mobilelinkAdmin"), managed, command, provider.label, "engine", payload.engine);
  });

  function getSession(c) {
    const auth = c.get("mobilelinkAdmin");
    const session = sessions.get(c.req.param("id"));
    if (session?.deviceId !== auth.device.id) return null;
    if (!session.exited) session.touched = Date.now();
    return session;
  }

  app.get("/api/mobilecodex/admin/session/:id", (c) => {
    const session = getSession(c);
    if (!session) return c.body(null, 404);
    const requested = Number(c.req.query("offset") || 0);
    if (!Number.isSafeInteger(requested) || requested < 0) return c.body(null, 400);
    const startAt = Math.max(0, requested - session.offset);
    const chunk = session.backlog.subarray(startAt, startAt + 64 * 1024);
    return c.json({ output: chunk.toString("base64"), nextOffset: session.offset + startAt + chunk.length,
      lost: requested < session.offset, exited: session.exited && startAt + chunk.length >= session.backlog.length,
      exitCode: session.exitCode });
  });
  app.post("/api/mobilecodex/admin/session/:id", async (c) => {
    const session = getSession(c);
    if (!session || session.exited || session.child.stdin.destroyed) return c.body(null, 404);
    const event = await c.req.json().catch(() => ({}));
    if (!authorize(c)) return c.body(null, 403);
    const validInput = typeof event?.data === "string" && event.data.length <= 32768 &&
      event.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(event.data);
    const validResize = [event?.cols, event?.rows].every(value => Number.isInteger(value) && value >= 5 && value <= 300);
    if (!validInput && !validResize) return c.body(null, 400);
    if (!session.child.stdin.write(JSON.stringify(validInput ? { data: event.data } : { cols: event.cols, rows: event.rows }) + "\n")) {
      await new Promise(resolve => {
        const stream = session.child.stdin;
        stream.once("drain", done);
        stream.once("close", done);
        function done() { stream.off("drain", done); stream.off("close", done); resolve(); }
      });
    }
    return c.body(null, 204);
  });
  app.delete("/api/mobilecodex/admin/session/:id", (c) => {
    const session = getSession(c);
    if (!session) return c.body(null, 404);
    if (session.kind === "engine" && !session.exited) return c.body(null, 204);
    sessions.delete(c.req.param("id"));
    stop(session);
    return c.body(null, 204);
  });

  return {
    hasDevice: devices.has,
    scheduleEnabled: () => devices.settings().scheduledPromptsEnabled,
    close() {
      clearInterval(sweep);
      for (const session of sessions.values()) stop(session);
      devices.close();
    },
  };
}
