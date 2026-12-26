import { afterEach, expect, it, vi } from "vite-plus/test";


// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ ...process.env }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it("passes the release build number to Android", async () => {
  vi.stubEnv("MOBILELINK_ANDROID_VERSION_CODE", "60500123");
  expect((await loadConfig("production")).android?.versionCode).toBe(60500123);
});

it.each(["2", "3.5", "2100000001"])("rejects the invalid Android build number %j", async (value) => {
  vi.stubEnv("MOBILELINK_ANDROID_VERSION_CODE", value);
  await expect(loadConfig("production")).rejects.toThrow("MOBILELINK_ANDROID_VERSION_CODE");
});

it.each([
  [undefined, "io.github.daetzcoder.mobilelink"],
  ["development", "io.github.daetzcoder.mobilelink.dev"],
  ["preview", "io.github.daetzcoder.mobilelink.preview"],
  ["production", "io.github.daetzcoder.mobilelink"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.ios?.supportsTablet).toBe(true);
  expect(config.ios?.icon).toBe("./assets/mobilelink/app-icon.icon");
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.updates).toBeUndefined();
  expect(config.runtimeVersion).toBeUndefined();
  expect(config.extra?.eas).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
});

it("keeps the personal-team keychain group and omits push entitlements", async () => {
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.t3code");
  const config = await loadConfig("development");
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code");
  expect(config.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({ enableRemoteNotifications: false }),
  ]);
  expect(config.plugins).toContainEqual([
    "expo-build-properties",
    expect.objectContaining({ ios: expect.objectContaining({ usePrecompiledModules: false }) }),
  ]);
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.example.t3code",
  ]);
});
