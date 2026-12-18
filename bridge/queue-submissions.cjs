"use strict";

const { createHash, randomUUID } = require("node:crypto");
const {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} = require("node:fs/promises");
const { join } = require("node:path");

class SubmissionConflict extends Error {}

// Save the receipt before contacting Codex. After an ambiguous disconnect we
// reconcile by client ID, rather than risk enqueuing an already executed task.
function createQueueSubmissions({ directory, client, nativeItems }) {
  const pending = new Map();

  async function submit(threadId, clientUserMessageId, input) {
    if (!/^[0-9a-z_-]{1,128}$/i.test(clientUserMessageId)) throw new SubmissionConflict("Invalid message ID.");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ threadId, input }))
      .digest("hex");
    const path = join(directory, `${clientUserMessageId}.json`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let receipt = { threadId, fingerprint, status: "pending" };
    let created = false;
    const initialTemporary = `${path}.${randomUUID()}.tmp`;
    try {
      // Link into place so a crash never leaves a truncated receipt at the final name.
      await writeFile(initialTemporary, JSON.stringify(receipt), { mode: 0o600, flush: true });
      await link(initialTemporary, path);
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let raw;
      try {
        raw = await readFile(path, "utf8");
        receipt = JSON.parse(raw);
      } catch (readError) {
        if (readError instanceof SyntaxError) {
          throw new SubmissionConflict(
            "This message ID belongs to an unreadable receipt. Send the message again.",
          );
        }
        throw readError;
      }
    } finally {
      await unlink(initialTemporary).catch(() => {});
    }
    if (receipt.threadId !== threadId || receipt.fingerprint !== fingerprint) {
      throw new SubmissionConflict(
        "This submission ID belongs to a different message.",
      );
    }
    if (receipt.status === "accepted") return receipt.result;

    let item;
    if (created) {
      try {
        item = (
          await client.request("thread/queue/add", {
            threadId,
            clientUserMessageId,
            input,
          })
        ).queuedSubmission;
      } catch (error) {
        // A JSON-RPC refusal is definitive, and so is a failure before the request
        // left this process. A later transport failure may have happened after
        // Codex committed the queue item, so retain that receipt.
        if (error?.rpcError || error?.deliveryUnsent) await unlink(path);
        throw error;
      }
    } else {
      item = (await nativeItems(threadId)).find(
        (entry) => entry.clientUserMessageId === clientUserMessageId,
      );
      if (!item) {
        throw new SubmissionConflict(
          "Delivery could not be confirmed. Check the Mac queue and conversation before submitting again.",
        );
      }
    }
    const result = {
      accepted: true,
      clientUserMessageId,
      queuedSubmissionId: item.id,
    };
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(
      temporary,
      JSON.stringify({ ...receipt, status: "accepted", result }),
      { mode: 0o600, flush: true },
    );
    await rename(temporary, path);
    return result;
  }

  const retention = 7 * 24 * 60 * 60_000;
  async function prune() {
    const now = Date.now();
    for (const target of [directory, directory + "-promotions"]) {
      let names;
      try { names = await readdir(target); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
        const path = join(target, name);
        try {
          const info = await stat(path);
          if (!info.isFile() || now - info.mtimeMs <= retention) continue;
          // A missing acknowledgement is not proof of non-delivery. Keep its retry guard
          // and the only recovery copy of a promotion until explicitly resolved.
          if (name.endsWith(".json")) {
            if (target !== directory || pending.has(name.slice(0, -5))) continue;
            const receipt = JSON.parse(await readFile(path, "utf8"));
            if (receipt.status === "pending") continue;
          }
          await unlink(path);
        } catch {}
      }
    }
  }
  const pruneTimer = setInterval(() => { void prune(); }, 6 * 60 * 60_000);
  pruneTimer.unref?.();
  void prune();

  return {
    add(threadId, clientUserMessageId, input) {
      const key = clientUserMessageId;
      const signature = JSON.stringify({ threadId, input });
      const existing = pending.get(key);
      if (existing) {
        if (existing.signature !== signature)
          return Promise.reject(
            new SubmissionConflict(
              "This submission ID belongs to a different message.",
            ),
          );
        return existing.promise;
      }
      const promise = submit(threadId, clientUserMessageId, input).finally(
        () => {
          if (pending.get(key)?.promise === promise) pending.delete(key);
        },
      );
      pending.set(key, { signature, promise });
      return promise;
    },
    prune,
  };
}

module.exports = { createQueueSubmissions, SubmissionConflict };
