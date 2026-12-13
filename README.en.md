<div align="center">
  <img src="docs/showcase/icon.png" width="84" height="84" alt="">
  <h1>MobileLink</h1>
  <p><strong>Continue your Mac agent conversations and manage their message queues from your phone.</strong></p>
  <p><a href="README.md" lang="zh-Hans">简体中文</a> · <strong>English</strong></p>
  <p>
    <a href="https://github.com/daetz-coder/MobileLink/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/daetz-coder/MobileLink?labelColor=263d33"></a>
    <a href="#quick-start"><img alt="macOS bridge" src="https://img.shields.io/badge/Host-macOS-dde8da?labelColor=263d33"></a>
    <a href="#builds-and-distribution"><img alt="Android ARM64 test APK" src="https://img.shields.io/badge/Android-ARM64-dde8da?labelColor=263d33"></a>
    <a href="#builds-and-distribution"><img alt="iOS build from source" src="https://img.shields.io/badge/iOS-source%20build-e7e9e3?labelColor=263d33"></a>
  </p>
  <p>
    <a href="#supported-agents"><img alt="Codex desktop conversations" src="https://img.shields.io/badge/Codex-desktop%20chats-dde8da?labelColor=263d33"></a>
    <a href="docs/setup.md#claude-code-原生对话"><img alt="Claude Code development build" src="https://img.shields.io/badge/Claude%20Code-development-e8d9c8?labelColor=54463a"></a>
    <a href="#supported-agents"><img alt="Codex and Claude Code conversations" src="https://img.shields.io/badge/Codex%20%26%20Claude-chats-dce7ee?labelColor=334a60"></a>
    <a href="docs/setup.md#手机连接同一台-mac"><img alt="Self-hosted bridge on your Mac" src="https://img.shields.io/badge/Bridge-self--hosted-dde8da?labelColor=263d33"></a>
  </p>
  <p>
    <a href="docs/showcase/tour/tour.mp4"><img alt="55.5-second walkthrough" src="https://img.shields.io/badge/Demo-55.5s-dde8da?labelColor=263d33"></a>
    <a href="LICENSE"><img alt="MobileLink is MIT licensed" src="https://img.shields.io/badge/MobileLink-MIT-e8d9c8?labelColor=54463a"></a>
    <a href="#licenses-and-third-party-notices"><img alt="Upstream T3 Code is MIT licensed" src="https://img.shields.io/badge/T3%20Code%20upstream-MIT-e7e9e3?labelColor=263d33"></a>
    <a href="#issues-and-pull-requests"><img alt="Issues and pull requests" src="https://img.shields.io/badge/Contribute-Issues%20%26%20PRs-dde8da?labelColor=263d33"></a>
  </p>
  <p><a href="docs/showcase/index.html">Product tour</a> · <a href="docs/showcase/zh.html" lang="zh-Hans">中文介绍</a> · <a href="#quick-start">Quick start</a> · <a href="docs/showcase/tour/tour.mp4">Watch the walkthrough</a> · <a href="docs/setup.md">Setup guide (Chinese)</a></p>
</div>

[![MobileLink walkthrough poster showing the demo project on a phone](docs/showcase/tour/poster.png)](docs/showcase/tour/tour.mp4)

Say you leave Codex fixing a bug and Claude Code running tests on your Mac. You can open the same project on your phone, see which task finished, or add one more test to the next instruction. The bridge runs on your Mac and sends your messages to the right agent, then returns replies and task updates to your phone.

