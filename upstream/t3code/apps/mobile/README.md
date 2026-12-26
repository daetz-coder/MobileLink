# MobileLink

MobileLink supports iPhone and iPad on iOS or iPadOS 18 and later. Use Xcode on a Mac and run `npm run deps` at the repository root before building from this directory. Keep the same signing team and bundle identifier when upgrading to retain your pairing.

For Personal Team builds, use the Release command below with the device connected and unlocked. If you previously built with precompiled Expo modules, regenerate the native project and reinstall Pods before rebuilding. The generated Pod settings must disable `EXPO_USE_PRECOMPILED_MODULES` so that the app can launch with statically linked React Native.

Build and run the local iOS dev client:

```bash
corepack pnpm run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the share extension and the push
entitlement; builds without this opt-in are unchanged.

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code.dev \
corepack pnpm run ios:dev
```

Build and install a self-contained Release app that does not need Metro:

```bash
corepack pnpm run ios:release
```

For repeated builds with the same native dependencies, signing and app variant, reopen the
existing iOS workspace and build in Xcode. The `ios:release` command regenerates the native
project. When using `xcodebuild`, pass `-jobs 2` on a 16 GB Mac and reuse the DerivedData path.

Release bundling defaults to one Metro worker and a 2048 MiB Node old-space limit. Override
these with `MOBILELINK_METRO_WORKERS` and `MOBILELINK_NODE_HEAP_MB`. The Xcode Release
phase reuses Metro's transform cache. Set `CI=0` in the Xcode build settings for a cold
bundle. Expo's interactive CLI can still reset its cache during eager bundling.

The Personal Team equivalent also needs a unique bundle identifier:

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code \
corepack pnpm run ios:release
```

Build and run the local iOS preview app:

```bash
corepack pnpm run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
corepack pnpm run config:dev
corepack pnpm run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint for Swift plus ktlint and detekt for Kotlin. Missing native tools are reported as warnings and skipped locally.
