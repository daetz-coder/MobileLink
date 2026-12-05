# MobileLink 配置与运维指南

[返回项目首页](../README.md)

以下命令从仓库根目录执行，另有说明的除外。

## T3 Code 原生手机 App

手机 App 源码在 `upstream/t3code/apps/mobile`，移动端源码裁自上游版本 `4c89cd59b3faef4d5a1038cbeb0329e4e142793e`。手机端保留原生会话列表、时间线、编辑器和队列面板，主导航提供会话、最近和设置。新建对话时选择 Mac 上已有的项目并发送首条消息。添加环境时，地址预填为现有阿里云中转，配对码从 Mac 的 `~/.mobilecodex/pairing-key` 取得。配对码仅输入 App，不写入源码或安装包。

Mac 服务将 T3 的环境发现、配对、WebSocket 订阅、消息和队列操作转换为 Codex 桌面接口。会话标识来自 Mac。展开已发送的用户消息，点铅笔，在编辑器里修改并发送更正。队列面板的编辑会更新原队列项，Mac 已经改动或开始执行的条目会拒绝过期编辑。历史消息分批读取。浏览器入口仍提供旧版网页。

「最近」按活动时间展示最近的 15 个会话。其中待审批、待回答或最近一轮失败的会话会出现在「需要我处理」里。在「会话」搜索可以匹配已加载项目中未归档会话的历史正文。打开会话标题栏的分支图标，可以查看当前分支、逐文件差异和工作区目录。Git 变更审阅提供暂存、未暂存和未跟踪文件的差异。

点击「最近 → 待验收」中的任务会进入对话。要查看验收详情，点击对话标题栏的分支图标，在工作区选择「成果」，即可查看最终回复、产物链接、记录到的测试命令和变更文件。浏览会话仍会标为已读，验收后可单独点击「标为已验收」。在结果页也可以选择由另一个引擎复核，发送前可编辑预填的指令，复核会话使用原会话的工作目录。

已有会话的输入框可以上传图片或文件。Codex 和 Claude Code 会收到图像输入，普通文件会附上 Mac 上的路径。DeepSeek Harness 收到附件的 Mac 路径，使用引擎可用的本机文件工具读取。已发送附件保存在桥接服务的状态目录下，供队列和历史继续使用。

原生 App 提供简体中文和英文。连接 Mac 时使用该 Mac 的配对码。

在 Mac 安装服务使用 `bash scripts/install-mac.sh`。原生客户端的构建命令在 `upstream/t3code/apps/mobile/README.md`。从 `upstream/t3code` 执行 `corepack pnpm install --frozen-lockfile` 后，可从 `apps/mobile` 执行 `APP_VARIANT=development corepack pnpm exec expo run:ios`。这套工程需要原生开发客户端。

安装移动端依赖后，设置 `CHECK_HOST` 为已部署服务地址，运行 `node upstream/t3code/apps/mobile/scripts/check-mobilecodex-host.mjs` 可验证 T3 原版数据格式和分页。运行 `node scripts/native-roundtrip.mjs` 会创建临时目录和隔离的桌面会话，验证追加更正、编辑队列及版本冲突，并归档该测试会话。

## 在同一个 App 使用 DeepSeek Harness

原生文本对话使用下节的局域网配对。需要 Harness 网页功能时，从旧版浏览器会话列表顶部打开 DeepSeek Harness。首次使用需在 Mac 的 Harness「移动访问 → 远程访问」生成浏览器配对码，再到 Harness 配对页面输入。

Mac 服务支持 dsh-mobile 0.8.3 的 FRP 配置，从 `$DSH_HOME/mobile-access/remote`（默认 `~/.dsh/mobile-access/remote`）读取实际入口和端口。手机只接收 HTTPS 地址及证书类型。自签 FRP 需要手机系统信任该 Mac 的远程 CA。如果目前只有 DSH Android 客户端信任证书，可从 Mac 传送公开证书 `~/.dsh/mobile-access/remote/ingress/ca.pem`。iOS 可将该 PEM 用 `openssl x509 -in ~/.dsh/mobile-access/remote/ingress/ca.pem -outform der -out Harness-Remote.cer` 转成证书文件，安装后在「通用 → 关于本机 → 证书信任设置」启用完全信任。Android 可在系统安全设置中安装 CA 证书。使用系统已信任的公网 HTTPS 证书可直接配对。

### 原生 DSH 对话

先在这台 Mac 的 Harness 中启用「移动访问 → 局域网」。用 Harness 桌面当前的本机服务地址执行配对，然后重启 MobileCodex Mac 服务。原生 App 在「新建对话」中会出现 Codex 和 DeepSeek Harness 两个选项，DSH 会话会进入同一个项目列表和「最近」。