[Quick start](#quick-start) · [Supported agents](#supported-agents) · [Builds and distribution](#builds-and-distribution) · [Issues and pull requests](#issues-and-pull-requests) · [Licenses](#licenses-and-third-party-notices) · [Credits](#credits)

## What you can do

1. **See several agents in one project.** Follow Codex, Claude Code, and Antigravity from the same project page.
2. **Pick up a Mac conversation on your phone.** Open the original chat and continue where you left off.
3. **Queue the next instruction while one is running.** Edit or cancel an instruction queued in Codex on your Mac before it starts.
4. **Review a finished task on your phone.** Inspect code changes and recorded test results, or ask another agent to review with the branch, changed-file list, and test records filled in.
5. **Check a task’s progress.** See message delivery, queued instructions, tool output, and the number of active subagents.
6. **Get notified when a task needs you.** Once push is configured, approvals, questions, and failures can notify you, and you can follow individual tasks for completion alerts. [Notification setup (Chinese)](docs/setup.md#锁屏任务通知)
7. **Pair your phone with your Mac without creating a MobileLink account.** Use the model proxy already configured on the Mac and connect over LAN HTTPS, a Tailscale private network, a cloud relay, or an SSH tunnel. [Connection options (Chinese)](docs/setup.md#手机连接同一台-mac)
8. **Check how many tokens you used.** See usage history by agent and view remaining limits and reset times where the provider supplies them. [Usage (Chinese)](docs/setup.md#用量统计)
9. **Lock your phone and let the task continue.** The agent keeps working on the Mac while it stays awake and online.
10. **Use an ARM64 Android test APK or build iOS from source.** The iPhone client builds with Xcode and your own signing configuration. [Install and build](#builds-and-distribution)

The screenshots and feature list reflect development builds. Native Claude Code support, task push, and usage tracking require corresponding versions of the Mac bridge and mobile app. The bridge, APK, and source archive are built locally with `npm run distribution` and uploaded to GitHub Releases; the repository's Actions workflows are disabled by default.

## Android screenshots

The three main screens below were captured on an Android device. Riley and the Tidebook workspace are fictional.

| Chats | Recent | Settings |
| --- | --- | --- |
| <a href="docs/showcase/privacy-demo/01-project-agents.png"><img src="docs/showcase/privacy-demo/01-project-agents.png" width="235" alt="Chats showing three agents in the Tidebook project"></a> | <a href="docs/showcase/privacy-demo/04-task-status.png"><img src="docs/showcase/privacy-demo/04-task-status.png" width="235" alt="Recent showing approvals, failures, and work ready for review"></a> | <a href="docs/showcase/privacy-demo/11-settings.png"><img src="docs/showcase/privacy-demo/11-settings.png" width="235" alt="Settings showing the demo Mac, connection management, and usage"></a> |

[Resume a conversation](docs/showcase/privacy-demo/02-resume-conversation.png) · [Edit the queue](docs/showcase/privacy-demo/03-edit-queue.png) · [Connection options](docs/showcase/privacy-demo/08-connection-options.png) · [Review a diff](docs/showcase/privacy-demo/09-code-diff.png) · [Hand off a result](docs/showcase/privacy-demo/10-result-review.png) · [Usage on iOS Simulator](docs/showcase/privacy-demo/06-usage-history.png)

## Quick start

To resume your first Codex chat, use a Mac with Node.js 24 and a signed-in Codex desktop backend (npm is only needed for source installs), plus an ARM64 Android phone. Join both devices to the same Tailscale network and enable MagicDNS and HTTPS. [Other connection options (Chinese)](docs/setup.md#手机连接同一台-mac)

1. **Prepare the client and bridge.** Download the latest build from [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest); before the first release, build locally as described in [Builds and distribution](#builds-and-distribution). Install `MobileLink-android-arm64.apk` on the phone, and extract `MobileLink-bridge-macos.tar.gz` on the Mac into the resulting `MobileLink/` folder. From a source checkout, run `npm run deps` at the repository root.
2. **Start the Mac bridge.** The recommended one-liner downloads the latest bridge package, verifies its SHA256, and registers the login service:

   ```sh
   curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
   ```

   For offline use or to inspect the script first, download `MobileLink-bridge-macos.tar.gz` and run `bash install-mac.sh` inside it. From a source checkout, run `bash tools/install-mac.sh`.

   The bridge listens on `127.0.0.1:3773` by default. Reach it over LAN HTTPS, Tailscale, or an SSH reverse proxy; see [Connecting to the same Mac (Chinese)](docs/setup.md#手机连接同一台-mac). Keep the Mac signed in, awake, and online.
3. **Pair and open a chat.** In **Settings → Manage environments**, tap **+**, enter the address for your chosen connection route and the pairing code in `~/.mobilelink/pairing-key` (legacy: `~/.mobilecodex/pairing-key`) on your Mac. The code grants access to desktop sessions, so enter it only for an address you control. Return to **Chats**, open your project, and check that the latest desktop message is there.

After pairing, you can add a backup route for the same Mac, check which route is active, or change their order. [Tailscale and SSH setup (Chinese)](docs/setup.md#手机连接同一台-mac)

## Supported agents

This table describes a development build with all four adapters.

| Agent on the Mac | What you can do on the phone | Requirements |
| --- | --- | --- |
| Codex | Read chat history and tool output, send text or attachments in an existing chat, stop the current turn, and edit or cancel instructions queued on the desktop | Connect to the shared desktop backend. Legacy settings-based queues are read-only. Editing a sent message adds a correction and preserves the original. |
| Claude Code | Read local history, resume conversations with attachments, handle interactive approvals, stop the current turn, and edit or cancel queued text | Configure Claude Code on the Mac; phone turns default to full access and can switch to supervised, auto-accept edits, or auto in the chat settings. |
| Antigravity | Read local history, start or resume chats, switch models and reasoning effort, handle tool approvals, and view usage | Antigravity installed and signed in on the Mac. |
| Gemini Desktop | Send/receive text and attachments in the background without stealing focus, import and incrementally sync desktop history, promote queued turns, switch models, and view limits | Gemini.app installed and signed in on the Mac with Accessibility permission and an unminimized window. [Gemini Desktop guide (Chinese)](docs/gemini-desktop.md) |

The Mac bridge listens on `127.0.0.1:3773` by default and connects to the Codex desktop socket, Claude Code CLI, Antigravity, or Gemini Desktop. The phone subscribes to project and chat updates. File links are limited to the associated workspace. [Pairing and connection setup (Chinese)](docs/setup.md)

## Builds and distribution

Stable builds are published on [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest). Maintainers run `npm run distribution` locally and upload the bridge package, APK, `SHA256SUMS`, and source archive to a release; the repository's release and test workflows are disabled by default and can be enabled when needed.

| What you need | Where to start |
| --- | --- |
| A new Mac and an Android phone | Run `install.sh` for the one-line Mac install, or use `MobileLink-bridge-macos.tar.gz` offline; install `MobileLink-android-arm64.apk` on the phone |
| Android client for an existing bridge | Install `MobileLink-android-arm64.apk` and verify it against `SHA256SUMS`. |
| iPhone client | Build the iOS source in Xcode with your own Apple signing configuration. Physical iPhone installation and runtime verification are pending. |
| Auditing, offline builds, or compliance archives | `MobileLink-source.tar.gz` with the full source, lockfiles, license inventories, and APK |

Run these commands from the repository root.

```sh
npm run deps
npm run distribution
```

The outputs land in `output/`: `MobileLink-bridge-macos.tar.gz` (a single-file bridge that needs no npm install on the target Mac), `MobileLink-android-arm64.apk`, `SHA256SUMS`, `MobileLink-source.tar.gz`, and `install.sh` / `uninstall-mac.sh` for one-line install and removal. Building the APK needs Python 3.9+, JDK 17, and the Android SDK with Build Tools 37.0.0; set `JAVA_HOME` and `ANDROID_HOME`, and install the workspace Node and pnpm versions ([workspace versions](upstream/t3code/package.json)). Run `npm run bridge:dist` to rebuild only the bridge package without the Android toolchain. Run `shasum -a 256 -c SHA256SUMS` in the folder that holds the downloaded files to verify the bridge package, APK, and source archive together. The repository's Actions workflows are disabled by default. [Native client development](upstream/t3code/apps/mobile/README.md)

## Development and testing

| Source | Responsibility |
| --- | --- |
| [bridge/](bridge/) (entry: [server.mjs](bridge/server.mjs)) | Mac pairing, agent adapters, chat subscriptions, and desktop queues |
| [upstream/t3code/apps/mobile/](upstream/t3code/apps/mobile/) | Native Android and iOS clients |
| `tools/distribution/` | Packaging the bridge, APK, and source archive; license inventories; APK verification |

Test the bridge from the repository root.

```sh
npm ci
npm test
```

Run the local bridge with `npm start`. When the bridge sits behind a reverse proxy, set `PUBLIC_ORIGIN` to the origin users actually reach.

The bridge rate-limits by socket peer by default. Set `MOBILELINK_TRUST_LOOPBACK_PROXY=1` (the legacy `MOBILECODEX_TRUST_LOOPBACK_PROXY` still works) only when all external traffic reaches it through a local HTTP proxy that overwrites `X-Forwarded-For` or appends the actual client address.

The native client has its own workspace.

```sh
cd upstream/t3code
pnpm install --frozen-lockfile --child-concurrency=2 --network-concurrency=4
cd apps/mobile
pnpm test
pnpm exec effect-tsgo tsrs --noEmit --noUnusedLocals --noUnusedParameters
```

Use a physical Android device connected over USB. Confirm it is authorized and online with `adb devices -l`, then pass its serial explicitly with `adb -s <serial>`. [Android verification rules (Chinese)](AGENTS.md)

## Issues and pull requests

- **Report a problem.** Include the app, phone OS, and macOS versions, the agent and connection route, steps to reproduce, and what you expected to happen. Redact pairing codes, tokens, and private conversations from attachments. [Open an issue](https://github.com/daetz-coder/MobileLink/issues/new)
- **Suggest a feature.** Describe the situation, your current workaround, and what you want to do on the phone. [Browse issues](https://github.com/daetz-coder/MobileLink/issues)
- **Submit a pull request.** Describe the problem, the affected clients, and how you verified the change. Link a related issue when available. For UI changes, include a redacted screenshot or recording. [Development and testing](#development-and-testing) · [Pull requests](https://github.com/daetz-coder/MobileLink/pulls)

## Licenses and third-party notices

| Component | Licensing |
| --- | --- |
| Upstream T3 Code | MIT. Retain the copyright and license notices when reusing or redistributing covered code. T3 names and marks follow the upstream trademark policy. [MIT license](upstream/t3code/LICENSE) · [Trademark policy](upstream/t3code/TRADEMARK.md) |
| Original MobileLink code | MIT. Retain the copyright and license notice when reusing or redistributing it. [LICENSE](LICENSE) · [Original code and provenance (Chinese)](THIRD-PARTY-NOTICES.md#外部集成与原创部分) |
| Third-party dependencies, fonts, icons, and SDKs | Each component follows its own license, attribution requirements, or service terms. [Third-party notices (Chinese)](THIRD-PARTY-NOTICES.md) |

## Credits

- Thanks to **T3 Tools and the T3 Code community** for the native client, conversation and connection runtime, WorkLog, and Markdown styling. MobileLink independently maintains its mobile changes and Mac bridge on that foundation. [Upstream baseline](https://github.com/pingdotgg/t3code/tree/4c89cd59b3faef4d5a1038cbeb0329e4e142793e) · [Desktop queue integration](bridge/desktop-queue.cjs)
- Thanks to **Codex, Claude Code, and Antigravity** for the development tools running on the Mac, and to **Tailscale** for self-hosted connection support. [External integrations (Chinese)](THIRD-PARTY-NOTICES.md#外部集成与原创部分)
- **Yep Anywhere** is a related project that also helps developers continue conversations away from their desks. [Yep Anywhere](https://github.com/kzahel/yepanywhere#features)
- Thanks to the maintainers of **markdown-it, Hono, React, React Native, Expo**, and the other dependencies that support message rendering, the bridge, and the mobile UI. [Full notices (Chinese)](THIRD-PARTY-NOTICES.md)
