<div align="center">
  <img src="docs/showcase/icon.svg" width="84" height="84" alt="MobileLink icon">
  <h1>MobileLink</h1>
  <p><strong>Continue your Mac coding agent sessions, queues, and code reviews from your iPad, iPhone or Android device.</strong></p>
  <p><strong>English</strong> · <a href="README.zh-CN.md" lang="zh-CN">简体中文</a></p>
  <p>
    <a href="https://github.com/daetz-coder/MobileLink/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/daetz-coder/MobileLink?include_prereleases&labelColor=263d33"></a>
    <a href="#quick-start"><img alt="Host macOS" src="https://img.shields.io/badge/macOS-Node%2022%2B-dde8da?labelColor=263d33"></a>
    <a href="#quick-start"><img alt="Mobile clients" src="https://img.shields.io/badge/Mobile-Android%20%7C%20iPhone%20%7C%20iPad-dde8da?labelColor=263d33"></a>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-e8d9c8?labelColor=54463a"></a>
    <a href="#contributing"><img alt="Issues and PRs" src="https://img.shields.io/badge/Issues%20%26%20PRs-Welcome-dce7ee?labelColor=334a60"></a>
  </p>
  <p>
    <a href="#quick-start">Quick Start</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#supported-agents">Supported Agents</a> ·
    <a href="docs/setup.md">Setup Guide (ZH)</a> ·
    <a href="docs/index.html">Website</a>
  </p>
</div>

MobileLink bridges your Mac's local coding agents to a native mobile client. Your source code, model credentials, and tool execution stay on your Mac; your mobile device connects directly over an encrypted route you control to monitor progress, edit queued instructions, approve actions, and review diffs on the go.

## What's new in 2.6.5

MobileLink checks for an existing Codex message before retrying after a lost acknowledgement. Unconfirmed first messages stay available to copy. Search flags partial results, and offline Codex lists show their cache time. Android adds inline pinch zoom, fixes folder navigation and retries background sync startup. Update Mac Bridge first, then install the app over the current version to keep your pairings.