```sh
node scripts/harness-setup.mjs pair http://127.0.0.1:<Harness端口>
node scripts/harness-setup.mjs status
```

用实际端口替换 `<Harness端口>`。可先使用 `check` 验证连接，命令退出时会撤销临时设备。Mac 服务和配对命令共用 `MOBILECODEX_STATE`（默认 `~/.mobilecodex`）。要解除配对，使用 `revoke` 和 Harness 当前的本机地址，再重启 MobileCodex 服务。原生对话通过 Mac 的 Harness 局域网网关连接，支持编辑和撤回待处理的文本消息，以及在手机回答问题和处理单次审批。

## Claude Code 原生对话

在 Mac 安装 Claude Code 并完成登录或配置模型后，更新 Mac 服务与原生 App。在「新建对话」选好项目和 **Claude Code** 即可发首条消息。项目列表与「最近」也会显示 Mac 的 Claude Code 本地会话，可打开历史、继续对话、停止当前轮，以及编辑或撤回排队中的文本。归档、置顶与重命名保存在 MobileLink。

服务默认使用 Mac 上的 Claude Code 配置和模型，从 `~/.claude/projects` 读取会话。有自定义配置目录或安装位置时，可给服务设置 `CLAUDE_CONFIG_DIR` 或 `MOBILECODEX_CLAUDE_BIN`。手机发起的轮次默认使用 Claude Code 的完全访问（`bypassPermissions`）模式，不逐条询问命令；在对话设置的权限模式里可以切回监督（`manual`）、自动接受编辑（`acceptEdits`）或自动（`auto`），此时待审批工具和提问会出现在原生会话里。桌面终端正在运行同一会话时，先结束该轮再从手机续聊。

## 手机连接同一台 Mac

在「设置 → 环境」打开已有 Mac，通过「Routes → Add route」添加另一条线路。三种方式都使用 Mac 的配对码，可在 Routes 里调整优先级。

- **阿里云**使用手机原有的 HTTPS 地址。Nginx 优先转发到云端回环地址的 frp 出口 37731，连接失败时可使用现有 SSH 出口 37730。Mac 的 frpc 与阿里云通过 443/WSS 通信。
- **私网 HTTPS**适合跨家庭网络、蜂窝网络及同一 Wi-Fi。Mac 和手机加入同一 Tailscale 私网后，在 Mac 运行 `bash scripts/serve-private.sh`，在 App 输入 Tailscale Serve 输出的完整 HTTPS 地址（含 8443 端口）。首次使用需要在私网启用 HTTPS，并允许手机访问 Mac 的 TCP 8443。Serve 配置保存在 Tailscale 中，可用 `bash scripts/serve-private.sh status` 检查。已有受手机信任的局域网 HTTPS 反向代理也可使用，代理目标为 Mac 的 `127.0.0.1:3773`，需支持 WebSocket 升级。
- **SSH 隧道**适合手机已有 SSH 客户端、且能通过局域网或 VPN 登录 Mac 的情况。核对 Mac 主机指纹，使用 SSH 密钥登录，将手机监听地址设为 `127.0.0.1:3773`，转发目的地设为 Mac 上的 `127.0.0.1:3773`。保持转发运行，然后在 App 选择 SSH 隧道。

配对码只交给你控制的 Mac 地址。Mac 服务始终绑定回环地址；私网 HTTPS 由 Tailscale 或你配置的代理终止 TLS。手机端的时长、消息和队列继续读取同一台 Mac。

### Mac 上的 Tailscale

已配对的 App 下次连接 Mac 时会获取该设备已启用的私网 HTTPS 路线，优先连接 Tailscale。Mac 仅发布由本机 Serve 明确指向 MobileCodex、且未开启 Funnel 的地址。手动指定过的路线顺序可在环境设置中调整。手机需登录同一私网并获得访问 Mac 的 8443 端口权限。

可使用官方 Tailscale App，或在 Mac 安装 `brew install tailscale` 后运行 `python3 scripts/install-tunnel-agent.py tailscaled` 创建专用的用户态节点。后者使用独立状态目录，配合 `bash scripts/serve-private.sh connect` 完成设备授权和 Serve 配置。若 Mac 已配置本地 HTTP 代理，首次安装专用节点时可传 `--https-proxy http://127.0.0.1:端口`。专用节点的 CLI 使用 `tailscale --socket="$HOME/.mobilecodex/tailscale/socket"`。

### 阿里云 frp

当前部署的公网 HTTPS 域名为 `t3-123-57-64-231.sslip.io`。云端运行独立的 `mobilecodex-frps` 系统服务。frp 控制端口 37443 和代理出口 37731 均绑定在 127.0.0.1。Mac 的登录服务为 `com.mobilecodex.frpc`。frp 使用独立的随机口令，Mac 配对及 WebSocket 鉴权仍由 MobileCodex 处理。

