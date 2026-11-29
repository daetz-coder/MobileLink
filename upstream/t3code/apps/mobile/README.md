# MobileLink

Use the Expo development client with the native modules in this workspace.

Build and run the local iOS dev client:

```bash
corepack pnpm run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the widget and share extensions, and the push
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