[iPhone and iPad build guide](upstream/t3code/apps/mobile/README.md) · [Model permissions (Chinese)](docs/setup.md#模型与权限) · [Changelog (Chinese)](CHANGELOG.md#2026-12-29)

## Screenshots

View projects beside a chat on iPad or read code in the chat on iPhone. These two screenshots use fictional projects in Apple simulators.

<p align="center">
  <a href="docs/showcase/screenshots/ipad.png"><img src="docs/showcase/screenshots/ipad.png" width="68%" alt="iPad · acme-api"></a>
  <a href="docs/showcase/screenshots/iphone.png"><img src="docs/showcase/screenshots/iphone.png" width="21%" alt="iPhone · acme-api"></a>
</p>

### Android

| Chats | Recent | Settings |
| --- | --- | --- |
| <a href="docs/showcase/screenshots/01-chats.png"><img src="docs/showcase/screenshots/01-chats.png" width="240" alt="Chats screen showing multiple projects and agents"></a> | <a href="docs/showcase/screenshots/02-recent.png"><img src="docs/showcase/screenshots/02-recent.png" width="240" alt="Recent screen showing running and completed tasks"></a> | <a href="docs/showcase/screenshots/03-settings.png"><img src="docs/showcase/screenshots/03-settings.png" width="240" alt="Settings screen showing paired Mac and options"></a> |

## Key Features

- **Unified multi-agent view**: Track **Codex**, **Claude Code**, **Antigravity**, and **Gemini Desktop** sessions side by side per project, including live subagent counts and queued turns.
- **Seamless session continuity**: Pick up an ongoing Mac conversation from your phone, send text or file/image attachments, and edit or cancel queued prompts before they run.
- **Interactive approvals & lock-screen alerts**: Approve or deny tool calls and questions from mobile, and receive push notifications for approvals, failures, or followed task completions.
- **Git diff review & cross-agent handoff**: Inspect staged, unstaged, and untracked changes in the session workspace, then hand off the branch, diff summary, and test results to another agent for review.
- **Token usage & quota tracking**: View token history by provider and remaining quota/reset windows where supported.

## Architecture

<p align="center">
  <img src="docs/showcase/architecture.jpg" width="100%" alt="MobileLink architecture: MobileLink mobile client connects over an encrypted tunnel with pairing-key auth to the loopback-only Mac Bridge (127.0.0.1:3773), which orchestrates Codex, Claude Code, Antigravity, and Gemini Desktop locally on your Mac.">
</p>

- **Loopback-only bridge**: The Mac bridge binds strictly to `127.0.0.1:3773` and authenticates requests with a local pairing key (`~/.mobilelink/pairing-key`).
- **Workspace-scoped access**: File previews and Git diffs are restricted to each conversation's workspace directory.

## Supported Agents

| Agent on Mac | Mobile Capabilities | Requirements |
| --- | --- | --- |
| **Codex** | Read history and tool output, change permissions and models, send attachments, stop turns, and edit or cancel queued prompts | Signed-in Codex desktop shared daemon |
| **Claude Code** | Read local history, resume desktop/CLI sessions with attachments, handle interactive approvals, switch permission modes | Claude Code installed & configured on Mac |
| **Antigravity** | Read IDE & CLI history, start or resume chats, switch models & reasoning effort, handle tool approvals, view usage | Antigravity installed & signed in on Mac |
| **Gemini Desktop** | Background send/receive without stealing focus, sync sidebar chats by mounted folder, promote queue, switch models, relay approvals | Gemini.app signed in on Mac with Accessibility permission and unminimized window ([details](docs/gemini-desktop.md)) |

## Quick Start

**Prerequisites**: A Mac with **Node.js 22.15+** (Node 24 recommended) and an Android ARM64 device (or Xcode for iOS source builds).

1. **Install the Mac bridge**

   ```sh
   curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
   ```

   This downloads `MobileLink-bridge-macos.tar.gz`, verifies its SHA-256 checksum, and registers the `com.mobilelink.bridge` LaunchAgent listening on `127.0.0.1:3773`.
   *(For offline or source installs, extract the tarball and run `bash install-mac.sh`, or run `bash tools/install-mac.sh` from a repo checkout.)*

2. **Install the mobile app**

   Download `MobileLink-android-arm64.apk` from [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest) and install it on your Android device. For iOS, build from `upstream/t3code/apps/mobile` with Xcode and your signing profile.

3. **Pair your phone with your Mac**

   Open **Settings → Manage environments → +** in the app, enter your route URL (IP HTTPS, private HTTPS, Tailscale Serve or an SSH tunnel), and paste the pairing key from `~/.mobilelink/pairing-key` on your Mac.

For Tailscale Serve, reverse proxy, push notifications, service restart/uninstall, and troubleshooting, see the [Setup & Operations Guide (ZH)](docs/setup.md).

## Development & Building

| Path | Responsibility |
| --- | --- |
| [`bridge/`](bridge/) (entry: [`server.mjs`](bridge/server.mjs)) | Mac pairing server, agent adapters, session sync, and queue management |
| [`upstream/t3code/apps/mobile/`](upstream/t3code/apps/mobile/) | React Native / Expo mobile client (Android & iOS) |
| [`tools/`](tools/) | Installers, resource limits, and release packaging scripts |

### Mac Bridge

```sh
npm run deps
npm test      # Run bridge unit tests
npm start     # Start local bridge (set PUBLIC_ORIGIN if behind a reverse proxy)
```

To build only the macOS bridge bundle (`output/MobileLink-bridge-macos.tar.gz`):

```sh
npm run bridge:dist
```

To build all release artifacts (bridge tarball, Android ARM64 APK, `SHA256SUMS`, and source archive — requires Python 3.9+, JDK 17, and Android SDK):

```sh
npm run deps
MOBILELINK_BUMP_VERSION_CODE=1 npm run distribution
npm run android:stop
```

### Mobile Client

```sh
npm run deps
cd upstream/t3code/apps/mobile
corepack pnpm test
corepack pnpm exec effect-tsgo tsrs --noEmit --noUnusedLocals --noUnusedParameters
```

For Android debugging on a physical USB device, verify connectivity with `adb devices -l` and target the device serial explicitly with `adb -s <serial>`.

## Contributing

- **Bug reports**: Open an [Issue](https://github.com/daetz-coder/MobileLink/issues/new) with your app version, phone/macOS versions, agent provider, connection route, reproduction steps, and redacted logs.
- **Pull requests**: Describe the problem solved, affected clients, and verification steps (`npm test` for bridge changes; mobile test/typecheck results for client changes) in [Pull Requests](https://github.com/daetz-coder/MobileLink/pulls).

## License & Acknowledgments

| Component | License |
| --- | --- |
| MobileLink original code | [MIT License](LICENSE) |
| Upstream T3 Code | [MIT License](upstream/t3code/LICENSE) · [Trademark Policy](upstream/t3code/TRADEMARK.md) |
| Third-party dependencies & SDKs | See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) |

- Thanks to **T3 Tools** and the **T3 Code** community for the mobile runtime, WorkLog, and Markdown components ([upstream baseline](https://github.com/pingdotgg/t3code/tree/4c89cd59b3faef4d5a1038cbeb0329e4e142793e)).
- Thanks to **Codex**, **Claude Code**, **Antigravity**, **Gemini**, and **Tailscale** for the underlying developer tools and private networking.
- Inspired in part by [Yep Anywhere](https://github.com/kzahel/yepanywhere#features) and built on **Hono**, **React Native**, **Expo**, and **markdown-it**.
