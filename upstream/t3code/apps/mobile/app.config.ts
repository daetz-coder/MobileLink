import type { ExpoConfig } from "expo/config";

import themeVariables from "./generated-uniwind-default-theme-variables.json";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

type AppVariant = "development" | "preview" | "production";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);
// Expo's TypeScript setup otherwise installs `typescript` on every start; we typecheck with tsrs.
process.env.EXPO_NO_TYPESCRIPT_SETUP = "1";

const APP_VARIANT = resolveAppVariant(repoEnv.APP_VARIANT);
const androidVersionCode = Number(repoEnv.MOBILELINK_ANDROID_VERSION_CODE ?? "3");
if (!Number.isInteger(androidVersionCode) || androidVersionCode < 3 || androidVersionCode > 2_100_000_000) {
  throw new Error("MOBILELINK_ANDROID_VERSION_CODE must be an integer between 3 and 2100000000.");
}
const isIosPersonalTeamBuild = repoEnv.T3CODE_IOS_PERSONAL_TEAM === "1";

const personalTeamBundleIdentifier = repoEnv.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?.trim();
const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

const appIcon = "./assets/mobilelink/icon.png";
const foregroundIcon = "./assets/mobilelink/foreground.png";
const monochromeIcon = "./assets/mobilelink/monochrome.png";
const iconBackground = "#FFFFFF";
const splashIcon = "./assets/mobilelink/splash.png";
const notificationColor = "#FA3302";
const splashBackground = "#FCFCFC";
const splashBackgroundDark = themeVariables.dark["--color-screen"];

if (
  isIosPersonalTeamBuild &&
  (!personalTeamBundleIdentifier ||
    !IOS_BUNDLE_IDENTIFIER_PATTERN.test(personalTeamBundleIdentifier))
) {
  throw new Error(
    "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3code when T3CODE_IOS_PERSONAL_TEAM=1.",
  );
}

const VARIANT_CONFIG = {
  development: {
    appName: "MobileLink",
    scheme: ["mobilelink-dev", "t3code-dev"],
    iosBundleIdentifier: "io.github.daetzcoder.mobilelink.dev",
    androidPackage: "io.github.daetzcoder.mobilelink.dev",
  },
  preview: {
    appName: "MobileLink Preview",
    scheme: ["mobilelink-preview", "t3code-preview"],
    iosBundleIdentifier: "io.github.daetzcoder.mobilelink.preview",
    androidPackage: "io.github.daetzcoder.mobilelink.preview",
  },
  production: {
    appName: "MobileLink",
    scheme: ["mobilelink", "t3code"],
    iosBundleIdentifier: "io.github.daetzcoder.mobilelink",
    androidPackage: "io.github.daetzcoder.mobilelink",
  },
} as const;

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    case undefined:
      return "production";
    default:
      throw new Error("APP_VARIANT must be development, preview, or production.");
  }
}

const variant = VARIANT_CONFIG[APP_VARIANT];
const iosBundleIdentifier = isIosPersonalTeamBuild
  ? personalTeamBundleIdentifier!
  : variant.iosBundleIdentifier;

const dmSansFonts = {
  regular: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
  medium: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf",
  bold: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf",
} as const;

const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-sharing",
  {
    ios: {
      // Personal Teams cannot sign App Groups or extension targets; keep local builds usable.
      enabled: !isIosPersonalTeamBuild,
      extensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
      appGroupId: `group.${iosBundleIdentifier}`,
      activationRule: {
        supportsText: true,
        supportsWebUrlWithMaxCount: 1,
        supportsImageWithMaxCount: 8,
        supportsMovieWithMaxCount: 8,
        supportsFileWithMaxCount: 8,
      },
    },
    android: {
      enabled: true,
      singleShareMimeTypes: ["*/*"],
      multipleShareMimeTypes: ["*/*"],
    },
  },
];

// Match iOS PostScript names on Android so RN and the native composer share fonts before runtime loading.

