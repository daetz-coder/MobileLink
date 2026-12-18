import { readFileSync } from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

// Keep only fingerprints. A resume is valid for exactly the same thread window and content.
export function createDetailFingerprints({ compactSnapshot, state }) {
  const detailVersions = new Map();
  const file = state && join(state, "detail-fingerprints-v1.json");
  const limit = 4096;
  if (file) {
    try {
      const rows = JSON.parse(readFileSync(file, "utf8"));
      for (const [sequence, hash] of rows.slice(-limit)) {
        if (Number.isSafeInteger(sequence) && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
          detailVersions.set(sequence, hash);
      }
    } catch { detailVersions.clear(); }
  }
  let timer, writing = Promise.resolve();
  function flushFingerprints() {
    if (!timer) return writing;
    clearTimeout(timer);
    timer = undefined;
    writing = writing.then(async () => {
      const tmp = file + "." + process.pid + ".tmp";
      await writeFile(tmp, JSON.stringify([...detailVersions]), { mode: 0o600 });
      await rename(tmp, file);
    }).catch(() => console.warn("Could not save thread fingerprints"));
    return writing;
  }
  const hashCache = new WeakMap();
  function hashCompacted(compacted) {
    const cached = hashCache.get(compacted);
    if (cached !== undefined) return cached;
    const { snapshotSequence, ...body } = compacted;
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    hashCache.set(compacted, hash);
    return hash;
  }
  function detailHash(data) {
    return hashCompacted(compactSnapshot(data, true));
  }
  function detailFingerprint(data, compact) {
    const compacted = compactSnapshot(data, true);
    return {
      hash: hashCompacted(compacted),
      snapshot: compact ? compacted : data,
    };
  }
  function rememberDetail(snapshotSequence, hash) {
    detailVersions.set(snapshotSequence, hash);
    if (detailVersions.size > limit) detailVersions.delete(detailVersions.keys().next().value);
    if (file && !timer) timer = setTimeout(flushFingerprints, 2000).unref();
  }
  return { detailVersions, detailHash, detailFingerprint, rememberDetail, flushFingerprints };
}
