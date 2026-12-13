import { createHash } from "node:crypto";

// Keep only fingerprints. A resume is valid for exactly the same thread window and content.
export function createDetailFingerprints({ compactSnapshot }) {
  const detailVersions = new Map();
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
    if (detailVersions.size > 512) detailVersions.delete(detailVersions.keys().next().value);
  }
  return { detailVersions, detailHash, detailFingerprint, rememberDetail };
}
