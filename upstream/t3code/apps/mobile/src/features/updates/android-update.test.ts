import type { EnvironmentId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { SavedRemoteConnection } from "../../lib/connection";
import { findAndroidRelease } from "./android-update";

function mac(host: string): SavedRemoteConnection {
  return {
    environmentId: host as EnvironmentId,
    environmentLabel: host,
    pairingUrl: "",
    displayUrl: `https://${host}`,
    httpBaseUrl: `https://${host}`,
    wsBaseUrl: `wss://${host}`,
    bearerToken: "paired-token",
  };
}

afterEach(() => vi.unstubAllGlobals());

it("chooses the newest APK from paired Macs and never accepts an off-host download URL", async () => {
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.headers).toEqual({ Authorization: "Bearer paired-token" });
    expect(options.redirect).toBe("error");
    const host = new URL(url).hostname;
    if (host === "old.example") return new Response(null, { status: 404 });
    return Response.json({
      version: host === "wrong.example" ? "9.9.9" : "2.4.1",
      versionCode: host === "wrong.example" ? 90 : 2,
      relativeUrl: host === "wrong.example" ? "//wrong.example/MobileLink.apk" : "/api/assets/body.sign/MobileLink-2.4.1.apk",
    });
  });
  vi.stubGlobal("fetch", fetch);

  await expect(findAndroidRelease([mac("wrong.example"), mac("old.example"), mac("new.example")]))
    .resolves.toEqual({
      version: "2.4.1",
      versionCode: 2,
      downloadUrl: "https://new.example/api/assets/body.sign/MobileLink-2.4.1.apk",
    });
});

it("distinguishes an old bridge from an unreachable bridge", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  await expect(findAndroidRelease([mac("old.example")])).resolves.toBeNull();

  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
  await expect(findAndroidRelease([mac("offline.example")])).rejects.toThrow("Android update check failed");
});
