"use strict";

const { createHash, randomUUID } = require("node:crypto");
const {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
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
    try {
      await writeFile(path, JSON.stringify(receipt), {
        flag: "wx",
        mode: 0o600,
      });
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      receipt = JSON.parse(await readFile(path, "utf8"));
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
        // A JSON-RPC refusal is definitive. A transport failure may have
        // happened after Codex committed the queue item, so retain that receipt.
        if (error.rpcError) await unlink(path);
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
      { mode: 0o600 },
    );
    await rename(temporary, path);
    return result;
  }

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
  };
}

module.exports = { createQueueSubmissions, SubmissionConflict };