在新环境部署时：

1. 在 Mac 安装 `brew install frpc`，运行 `python3 scripts/frp/configure.py 公网域名 "$HOME/.mobilecodex/frp"`。只将 server 子目录内的文件经已验证主机密钥的 SSH 传至云服务器。生成器拒绝覆盖已有目录。
2. 云服务器安装官方 frps 至 `/usr/local/libexec/mobilecodex/frps`，创建无登录权限的 `mobilecodex-frp` 系统用户。把 `frps.toml` 安装至 `/etc/mobilecodex-frp`，目录权限 0750、配置 0640，属主 root、属组 mobilecodex-frp。安装并启动 `scripts/frp/mobilecodex-frps.service`。
3. 在对应域名的 Nginx HTTPS server 块引入 `scripts/frp/control.nginx`，执行 `nginx -t` 后重载。在 Mac 运行 `python3 scripts/install-tunnel-agent.py frpc`，先从云端验证 `http://127.0.0.1:37731/.well-known/t3/environment` 与 Mac 本地返回相同的环境 ID。
4. 将业务路径的 Nginx upstream 主目标设为 `127.0.0.1:37731`。已有反向 SSH 时以 `127.0.0.1:37730 backup` 作为备用，并保留 WebSocket Upgrade。控制路径仍单独指向 37443。恢复旧线路时，将业务 upstream 指回 37730，验证并重载 Nginx 后，再停用 frpc/frps。

## 浏览器使用

在手机浏览器打开为自己的 Mac 配置的 HTTPS 地址，输入该 Mac 上 `~/.mobilecodex/pairing-key` 文件内的配对码。此码授予桌面 Codex 的控制权限。Mac 需要在线并登录，且共享 daemon 与隧道均在运行。

选择会话可以查看历次消息、展开工具记录、发送消息、在执行中补充指令或停止当前轮。队列支持添加、编辑和移除。旧版桌面队列为只读。审核按钮对应共享后台交付给当前连接的请求。滚动至顶部可以加载更早记录。

## 构建与运行

使用 Node 24 和 npm。执行 `npm ci`、`npm test` 和 `npm run build`。在已配置旧项目的 Mac 上运行 `bash scripts/install-mac.sh`，将运行副本安装至用户 Application Support，启动登录服务和现有阿里云 SSH 隧道。开发时可设置 PORT、PUBLIC_ORIGIN 和 MOBILECODEX_STATE 后执行 `npm start`。PUBLIC_ORIGIN 必须与浏览器访问的来源完全一致。

## 来源

桌面队列来自本机旧项目。WebSocket 入口直接连接 Codex 桌面共享后台的私有 socket。手机端使用 T3 Code 的 WorkLog 组件、消息 Markdown 样式及适配过的时间线分隔显示，上游版本为 4c89cd59b3faef4d5a1038cbeb0329e4e142793e。授权文件见 web/vendor/T3-LICENSE 和 web/vendor/markdown-it-LICENSE。

### Android 测试版

MobileLink 的 Android 包名为 `io.github.daetzcoder.mobilelink`。在本仓库的 GitHub Actions 中手动运行 **MobileLink Android APK**，成功后从该次运行的 Artifacts 下载并解压 `MobileLink-Android-arm64-test`。APK 包含应用本身的 JavaScript，安装后可直接打开并配对 Mac。该构建面向 ARM64 手机，采用 Expo 模板的测试签名，仅用于内部安装验证。

### Android 本机构建与调试

本机构建固定使用 `~/.local/share/mobilecodex/jdk-17`（或显式设置的 `JAVA_HOME`）。不要为单次构建把 JDK 下载或解压到 `/private/tmp`、`/tmp` 等临时目录：不同 JDK 路径会让 Gradle 另起 daemon，旧 daemon 会滞留数小时并占用内存。

```sh
npm run android:debug    # 日常迭代：增量构建，约 40 秒
npm run android:stop     # 回收后台 Gradle daemon
npm run distribution     # 只有出包时才构建 Release（R8 + Hermes + 签名 APK）
```

Debug 包不内嵌 JavaScript，真机调试前先做端口反向并启动 Metro：

```sh
adb -s <序列号> reverse tcp:8081 tcp:8081
(cd upstream/t3code/apps/mobile && pnpm exec expo start --dev-client --scheme t3code)
```

只改 JS 时靠 Metro 热更新；改原生代码才需要重新 `npm run android:debug`。Debug 与 Release 使用同一应用 ID，调试包会覆盖手机上已装的 Release 包。

