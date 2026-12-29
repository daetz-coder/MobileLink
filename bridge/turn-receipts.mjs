import { createHash } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

// Only an explicit refusal or a known unsent call is safe to send again.
// An outstanding marker survives a Bridge restart and contains no message text.
export function createTurnReceipts(state) {
  const dir = state && join(state, "turn-receipts");
  const memory = new Map();
  const active = new Map();
  const ttl = 7 * 86400_000;
  let pruneAt = 0;
  async function prune() {
    if (!dir || Date.now() < pruneAt) return;
    pruneAt = Date.now() + 86400_000;
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".ok")) continue;
      const path = join(dir, name);
      if (Date.now() - (await stat(path)).mtimeMs > ttl) await unlink(path);
    }
  }
  async function run(key, client, command, send) {
    const path = dir && join(dir, key);
    let pending = memory.has(key);
    if (path) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      void prune().catch(() => {});
      try {
        await stat(path + ".ok");
        return;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      try {
        const file = await open(path, "wx", 0o600);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        pending = true;
      }
    } else if (memory.get(key) === "accepted") return;
    else memory.set(key, "pending");

    if (pending) {
      let cursor;
      for (let page = 0; page < 5; page++) {
        const turns = await client.call("thread/turns/list", {
          threadId: command.threadId,
          cursor,
          itemsView: "full",
          limit: 8,
        });
        if (
          turns.data.some((turn) =>
            turn.items?.some(
              (item) =>
                item.type === "userMessage" &&
                (item.clientId === command.messageId || item.id === command.messageId),
            ),
          )
        ) {
          if (path) await rename(path, path + ".ok");
          else memory.set(key, "accepted");
          return;
        }
        cursor = turns.nextCursor;
        if (!cursor) break;
      }
      throw Error(
        "Delivery unconfirmed. Check the conversation on your Mac before sending a new message.",
      );
    }
    try {
      await send();
    } catch (error) {
      if (error?.rpcError || error?.deliveryUnsent) {
        if (path) await unlink(path);
        else memory.delete(key);
      }
      throw error;
    }
    if (path) await rename(path, path + ".ok");
    else {
      memory.set(key, "accepted");
      if (memory.size > 1024) memory.delete(memory.keys().next().value);
    }
  }
  return (client, command, send) => {
    if (!command.messageId) return send();
    const key = createHash("sha256")
      .update(JSON.stringify([command.threadId, command.messageId]))
      .digest("hex");
    if (active.has(key)) return active.get(key);
    const result = run(key, client, command, send).finally(() => active.delete(key));
    active.set(key, result);
    return result;
  };
}
