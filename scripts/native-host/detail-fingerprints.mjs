import { createHash } from "node:crypto";

// Keep only fingerprints. A resume is valid for exactly the same thread window and content.
export function createDetailFingerprints({ compactSnapshot }) {
  const detailVersions = new Map();
  function detailHash(data) {
    const { snapshotSequence, ...body } = compactSnapshot(data, true);
    return createHash("sha256").update(JSON.stringify(body)).digest("hex");
  }
  function rememberDetail(snapshotSequence, hash) {
    detailVersions.set(snapshotSequence, hash);
    if (detailVersions.size > 512) detailVersions.delete(detailVersions.keys().next().value);
  }
  return { detailVersions, detailHash, rememberDetail };
}