Gradle 堆限制为 3 GB、Kotlin daemon 限制为 2 GB，默认 `org.gradle.workers.max=3`，daemon 空闲 30 分钟回收。16 GB 内存的机器同时运行其他应用时，可用 `MOBILELINK_GRADLE_WORKERS=2` 进一步降低并行度；`npm run distribution` 默认使用 2。

### 用量统计

原生 App 的「设置 → 用量统计」和浏览器工作区的「用量统计」都可以查看这台 Mac 上 Codex、Claude Code 和 DeepSeek Harness 记录的 Token。账号额度取决于各引擎的登录方式。

如果 DSH 使用 OpenCode Go，Mac 桥接会使用 DSH 在本机已保存的 `OPENCODE_GO_API_KEY`，显示 5 小时、每周和每月剩余额度及重置时间。Claude Code 经 CC Switch 使用同一个 OpenCode Go 密钥时，额度只显示一组，两个引擎的 Token 各自统计。自定义凭据名称时，可在 Mac 桥接进程中用 `MOBILECODEX_OPENCODE_GO_API_KEY` 指定同一个 Go 密钥。直接使用 DeepSeek 官方 API 的环境仍可用 `MOBILECODEX_DEEPSEEK_API_KEY` 显示余额。

### 锁屏任务通知

Android 的「设置 → 通用 → 后台同步」默认关闭。打开后，App 在前台检测到已配对 Mac 有运行中的任务时，会启动静音的同步服务。切到其他 App 或锁屏后，服务继续接收这些对话的更新并写入本地缓存。最后一项任务结束并完成缓存写入后，服务会退出；关闭开关也可停止同步。通知仅显示同步状态，锁屏隐藏。断网、系统停止服务或强制关闭 App 后，重新打开会通过原有连接补齐。大于缓存上限的对话仍需联网加载。

兼容的 iOS 和 Android 安装包可接收 Mac 发出的审批、提问和失败推送。打开会话的工作区并点击「关注任务」，可额外接收这条会话的后续完成通知。锁屏通知仅显示事件类型，点开后由已配对的 App 加载详情。Mac 与对应引擎需在线。

构建支持推送的 App 时，设置 `MOBILELINK_EXPO_PROJECT_ID`。在同一 Expo 项目配置 Android FCM v1 和 iOS APNs。Android 构建还需通过 `T3CODE_ANDROID_GOOGLE_SERVICES_FILE` 指向对应包名的 Firebase 配置文件，iOS 构建需要启用推送的签名配置。启用 Expo 推送访问令牌，将令牌存为 Mac 状态目录下的 `expo-push-access-token`（默认 `~/.mobilecodex/expo-push-access-token`，权限 `0600`）后重启桥接。也可在服务进程中设置 `MOBILELINK_EXPO_PUSH_ACCESS_TOKEN`。App 打开并允许系统通知后会登记此设备。

### Android 更新

从 2.4.1 开始，手机可在「设置 → 检查更新」查询已配对 Mac 提供的 APK。发现更新后点击「下载更新」，下载完成后由 Android 安装。覆盖安装需要 APK 使用与当前安装相同的签名。

要向已配对手机提供后续版本，先用 `npm run distribution` 生成签名一致的 ARM64 APK。统一构建会按 UTC 时间生成 Android 构建号。然后在运行新版桥接的 Mac 上执行：

```sh
python3 scripts/distribution/stage-android-update.py /path/to/MobileLink-arm64.apk
```

### Mac 管理

普通配对与 Mac 管理使用各自的凭据。先在 Mac 上为指定设备生成一次性授权码，然后在这台手机打开「设置 → Mac 管理」输入。授权码有效期为 5 分钟，用过即失效。可在 Mac 上查看和撤销单台设备的授权。

```sh
node scripts/admin-devices.mjs authorize "我的手机"
node scripts/admin-devices.mjs list
node scripts/admin-devices.mjs revoke <设备ID>
```

已授权设备可打开 Mac 真实终端，调整空闲超时时间，以及为已有会话安排或取消单次定时提示。Mac 和桥接服务在线时处理到期提示，正在运行的会话由引擎排队。暂停定时提示会保留计划，恢复后处理到期项目。设备被撤销后，它的未发送计划会在到期时标记失败。

在同一页可安装和更新 Codex、Claude Code 的官方 CLI，并打开对应的登录流程。CLI 安装在桥接的 `managed-engines` 目录，卸载入口只针对这个目录里的安装。新装引擎要被现有桥接识别时，可在任务空闲后从 Mac 重启桥接。DeepSeek Harness 的桌面安装和登录仍在 Mac 上管理。远程终端需要 Mac 上的 Python 3。
