# MobileCodex Agent 规范

## Android 真机验证

- 禁止为本项目启动 Android 模拟器或虚拟机，包括 Android Emulator、AVD、QEMU，以及会自动启动这些环境的脚本或工具。
- Android 安装、调试和运行验证使用 USB 直连的实体设备。执行前用 `adb devices -l` 确认设备已授权并在线，安装和调试时显式指定该真机的序列号。
- USB 真机不可用时，继续执行可离线完成的构建和测试，并在交付时标明真机验证待完成。禁止切换到模拟器或虚拟机作为替代。
- 本规范也适用于 `upstream/t3code` 下的 Android 工作，包括执行其 `AGENTS.md` 中的移动端验证流程。

## Android 构建资源

- Android 构建固定使用 `~/.local/share/mobilecodex/jdk-17`（或调用方显式设置的 `JAVA_HOME`）。禁止为单次构建把 JDK 下载或解压到 `/private/tmp`、`/tmp` 等临时目录：不同 JDK 路径会让 Gradle 另起 daemon，旧 daemon 会滞留数小时并占用内存。
- 日常迭代用 `npm run android:debug`（增量构建）。只有出包和真机验证时才用 `npm run distribution`（Release、R8、Hermes）。
- 一批构建结束后运行 `npm run android:stop`，并确认没有残留的 `GradleDaemon` / `KotlinCompileDaemon` 进程。
