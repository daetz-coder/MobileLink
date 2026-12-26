import Cocoa
import ApplicationServices

// One process owns one turn. Only explicit user requests may wake the app.
func emit(_ type: String, _ fields: [String: Any] = [:]) {
    var payload = fields
    payload["type"] = type
    do {
        let data = try JSONSerialization.data(withJSONObject: payload)
        FileHandle.standardOutput.write(data + Data([10]))
    } catch {
        FileHandle.standardOutput.write(Data("{\"type\":\"error\",\"message\":\"Gemini helper could not encode its response.\"}\n".utf8))
        exit(1)
    }
}
func fail(_ message: String) -> Never {
    emit("error", ["message": message])
    exit(1)
}
extension AXUIElement {
    func attr(_ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(self, key as CFString, &value) == .success else { return nil }
        return value
    }
    func attrs(_ keys: [String]) -> [String: CFTypeRef] {
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(self, keys as CFArray, [], &values) == .success,
              let arr = values as? [AnyObject] else { return [:] }
        var out = [String: CFTypeRef]()
        out.reserveCapacity(keys.count)
        for (i, key) in keys.enumerated() where i < arr.count {
            let v = arr[i] as CFTypeRef
            if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError { continue }
            out[key] = v
        }
        return out
    }
    func string(_ key: String) -> String { attr(key) as? String ?? "" }
    var value: String { string("AXValue") }
    var label: String { string("AXTitle").isEmpty ? string("AXDescription") : string("AXTitle") }
    var id: String { string("AXIdentifier") }
    var writable: Bool {
        var flag = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(self, "AXValue" as CFString, &flag) == .success && flag.boolValue
    }
    func press() {
        guard AXUIElementPerformAction(self, "AXPress" as CFString) == .success else { fail("Gemini 控件操作失败，请检查桌面状态") }
    }
}
let command = CommandLine.arguments.dropFirst().first ?? "probe"
func screenLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as NSDictionary? else { return true }
    return session["CGSSessionScreenIsLocked"] as? Bool == true ||
           session[kCGSessionOnConsoleKey] as? Bool == false
}
// Only use before a prompt has been placed in the composer.
func requireUnlocked() {
    if screenLocked() {
        if command == "send" {
            emit("error", ["code": "GEMINI_LOCKED_BEFORE_SEND", "message": "正在等待 Mac 解锁，消息尚未发送"])
            exit(1)
        }
        fail("Mac 已锁屏，请解锁后再操作 Gemini")
    }
}
let bundle = "com.google.GeminiMacOS"
var running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first
let trusted = AXIsProcessTrusted()
var root = running.map { AXUIElementCreateApplication($0.processIdentifier) }
let displayName = ProcessInfo.processInfo.environment["MOBILELINK_GEMINI_DISPLAY"] ?? ""
func isolatedScreen() -> CGRect? {
    let matches = NSScreen.screens.dropFirst().filter { $0.localizedName == displayName }
    guard matches.count == 1, let screen = matches.first,
          let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
    let bounds = CGDisplayBounds(number.uint32Value)
    return bounds.intersects(CGDisplayBounds(CGMainDisplayID())) ? nil : bounds
}
func frame(_ el: AXUIElement) -> CGRect? {
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard let pos = el.attr("AXPosition"), let dim = el.attr("AXSize"),
          CFGetTypeID(pos) == AXValueGetTypeID(), CFGetTypeID(dim) == AXValueGetTypeID(),
          AXValueGetValue(pos as! AXValue, .cgPoint, &origin),
          AXValueGetValue(dim as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}
func readInitialJSON() -> [String: Any]? {
    guard let line = readLine(strippingNewline: true),
          let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return obj
}
func usageWindow(_ window: AXUIElement) -> Bool {
    let title = window.string("AXTitle")
    // Settings pages use short titles (常规, 外观, 用量限额 …); only the chat window is prefixed with the app name.
    return ["用量限额", "Usage limits", "设置", "Settings"].contains(title) ||
        (!title.isEmpty && !title.hasPrefix("Gemini - "))
}
func findUsageWindow() -> AXUIElement? {
    (root?.attr("AXWindows") as? [AXUIElement])?.first(where: usageWindow)
}
func parseResetTime(_ raw: String) -> String? {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    let lower = text.lowercased()
    guard lower.contains("重置") || lower.contains("reset") else { return nil }
    let cal = Calendar.current
    let now = Date()
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime]

    // Pattern 1: Chinese month/day + HH:mm, e.g. "重置时间：12月18日13:55" or "12月18日 13:55"
    if let regex = try? NSRegularExpression(pattern: #"(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})"#),
       let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
       let mr = Range(m.range(at: 1), in: text), let dr = Range(m.range(at: 2), in: text),
       let hr = Range(m.range(at: 3), in: text), let minr = Range(m.range(at: 4), in: text),
       let month = Int(text[mr]), let day = Int(text[dr]),
       let hour = Int(text[hr]), let minute = Int(text[minr]) {
        var comps = cal.dateComponents([.year], from: now)
        comps.month = month; comps.day = day; comps.hour = hour; comps.minute = minute; comps.second = 0
        if var date = cal.date(from: comps) {
            if date.timeIntervalSince(now) < -30 * 86400 {
                comps.year = (comps.year ?? 2026) + 1
                date = cal.date(from: comps) ?? date
            }
            return iso.string(from: date)
        }
    }
    // Pattern 2: Time only HH:mm (with optional AM/PM), e.g. "重置时间：22:55" or "Resets at 10:55 PM"
    if let regex = try? NSRegularExpression(pattern: #"(\d{1,2}):(\d{2})(?:\s*(am|pm))?"#, options: [.caseInsensitive]),
       let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
       let hr = Range(m.range(at: 1), in: text), let minr = Range(m.range(at: 2), in: text),
       var hour = Int(text[hr]), let minute = Int(text[minr]) {
        if m.range(at: 3).location != NSNotFound, let ampmRange = Range(m.range(at: 3), in: text) {
            let ampm = text[ampmRange].lowercased()
            if ampm == "pm" && hour < 12 { hour += 12 }
            if ampm == "am" && hour == 12 { hour = 0 }
        }
        if hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 {
            var comps = cal.dateComponents([.year, .month, .day], from: now)
            comps.hour = hour; comps.minute = minute; comps.second = 0
            if var date = cal.date(from: comps) {
                if date.timeIntervalSince(now) < -300 {
                    date = cal.date(byAdding: .day, value: 1, to: date) ?? date
                }
                return iso.string(from: date)
            }
        }
    }
    return nil
}
func parseUsage(from settings: AXUIElement) -> [String: Any] {
    var stack = [settings], result = [String: Any]()
    var section = ""
    for _ in 0..<1500 {
        guard let node = stack.popLast() else { break }
        if node.string("AXRole") == "AXStaticText" {
            let raw = node.value
            let text = raw.lowercased()
            if text.contains("当前用量") || text.contains("current usage") { section = "session" }
            if text.contains("每周限额") || text.contains("weekly limit") { section = "weekly" }
            if !section.isEmpty, let range = text.range(of: #"[0-9]{1,3} *%"#, options: .regularExpression),
               let percent = Int(text[range].filter { $0.isNumber }), percent <= 100 {
                if result[section] == nil { result[section] = percent }
            }
            if !section.isEmpty, let resetIso = parseResetTime(raw) {
                let key = section == "session" ? "sessionResetsAt" : "weeklyResetsAt"
                if result[key] == nil { result[key] = resetIso }
            }
        }
        stack.append(contentsOf: (node.attr("AXChildren") as? [AXUIElement] ?? []).reversed())
    }
    return result
}
func usage() -> [String: Any] {
    guard let settings = findUsageWindow() else { return [:] }
    return parseUsage(from: settings)
}
func findSettingsMenuItem() -> AXUIElement? {
    guard let menuBar = root?.attr("AXMenuBar"), CFGetTypeID(menuBar) == AXUIElementGetTypeID() else { return nil }
    let bar = menuBar as! AXUIElement
    let topItems = bar.attr("AXChildren") as? [AXUIElement] ?? []
    for top in topItems.prefix(3) {
        for submenu in (top.attr("AXChildren") as? [AXUIElement] ?? []) {
            for item in (submenu.attr("AXChildren") as? [AXUIElement] ?? []) {
                let cmd = item.string("AXMenuItemCmdChar")
                let title = item.string("AXTitle").lowercased()
                if cmd == "," || title.hasPrefix("设置") || title.hasPrefix("settings") || title.hasPrefix("preferences") {
                    return item
                }
            }
        }
    }
    return nil
}
func selectUsageLimitsTab(in settings: AXUIElement) -> Bool {
    var stack = [settings]
    for _ in 0..<600 {
        guard let node = stack.popLast() else { break }
        let role = node.string("AXRole")
        let desc = node.string("AXDescription").lowercased()
        let title = node.string("AXTitle").lowercased()
        let val = node.value.lowercased()
        let matches = desc == "用量限额" || desc == "usage limits" ||
            title == "用量限额" || title == "usage limits" ||
            val == "用量限额" || val == "usage limits"
        if matches && role != "AXStaticText" && role != "AXWindow" {
            if AXUIElementPerformAction(node, "AXPress" as CFString) == .success { return true }
        }
        if role == "AXRow" {
            var q = node.attr("AXChildren") as? [AXUIElement] ?? []
            var hit = false
            while let c = q.popLast() {
                let d = c.string("AXDescription").lowercased()
                let t = c.string("AXTitle").lowercased()
                let v = c.value.lowercased()
                if d == "用量限额" || d == "usage limits" || t == "用量限额" || t == "usage limits" || v == "用量限额" || v == "usage limits" {
                    hit = true
                    _ = AXUIElementPerformAction(c, "AXPress" as CFString)
                    break
                }
                q.append(contentsOf: c.attr("AXChildren") as? [AXUIElement] ?? [])
            }
            if hit {
                _ = AXUIElementSetAttributeValue(node, "AXSelected" as CFString, kCFBooleanTrue)
                return true
            }
        }
        stack.append(contentsOf: (node.attr("AXChildren") as? [AXUIElement] ?? []).reversed())
    }
    return false
}
func pressReloadButton(in settings: AXUIElement) -> Bool {
    var stack = [settings]
    for _ in 0..<400 {
        guard let node = stack.popLast() else { break }
        if node.string("AXRole") == "AXButton" {
            let help = node.string("AXHelp").lowercased()
            let desc = node.string("AXDescription").lowercased()
            let title = node.string("AXTitle").lowercased()
            if help.contains("重新加载") || help.contains("reload") || help.contains("refresh") ||
               desc.contains("重新加载") || desc.contains("reload") || desc.contains("refresh") ||
               title.contains("重新加载") || title.contains("reload") || title.contains("refresh") {
                return AXUIElementPerformAction(node, "AXPress" as CFString) == .success
            }
        }
        stack.append(contentsOf: (node.attr("AXChildren") as? [AXUIElement] ?? []).reversed())
    }
    return false
}
func closeSettingsWindow(_ settings: AXUIElement) {
    if let closeBtn = settings.attr("AXCloseButton"), CFGetTypeID(closeBtn) == AXUIElementGetTypeID() {
        _ = AXUIElementPerformAction(closeBtn as! AXUIElement, "AXPress" as CFString)
    }
}
func moveToIsolatedScreenIfConfigured(_ window: AXUIElement) {
    guard !displayName.isEmpty, let bounds = isolatedScreen() else { return }
    var point = CGPoint(x: bounds.minX + 40, y: bounds.minY + 40)
    if let value = AXValueCreate(.cgPoint, &point) {
        _ = AXUIElementSetAttributeValue(window, "AXPosition" as CFString, value)
    }
}
func mainWindows() -> [AXUIElement] {
    (root?.attr("AXWindows") as? [AXUIElement] ?? []).filter {
        !usageWindow($0) && $0.string("AXSubrole") == "AXStandardWindow"
    }
}
func windows() -> [AXUIElement] {
    mainWindows().filter { ($0.attr("AXMinimized") as? Bool) == false }
}
if command == "probe" {
    let locked = screenLocked()
    emit("probe", ["locked": locked, "trusted": trusted, "running": running != nil, "hidden": running?.isHidden ?? false,
                   "displayAvailable": displayName.isEmpty || isolatedScreen() != nil,
                   "windows": trusted && !locked ? windows().count : 0])
    exit(0)
}
if command == "self-test" {
    var passed = 0
    var failures = [String]()
    func check(_ name: String, _ condition: Bool) {
        if condition { passed += 1 } else { failures.append(name) }
    }
    check("cleanAXText strips placeholders", cleanAXText("\u{FFFC}回答\u{FEFF}") == "回答")
    check("cleanAXText empty after strip", cleanAXText("\u{FFFC}\u{FEFF} \n") == "")
    let banners = [
        "Gemini 是一款 AI 工具，其回答未必正确无误。",
        "Gemini 是一款 AI 工具，其回答未必正確無誤。",
        "Gemini can make mistakes, so double-check it.",
        "Gemini is AI and can make mistakes.",
        "目前处于用量高峰期，Gemini 可能改用其他模型，且不占用你的用量限额。",
        "目前處於用量高峰期，Gemini 可能改用其他模型，且不佔用你的用量限額。",
        "Gemini is in high demand; this does not count toward your usage limit.",
    ]
    for (i, banner) in banners.enumerated() { check("filter banner \(i)", isChromeBanner(banner)) }
    let bodies = [
        "它是一个 AI 工具。",
        "Please double-check the config.",
        "Gemini 的配置如下：请检查。",
        "Gemini " + String(repeating: "答案", count: 45) + " double-check",
    ]
    for (i, body) in bodies.enumerated() { check("keep body \(i)", !isChromeBanner(body)) }
    var seg = TranscriptSegment(heading: "问题")
    seg.appendText("流式\u{FFFC}片段")
    seg.appendText("目前处于用量高峰期，且不占用你的用量限额。")
    seg.appendText("Gemini 是一款 AI 工具，其回答未必正确无误。")
    check("streaming keeps body only", seg.texts == ["流式片段"])
    seg.setThinking(summary: "思考\u{FFFC}中", expanded: true, depth: 1)
    seg.appendSteps("读取\u{FFFC}文件", depth: 3)
    seg.appendSteps("Gemini 是一款 AI 工具，其回答未必正确无误。", depth: 3)
    check("thinking summary cleaned", seg.thinking?.summary == "思考中")
    check("steps cleaned and filtered", seg.steps == ["读取文件"])
    seg.appendCode("let a = 1")
    check("code appended", seg.texts == ["流式片段", "let a = 1"])
    seg.markCopy()
    seg.appendText("复制后的横幅")
    seg.appendCode("late code")
    seg.setThinking(summary: "不应更新", expanded: false, depth: 1)
    check("post-copy text blocked", seg.texts == ["流式片段", "let a = 1"])
    check("post-copy thinking blocked", seg.thinking?.summary == "思考中")
    check("dialog text cleaned", cleanDialogText("\u{FFFC}允许\u{FEFF}") == "允许")
    check("dialog banner dropped", cleanDialogText("Gemini 是一款 AI 工具，其回答未必正确无误。") == "")
    check("deny never allows", DialogInfo.buttonIndex(["允许"], decision: "deny") == nil)
    check("allow never cancels", DialogInfo.buttonIndex(["取消"], decision: "allow") == nil)
    check("single use only", DialogInfo.buttonIndex(["Always allow", "Allow once", "Deny"], decision: "allow") == 1)
    check("reject persistent grants", DialogInfo.buttonIndex(["始终允许", "取消"], decision: "allow") == nil)
    check("ambiguous approval", DialogInfo.buttonIndex(["允许", "执行"], decision: "allow") == nil)
    check("reject substring matches", DialogInfo.buttonIndex(["Disallow"], decision: "allow") == nil)
    if !failures.isEmpty { fail("self-test failed: " + failures.joined(separator: ", ")) }
    emit("self-test", ["ok": true, "checks": passed])
    exit(0)
}
requireUnlocked()
guard trusted else { fail("请在 Mac 系统设置中授予辅助功能权限") }
if command == "usage" {
    let input = readInitialJSON() ?? [:]
    let active = (input["active"] as? Bool) ?? true
    let reload = (input["reload"] as? Bool) ?? true
    guard running != nil else {
        emit("usage", ["usage": [:]])
        exit(0)
    }
    var settings = findUsageWindow()
    var openedByUs = false
    if settings == nil && active {
        if let menuItem = findSettingsMenuItem(),
           AXUIElementPerformAction(menuItem, "AXPress" as CFString) == .success {
            openedByUs = true
            let openDeadline = ProcessInfo.processInfo.systemUptime + 2.5
            while settings == nil && ProcessInfo.processInfo.systemUptime < openDeadline {
                usleep(100_000)
                settings = findUsageWindow()
            }
            if let win = settings { moveToIsolatedScreenIfConfigured(win) }
        }
    }
    guard let settingsWin = settings else {
        emit("usage", ["usage": [:]])
        exit(0)
    }
    var data = parseUsage(from: settingsWin)
    if data["session"] == nil && data["weekly"] == nil && active {
        _ = selectUsageLimitsTab(in: settingsWin)
        let tabDeadline = ProcessInfo.processInfo.systemUptime + 3.5
        while data["session"] == nil && data["weekly"] == nil && ProcessInfo.processInfo.systemUptime < tabDeadline {
            usleep(150_000)
            data = parseUsage(from: settingsWin)
        }
    }
    if reload && (data["session"] != nil || data["weekly"] != nil) {
        if pressReloadButton(in: settingsWin) {
            usleep(800_000)
            let refreshed = parseUsage(from: settingsWin)
            if refreshed["session"] != nil || refreshed["weekly"] != nil {
                data = refreshed
            }
        }
    }
    if openedByUs {
        closeSettingsWindow(settingsWin)
    }
    emit("usage", ["usage": data])
    exit(0)
}
var cancelled = false
signal(SIGUSR1) { _ in cancelled = true }
signal(SIGTERM) { _ in cancelled = true }

// Keep the lock through window restoration and the entire operation.
let needsWindowLock = ["send", "approve", "history", "scan"].contains(command)
let lockFD = needsWindowLock ? open(NSHomeDirectory() + "/Library/Caches/mobilelink-gemini.lock",
                                    O_CREAT | O_RDWR | O_NOFOLLOW, 0o600) : -1
let mayWake = command == "send" || command == "approve"
if needsWindowLock {
    let attempts = command == "send" ? 50 : command == "approve" ? 30 : 1
    var locked = false
    if lockFD >= 0 {
        for attempt in 0..<attempts {
            if cancelled { emit("interrupted"); exit(0) }
            if flock(lockFD, LOCK_EX | LOCK_NB) == 0 { locked = true; break }
            if attempt + 1 < attempts { usleep(100_000) }
        }
    }
    if !locked { fail("Gemini 正由另一个桥接任务使用") }
}

func openGeminiWindowFromMenu() -> Bool {
    guard let menuBar = root?.attr("AXMenuBar"), CFGetTypeID(menuBar) == AXUIElementGetTypeID() else { return false }
    let bar = menuBar as! AXUIElement
    let titles: Set<String> = ["New Window", "新窗口", "新視窗", "開啟新視窗"]
    let items = (bar.attr("AXChildren") as? [AXUIElement] ?? []).flatMap { top in
        (top.attr("AXChildren") as? [AXUIElement] ?? []).flatMap { $0.attr("AXChildren") as? [AXUIElement] ?? [] }
    }
    let matches = items.filter { titles.contains($0.string("AXTitle")) && ($0.attr("AXEnabled") as? Bool) == true }
    guard matches.count == 1, let item = matches.first else { return false }
    _ = AXUIElementPerformAction(item, "AXPress" as CFString)
    return true
}

func wakeGemini() {
    requireUnlocked()
    if !displayName.isEmpty && isolatedScreen() == nil { fail("请连接指定的 Gemini 隔离显示器") }
    let candidates = mainWindows()
    if candidates.count > 1 { fail("请在 Mac 上只保留一个 Gemini 主窗口") }
    if let app = running, let candidate = candidates.first {
        if app.isHidden { _ = app.unhide() }
        if (candidate.attr("AXMinimized") as? Bool) == true {
            _ = AXUIElementSetAttributeValue(candidate, "AXMinimized" as CFString, kCFBooleanFalse)
        }
    } else {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else {
            fail("在 Mac 上找不到已安装的 Gemini 应用")
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    }

    let started = ProcessInfo.processInfo.systemUptime
    var openedFromMenu = false
    while ProcessInfo.processInfo.systemUptime < started + 8 {
        if cancelled { emit("interrupted"); exit(0) }
        requireUnlocked()
        let current = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first
        if current?.processIdentifier != running?.processIdentifier {
            running = current
            root = current.map { AXUIElementCreateApplication($0.processIdentifier) }
        }
        if current?.isHidden == false && windows().count == 1 { return }
        // Some app versions do not recreate a closed main window on application reopen.
        if !openedFromMenu, ProcessInfo.processInfo.systemUptime >= started + 2,
           current?.isHidden == false, mainWindows().isEmpty {
            openedFromMenu = openGeminiWindowFromMenu()
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
    }
    fail("无法唤醒 Gemini 主窗口，请在 Mac 上打开 Gemini 并确认已登录")
}

requireUnlocked()
if mayWake && (running == nil || running?.isHidden == true || windows().isEmpty) {
    wakeGemini()
}
if cancelled { emit("interrupted"); exit(0) }
guard let app = running, !app.isHidden, windows().count == 1, let window = windows().first else {
    fail("请打开一个未隐藏、未最小化的 Gemini 主窗口")
}
// Read-only snapshot used to study the desktop tree while designing status projections.
if command == "status" {
    let view = View(app, window, allowDialog: true)
    emit("status", ["summary": view.status?.summary ?? "", "expanded": view.status?.expanded ?? false,
                    "steps": view.status?.steps ?? []])
    exit(0)
}
if command == "dump-tree" {
    let limit = Int(ProcessInfo.processInfo.environment["MOBILELINK_GEMINI_DUMP_LIMIT"] ?? "") ?? 6000
    func node(_ el: AXUIElement, _ depth: Int) -> [String: Any] {
        var item: [String: Any] = ["depth": depth, "role": el.string("AXRole")]
        let subrole = el.string("AXSubrole"); if !subrole.isEmpty { item["subrole"] = subrole }
        let id = el.id; if !id.isEmpty { item["id"] = id }
        let title = el.string("AXTitle"); if !title.isEmpty { item["title"] = String(title.prefix(400)) }
        let description = el.string("AXDescription"); if !description.isEmpty { item["description"] = String(description.prefix(400)) }
        let value = el.value; if !value.isEmpty { item["value"] = String(value.prefix(400)) }
        let help = el.string("AXHelp"); if !help.isEmpty { item["help"] = String(help.prefix(400)) }
        if (el.attr("AXSelected") as? Bool) == true { item["selected"] = true }
        if (el.attr("AXEnabled") as? Bool) == false { item["enabled"] = false }
        if (el.string("AXRole") == "AXTextArea" || el.string("AXRole") == "AXTextField") { item["writable"] = el.writable }
        if let expanded = el.attr("AXExpanded") as? Bool { item["expanded"] = expanded }
        var actions: CFArray?
        if AXUIElementCopyActionNames(el, &actions) == .success, let list = actions as? [String], !list.isEmpty {
            item["actions"] = list
        }
        return item
    }
    var nodes = [[String: Any]]()
    var stack = [(window, 0)]
    var truncated = false
    while let (el, depth) = stack.popLast() {
        if nodes.count >= limit { truncated = true; break }
        nodes.append(node(el, depth))
        let children = el.attr("AXChildren") as? [AXUIElement] ?? []
        for child in children.reversed() { stack.append((child, depth + 1)) }
    }
    emit("tree", ["nodes": nodes, "truncated": truncated])
    exit(0)
}

struct DialogInfo {
    let title: String
    let detail: String
    let buttons: [(label: String, element: AXUIElement)]
    static let allowLabels = ["允许", "允许一次", "允许本次", "仅允许这一次", "同意", "确认", "继续", "批准", "好", "好的", "执行", "运行",
                              "allow", "allow once", "allow this time", "approve", "confirm", "continue", "ok", "yes", "run", "accept"]
    static let denyLabels = ["拒绝", "不允许", "不同意", "不运行", "不执行", "取消", "跳过", "停止", "驳回",
                             "deny", "don't allow", "dont allow", "do not allow", "cancel", "decline", "reject", "no", "stop"]
    static let waitingMarkers = ["正在等待输入", "等待输入", "等待确认", "等待批准", "等待审批",
                                 "waiting for input", "waiting for confirmation", "waiting for approval", "waiting for user"]
    static let sensitiveDisclaimerMarkers = ["请审核你认为可能敏感的操作和信息",
                                             "review actions and information you consider sensitive",
                                             "review potentially sensitive"]
    static let approvalHeadings: Set<String> = [
        "运行命令", "执行命令", "运行终端命令", "编辑文件", "写入文件", "修改文件", "删除文件",
        "工具审批", "需要确认", "需要审批", "请求权限",
        "run command", "execute command", "run shell command", "edit file", "write file",
        "delete file", "approval required", "confirmation required", "permission required",
    ]
    static func matchesAny(_ label: String, in candidates: [String]) -> Bool {
        let lower = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return false }
        if candidates.contains(lower) { return true }
        return candidates.contains { candidate in
            let isCJK = candidate.unicodeScalars.allSatisfy { $0.value >= 0x2E80 }
            return candidate.count >= (isCJK ? 2 : 5) && lower.contains(candidate)
        }
    }
    static func isDenyLabel(_ label: String) -> Bool {
        matchesAny(label, in: denyLabels)
    }
    static func isAllowLabel(_ label: String) -> Bool {
        !isDenyLabel(label) && matchesAny(label, in: allowLabels)
    }
    var fingerprint: String {
        title + "\n" + detail + "\n" + buttons.map { $0.label }.joined(separator: "|")
    }
    static func buttonIndex(_ labels: [String], decision: String) -> Int? {
        guard decision == "allow" || decision == "deny" else { return nil }
        let names = labels.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        let once = ["允许一次", "允许本次", "仅允许这一次", "allow once", "allow this time"]
        let preferred = decision == "allow" ? once : ["拒绝", "不允许", "deny", "decline", "reject"]
        for group in [preferred, decision == "allow" ? allowLabels : denyLabels] {
            let matches = names.indices.filter { group.contains(names[$0]) }
            if !matches.isEmpty { return matches.count == 1 ? matches[0] : nil }
        }
        return nil
    }
    func button(for decision: String) -> AXUIElement? {
        guard let index = Self.buttonIndex(buttons.map { $0.label }, decision: decision) else { return nil }
        return buttons[index].element
    }
}
func extractDialog(_ container: AXUIElement) -> DialogInfo {
    var stack = [container]
    var texts = [String]()
    var title = container.label
    var buttons = [(label: String, element: AXUIElement)]()
    var count = 0
    while let el = stack.popLast(), count < 500 {
        count += 1
        switch el.string("AXRole") {
        case "AXHeading":
            let text = cleanDialogText(el.label)
            if !text.isEmpty { if title.isEmpty { title = text } else { texts.append(text) } }
        case "AXStaticText", "AXTextArea":
            let text = cleanDialogText(el.value.isEmpty ? el.label : el.value)
            if !text.isEmpty { texts.append(text) }
        case "AXButton":
            let lbl = cleanDialogText(el.label)
            if !lbl.isEmpty { buttons.append((lbl, el)) }
        default: break
        }
        stack.append(contentsOf: (el.attr("AXChildren") as? [AXUIElement] ?? []).reversed())
    }
    if title.isEmpty, let first = texts.first {
        title = first
        texts.removeFirst()
    }
    return DialogInfo(title: title.isEmpty ? "Gemini Desktop 确认请求" : title, detail: texts.joined(separator: "\n"), buttons: buttons)
}
final class ApprovalInbox: @unchecked Sendable {
    private let lock = NSLock()
    private var responses = [String: String]()
    func startReading() {
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                guard let data = line.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      (json["type"] as? String) == "approval_response",
                      let requestId = json["requestId"] as? String,
                      let decision = json["decision"] as? String else { continue }
                self.lock.lock()
                self.responses[requestId] = decision
                self.lock.unlock()
            }
        }
    }
    func take(_ requestId: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return responses.removeValue(forKey: requestId)
    }
}
enum ScanScope {
    case chrome   // sidebar + composer + toolbar + dialogs (skips chat transcript scrollback)
    case poll     // chrome + tail of chat transcript for fast reply polling
    case history  // chrome + recent window of chat transcript for history sync
    case full     // complete window walk
}

struct StatusInfo {
    let summary: String
    let expanded: Bool
    let steps: [String]
    var fingerprint: String {
        summary + "\n" + (expanded ? "open" : "shut") + "\n" + steps.joined(separator: "\u{1}")
    }
}
struct CachedButton {
    let element: AXUIElement
    let id: String
    let label: String
    let help: String
    let value: String
}
struct CachedChat {
    let element: AXUIElement
    let id: String
    let label: String
    let isSelected: Bool
}
struct TranscriptSegment {
    let heading: String
    var texts = [String]()
    var buttons = [(label: String, element: AXUIElement)]()
    var thinking: (summary: String, expanded: Bool, depth: Int)?
    var steps = [String]()
    var hasCopy = false

    mutating func appendText(_ raw: String) {
        guard !hasCopy else { return }
        let val = cleanAXText(raw)
        if !val.isEmpty, !isChromeBanner(val) { texts.append(val) }
    }
    mutating func appendCode(_ raw: String) {
        guard !hasCopy else { return }
        let codeText = cleanAXText(raw)
        if !codeText.isEmpty { texts.append(codeText) }
    }
    mutating func setThinking(summary raw: String, expanded: Bool, depth: Int) {
        guard !hasCopy else { return }
        let summary = cleanAXText(raw)
        guard !summary.isEmpty else { return }
        thinking = (summary, expanded, depth)
        steps.removeAll()
    }
    mutating func appendSteps(_ raw: String, depth: Int) {
        guard !hasCopy, let current = thinking, current.expanded, depth > current.depth + 1,
              steps.count < 20 else { return }
        let text = cleanAXText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 200, !isChromeBanner(text), !steps.contains(text) else { return }
        steps.append(text)
    }
    mutating func markCopy() {
        hasCopy = true
    }
}
func cleanAXText(_ raw: String) -> String {
    let stripped = raw
        .replacingOccurrences(of: "\u{FFFC}", with: "")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
    return stripped.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : stripped
}
// UI chrome injected into the transcript: footer disclaimers and usage-limit / fallback banners.
// Keep the rules narrow and length-bounded so ordinary answer lines survive.
func isChromeBanner(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 80 else { return false }
    let lower = trimmed.lowercased()
    if lower.contains("gemini") {
        let hints = ["未必正确", "未必正確", "可能会出错", "可能會出錯", "可能出错",
                     "不正确", "不正確", "can make mistakes", "double-check", "double check"]
        if hints.contains(where: { lower.contains($0) }) { return true }
    }
    let banners = ["目前处于用量高峰期", "目前處於用量高峰期", "不占用你的用量限额", "不佔用你的用量限額"]
    if banners.contains(where: { trimmed.contains($0) }) { return true }
    if (lower.contains("high demand") || lower.contains("peak")) && lower.contains("usage limit") { return true }
    return false
}
func cleanDialogText(_ raw: String) -> String {
    let text = cleanAXText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
    return isChromeBanner(text) ? "" : text
}
struct View {
    var cachedButtons = [CachedButton]()
    var inputs = [AXUIElement]()
    var answerTexts = [String]()
    var scrollBars = [AXUIElement]()
    var dialog: DialogInfo?
    var status: StatusInfo?
    var prompts = [String]()
    var history = [[String: Any]]()
    var response: String {
        let steps = Set(status?.steps ?? [])
        return answerTexts.compactMap { text -> String? in
            guard !text.isEmpty,
                  !steps.contains(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
            return text
        }.joined(separator: "\n\n")
    }
    var cachedChats = [CachedChat]()
    init(_ app: NSRunningApplication, _ window: AXUIElement, allowDialog: Bool = false, scope: ScanScope = .full, selectionRetries: Int = 2) {
        guard !app.isHidden, windows() == [window] else { fail("Gemini 窗口已变化") }
        let windowRect = frame(window)
        if !displayName.isEmpty {
            guard let bounds = isolatedScreen(), let rect = windowRect, bounds.contains(rect) else {
                fail("Gemini 不在指定的隔离显示器内")
            }
        }
        var stack: [(element: AXUIElement, depth: Int, inTranscript: Bool)] = [(window, 0, false)]
        var count = 0
        var segments = [TranscriptSegment]()
        let tailLimit = scope == .poll ? 40 : scope == .history ? 80 : Int.max
        let countLimit = scope == .poll ? 12000 : 8000
        let buttonKeys = ["AXIdentifier", "AXTitle", "AXDescription", "AXHelp", "AXValue", "AXSelected"]
        let labelKeys = ["AXTitle", "AXDescription"]
        func nestedHeading(in root: AXUIElement) -> AXUIElement? {
            var queue = [root], visited = 0
            while let node = queue.popLast(), visited < 80 {
                visited += 1
                let role = node.string("AXRole")
                if role == "AXHeading" { return node }
                if role == "AXStaticText" || role == "AXTextArea" { continue }
                let kids = node.attr("AXChildren") as? [AXUIElement] ?? []
                if kids.count > 12 { continue }
                queue.append(contentsOf: kids.reversed())
            }
            return nil
        }
        while let (el, depth, inTranscript) = stack.popLast() {
            if cancelled && command != "send" {
                emit("interrupted")
                exit(0)
            }
            count += 1
            if count > countLimit { fail("Gemini 窗口内容过长") }
            let role = el.string("AXRole")
            var childInTranscript = inTranscript
            switch role {
            case "AXScrollArea":
                if !inTranscript, let wr = windowRect, let rect = frame(el),
                   rect.width >= wr.width * 0.45, rect.height >= 220 {
                    if scope == .chrome { continue }
                    childInTranscript = true
                }
            case "AXButton":
                let a = el.attrs(buttonKeys)
                let elId = a["AXIdentifier"] as? String ?? ""
                let elTitle = a["AXTitle"] as? String ?? ""
                let elDesc = a["AXDescription"] as? String ?? ""
                let elLabel = elTitle.isEmpty ? elDesc : elTitle
                let elHelp = a["AXHelp"] as? String ?? ""
                let elValue = a["AXValue"] as? String ?? ""
                // Native code widgets expose fenced Markdown in AXDescription.
                if elId.contains("code-widget-"), !segments.isEmpty {
                    segments[segments.count - 1].appendCode(elLabel)
                }
                if elId == "copy-button", !segments.isEmpty {
                    segments[segments.count - 1].markCopy()
                }
                if elId.hasPrefix("sidebar.conversation.") {
                    let isSelected = (a["AXSelected"] as? Bool) == true || (a["AXValue"] as? Bool) == true
                    cachedChats.append(CachedChat(element: el, id: elId, label: elLabel, isSelected: isSelected))
                } else {
                    cachedButtons.append(CachedButton(element: el, id: elId, label: elLabel, help: elHelp, value: elValue))
                }
                if scope != .chrome, !segments.isEmpty {
                    // Each reply opens with a collapsible row whose value toggles 已收起/已展开
                    // and whose description carries the live activity summary or the final headline.
                    if ["已收起", "已展开", "Collapsed", "Expanded"].contains(elValue) {
                        segments[segments.count - 1].setThinking(
                            summary: elLabel,
                            expanded: elValue == "已展开" || elValue == "Expanded",
                            depth: depth)
                    } else if inTranscript, !elLabel.isEmpty,
                              elId != "copy-button", elId != "stop_button", elId != "send_button",
                              elId != "chat.scrollToBottomButton", elId != "tab_stop_model_selector",
                              !elId.hasPrefix("sidebar.conversation."), !elId.contains("code-widget-") {
                        segments[segments.count - 1].buttons.append((elLabel.trimmingCharacters(in: .whitespacesAndNewlines), el))
                    }
                }
            case "AXHeading":
                if scope != .chrome {
                    let a = el.attrs(labelKeys)
                    let t = a["AXTitle"] as? String ?? ""
                    let d = a["AXDescription"] as? String ?? ""
                    segments.append(TranscriptSegment(heading: cleanAXText(t.isEmpty ? d : t)))
                }
            case "AXStaticText":
                // Ignore post-action-bar banners (quota/fallback notices, disclaimers) once copy-button is seen.
                if scope != .chrome, !segments.isEmpty, !segments[segments.count - 1].hasCopy {
                    segments[segments.count - 1].appendText(el.value)
                    segments[segments.count - 1].appendSteps(el.value, depth: depth)
                }
            case "AXTextArea":
                if el.writable { inputs.append(el) } else if scope != .chrome, !segments.isEmpty, !segments[segments.count - 1].hasCopy {
                    segments[segments.count - 1].appendText(el.value)
                }
            case "AXScrollBar":
                if scope != .chrome, el.string("AXOrientation") == "AXVerticalOrientation", el.writable {
                    scrollBars.append(el)
                }
            case "AXSheet", "AXDialog":
                if allowDialog {
                    if dialog == nil { dialog = extractDialog(el) }
                    continue
                }
                fail("请先关闭 Gemini 弹窗")
            default: break
            }
            let rawChildren = el.attr("AXChildren") as? [AXUIElement] ?? []
            if childInTranscript && rawChildren.count > tailLimit {
                let splitIndex = rawChildren.count - tailLimit
                var kept = [AXUIElement]()
                for child in rawChildren[..<splitIndex] {
                    let childRole = child.string("AXRole")
                    if childRole == "AXScrollBar" || (childRole == "AXButton" && child.id == "chat.scrollToBottomButton") {
                        kept.append(child)
                    }
                }
                for child in rawChildren[..<splitIndex].reversed() {
                    if let heading = nestedHeading(in: child) {
                        kept.append(heading)
                        break
                    }
                }
                kept.append(contentsOf: rawChildren[splitIndex...])
                for child in kept.reversed() { stack.append((child, depth + 1, true)) }
            } else {
                for child in rawChildren.reversed() { stack.append((child, depth + 1, childInTranscript)) }
            }
        }
        // The empty chat screen nests the composer inside the main scroll area
        // even with a fully populated sidebar.
        if scope == .chrome && inputs.isEmpty && modelSelector == nil {
            self = View(app, window, allowDialog: allowDialog, scope: .full, selectionRetries: selectionRetries)
            return
        }
        // During sidebar virtualization AX can return half the rows and no selection.
        // Re-read that snapshot only. Never substitute a previously selected ID.
        if selectionRetries > 0, selected == nil, !cancelled,
           command == "send" || command == "history" || command == "list" || command == "approve" {
            usleep(140000)
            self = View(app, window, allowDialog: allowDialog, scope: scope, selectionRetries: selectionRetries - 1)
            return
        }
        // Classify transcript segments: separate inline approval cards from real user/assistant turns.
        func filterApprovalButtons(_ candidates: [(label: String, element: AXUIElement)]) -> [(label: String, element: AXUIElement)] {
            let feedbackLabels: Set<String> = [
                "答得好", "答得不好", "复制回答", "复制表格", "更多操作",
                "good response", "bad response", "copy response", "more options",
            ]
            return candidates.filter {
                let lbl = $0.label.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !feedbackLabels.contains(lbl.lowercased()) else { return false }
                return DialogInfo.isAllowLabel(lbl) || DialogInfo.isDenyLabel(lbl)
            }
        }
        func hasAllowAndDeny(_ btns: [(label: String, element: AXUIElement)]) -> Bool {
            btns.contains(where: { DialogInfo.isAllowLabel($0.label) }) &&
            btns.contains(where: { DialogInfo.isDenyLabel($0.label) })
        }
        func fallbackWindowApprovalButtons() -> [(label: String, element: AXUIElement)] {
            let chromeLabels: Set<String> = [
                "停止回答", "停止", "停止生成", "Stop", "Stop generating", "Stop response",
                "发送", "发送消息", "提交", "Submit", "Send", "Send message",
                "附加", "Attach", "移除", "Remove", "Remove attachment",
                "共享屏幕", "Share screen", "发起新对话", "新建对话", "New chat",
            ]
            let chromeIds: Set<String> = [
                "copy-button", "stop_button", "send_button",
                "tab_stop_model_selector", "chat.scrollToBottomButton",
            ]
            return cachedButtons.compactMap { btn -> (label: String, element: AXUIElement)? in
                let lbl = btn.label.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !lbl.isEmpty,
                      !chromeIds.contains(btn.id),
                      !btn.id.contains("code-widget-"),
                      !chromeLabels.contains(lbl),
                      !["已收起", "已展开", "Collapsed", "Expanded"].contains(btn.value),
                      DialogInfo.isAllowLabel(lbl) || DialogInfo.isDenyLabel(lbl) else { return nil }
                return (lbl, btn.element)
            }
        }
        var normalSegments = [TranscriptSegment]()
        var inlineDialog: DialogInfo?
        for (segIdx, seg) in segments.enumerated() {
            let isLatestSegment = segIdx == segments.count - 1
            let trimmedHeading = seg.heading.trimmingCharacters(in: .whitespacesAndNewlines)
            let lowerHeading = trimmedHeading.lowercased()
            let isKnownApprovalHeading = DialogInfo.approvalHeadings.contains(lowerHeading)
            let hasWaitingText = seg.texts.contains { text in
                let l = text.lowercased()
                return DialogInfo.waitingMarkers.contains(where: { l.contains($0) })
            }
            let hasSensitiveDisclaimer = seg.texts.contains { text in
                let l = text.lowercased()
                return DialogInfo.sensitiveDisclaimerMarkers.contains(where: { l.contains($0) })
            }
            let segApprovalBtns = filterApprovalButtons(seg.buttons)
            let hasSegApprovalPair = hasAllowAndDeny(segApprovalBtns)
            let isPendingApproval = isLatestSegment && !seg.hasCopy && (
                hasWaitingText ||
                (isKnownApprovalHeading && hasSegApprovalPair) ||
                (hasSensitiveDisclaimer && hasSegApprovalPair)
            )
            let isStandaloneApprovalCard = (isKnownApprovalHeading && (hasWaitingText || hasSensitiveDisclaimer || hasSegApprovalPair)) ||
                (hasWaitingText && hasSensitiveDisclaimer && trimmedHeading.count <= 40)

            if isPendingApproval {
                let cardButtons = !segApprovalBtns.isEmpty ? segApprovalBtns : fallbackWindowApprovalButtons()
                if !cardButtons.isEmpty {
                    let title = isStandaloneApprovalCard && !trimmedHeading.isEmpty ? trimmedHeading : "Gemini Desktop 确认请求"
                    let detailTexts = isStandaloneApprovalCard ? seg.texts : Array(seg.texts.suffix(8))
                    inlineDialog = DialogInfo(
                        title: title,
                        detail: detailTexts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n"),
                        buttons: cardButtons
                    )
                }
            }
            if isStandaloneApprovalCard || (isKnownApprovalHeading && hasSensitiveDisclaimer && !seg.hasCopy) {
                continue
            }
            normalSegments.append(seg)
        }
        if dialog == nil, let detected = inlineDialog {
            if allowDialog {
                dialog = detected
            } else {
                fail("Gemini 正在等待确认，请先处理当前审批请求")
            }
        }
        func segmentAnswerText(_ seg: TranscriptSegment) -> String {
            let stepSet = Set(seg.steps)
            return seg.texts.compactMap { text -> String? in
                guard !text.isEmpty,
                      !stepSet.contains(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
                return text
            }.joined(separator: "\n\n")
        }
        for (idx, seg) in normalSegments.enumerated() {
            prompts.append(seg.heading)
            let isLast = idx == normalSegments.count - 1
            if command == "history" {
                let answerText = segmentAnswerText(seg)
                if seg.hasCopy {
                    if !answerText.isEmpty {
                        var entry: [String: Any] = ["text": seg.heading, "answer": answerText, "status": "completed"]
                        if let current = seg.thinking, !current.summary.isEmpty { entry["summary"] = current.summary }
                        if !seg.steps.isEmpty { entry["steps"] = seg.steps }
                        history.append(entry)
                    }
                } else if isLast {
                    let inProgress = !stops.isEmpty || dialog != nil
                    if !answerText.isEmpty || seg.thinking != nil || inProgress {
                        var entry: [String: Any] = [
                            "text": seg.heading,
                            "answer": answerText,
                            "status": inProgress ? "inProgress" : "completed",
                        ]
                        if let current = seg.thinking, !current.summary.isEmpty { entry["summary"] = current.summary }
                        if !seg.steps.isEmpty { entry["steps"] = seg.steps }
                        history.append(entry)
                    }
                }
            }
            if isLast {
                answerTexts = seg.texts
                if let current = seg.thinking {
                    status = StatusInfo(summary: current.summary, expanded: current.expanded, steps: seg.steps)
                }
            }
        }
    }
    func matching(_ labels: [String]) -> [AXUIElement] { cachedButtons.filter { labels.contains($0.label) }.map { $0.element } }
    func unique(_ labels: [String]) -> AXUIElement {
        let found = matching(labels)
        guard found.count == 1 else { fail("无法唯一定位 Gemini 控件 " + labels[0]) }
        return found[0]
    }
    var selected: String? {
        let active = cachedChats.filter { $0.isSelected }
        return active.count == 1 ? active[0].id : nil
    }
    var workspacePillIndex: Int? {
        guard let attachIdx = cachedButtons.firstIndex(where: {
            ["附加", "Attach"].contains($0.label) || $0.help.contains("⌘U")
        }) else { return nil }
        let endIdx = cachedButtons.firstIndex(where: { $0.id == "tab_stop_model_selector" })
            ?? cachedButtons.firstIndex(where: { ["共享屏幕", "Share screen"].contains($0.label) })
            ?? cachedButtons.count
        guard attachIdx + 2 < endIdx else { return nil }
        let ignored = ["共享屏幕", "Share screen", "附加", "Attach", "移除", "Remove"]
        for i in (attachIdx + 1)..<(endIdx - 1) {
            let removeBtn = cachedButtons[i]
            let isRemove = ["移除", "Remove"].contains(removeBtn.label) ||
                ["移除此选择", "Remove this selection"].contains(removeBtn.help)
            if isRemove {
                let candidate = cachedButtons[i + 1]
                let name = candidate.label.trimmingCharacters(in: .whitespacesAndNewlines)
                if !name.isEmpty, candidate.id != "tab_stop_model_selector", !ignored.contains(name) {
                    return i
                }
            }
        }
        return nil
    }
    var workspace: String {
        guard let idx = workspacePillIndex else { return "" }
        return cachedButtons[idx + 1].label.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    var copies: [AXUIElement] { cachedButtons.filter { $0.id == "copy-button" }.map { $0.element } }
    var modelSelectorCached: CachedButton? { cachedButtons.first { $0.id == "tab_stop_model_selector" } }
    var modelSelector: AXUIElement? { modelSelectorCached?.element }
    var model: String { modelSelectorCached?.label.components(separatedBy: CharacterSet(charactersIn: "，,")).first ?? "" }
    var stops: [AXUIElement] { cachedButtons.filter { $0.id == "stop_button" || ["停止回答", "停止", "停止生成", "Stop", "Stop generating", "Stop response"].contains($0.label) }.map { $0.element } }
    func composer(_ expected: String = "") -> AXUIElement {
        guard stops.isEmpty, inputs.count == 1, (inputs[0].attr("AXValue") as? String) == expected else {
            fail("Gemini 正忙、已有草稿或输入框不可用")
        }
        return inputs[0]
    }
}

if !displayName.isEmpty && ["send", "history", "scan", "approve"].contains(command) {
    guard let bounds = isolatedScreen(), let rect = frame(window),
          rect.width <= bounds.width, rect.height <= bounds.height else { fail("请连接指定的隔离显示器并调整窗口大小") }
    if !bounds.contains(rect) {
        var origin = CGPoint(x: bounds.midX - rect.width / 2, y: bounds.midY - rect.height / 2)
        guard let position = AXValueCreate(.cgPoint, &origin),
              AXUIElementSetAttributeValue(window, "AXPosition" as CFString, position) == .success else { fail("无法移动 Gemini 窗口") }
        usleep(300000)
    }
}
var view = View(app, window, allowDialog: ["history", "list", "inspect", "approve"].contains(command), scope: .chrome)
func parseChatLabel(_ raw: String) -> (title: String, running: Bool) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    for suffix in ["”，进行中", "”, in progress", "”, running", "\", in progress", "\", running"] {
        if trimmed.hasSuffix(suffix) {
            var inner = String(trimmed.dropLast(suffix.count))
            if inner.hasPrefix("“") || inner.hasPrefix("\"") {
                inner = String(inner.dropFirst())
            }
            return (inner.trimmingCharacters(in: .whitespacesAndNewlines), true)
        }
    }
    return (trimmed, false)
}
if command == "list" || command == "inspect" {
    let listInput = command == "list" ? (readInitialJSON() ?? [:]) : [:]
    let skipUsage = (listInput["skipUsage"] as? Bool) == true
    let model = view.model
    let selectedId = view.selected ?? ""
    let windowBusy = !view.stops.isEmpty
    emit(command, ["model": model, "models": model.isEmpty ? [] : [model], "usage": skipUsage ? [:] : usage(),
                   "chats": view.cachedChats.map {
                       let parsed = parseChatLabel($0.label)
                       let isRunning = parsed.running || ($0.id == selectedId && windowBusy)
                       return ["id": $0.id, "title": parsed.title, "running": isRunning]
                   },
                   "selected": selectedId, "workspace": view.workspace,
                   "busy": windowBusy])
    exit(0)
}
if command == "scan" {
    let input = readInitialJSON() ?? [:]
    guard view.stops.isEmpty else { fail("Gemini 正在生成，暂不扫描") }
    let initialSelected = view.selected
    let requestedIds = input["desktopIds"] as? [String]
    let limit = (input["limit"] as? Int) ?? 10
    let targetIds = Array((requestedIds ?? view.cachedChats.map { $0.id }).prefix(max(1, limit)))
    let scanDeadline = ProcessInfo.processInfo.systemUptime + 25
    func restoreInitial() {
        guard let initialSelected else { return }
        for _ in 0..<5 {
            view = View(app, window, allowDialog: true, scope: .chrome)
            if view.selected == initialSelected { return }
            if let restore = view.cachedChats.first(where: { $0.id == initialSelected }) {
                AXUIElementPerformAction(restore.element, "AXPress" as CFString)
            }
            usleep(300000)
        }
    }
    var scanned = 0
    for id in targetIds {
        if cancelled || ProcessInfo.processInfo.systemUptime >= scanDeadline { break }
        guard let match = view.cachedChats.first(where: { $0.id == id }) else { continue }
        let title = match.label
        if view.selected != id {
            AXUIElementPerformAction(match.element, "AXPress" as CFString)
            usleep(300000)
            view = View(app, window, scope: .chrome)
            for _ in 0..<4 where view.selected != id && !cancelled {
                usleep(200000)
                view = View(app, window, scope: .chrome)
            }
        }
        guard !cancelled, view.selected == id else { continue }
        let parsed = parseChatLabel(title)
        emit("chat", ["id": id, "title": parsed.title, "workspace": view.workspace, "running": parsed.running || !view.stops.isEmpty])
        scanned += 1
    }
    restoreInitial()
    emit("scan", ["scanned": scanned])
    exit(0)
}
func readInitialInput() -> [String: String]? {
    guard let obj = readInitialJSON() else { return nil }
    var out = [String: String]()
    for (k, v) in obj {
        if let s = v as? String { out[k] = s }
    }
    return out
}
// Ownership and the dialog must still match immediately before the click.
// Never retry a click when the desktop has not confirmed the transition.
func applyDecision(_ decision: String, desktopId: String, fingerprint: String) -> String? {
    guard !cancelled, !screenLocked() else { return "Mac 已锁屏或请求已取消" }
    let fresh = View(app, window, allowDialog: true, scope: .poll)
    guard fresh.selected == desktopId, let dialog = fresh.dialog, dialog.fingerprint == fingerprint else {
        return "Gemini 会话或审批已变化，请刷新后重试"
    }
    guard let button = dialog.button(for: decision) else { return "无法唯一匹配审批按钮，请在 Mac 上处理" }
    guard !cancelled, !screenLocked(),
          AXUIElementPerformAction(button, "AXPress" as CFString) == .success else {
        return "点击桌面端确认按钮失败，请在 Mac 上核对"
    }
    for _ in 0..<10 {
        usleep(150000)
        if cancelled || screenLocked() { break }
        let after = View(app, window, allowDialog: true, scope: .poll)
        guard after.selected == desktopId else { break }
        if after.dialog?.fingerprint != fingerprint { return nil }
    }
    return "未确认审批结果，请在 Mac 上核对"
}
if command == "approve" {
    guard let input = readInitialInput(),
          let desktopId = input["desktopId"], !desktopId.isEmpty,
          let decision = input["decision"], ["allow", "deny"].contains(decision) else {
        fail("Invalid Gemini approval request")
    }
    if view.selected != desktopId {
        let matches = view.cachedChats.filter { $0.id == desktopId }.map { $0.element }
        guard matches.count == 1 else { fail("未找到绑定的 Gemini 对话，请展开侧栏并检查会话") }
        AXUIElementPerformAction(matches[0], "AXPress" as CFString)
        usleep(650000)
        view = View(app, window, allowDialog: true, scope: .chrome)
        for _ in 0..<5 where view.selected != desktopId && !cancelled {
            usleep(250000)
            view = View(app, window, allowDialog: true, scope: .chrome)
        }
    }
    view = View(app, window, allowDialog: true, scope: .poll)
    guard !cancelled, view.selected == desktopId else { fail("Gemini 会话已切换") }
    guard let dialog = view.dialog else { fail("桌面端确认请求已关闭") }
    guard let expected = input["fingerprint"], !expected.isEmpty, dialog.fingerprint == expected else {
        fail("桌面端确认请求已变化，请刷新后重试")
    }
    if let error = applyDecision(decision, desktopId: desktopId, fingerprint: expected) { fail(error) }
    emit("approve", ["desktopId": desktopId, "decision": decision, "title": dialog.title])
    exit(0)
}
guard ["send", "history"].contains(command), let input = readInitialInput(),
      let text = input["text"],
      (command == "send" && !text.isEmpty) || (command == "history" && !(input["desktopId"] ?? "").isEmpty) else { fail("Invalid Gemini request") }
let runtimeMode = (input["mode"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
let autoApprove = runtimeMode == "full-access"
let approvalInbox = ApprovalInbox()
if command == "send" { approvalInbox.startReading() }
var target = input["desktopId"]
let initialIDs = Set(view.cachedChats.map { $0.id })
if command == "send" {
    _ = view.composer()
}
if let id = target {
    let matches = view.cachedChats.filter { $0.id == id }.map { $0.element }
    guard matches.count == 1 else { fail("未找到绑定的 Gemini 对话，请展开侧栏并检查会话") }
    if view.selected != id {
        if command == "history", input["onlyIfSelected"] == "1" {
            emit("history", ["turns": [], "desktopId": id, "partial": true, "skipped": true,
                             "workspace": view.workspace, "busy": !view.stops.isEmpty])
            exit(0)
        }
        if command == "history", !view.stops.isEmpty {
            fail("Gemini 正在生成其他对话，暂不切换读取历史")
        }
        // Gemini can invalidate the old sidebar element during a successful press.
        // Observe selection instead of retrying the click.
        AXUIElementPerformAction(matches[0], "AXPress" as CFString)
        usleep(650000)
        view = View(app, window, allowDialog: command == "history", scope: .chrome)
        for _ in 0..<5 where view.selected != target && !cancelled {
            usleep(250000)
            view = View(app, window, allowDialog: command == "history", scope: .chrome)
        }
    }
} else {
    view.unique(["发起新对话", "新建对话", "New chat"]).press()
    usleep(650000)
    view = View(app, window, scope: .chrome)
    for _ in 0..<5 where view.selected != target && !cancelled {
        usleep(250000)
        view = View(app, window, scope: .chrome)
    }
}
if command == "history" {
    view = View(app, window, allowDialog: true, scope: .history)
    guard !cancelled, let activeID = target, view.selected == activeID else { fail("Gemini 会话已切换") }
    var payload: [String: Any] = [
        "turns": view.history,
        "desktopId": activeID,
        "partial": true,
        "workspace": view.workspace,
        "busy": !view.stops.isEmpty || view.dialog != nil,
    ]
    if let dialog = view.dialog {
        payload["approval"] = [
            "fingerprint": dialog.fingerprint,
            "title": dialog.title,
            "detail": dialog.detail,
            "buttons": dialog.buttons.map { $0.label },
        ]
    }
    emit("history", payload)
    exit(0)
}
view = View(app, window, scope: .poll)
let baseline = view.copies.count
let previous = view.prompts.count
let baselineLastCopy = view.copies.last
let baselineLastPrompt = view.prompts.last
guard !cancelled, view.selected == target, target != nil || (baseline == 0 && !view.cachedButtons.contains { $0.id == "chat.turnNavigationScrubber" }) else { fail("未能确认 Gemini 会话") }
// Optional exact model selection: allowed on an isolated display or when explicitly opted in on main display.
let requestedModel = (input["model"] ?? ProcessInfo.processInfo.environment["MOBILELINK_GEMINI_MODEL"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
if !requestedModel.isEmpty, requestedModel != "gemini-desktop", requestedModel != view.model {
    let allowMainDisplay = ProcessInfo.processInfo.environment["MOBILELINK_GEMINI_ALLOW_MAIN_DISPLAY_MODEL"] == "1"
    guard let selector = view.modelSelector else { fail("未找到 Gemini 模型选择器") }
    let screenBounds = displayName.isEmpty ? nil : isolatedScreen()
    guard screenBounds != nil || allowMainDisplay else {
        fail("切换模型需要指定隔离显示器（或启用 MOBILELINK_GEMINI_ALLOW_MAIN_DISPLAY_MODEL=1）")
    }
    _ = view.composer()
    selector.press()
    usleep(400000)
    var stack = [window, selector], items = [AXUIElement]()
    var seen = Set<AXUIElement>()
    while let el = stack.popLast(), seen.count < 8000 {
        guard seen.insert(el).inserted else { continue }
        if el.string("AXRole") == "AXMenuItem", el.label == requestedModel {
            if let bounds = screenBounds {
                if let rect = frame(el), bounds.contains(rect) { items.append(el) }
            } else {
                items.append(el)
            }
        }
        stack.append(contentsOf: el.attr("AXChildren") as? [AXUIElement] ?? [])
    }
    guard !cancelled, items.count == 1 else {
        AXUIElementPerformAction(selector, "AXCancel" as CFString)
        fail("未找到唯一匹配的 Gemini 模型")
    }
    items[0].press()
    usleep(400000)
    view = View(app, window, scope: .chrome)
    guard view.model == requestedModel, view.selected == target else { fail("Gemini 模型或会话验证失败") }
}
let workspaceRemove = view.workspacePillIndex.map { view.cachedButtons[$0].element }
let attachmentRemoves = view.matching(["移除", "Remove", "Remove attachment"]).filter { $0 != workspaceRemove }
guard attachmentRemoves.isEmpty else { fail("请先移除 Gemini 输入框中的附件") }
let composer = view.composer()
requireUnlocked()
guard AXUIElementSetAttributeValue(composer, "AXValue" as CFString, text as CFString) == .success else { fail("Gemini 后台输入失败") }
usleep(250000)
view = View(app, window, scope: .chrome)
guard !cancelled, view.selected == target, view.composer(text) == composer else { fail("输入回读或会话验证失败") }
let send = view.cachedButtons.filter {
    $0.id == "send_button" || ["发送", "发送消息", "提交", "Submit", "Send", "Send message"].contains($0.label)
}.map { $0.element }
guard send.count == 1 else {
    if composer.value == text { AXUIElementSetAttributeValue(composer, "AXValue" as CFString, "" as CFString) }
    fail("未能确认 Gemini 发送按钮")
}
guard !screenLocked() else { fail("输入后 Mac 已锁屏，未点击发送。请先检查 Gemini 草稿") }
send[0].press()
emit("submitted")
var last = ""
var stable = 0
var lastStatus = ""
var pendingApproval: (id: String, fingerprint: String)?
var autoApproved = ""
var selectionMismatch = 0
let deadline = ProcessInfo.processInfo.systemUptime + 600
while ProcessInfo.processInfo.systemUptime < deadline {
    usleep(400000)
    if screenLocked() {
        if let old = pendingApproval {
            emit("approval_closed", ["requestId": old.id, "message": "Mac 已锁屏，请解锁后重新确认"])
            pendingApproval = nil
        }
        if cancelled { fail("Mac 已锁屏，无法确认中断结果") }
        continue
    }
    view = View(app, window, allowDialog: true, scope: .poll)
    if let dialog = view.dialog, let id = target {
        if cancelled { emit("interrupted"); exit(0) }
        guard view.selected == id else { fail("审批目标会话已变化，请在 Mac 上核对") }
        if autoApprove, autoApproved != dialog.fingerprint, dialog.button(for: "allow") != nil {
            autoApproved = dialog.fingerprint
            // Re-read the desktop on the next tick. Never automatically repeat an uncertain click.
            _ = applyDecision("allow", desktopId: id, fingerprint: dialog.fingerprint)
            continue
        }
        if pendingApproval?.fingerprint != dialog.fingerprint {
            if let old = pendingApproval { emit("approval_closed", ["requestId": old.id]) }
            let reqId = UUID().uuidString
            pendingApproval = (reqId, dialog.fingerprint)
            emit("approval", [
                "requestId": reqId,
                "title": dialog.title,
                "detail": dialog.detail,
                "buttons": dialog.buttons.map { $0.label },
            ])
        }
        if let request = pendingApproval, let decision = approvalInbox.take(request.id) {
            if let error = applyDecision(decision, desktopId: id, fingerprint: request.fingerprint) {
                emit("approval_error", ["requestId": request.id, "message": error])
            } else {
                emit("approval_resolved", ["requestId": request.id])
                pendingApproval = nil
            }
        }
        continue
    } else {
        autoApproved = ""
        if let old = pendingApproval {
            emit("approval_closed", ["requestId": old.id])
            pendingApproval = nil
        }
    }
    if let status = view.status, status.fingerprint != lastStatus {
        emit("status", ["summary": status.summary, "expanded": status.expanded, "steps": status.steps])
        lastStatus = status.fingerprint
    }
    func promptMatches(_ candidate: String?, _ expected: String) -> Bool {
        guard let candidate else { return false }
        if candidate == expected { return true }
        let norm: (String) -> String = { $0.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ") }
        let a = norm(candidate)
        let b = norm(expected)
        guard !a.isEmpty, !b.isEmpty else { return false }
        if a == b { return true }
        let prefixLen = min(a.count, b.count, 80)
        return prefixLen >= 12 && a.prefix(prefixLen) == b.prefix(prefixLen)
    }
    if target == nil, let selected = view.selected {
        guard !initialIDs.contains(selected), promptMatches(view.prompts.last, text) else { fail("当前会话已切换") }
        target = selected
        emit("binding", ["desktopId": selected])
    }
    guard let id = target else {
        if cancelled || deadline - ProcessInfo.processInfo.systemUptime < 570 { fail("未能绑定新会话，请在 Mac 确认发送状态") }
        continue
    }
    // A new chat can present a dialog before the first verified sidebar binding.
    if view.dialog != nil { continue }
    if let currentSelection = view.selected, currentSelection != id {
        selectionMismatch += 1
        guard selectionMismatch < 3 else { fail("Gemini 会话已切换，已暂停") }
        continue
    }
    selectionMismatch = 0
    let turnAppeared = promptMatches(view.prompts.last, text) && (
        view.prompts.count > previous ||
        view.copies.count > baseline ||
        view.prompts.last != baselineLastPrompt ||
        view.copies.last != baselineLastCopy ||
        !view.stops.isEmpty
    )
    guard turnAppeared else {
        if cancelled { fail("无法验证中断目标") }
        continue
    }
    if let bar = view.cachedButtons.first(where: { $0.id == "chat.scrollToBottomButton" })?.element {
        AXUIElementPerformAction(bar, "AXPress" as CFString)
    } else if let scrollBar = view.scrollBars.last {
        AXUIElementSetAttributeValue(scrollBar, "AXValue" as CFString, 1.0 as NSNumber)
    }
    if cancelled {
        guard view.selected == id, !screenLocked() else { fail("无法验证中断目标") }
        if view.stops.count == 1 {
            AXUIElementPerformAction(view.stops[0], "AXPress" as CFString)
            usleep(500000)
            let stopped = View(app, window, scope: .chrome)
            if stopped.selected == id, stopped.stops.isEmpty, stopped.inputs.count == 1,
               stopped.inputs[0].value == text {
                AXUIElementSetAttributeValue(stopped.inputs[0], "AXValue" as CFString, "" as CFString)
            }
        }
        emit("interrupted")
        exit(0)
    }
    let answer = view.response
    guard !answer.isEmpty else { continue }
    if answer != last {
        emit("snapshot", ["text": answer])
        last = answer
        stable = 0
    }
    let hasNewCopy = view.copies.count > baseline || (view.copies.last != nil && view.copies.last != baselineLastCopy)
    if view.stops.isEmpty, hasNewCopy {
        stable += 1
        if stable >= 2 && (view.selected == id || view.selected == nil) {
            emit("result", ["markdown": answer])
            exit(0)
        }
    } else { stable = 0 }
}
fail("Gemini 回复超时，请在 Mac 确认发送状态")
