import { createHash } from "node:crypto";

// Keep only fingerprints. A resume is valid for exactly the same thread window and content.
export function createDetailFingerprints({ compactSnapshot }) {
  const detailVersions = new Map();
  function hashCompacted(compacted) {
    const { snapshotSequence, ...body } = compacted;
    return createHash("sha256").update(JSON.stringify(body)).digest("hex");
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
