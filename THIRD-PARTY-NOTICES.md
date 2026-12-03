# MobileLink 致谢与分发许可说明

MobileLink 是独立维护的非官方项目。感谢 T3 Tools 和 T3 Code 社区提供原生客户端、会话界面、连接运行时和构建工具。MobileLink 在其基础上修改了手机界面、设备配对和多引擎会话，并提供自己的 Mac 桥接服务。T3 Tools 与本项目没有隶属、维护或背书关系。[上游源码基线](https://github.com/pingdotgg/t3code/tree/4c89cd59b3faef4d5a1038cbeb0329e4e142793e) · [MIT 原文](upstream/t3code/LICENSE) · [上游商标政策](upstream/t3code/TRADEMARK.md)

## 已核对的使用条件

Mac 管理的原生终端使用 xterm.js 6.0.0，随客户端保留其 MIT 许可。 [xterm.js 许可](licenses/mobile/xterm-LICENSE)

| 项目与用途 | 许可和随包处理 |
| --- | --- |
| T3 Code 原生客户端、Web WorkLog 和 Markdown 样式 | MIT 允许使用、修改、商业使用和再分发。源码、App 许可页和 Web 构建保留版权与许可。上游商标政策另行约束名称、字标和应用图标。 |
| Hono、Hono Node Server、ws；React、React DOM、Scheduler | 服务端 HTTP/WebSocket 和浏览器界面使用这些 MIT 项目。Web 构建依据根锁文件提取已安装版本的原始许可，Mac 服务安装时一并复制。 |
| markdown-it 与打包进其浏览器文件的组件 | 感谢 markdown-it、mdurl、entities、Oxc 与 Rolldown 贡献者。保留 MIT、BSD 等原始通知，见 Web 许可目录及构建清单。 |
| React Native、Expo、Software Mansion、Effect、Bluesky、Callstack | 原生构建沿用上游依赖清单和两份已锁版本的原生依赖归档。各包独立授权，设置中的许可页可按包名查看具体版本、来源与原文。 |
| DM Sans、Material Symbols、Lucide / Feather、Pierre、Simple Icons | 字体和图标另有 OFL、Apache、ISC、MIT 或 CC0 等条款。保留字体和图标版权。部分文件图标经过栅格化、调色。开源图形许可和品牌标识使用权分别判断。 |
| WABT 的 wasm2c、SIMDe | 原生高亮模块保留各自的 Apache-2.0 与 MIT 文件。Apache 项目须保留适用的 NOTICE 和修改声明。 |
| caniuse-lite、Lightning CSS、JSZip、node-forge | caniuse-lite 数据使用 CC BY 4.0，复用时须署名并说明修改。Lightning CSS 采用 MPL-2.0，分发其可执行形式时须告知如何获得对应受覆盖文件的源码；本包的依赖清单含构建期项目。JSZip 可选 MIT，node-forge 可选 BSD-3-Clause。 |

感谢参与这些项目的维护者和贡献者。[Web 复用文件](web/vendor/) · [Web 内嵌依赖许可](licenses/web/) · [原生依赖来源](upstream/t3code/apps/mobile/deps/README.md) · [Lightning CSS 对应版本源码](https://github.com/parcel-bundler/lightningcss/tree/v1.33.0)

## Android SDK 和服务条款

本次 ARM64 发布运行时中，部分 Google Play services、Firebase 和 Install Referrer 模块的 Maven POM 指向 Android SDK License。使用者需接受适用条款并面向兼容 Android 设备集成。Google ML Kit 的语音识别还适用 Google APIs、ML Kit 和 GenAI 附加条款。所用语音库为 alpha 版本；GenAI 条款限制 Preview、Experimental Access 及类似阶段服务的生产使用。公开生产发布前，应确认该版本的生产资格，或改用获准的实现。Google 对 SDK 本身、模型或服务的权利独立于 MobileLink 的代码许可。[Android SDK 条款](https://developer.android.com/studio/terms) · [ML Kit 条款与隐私说明](https://developers.google.com/ml-kit/terms) · [GenAI 附加条款](https://developers.google.com/ml-kit/genai-terms) · [语音 API 版本说明](https://developers.google.com/ml-kit/genai/speech-recognition/android)

使用 ML Kit 时，Google 说明输入和输出在设备端处理，SDK 可能连接 Google 获取更新并发送性能和使用指标。公开发布者须按适用要求向用户说明这些数据处理，并完成相应的商店披露。[Google 的数据处理说明](https://developers.google.com/ml-kit/terms)

## 外部集成与原创部分

感谢 Codex、Claude Code、DeepSeek Harness 提供本机开发工具，感谢 Tailscale 和 frp 项目提供可选网络连接方式。分发包包含 MobileLink 自己的适配器与部署脚本。这些外部应用、账户、云服务和 SDK 工具链由使用者单独取得，遵守各自条款。项目名和服务图标用于说明兼容性；面向商店或宣传材料使用提供商品牌时应单独核对品牌规范。Yep Anywhere 是 README 中的同类项目参考。[frp](https://github.com/fatedier/frp) · [Tailscale](https://github.com/tailscale/tailscale) · [Yep Anywhere](https://github.com/kzahel/yepanywhere)

MobileLink 自有代码目前没有顶层开源许可证。提供源码用于交付和构建；下游对原创部分的修改、再分发和商业授权范围仍待权利人确定。桌面队列及 stdio 桥的来源在配置指南中记录为本机旧项目，发布者应确认对这两部分拥有授权。[来源记录](docs/setup.md#来源)

## 随包凭据

- `dist/THIRD-PARTY-NOTICES.txt` 随 Web 资源安装，含根项目运行依赖和 Web 内嵌代码的许可原文。
- `licenses/mobile-notices.json` 来自本次 Metro 构建，与 App「设置 → 开源许可证」使用同一清单。它涵盖包管理器依赖及手动登记的资源。
- `licenses/android-runtime.json` 列出本次 Gradle 发布运行时实际解析的外部 Maven 构件、POM 声明和内嵌通知索引。对应原文在 `licenses/android/`。依赖解析清单可能含被 R8 裁掉的代码。
- iOS 随包交付工程源码与 Pod 锁文件。签署 iOS 构建时应使用自己的 Apple 团队和配置，并纳入该次 CocoaPods 安装产生的 acknowledgements。
