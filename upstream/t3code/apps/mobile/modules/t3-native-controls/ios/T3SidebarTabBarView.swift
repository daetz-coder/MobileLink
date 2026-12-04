import ExpoModulesCore
import UIKit

private final class WorkspaceTabBar: UITabBar {
  var onContentLayout: ((CGRect, [CGRect]) -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    // iOS 26.6 doesn't copy item identifiers onto its tab buttons; the bar holds no other controls.
    let identified = tabButtons(in: self) { $0.accessibilityIdentifier?.hasPrefix("workspace-tab-") == true }
    let candidates = identified.isEmpty ? tabButtons(in: self) { _ in true } : identified
    // Pressing a tab adds a magnified copy of the row for the glass lens, without identifiers.
    // Sizing compose from it leaves compose enlarged until the bar lays out again.
    // The copy is many points larger; the tolerance only absorbs conversion rounding.
    let buttons = candidates.filter {
      let size = convert($0.bounds, from: $0).size
      return abs(size.width - $0.bounds.width) < 1 && abs(size.height - $0.bounds.height) < 1
    }
    let row = buttons.reduce(CGRect.null) { $0.union(convert($1.bounds, from: $1)) }
    if !row.isNull { onContentLayout?(row, buttons.map { convert($0.bounds, from: $0) }.sorted { $0.midX < $1.midX }) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    invalidateIntrinsicContentSize()
  }

  private func tabButtons(in view: UIView, matching match: (UIView) -> Bool) -> [UIView] {
    view.subviews.filter { !$0.isHidden }.flatMap { subview in
      if subview is UIControl, match(subview) { return [subview] }
      return tabButtons(in: subview, matching: match)
    }
  }
}

final class T3SidebarTabBarView: ExpoView, UITabBarDelegate {
  let onSelectionChange = EventDispatcher()
  let onCompose = EventDispatcher()
  let onMarkAllRead = EventDispatcher()
  let badge = UIButton(type: .custom)
  private let tether = CAShapeLayer()
  private var badgeOrigin: CGPoint = .zero
  private var detached = false
  var unreadChats = 0 {
    didSet {
      badge.isHidden = unreadChats <= 0 || !tabs.contains("threads")
      badge.setTitle(unreadChats > 99 ? "99+" : String(unreadChats), for: .normal)
      badge.accessibilityValue = String(unreadChats)
      if badge.isHidden { resetBadge() }
      tabBar.setNeedsLayout()
    }
  }
  private let tabBar = WorkspaceTabBar()
  private let composeButton = UIButton(type: .system)
  private lazy var tabBarTrailing = tabBar.trailingAnchor.constraint(equalTo: trailingAnchor)
  private var itemsByTab: [String: UITabBarItem] = [:]
  var tabs = ["threads", "pullRequests", "issues", "usage", "settings"] {
    didSet { if tabs != oldValue { updateItems() } }
  }
  var selectedTab = "threads" { didSet { updateSelection() } }
  var selectedColor: UIColor = .systemBlue { didSet { tabBar.tintColor = selectedColor } }
  var compact = false {
    didSet {
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -76) : 0
      tabBar.setNeedsLayout()
    }
  }
  var showsCompose = false {
    didSet {
      composeButton.isHidden = !showsCompose
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -76) : 0
      setNeedsLayout()
      // JS moves this view's edge by the same amount, so the bar keeps its frame and won't lay
      // itself out; compose is placed only from that layout.
      tabBar.setNeedsLayout()
    }
  }
  var appearance = "light" {
    didSet { overrideUserInterfaceStyle = appearance == "dark" ? .dark : .light }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    tabBar.itemPositioning = .fill
    // iPad's regular bar uses a compressed inline row even with fill positioning.
    // This floating sidebar control needs the same full-size items as a phone bar.
    if #available(iOS 17.0, *) {
      tabBar.traitOverrides.horizontalSizeClass = .compact
    }
    tabBar.delegate = self
    tabBar.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tabBar)
    NSLayoutConstraint.activate([
      tabBar.leadingAnchor.constraint(equalTo: leadingAnchor),
      tabBarTrailing,
      tabBar.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    // UIKit's floating row changes with window geometry. Follow its laid-out items
    // instead of estimating their position from a second set of safe-area updates.
    tabBar.onContentLayout = { [weak self] frame, buttons in
      self?.layoutCompose(alongside: frame)
      self?.layoutBadge(in: buttons, row: frame)
    }
    composeButton.accessibilityLabel = "New chat"
    composeButton.addAction(UIAction { [weak self] _ in self?.onCompose() }, for: .touchUpInside)
    composeButton.isHidden = true
    addSubview(composeButton)
    badge.isHidden = true
    badge.accessibilityIdentifier = "chats-unread-badge"
    badge.backgroundColor = UIColor(red: 0.80, green: 0.21, blue: 0.29, alpha: 1)
    badge.titleLabel?.font = .monospacedDigitSystemFont(ofSize: 11, weight: .bold)
    badge.layer.cornerRadius = 8
    badge.addAction(UIAction { [weak self] _ in self?.onMarkAllRead() }, for: .touchUpInside)
    badge.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(dragBadge(_:))))
    tether.strokeColor = badge.backgroundColor?.cgColor
    tether.lineCap = .round
    layer.addSublayer(tether)
    addSubview(badge)
    configureCompose()
    prepareItems()
    updateItems()
  }

  private func configureCompose() {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .gray()
    }
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = .label
    configuration.image = tabIcon(UIImage(systemName: "square.and.pencil"))
    composeButton.configuration = configuration
  }

  private func prepareItems() {
    let iconBundle = Bundle(for: Self.self).url(forResource: "T3NativeControlIcons", withExtension: "bundle").flatMap(Bundle.init(url:))
    let pullRequestIcon = UIImage(named: "pull-request", in: iconBundle, compatibleWith: nil)?.withRenderingMode(.alwaysTemplate)
    let labels = [
      "dsh": "DSH", "recent": "最近", "threads": "Chats", "pullRequests": "PRs", "issues": "Issues", "workflows": "Workflows",
      "usage": "Usage", "settings": "Settings",
    ]
    let issueIcon = UIImage(named: "issue", in: iconBundle, compatibleWith: nil)?.withRenderingMode(.alwaysTemplate)
    let symbols = [
      "dsh": "terminal", "recent": "clock", "threads": "text.bubble", "workflows": "point.3.connected.trianglepath.dotted",
      "usage": "chart.bar.xaxis", "settings": "gearshape",
    ]
    for (tab, label) in labels {
      let icon = tab == "pullRequests" ? pullRequestIcon : tab == "issues" ? issueIcon : UIImage(systemName: symbols[tab] ?? "circle")
      let item = UITabBarItem(title: nil, image: tabIcon(icon), tag: 0)
      item.accessibilityLabel = label
      item.accessibilityIdentifier = "workspace-tab-\(tab)"
      if tab == "threads" { item.selectedImage = tabIcon(UIImage(systemName: "text.bubble.fill")) }
      itemsByTab[tab] = item
    }
  }

  private func updateItems() {
    tabBar.items = tabs.enumerated().compactMap { index, tab in
      guard let item = itemsByTab[tab] else { return nil }
      item.tag = index
      return item
    }
    updateSelection()
  }

  private func layoutBadge(in buttons: [CGRect], row: CGRect) {
    guard let index = tabs.firstIndex(of: "threads") else {
      badge.isHidden = true
      return
    }
    let rtl = tabBar.effectiveUserInterfaceLayoutDirection == .rightToLeft
    let slot = rtl ? tabs.count - 1 - index : index
    let width = row.width / CGFloat(tabs.count)
    let slotFrame = CGRect(x: row.minX + CGFloat(slot) * width, y: row.minY, width: width, height: row.height)
    let frame = convert(buttons.count == tabs.count ? buttons[slot] : slotFrame, from: tabBar)
    badgeOrigin = CGPoint(x: frame.midX + 12, y: frame.midY - 12)
    badge.bounds.size = CGSize(width: max(16, badge.intrinsicContentSize.width + 6), height: 16)
    badge.center = badgeOrigin
    badge.isHidden = unreadChats == 0
  }

  private func resetBadge() {
    tether.path = nil
    detached = false
    badge.transform = .identity
  }

  @objc private func dragBadge(_ pan: UIPanGestureRecognizer) {
    let delta = pan.translation(in: self)
    let distance = hypot(delta.x, delta.y)
    switch pan.state {
    case .began, .changed:
      badge.transform = CGAffineTransform(translationX: delta.x, y: delta.y)
      if distance >= 56 && !detached { UISelectionFeedbackGenerator().selectionChanged() }
      detached = distance >= 56
      let path = UIBezierPath()
      path.move(to: badgeOrigin)
      path.addLine(to: CGPoint(x: badgeOrigin.x + delta.x, y: badgeOrigin.y + delta.y))
      tether.lineWidth = max(2, 8 - distance / 9)
      tether.path = detached ? nil : path.cgPath
    case .ended where distance >= 56:
      resetBadge()
      if unreadChats > 0 { onMarkAllRead() }
    case .cancelled, .ended, .failed:
      tether.path = nil
      detached = false
      UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.22,
                     delay: 0, usingSpringWithDamping: 0.7, initialSpringVelocity: 0) {
        self.badge.transform = .identity
      }
    default: break
    }
  }

  private func layoutCompose(alongside frame: CGRect) {
    guard showsCompose, frame.height > 0 else { return }
    let row = convert(frame, from: tabBar)
    let size = row.height + 8
    composeButton.frame = CGRect(x: row.maxX + 16, y: row.midY - size / 2, width: size, height: size)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if !badge.isHidden && badge.frame.insetBy(dx: -4, dy: -4).contains(point) { return badge }
    if showsCompose, let target = composeButton.hitTest(convert(point, to: composeButton), with: event) {
      return target
    }
    return tabBar.hitTest(convert(point, to: tabBar), with: event)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateSelection()
  }

  // Give symbols and bitmap assets the same image box; UIKit otherwise scales symbols independently.
  private func tabIcon(_ image: UIImage?) -> UIImage? {
    guard let image else { return nil }
    let canvas = CGSize(width: 28, height: 28)
    let scale = min(24 / image.size.width, 24 / image.size.height)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    return UIGraphicsImageRenderer(size: canvas).image { _ in
      image.draw(in: CGRect(x: (canvas.width - size.width) / 2, y: (canvas.height - size.height) / 2, width: size.width, height: size.height))
    }.withRenderingMode(.alwaysTemplate)
  }

  private func updateSelection() {
    guard let item = itemsByTab[selectedTab], tabBar.items?.contains(item) == true else { return }
    guard tabBar.selectedItem !== item else { return }
    tabBar.selectedItem = item
  }

  func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
    guard tabs.indices.contains(item.tag) else { return }
    onSelectionChange(["tab": tabs[item.tag]])
  }
}
