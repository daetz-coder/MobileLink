import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

const maxBytes = 1024 * 1024;
const inside = (root, path) => {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
};

// Register after the owner's authentication middleware. The conversation supplies the root.
export function installThreadFilePreview(app, workspaceForThread) {
  app.get("/api/mobilecodex/thread-files/:threadId", async (c) => {
    const path = c.req.query("path") || ".";
    if (path.length > 4096 || isAbsolute(path) || /[\0\r\n]/.test(path)) return c.body(null, 400);
    try {
      const workspace = await workspaceForThread(c.req.param("threadId"));
      if (typeof workspace !== "string" || !isAbsolute(workspace)) return c.body(null, 404);
      const root = await realpath(workspace);
      const candidate = resolve(root, path);
      if (!inside(root, candidate) || relative(root, candidate).split(sep).includes(".git")) return c.body(null, 403);
      const target = await realpath(candidate);
      if (!inside(root, target) || relative(root, target).split(sep).includes(".git")) return c.body(null, 403);
      const before = await lstat(target);
      if (!before.isDirectory()) return c.body(null, 404);
      const entries = (await readdir(target, { withFileTypes: true }))
        .filter((entry) => entry.name !== ".git" && (entry.isDirectory() || entry.isFile()))
        .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
      const after = await lstat(target);
      if (await realpath(target) !== target || before.ino !== after.ino || before.dev !== after.dev) return c.body(null, 409);
      const offset = Number(c.req.query("offset") || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) return c.body(null, 400);
      return c.json({ entries: entries.slice(offset, offset + 200),
        nextOffset: entries.length > offset + 200 ? offset + 200 : null });
    } catch {
      return c.body(null, 404);
    }
  });
  app.get("/api/mobilecodex/thread-file/:threadId", async (c) => {
    const path = c.req.query("path");
    if (!path || path.length > 4096 || /[\0\r\n]/.test(path)) {
      return c.json({ error: "Invalid file path" }, 400);
    }
    let workspace;
    try {
      workspace = await workspaceForThread(c.req.param("threadId"));
    } catch {
      return c.json({ error: "Conversation is unavailable" }, 503);
    }
    if (typeof workspace !== "string" || !isAbsolute(workspace)) {
      return c.json({ error: "Conversation workspace is unavailable" }, 404);
    }
    try {
      const root = await realpath(workspace);
      const absolute = isAbsolute(path) || path.startsWith("~/");
      const requested = path.startsWith("~/")
        ? resolve(homedir(), path.slice(2))
        : isAbsolute(path) ? path : resolve(root, path);
      if (!absolute && !inside(root, requested)) {
        return c.json({ error: "File is outside the conversation workspace" }, 403);
      }
      const target = await realpath(requested);
      if (!inside(root, target) || relative(root, target).split(sep).includes(".git")) {
        return c.json({ error: "File is outside the conversation workspace" }, 403);
      }
      const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) return c.json({ error: "File is not a regular file" }, 404);
        const verified = await realpath(requested);
        const current = await lstat(verified);
        if (verified !== target || current.dev !== stat.dev || current.ino !== stat.ino) {
          return c.json({ error: "File changed while opening" }, 409);
        }
        const bytes = Buffer.alloc(Math.min(stat.size, maxBytes + 1));
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        const truncated = length > maxBytes;
        const sample = bytes.subarray(0, Math.min(length, maxBytes));
        if (!sample.includes(0)) {
          for (const encoding of ["utf-8", "gb18030"]) {
            try {
              const text = new TextDecoder(encoding, { fatal: true }).decode(sample, { stream: truncated });
              return c.json({ name: basename(requested), text, truncated });
            } catch {}
          }
        }
        return c.json({ error: "File cannot be shown as text" }, 415);
      } finally {
        await file.close();
      }
    } catch {
      return c.json({ error: "File could not be read" }, 404);
    }
  });
}