const config: ExpoConfig = {
  name: variant.appName,
  slug: "mobilelink",
  platforms: ["ios", "android"],
  scheme: [...variant.scheme],
  version: repoEnv.T3CODE_MOBILE_VERSION ?? "2.6.5",
  orientation: "portrait",
  icon: appIcon,
  userInterfaceStyle: "automatic",
  locales: {
    "zh-Hans": {
      ios: {
        NSLocalNetworkUsageDescription:
          "MobileLink 通过局域网或私网连接你的 Mac，以同步会话和消息队列。",
        NSCameraUsageDescription: "MobileLink 可使用相机拍摄会话附件。",
      },
    },
  },
  ios: {
    icon: "./assets/mobilelink/app-icon.icon",
    buildNumber: "2",
    supportsTablet: true,
    requireFullScreen: process.env.T3_SHOWCASE_CAPTURE_BUILD === "1",
    bundleIdentifier: iosBundleIdentifier,
    // Avoid Personal Team fallback: it cannot sign App Groups or push entitlements.
    entitlements: {
      "keychain-access-groups": [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    },
    infoPlist: {
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      NSAppTransportSecurity:
        APP_VARIANT === "development"
          ? { NSAllowsArbitraryLoads: true }
          : {
              NSExceptionDomains: {
                "127.0.0.1": { NSExceptionAllowsInsecureHTTPLoads: true },
                "::1": { NSExceptionAllowsInsecureHTTPLoads: true },
              },
            },
      NSLocalNetworkUsageDescription:
        "MobileLink connects to your Mac over your local or private network to sync chats and the message queue.",
      // Built with the iOS 27 SDK, only view controllers can hide or style the status bar.
      UIViewControllerBasedStatusBarAppearance: true,
      NSPhotoLibraryAddUsageDescription: "Allow MobileLink to save images to your photo library.",
      // System picture in picture needs background audio to start and survive outside the app.
      UIBackgroundModes: ["audio"],
      ITSAppUsesNonExemptEncryption: false,
      // Capture builds disable multitasking because iPadOS otherwise ignores orientation requests.
      ...(process.env.T3_SHOWCASE_CAPTURE_BUILD === "1"
        ? {
            "UISupportedInterfaceOrientations~ipad": [
              "UIInterfaceOrientationPortrait",
              "UIInterfaceOrientationPortraitUpsideDown",
              "UIInterfaceOrientationLandscapeLeft",
              "UIInterfaceOrientationLandscapeRight",
            ],
          }
        : {}),
    },
  },
  android: {
    icon: appIcon,
    versionCode: androidVersionCode,
    package: variant.androidPackage,
    ...(repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE
      ? { googleServicesFile: repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
    adaptiveIcon: {
      backgroundColor: iconBackground,
      foregroundImage: foregroundIcon,
      monochromeImage: monochromeIcon,
    },
    // JS back dispatch needs RN's Android 16 shim and withAndroidPredictiveBackCompat on Android 13-15.
    predictiveBackGestureEnabled: true,
    // expo-sensors declares this for its pedometer, which the app does not use.
    blockedPermissions: ["android.permission.ACTIVITY_RECOGNITION"],
  },
  web: {
    favicon: appIcon,
  },
  plugins: [
    "expo-asset",
    [
      "expo-font",
      {
        ios: {
          fonts: [dmSansFonts.regular, dmSansFonts.medium, dmSansFonts.bold],
        },
        android: {
          fonts: [
            {
              fontFamily: "DMSans-Regular",
              fontDefinitions: [{ path: dmSansFonts.regular, weight: 400 }],
            },
            {
              fontFamily: "DMSans-Medium",
              fontDefinitions: [{ path: dmSansFonts.medium, weight: 500 }],
            },
            {
              fontFamily: "DMSans-Bold",
              // Android picks fallback glyphs (such as Vietnamese) at the requested weight, so bold text
              // asks for 700; the 400 entry lets a relative bold step (Typeface.BOLD) land on 700 too.
              fontDefinitions: [
                { path: dmSansFonts.bold, weight: 400 },
                { path: dmSansFonts.bold, weight: 700 },
              ],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    ...(isIosPersonalTeamBuild
      ? [sharingPlugin]
      : ["./plugins/withShareExtensionDisplayName.cjs", sharingPlugin]),
    [
      "expo-notifications",
      {
        icon: monochromeIcon,
        enableRemoteNotifications: !isIosPersonalTeamBuild,
        color: notificationColor,
        mode: APP_VARIANT === "development" ? "development" : "production",
      },
    ],
    "expo-web-browser",
    [
      "expo-quick-actions",
      {
        androidIcons: {
          shortcut_icon: {
            foregroundImage: foregroundIcon,
            backgroundColor: iconBackground,
          },
        },
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission: false,
        cameraPermission: "Allow MobileLink to use the camera for chat attachments.",
        // The app does not record audio, so block the RECORD_AUDIO permission this plugin adds.
        microphonePermission: false,
      },
    ],
    [
      "expo-splash-screen",
      {
        image: splashIcon,
        resizeMode: "contain",
        backgroundColor: splashBackground,
        imageWidth: 300,
        dark: {
          image: "./assets/mobilelink/splash-dark.png",
          backgroundColor: splashBackgroundDark,
        },
        android: {
          // Android 12+ masks the central two thirds of the 288dp canvas; adaptive layers avoid clipped corners.
          image: foregroundIcon,
          imageWidth: 288,
          dark: { image: monochromeIcon, backgroundColor: splashBackgroundDark },
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          minSdkVersion: 24,
          useLegacyPackaging: true,
          enableBundleCompression: true,
          enableMinifyInReleaseBuilds: true,
          enableShrinkResourcesInReleaseBuilds: true,
          // SDK 58 lacks Kotlin 2.3's runtime-inert annotation. R8 needs an explicit keep.
          extraProguardRules: ["-dontwarn kotlin.MustUseReturnValues"].join("\n"),
        },
        ios: {
          deploymentTarget: "18.0",
          // Precompiled Expo modules require React.framework even when CocoaPods falls back to static RN.
          usePrecompiledModules: false,
          // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
          extraPods: [
            { name: "GoogleUtilities", modular_headers: true },
            { name: "RecaptchaInterop", modular_headers: true },
          ],
        },
      },
    ],
    "./plugins/withIosCocoaPodsUuidCache.cjs",
    "./plugins/withIosBundleEnvironment.cjs",
    // Compile out the unused pedometer to avoid an iOS motion purpose string.
    ["expo-sensors", { motionPermission: false }],
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    ...(APP_VARIANT === "production" ? ["./plugins/withAndroidResourceLocales.cjs"] : []),
    "./plugins/withAndroidLaunchOverlay.cjs",
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    // MainActivity mods run in reverse order; extend the tablet-orientation override.
    "./plugins/withAndroidWindowDisplayMetrics.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
    ...(isIosPersonalTeamBuild ? ["./plugins/withoutIosPersonalTeamCapabilities.cjs"] : []),
  ],
  extra: {
    appVariant: APP_VARIANT,
    ...(repoEnv.MOBILELINK_EXPO_PROJECT_ID ? { eas: { projectId: repoEnv.MOBILELINK_EXPO_PROJECT_ID } } : {}),
    iosPersonalTeamBuild: isIosPersonalTeamBuild,
  },
  experiments: {
    // Metro only runs babel-plugin-react-compiler when this is set; see src/reactCompilerCoverage.test.ts.
    reactCompiler: true,
  },
};

export default config;
