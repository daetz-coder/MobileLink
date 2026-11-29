"use strict";

const { once } = require("node:events");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const WebSocket = require("ws");

async function main() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
  const socket = new WebSocket("ws+unix://localhost" + socketPath + ":/rpc", {
    handshakeTimeout: 5000,
    perMessageDeflate: false,
  });
  await once(socket, "open");

  let finished = false;
  socket.on("message", (data) => {
    if (!process.stdout.write(data.toString() + "\n")) {
      socket.pause();
      process.stdout.once("drain", () => socket.resume());
    }
  });
  socket.on("error", (error) => console.error(error.message));
  socket.once("close", () => {
    if (!finished) {
      console.error("共享 Codex 后台连接已断开。重新打开原会话即可查看进度。");
      process.exitCode = 1;
    }
    process.stdin.destroy();
  });

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (["thread/start", "thread/resume", "thread/fork"].includes(message.method)) {
        const params = message.params ??= {};
        const config = params.config ??= {};
        // The shared server has no per-launch environment. Use YA's existing
        // session-scoped shell file without persisting a wake token in history.
        if (process.env.BASH_ENV) config["shell_environment_policy.set.BASH_ENV"] = process.env.BASH_ENV;
        if (process.argv[2]) config["features.instant_interrupt"] = process.argv[2] === "true";
      }
      await new Promise((resolve, reject) => {
        socket.send(JSON.stringify(message), error => error ? reject(error) : resolve());
      });
    }
    finished = true;
  } finally {
    socket.close();
  }
}

main().catch(error => {
  console.error("MobileCodex 连接共享后台失败。", error.message);
  process.exitCode = 1;
});
