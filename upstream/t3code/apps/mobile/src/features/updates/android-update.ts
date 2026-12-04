import type { SavedRemoteConnection } from "../../lib/connection";

interface AndroidRelease {
  readonly version: string;
  readonly versionCode: number;
  readonly downloadUrl: string;
}

async function queryRelease(connection: SavedRemoteConnection): Promise<AndroidRelease | null> {
  const endpoint = new URL("/api/mobilecodex/android-update", connection.httpBaseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(endpoint.href, {
      headers: { Authorization: `Bearer ${connection.bearerToken}` },
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) throw Error("Android update request failed");
    const { version, versionCode, relativeUrl } = await response.json();
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) ||
        !Number.isSafeInteger(versionCode) || versionCode < 1 ||
        typeof relativeUrl !== "string" || !/^\/api\/assets\/[\w-]+\.[\w-]+\/MobileLink-[\d.]+\.apk$/.test(relativeUrl)) {
      throw Error("Invalid Android update metadata");
    }
    return { version, versionCode, downloadUrl: new URL(relativeUrl, endpoint).href };
  } finally {
    clearTimeout(timeout);
  }
}

export async function findAndroidRelease(connections: readonly SavedRemoteConnection[]) {
  if (connections.length === 0) return null;
  const results = await Promise.allSettled(connections.map(queryRelease));
  const releases = results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  if (results.every(result => result.status === "rejected")) throw Error("Android update check failed");
  return releases.sort((a, b) => b.versionCode - a.versionCode)[0] ?? null;
}
