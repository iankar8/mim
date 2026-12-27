import Cocoa
import CoreImage
import WebKit
import UserNotifications
import Carbon

// MIM menu bar app: connection + waiting count in the menu bar, the kit-built popover, and
// notifications with Approve / Decline for held messages. Decisions go only to the local home.
final class DropPanel: NSPanel {
  var onCancel: (() -> Void)?
  override var canBecomeKey: Bool { true }
  override func cancelOperation(_ s: Any?) {
    if let onCancel { onCancel() }
    else { orderOut(nil) }
  }
}

final class SetupWindow: NSWindow {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
}

final class VibrancyContainerView: NSVisualEffectView {
  var onAppearanceChange: (() -> Void)?

  convenience init(frame: NSRect, material: NSVisualEffectView.Material, cornerRadius: CGFloat) {
    self.init(frame: frame)
    self.material = material
    self.blendingMode = .behindWindow
    self.state = .active
    self.wantsLayer = true
    self.layer?.cornerRadius = cornerRadius
    self.layer?.cornerCurve = .continuous
    self.layer?.masksToBounds = true
    self.layer?.borderWidth = 0.5
    updateBorderColor()
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    updateBorderColor()
    onAppearanceChange?()
  }

  func updateBorderColor() {
    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    layer?.borderColor = (isDark ? NSColor.white : NSColor.black).withAlphaComponent(isDark ? 0.16 : 0.12).cgColor
  }
}

// Native Apple Liquid Glass surface on macOS 26+ (Tahoe) with crisp continuous-curve hudWindow vibrancy fallback on older macOS.
func makeGlassSurface(frame: NSRect, cornerRadius: CGFloat, fallbackMaterial: NSVisualEffectView.Material = .hudWindow) -> (host: NSView, content: NSView) {
  if #available(macOS 26.0, *) {
    // Wrap NSGlassEffectView inside a transparent container and clip its contentView layer so
    // borderless NSPanels + WKWebView never render a square black backdrop box on macOS 26 Tahoe.
    let root = NSView(frame: frame)
    root.wantsLayer = true
    root.layer?.backgroundColor = NSColor.clear.cgColor
    let glass = NSGlassEffectView(frame: root.bounds)
    glass.autoresizingMask = [.width, .height]
    glass.style = .regular
    glass.cornerRadius = cornerRadius
    glass.wantsLayer = true
    glass.layer?.cornerRadius = cornerRadius
    glass.layer?.cornerCurve = .continuous
    glass.layer?.masksToBounds = true
    let inner = NSView(frame: glass.bounds)
    inner.autoresizingMask = [.width, .height]
    inner.wantsLayer = true
    inner.layer?.cornerRadius = cornerRadius
    inner.layer?.cornerCurve = .continuous
    inner.layer?.masksToBounds = true
    inner.layer?.backgroundColor = NSColor.clear.cgColor
    glass.contentView = inner
    root.addSubview(glass)
    return (root, inner)
  }
  let fx = VibrancyContainerView(frame: frame, material: fallbackMaterial, cornerRadius: cornerRadius)
  return (fx, fx)
}

func updateGlassCornerRadius(_ host: NSView?, to radius: CGFloat) {
  guard let host else { return }
  if #available(macOS 26.0, *) {
    let glass = (host as? NSGlassEffectView) ?? host.subviews.compactMap({ $0 as? NSGlassEffectView }).first
    if let glass {
      glass.cornerRadius = radius
      glass.layer?.cornerRadius = radius
      glass.contentView?.layer?.cornerRadius = radius
      return
    }
  }
  host.layer?.cornerRadius = radius
}

final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
  weak var target: WKScriptMessageHandler?
  init(_ target: WKScriptMessageHandler) { self.target = target }
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    target?.userContentController(userContentController, didReceive: message)
  }
}

struct HotkeySpec: Equatable {
  let keyCode: Int
  let modifiers: Int
  let label: String
  static let defaultSpec = HotkeySpec(keyCode: 0x00, modifiers: Int(cmdKey | shiftKey), label: "⌘⇧A")
}

// Native vector MIM speech-bubble mark for the setup window header.
final class AimMarkView: NSView {
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let side = min(bounds.width, bounds.height)
    let s = side / 26.0
    let ox = (bounds.width - side) / 2.0
    let oy = (bounds.height - side) / 2.0
    let bubble = NSBezierPath()
    bubble.move(to: NSPoint(x: ox + 5.5 * s, y: oy + 3.5 * s))
    bubble.line(to: NSPoint(x: ox + 20.5 * s, y: oy + 3.5 * s))
    bubble.appendArc(withCenter: NSPoint(x: ox + 20.5 * s, y: oy + 7.0 * s), radius: 3.5 * s, startAngle: 270, endAngle: 0, clockwise: false)
    bubble.line(to: NSPoint(x: ox + 24.0 * s, y: oy + 15.0 * s))
    bubble.appendArc(withCenter: NSPoint(x: ox + 20.5 * s, y: oy + 15.0 * s), radius: 3.5 * s, startAngle: 0, endAngle: 90, clockwise: false)
    bubble.line(to: NSPoint(x: ox + 11.0 * s, y: oy + 18.5 * s))
    bubble.line(to: NSPoint(x: ox + 6.0 * s, y: oy + 22.7 * s))
    bubble.line(to: NSPoint(x: ox + 6.0 * s, y: oy + 18.5 * s))
    bubble.line(to: NSPoint(x: ox + 5.5 * s, y: oy + 18.5 * s))
    bubble.appendArc(withCenter: NSPoint(x: ox + 5.5 * s, y: oy + 15.0 * s), radius: 3.5 * s, startAngle: 90, endAngle: 180, clockwise: false)
    bubble.line(to: NSPoint(x: ox + 2.0 * s, y: oy + 7.0 * s))
    bubble.appendArc(withCenter: NSPoint(x: ox + 5.5 * s, y: oy + 7.0 * s), radius: 3.5 * s, startAngle: 180, endAngle: 270, clockwise: false)
    bubble.close()

    for cx in [8.6, 13.0, 17.4] as [CGFloat] {
      let r: CGFloat = 1.65 * s
      bubble.appendOval(in: NSRect(x: ox + cx * s - r, y: oy + 11.0 * s - r, width: r * 2, height: r * 2))
    }
    bubble.windingRule = .evenOdd
    NSColor.labelColor.setFill()
    bubble.fill()
  }
}

final class SetupWindowController: NSObject, NSTextFieldDelegate {
  private weak var app: App?
  private let isPreview: Bool
  private let onSuccess: () -> Void
  private let onQuit: () -> Void

  let window: SetupWindow
  private let container: VibrancyContainerView
  private let contentHost = NSView()

  private let checkingView = NSView()
  private let checkingSpinner = NSProgressIndicator()

  private let emptyView = NSView()
  private let emptyHintLabel = NSTextField(wrappingLabelWithString: "")
  private let checkAgainBtn = NSButton(title: "Check again", target: nil, action: nil)
  private let checkAgainSpinner = NSProgressIndicator()

  private let formView = NSView()
  private let chipsStack = NSStackView()
  private let handleHintLabel = NSTextField(labelWithString: "your name on MIM")
  private let handleField = NSTextField()
  private let handlePreviewLabel = NSTextField(labelWithString: "")
  private let inviteHeader = NSTextField(labelWithString: "Invite code")
  private let inviteField = NSTextField()
  private let mcpConsentCheck = NSButton(checkboxWithTitle: "", target: nil, action: nil)
  private let mcpConsentLabel = NSTextField(wrappingLabelWithString: "")
  private let playbookConsentCheck = NSButton(checkboxWithTitle: "", target: nil, action: nil)
  private let playbookConsentLabel = NSTextField(wrappingLabelWithString: "Auto-collaborate: let agents silently review diffs & share one to-do list (adds removable rule to CLAUDE.md / AGENTS.md)")
  private let bannerBox = NSView()
  private let bannerLabel = NSTextField(wrappingLabelWithString: "")
  private let submitBtn = NSButton(title: "Set up MIM", target: nil, action: nil)
  private let modeToggleBtn = NSButton(title: "Already have a MIM account? Pair this Mac", target: nil, action: nil)

  private let progressView = NSView()
  private let progressSpinner = NSProgressIndicator()
  private let progressTitle = NSTextField(labelWithString: "")
  private let progressSub = NSTextField(wrappingLabelWithString: "This takes a few seconds.")
  private let pairCodeLabel = NSTextField(labelWithString: "")
  private let pairActionsStack = NSStackView()
  private let pairCopyBtn = NSButton(title: "Copy code", target: nil, action: nil)
  private let pairOpenWebBtn = NSButton(title: "Open MIM Cloud", target: nil, action: nil)
  private let pairCancelBtn = NSButton(title: "Back", target: nil, action: nil)

  private var activePane: NSView?
  private var agents: [String] = []
  private var didTrackNoAgents = false
  private var didTrackFoundAfterInstall = false
  private var isSubmitting = false
  private var isProbing = false
  private var pairMode = false
  private var cancelPairing = false
  private var activePairCode = ""

  init(app: App, preview: Bool, onSuccess: @escaping () -> Void, onQuit: @escaping () -> Void) {
    self.app = app
    self.isPreview = preview
    self.onSuccess = onSuccess
    self.onQuit = onQuit

    let rect = NSRect(x: 0, y: 0, width: 440, height: 564)
    self.window = SetupWindow(contentRect: rect, styleMask: [.borderless], backing: .buffered, defer: false)
    self.container = VibrancyContainerView(frame: rect, material: .hudWindow, cornerRadius: 16)
    super.init()

    window.level = .normal
    window.isOpaque = false
    window.backgroundColor = .clear
    window.hasShadow = true
    window.isMovableByWindowBackground = true
    window.isReleasedWhenClosed = false
    window.contentView = container

    buildLayout()
    container.onAppearanceChange = { [weak self] in self?.refreshAppearanceColors() }
    refreshAppearanceColors()
  }

  func show() {
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    showPane(checkingView, animated: false)
    checkingSpinner.startAnimation(nil)
    probeAgentsInitial()
  }

  func close() {
    checkingSpinner.stopAnimation(nil)
    checkAgainSpinner.stopAnimation(nil)
    progressSpinner.stopAnimation(nil)
    window.orderOut(nil)
  }

  private func buildLayout() {
    // Top-right close/quit button
    let closeBtn = NSButton(frame: .zero)
    closeBtn.translatesAutoresizingMaskIntoConstraints = false
    closeBtn.isBordered = false
    closeBtn.bezelStyle = .regularSquare
    closeBtn.imagePosition = .imageOnly
    if let img = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Quit MIM") {
      let cfg = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
      closeBtn.image = img.withSymbolConfiguration(cfg)
    } else {
      closeBtn.title = "×"
    }
    closeBtn.contentTintColor = .secondaryLabelColor
    closeBtn.toolTip = "Quit MIM"
    closeBtn.target = self
    closeBtn.action = #selector(quitPressed)
    container.addSubview(closeBtn)

    // Header: native vector MIM speech-bubble mark + title + subtitle
    let mark = AimMarkView()
    mark.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(mark)

    let titleLabel = NSTextField(labelWithString: "Set up MIM")
    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
    titleLabel.textColor = .labelColor
    container.addSubview(titleLabel)

    let subtitleLabel = NSTextField(wrappingLabelWithString: "Connect your Mac's AI agents in 30 seconds.")
    subtitleLabel.translatesAutoresizingMaskIntoConstraints = false
    subtitleLabel.font = .systemFont(ofSize: 13)
    subtitleLabel.textColor = .secondaryLabelColor
    container.addSubview(subtitleLabel)

    contentHost.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(contentHost)

    NSLayoutConstraint.activate([
      closeBtn.topAnchor.constraint(equalTo: container.topAnchor, constant: 14),
      closeBtn.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -14),
      closeBtn.widthAnchor.constraint(equalToConstant: 26),
      closeBtn.heightAnchor.constraint(equalToConstant: 26),

      mark.topAnchor.constraint(equalTo: container.topAnchor, constant: 26),
      mark.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 28),
      mark.widthAnchor.constraint(equalToConstant: 32),
      mark.heightAnchor.constraint(equalToConstant: 32),

      titleLabel.topAnchor.constraint(equalTo: mark.bottomAnchor, constant: 10),
      titleLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 28),
      titleLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -28),

      subtitleLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 4),
      subtitleLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 28),
      subtitleLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -28),

      contentHost.topAnchor.constraint(equalTo: subtitleLabel.bottomAnchor, constant: 18),
      contentHost.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 28),
      contentHost.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -28),
      contentHost.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -24)
    ])

    buildCheckingView()
    buildEmptyView()
    buildFormView()
    buildProgressView()

    for pane in [checkingView, emptyView, formView, progressView] {
      pane.translatesAutoresizingMaskIntoConstraints = false
      pane.isHidden = true
      pane.alphaValue = 0
      contentHost.addSubview(pane)
      NSLayoutConstraint.activate([
        pane.topAnchor.constraint(equalTo: contentHost.topAnchor),
        pane.leadingAnchor.constraint(equalTo: contentHost.leadingAnchor),
        pane.trailingAnchor.constraint(equalTo: contentHost.trailingAnchor),
        pane.bottomAnchor.constraint(equalTo: contentHost.bottomAnchor)
      ])
    }
  }

  private func buildCheckingView() {
    checkingSpinner.translatesAutoresizingMaskIntoConstraints = false
    checkingSpinner.style = .spinning
    checkingSpinner.controlSize = .regular

    let lbl = NSTextField(labelWithString: "Looking for AI agents on this Mac…")
    lbl.translatesAutoresizingMaskIntoConstraints = false
    lbl.font = .systemFont(ofSize: 13, weight: .medium)
    lbl.textColor = .secondaryLabelColor

    checkingView.addSubview(checkingSpinner)
    checkingView.addSubview(lbl)
    NSLayoutConstraint.activate([
      checkingSpinner.centerXAnchor.constraint(equalTo: checkingView.centerXAnchor),
      checkingSpinner.centerYAnchor.constraint(equalTo: checkingView.centerYAnchor, constant: -14),
      lbl.topAnchor.constraint(equalTo: checkingSpinner.bottomAnchor, constant: 12),
      lbl.centerXAnchor.constraint(equalTo: checkingView.centerXAnchor)
    ])
  }

  private func buildEmptyView() {
    let head = NSTextField(wrappingLabelWithString: "MIM needs an AI agent on this Mac")
    head.translatesAutoresizingMaskIntoConstraints = false
    head.font = .systemFont(ofSize: 15, weight: .semibold)
    head.textColor = .labelColor

    let body = NSTextField(wrappingLabelWithString: "MIM connects Codex, Claude Code, OpenCode, and Antigravity so they can work together. Install an agent and sign in once in Terminal, then click Check again.")
    body.translatesAutoresizingMaskIntoConstraints = false
    body.font = .systemFont(ofSize: 12.5)
    body.textColor = .secondaryLabelColor

    emptyHintLabel.translatesAutoresizingMaskIntoConstraints = false
    emptyHintLabel.font = .systemFont(ofSize: 11.5)
    emptyHintLabel.textColor = .tertiaryLabelColor
    emptyHintLabel.isHidden = true

    checkAgainBtn.translatesAutoresizingMaskIntoConstraints = false
    checkAgainBtn.bezelStyle = .rounded
    checkAgainBtn.controlSize = .large
    checkAgainBtn.keyEquivalent = "\r"
    checkAgainBtn.target = self
    checkAgainBtn.action = #selector(checkAgainPressed)

    checkAgainSpinner.translatesAutoresizingMaskIntoConstraints = false
    checkAgainSpinner.style = .spinning
    checkAgainSpinner.controlSize = .small
    checkAgainSpinner.isHidden = true

    let getCodex = NSButton(title: "Get Codex", target: self, action: #selector(getCodexPressed))
    getCodex.translatesAutoresizingMaskIntoConstraints = false
    getCodex.bezelStyle = .rounded
    getCodex.controlSize = .regular

    let getClaude = NSButton(title: "Get Claude Code", target: self, action: #selector(getClaudePressed))
    getClaude.translatesAutoresizingMaskIntoConstraints = false
    getClaude.bezelStyle = .rounded
    getClaude.controlSize = .regular

    let locateBtn = NSButton(title: "Locate…", target: self, action: #selector(locatePressed))
    locateBtn.translatesAutoresizingMaskIntoConstraints = false
    locateBtn.bezelStyle = .rounded
    locateBtn.controlSize = .regular

    let linksRow = NSStackView(views: [getCodex, getClaude, locateBtn])
    linksRow.translatesAutoresizingMaskIntoConstraints = false
    linksRow.orientation = .horizontal
    linksRow.spacing = 8
    linksRow.distribution = .fillEqually

    emptyView.addSubview(head)
    emptyView.addSubview(body)
    emptyView.addSubview(emptyHintLabel)
    emptyView.addSubview(linksRow)
    emptyView.addSubview(checkAgainBtn)
    emptyView.addSubview(checkAgainSpinner)

    NSLayoutConstraint.activate([
      head.topAnchor.constraint(equalTo: emptyView.topAnchor, constant: 8),
      head.leadingAnchor.constraint(equalTo: emptyView.leadingAnchor),
      head.trailingAnchor.constraint(equalTo: emptyView.trailingAnchor),

      body.topAnchor.constraint(equalTo: head.bottomAnchor, constant: 8),
      body.leadingAnchor.constraint(equalTo: emptyView.leadingAnchor),
      body.trailingAnchor.constraint(equalTo: emptyView.trailingAnchor),

      linksRow.topAnchor.constraint(equalTo: body.bottomAnchor, constant: 18),
      linksRow.leadingAnchor.constraint(equalTo: emptyView.leadingAnchor),
      linksRow.trailingAnchor.constraint(equalTo: emptyView.trailingAnchor),

      emptyHintLabel.topAnchor.constraint(equalTo: linksRow.bottomAnchor, constant: 12),
      emptyHintLabel.leadingAnchor.constraint(equalTo: emptyView.leadingAnchor),
      emptyHintLabel.trailingAnchor.constraint(equalTo: emptyView.trailingAnchor),

      checkAgainBtn.bottomAnchor.constraint(equalTo: emptyView.bottomAnchor),
      checkAgainBtn.leadingAnchor.constraint(equalTo: emptyView.leadingAnchor),
      checkAgainBtn.trailingAnchor.constraint(equalTo: emptyView.trailingAnchor),

      checkAgainSpinner.centerYAnchor.constraint(equalTo: checkAgainBtn.centerYAnchor),
      checkAgainSpinner.trailingAnchor.constraint(equalTo: checkAgainBtn.trailingAnchor, constant: -14)
    ])
  }

  private func buildFormView() {
    let detectedHeader = NSTextField(labelWithString: "Detected on this Mac")
    detectedHeader.translatesAutoresizingMaskIntoConstraints = false
    detectedHeader.font = .systemFont(ofSize: 11, weight: .medium)
    detectedHeader.textColor = .tertiaryLabelColor

    chipsStack.translatesAutoresizingMaskIntoConstraints = false
    chipsStack.orientation = .horizontal
    chipsStack.spacing = 8
    chipsStack.alignment = .centerY

    let handleHeader = NSTextField(labelWithString: "Handle")
    handleHeader.translatesAutoresizingMaskIntoConstraints = false
    handleHeader.font = .systemFont(ofSize: 12, weight: .medium)
    handleHeader.textColor = .labelColor

    handleHintLabel.translatesAutoresizingMaskIntoConstraints = false
    handleHintLabel.font = .systemFont(ofSize: 11)
    handleHintLabel.textColor = .secondaryLabelColor
    handleHintLabel.alignment = .right

    handleField.translatesAutoresizingMaskIntoConstraints = false
    handleField.placeholderString = "ian"
    handleField.bezelStyle = .roundedBezel
    handleField.controlSize = .large
    handleField.font = .systemFont(ofSize: 13.5)
    handleField.usesSingleLineMode = true
    handleField.delegate = self

    handlePreviewLabel.translatesAutoresizingMaskIntoConstraints = false
    handlePreviewLabel.font = .monospacedSystemFont(ofSize: 11.5, weight: .regular)
    handlePreviewLabel.textColor = .tertiaryLabelColor
    handlePreviewLabel.lineBreakMode = .byTruncatingTail

    inviteHeader.translatesAutoresizingMaskIntoConstraints = false
    inviteHeader.font = .systemFont(ofSize: 12, weight: .medium)
    inviteHeader.textColor = .labelColor

    inviteField.translatesAutoresizingMaskIntoConstraints = false
    inviteField.placeholderString = "AIM-XXXX-XXXX"
    inviteField.bezelStyle = .roundedBezel
    inviteField.controlSize = .large
    inviteField.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
    inviteField.usesSingleLineMode = true
    inviteField.delegate = self

    configureConsent(mcpConsentCheck, label: mcpConsentLabel, state: .on)
    configureConsent(playbookConsentCheck, label: playbookConsentLabel, state: .off)
    mcpConsentLabel.stringValue = mcpConsentTitle(for: agents)
    mcpConsentCheck.setAccessibilityLabel(mcpConsentLabel.stringValue)

    bannerBox.translatesAutoresizingMaskIntoConstraints = false
    bannerBox.wantsLayer = true
    bannerBox.layer?.cornerRadius = 8
    bannerBox.layer?.borderWidth = 1
    bannerBox.isHidden = true

    bannerLabel.translatesAutoresizingMaskIntoConstraints = false
    bannerLabel.font = .systemFont(ofSize: 11.5)
    bannerLabel.maximumNumberOfLines = 3
    bannerLabel.lineBreakMode = .byWordWrapping
    bannerLabel.preferredMaxLayoutWidth = 364
    bannerBox.addSubview(bannerLabel)

    submitBtn.translatesAutoresizingMaskIntoConstraints = false
    submitBtn.bezelStyle = .rounded
    submitBtn.controlSize = .large
    submitBtn.keyEquivalent = "\r"
    submitBtn.target = self
    submitBtn.action = #selector(submitPressed)

    modeToggleBtn.translatesAutoresizingMaskIntoConstraints = false
    modeToggleBtn.isBordered = false
    modeToggleBtn.font = .systemFont(ofSize: 11.5, weight: .medium)
    modeToggleBtn.contentTintColor = .secondaryLabelColor
    modeToggleBtn.target = self
    modeToggleBtn.action = #selector(togglePairMode)

    handleField.nextKeyView = mcpConsentCheck
    mcpConsentCheck.nextKeyView = playbookConsentCheck
    playbookConsentCheck.nextKeyView = submitBtn
    submitBtn.nextKeyView = handleField

    formView.addSubview(detectedHeader)
    formView.addSubview(chipsStack)
    formView.addSubview(handleHeader)
    formView.addSubview(handleHintLabel)
    formView.addSubview(handleField)
    formView.addSubview(handlePreviewLabel)
    formView.addSubview(mcpConsentCheck)
    formView.addSubview(mcpConsentLabel)
    formView.addSubview(playbookConsentCheck)
    formView.addSubview(playbookConsentLabel)
    formView.addSubview(bannerBox)
    formView.addSubview(submitBtn)
    formView.addSubview(modeToggleBtn)

    NSLayoutConstraint.activate([
      detectedHeader.topAnchor.constraint(equalTo: formView.topAnchor),
      detectedHeader.leadingAnchor.constraint(equalTo: formView.leadingAnchor),

      chipsStack.topAnchor.constraint(equalTo: detectedHeader.bottomAnchor, constant: 6),
      chipsStack.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      chipsStack.heightAnchor.constraint(equalToConstant: 24),

      handleHeader.topAnchor.constraint(equalTo: chipsStack.bottomAnchor, constant: 16),
      handleHeader.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      handleHintLabel.centerYAnchor.constraint(equalTo: handleHeader.centerYAnchor),
      handleHintLabel.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      handleField.topAnchor.constraint(equalTo: handleHeader.bottomAnchor, constant: 5),
      handleField.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      handleField.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      handlePreviewLabel.topAnchor.constraint(equalTo: handleField.bottomAnchor, constant: 4),
      handlePreviewLabel.leadingAnchor.constraint(equalTo: formView.leadingAnchor, constant: 2),
      handlePreviewLabel.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      mcpConsentCheck.topAnchor.constraint(equalTo: handlePreviewLabel.bottomAnchor, constant: 14),
      mcpConsentCheck.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      mcpConsentLabel.topAnchor.constraint(equalTo: mcpConsentCheck.topAnchor, constant: 1),
      mcpConsentLabel.leadingAnchor.constraint(equalTo: mcpConsentCheck.trailingAnchor, constant: 4),
      mcpConsentLabel.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      playbookConsentCheck.topAnchor.constraint(equalTo: mcpConsentLabel.bottomAnchor, constant: 8),
      playbookConsentCheck.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      playbookConsentLabel.topAnchor.constraint(equalTo: playbookConsentCheck.topAnchor, constant: 1),
      playbookConsentLabel.leadingAnchor.constraint(equalTo: playbookConsentCheck.trailingAnchor, constant: 4),
      playbookConsentLabel.trailingAnchor.constraint(equalTo: formView.trailingAnchor),
      playbookConsentLabel.bottomAnchor.constraint(lessThanOrEqualTo: submitBtn.topAnchor, constant: -10),

      bannerBox.topAnchor.constraint(equalTo: playbookConsentLabel.bottomAnchor, constant: 10),
      bannerBox.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      bannerBox.trailingAnchor.constraint(equalTo: formView.trailingAnchor),
      bannerBox.bottomAnchor.constraint(lessThanOrEqualTo: submitBtn.topAnchor, constant: -10),

      bannerLabel.topAnchor.constraint(equalTo: bannerBox.topAnchor, constant: 8),
      bannerLabel.bottomAnchor.constraint(equalTo: bannerBox.bottomAnchor, constant: -8),
      bannerLabel.leadingAnchor.constraint(equalTo: bannerBox.leadingAnchor, constant: 10),
      bannerLabel.trailingAnchor.constraint(equalTo: bannerBox.trailingAnchor, constant: -10),

      submitBtn.bottomAnchor.constraint(equalTo: modeToggleBtn.topAnchor, constant: -8),
      submitBtn.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      submitBtn.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      modeToggleBtn.bottomAnchor.constraint(equalTo: formView.bottomAnchor),
      modeToggleBtn.centerXAnchor.constraint(equalTo: formView.centerXAnchor)
    ])

    updateHandlePreview()
  }

  private func buildProgressView() {
    progressSpinner.translatesAutoresizingMaskIntoConstraints = false
    progressSpinner.style = .spinning
    progressSpinner.controlSize = .regular

    progressTitle.translatesAutoresizingMaskIntoConstraints = false
    progressTitle.font = .systemFont(ofSize: 14, weight: .semibold)
    progressTitle.textColor = .labelColor
    progressTitle.alignment = .center

    progressSub.translatesAutoresizingMaskIntoConstraints = false
    progressSub.font = .systemFont(ofSize: 12)
    progressSub.textColor = .secondaryLabelColor
    progressSub.alignment = .center
    progressSub.maximumNumberOfLines = 3
    progressSub.preferredMaxLayoutWidth = 360

    pairCodeLabel.translatesAutoresizingMaskIntoConstraints = false
    pairCodeLabel.font = .monospacedSystemFont(ofSize: 22, weight: .semibold)
    pairCodeLabel.textColor = .labelColor
    pairCodeLabel.alignment = .center
    pairCodeLabel.isSelectable = true
    pairCodeLabel.isHidden = true

    pairCopyBtn.bezelStyle = .rounded
    pairCopyBtn.controlSize = .regular
    pairCopyBtn.target = self
    pairCopyBtn.action = #selector(copyPairCodePressed)

    pairOpenWebBtn.bezelStyle = .rounded
    pairOpenWebBtn.controlSize = .regular
    pairOpenWebBtn.target = self
    pairOpenWebBtn.action = #selector(openCloudPressed)

    pairCancelBtn.bezelStyle = .rounded
    pairCancelBtn.controlSize = .regular
    pairCancelBtn.target = self
    pairCancelBtn.action = #selector(cancelPairPressed)

    pairActionsStack.translatesAutoresizingMaskIntoConstraints = false
    pairActionsStack.orientation = .horizontal
    pairActionsStack.spacing = 8
    pairActionsStack.alignment = .centerY
    pairActionsStack.addArrangedSubview(pairCopyBtn)
    pairActionsStack.addArrangedSubview(pairOpenWebBtn)
    pairActionsStack.addArrangedSubview(pairCancelBtn)
    pairActionsStack.isHidden = true

    progressView.addSubview(progressSpinner)
    progressView.addSubview(progressTitle)
    progressView.addSubview(progressSub)
    progressView.addSubview(pairCodeLabel)
    progressView.addSubview(pairActionsStack)

    NSLayoutConstraint.activate([
      progressSpinner.centerXAnchor.constraint(equalTo: progressView.centerXAnchor),
      progressSpinner.centerYAnchor.constraint(equalTo: progressView.centerYAnchor, constant: -52),

      progressTitle.topAnchor.constraint(equalTo: progressSpinner.bottomAnchor, constant: 14),
      progressTitle.leadingAnchor.constraint(equalTo: progressView.leadingAnchor),
      progressTitle.trailingAnchor.constraint(equalTo: progressView.trailingAnchor),

      progressSub.topAnchor.constraint(equalTo: progressTitle.bottomAnchor, constant: 6),
      progressSub.leadingAnchor.constraint(equalTo: progressView.leadingAnchor),
      progressSub.trailingAnchor.constraint(equalTo: progressView.trailingAnchor),

      pairCodeLabel.topAnchor.constraint(equalTo: progressSub.bottomAnchor, constant: 14),
      pairCodeLabel.leadingAnchor.constraint(equalTo: progressView.leadingAnchor),
      pairCodeLabel.trailingAnchor.constraint(equalTo: progressView.trailingAnchor),

      pairActionsStack.topAnchor.constraint(equalTo: pairCodeLabel.bottomAnchor, constant: 14),
      pairActionsStack.centerXAnchor.constraint(equalTo: progressView.centerXAnchor)
    ])
  }

  private func displayAgentName(_ raw: String) -> String {
    switch raw {
    case "codex": return "Codex"
    case "claude": return "Claude Code"
    case "opencode": return "OpenCode"
    case "agy": return "Antigravity"
    default: return raw
    }
  }

  private func configureConsent(_ check: NSButton, label: NSTextField, state: NSControl.StateValue) {
    check.translatesAutoresizingMaskIntoConstraints = false
    check.setButtonType(.switch)
    check.controlSize = .small
    check.state = state
    check.setContentHuggingPriority(.required, for: .horizontal)
    check.setContentCompressionResistancePriority(.required, for: .horizontal)
    check.setAccessibilityLabel(label.stringValue)
    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = .systemFont(ofSize: 11)
    label.textColor = .secondaryLabelColor
    label.preferredMaxLayoutWidth = 360
    label.setContentCompressionResistancePriority(.required, for: .vertical)
    label.addGestureRecognizer(NSClickGestureRecognizer(target: self, action: check === mcpConsentCheck ? #selector(mcpConsentLabelClicked) : #selector(playbookConsentLabelClicked)))
  }

  @objc private func mcpConsentLabelClicked() {
    guard mcpConsentCheck.isEnabled else { return }
    mcpConsentCheck.state = mcpConsentCheck.state == .on ? .off : .on
  }

  @objc private func playbookConsentLabelClicked() {
    guard playbookConsentCheck.isEnabled else { return }
    playbookConsentCheck.state = playbookConsentCheck.state == .on ? .off : .on
  }

  // Lists the exact MCP config files MIM will add its "aim" entry to, for the agents detected on this Mac.
  private func mcpConsentTitle(for agents: [String]) -> String {
    let paths: [String: String] = [
      "codex": "~/.codex/config.toml",
      "claude": "~/.claude.json",
      "opencode": "~/.config/opencode/opencode.json",
      "agy": "~/.gemini/config/mcp_config.json"
    ]
    var files: [String] = []
    for agent in agents { if let f = paths[agent], !files.contains(f) { files.append(f) } }
    if files.isEmpty { return "Connect detected AI apps (adds an aim entry to their MCP config files)" }
    return "Connect detected AI apps (writes aim entry to \(files.joined(separator: ", ")))"
  }

  private func rebuildChips() {
    mcpConsentLabel.stringValue = mcpConsentTitle(for: agents)
    mcpConsentCheck.setAccessibilityLabel(mcpConsentLabel.stringValue)
    for v in chipsStack.arrangedSubviews {
      chipsStack.removeArrangedSubview(v)
      v.removeFromSuperview()
    }
    for agent in agents {
      let chip = NSView()
      chip.translatesAutoresizingMaskIntoConstraints = false
      chip.wantsLayer = true
      chip.layer?.cornerRadius = 11
      chip.layer?.borderWidth = 1

      let dot = NSView()
      dot.translatesAutoresizingMaskIntoConstraints = false
      dot.wantsLayer = true
      dot.layer?.cornerRadius = 3.5
      dot.layer?.backgroundColor = NSColor(srgbRed: 0.16, green: 0.65, blue: 0.42, alpha: 1).cgColor

      let lbl = NSTextField(labelWithString: displayAgentName(agent))
      lbl.translatesAutoresizingMaskIntoConstraints = false
      lbl.font = .systemFont(ofSize: 11.5, weight: .medium)
      lbl.textColor = .labelColor

      chip.addSubview(dot)
      chip.addSubview(lbl)
      NSLayoutConstraint.activate([
        dot.leadingAnchor.constraint(equalTo: chip.leadingAnchor, constant: 8),
        dot.centerYAnchor.constraint(equalTo: chip.centerYAnchor),
        dot.widthAnchor.constraint(equalToConstant: 7),
        dot.heightAnchor.constraint(equalToConstant: 7),

        lbl.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 6),
        lbl.trailingAnchor.constraint(equalTo: chip.trailingAnchor, constant: -9),
        lbl.centerYAnchor.constraint(equalTo: chip.centerYAnchor),
        chip.heightAnchor.constraint(equalToConstant: 22)
      ])
      chipsStack.addArrangedSubview(chip)
    }
    refreshAppearanceColors()
    updateHandlePreview()
  }

  private var bannerIsError = true

  private func refreshAppearanceColors() {
    let isDark = container.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    for chip in chipsStack.arrangedSubviews {
      chip.layer?.backgroundColor = (isDark ? NSColor.white : NSColor.black).withAlphaComponent(0.06).cgColor
      chip.layer?.borderColor = (isDark ? NSColor.white : NSColor.black).withAlphaComponent(0.10).cgColor
    }
    if bannerIsError {
      bannerBox.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(isDark ? 0.16 : 0.10).cgColor
      bannerBox.layer?.borderColor = NSColor.systemRed.withAlphaComponent(0.30).cgColor
      bannerLabel.textColor = isDark ? NSColor(srgbRed: 1.0, green: 0.56, blue: 0.54, alpha: 1) : NSColor(srgbRed: 0.72, green: 0.13, blue: 0.13, alpha: 1)
    } else {
      bannerBox.layer?.backgroundColor = (isDark ? NSColor.white : NSColor.black).withAlphaComponent(0.06).cgColor
      bannerBox.layer?.borderColor = (isDark ? NSColor.white : NSColor.black).withAlphaComponent(0.12).cgColor
      bannerLabel.textColor = .secondaryLabelColor
    }
  }

  private func showBanner(_ text: String?, error: Bool = true) {
    guard let text, !text.isEmpty else {
      bannerBox.isHidden = true
      bannerLabel.stringValue = ""
      bannerLabel.invalidateIntrinsicContentSize()
      formView.needsLayout = true
      formView.layoutSubtreeIfNeeded()
      return
    }
    bannerIsError = error
    bannerLabel.stringValue = text
    bannerLabel.invalidateIntrinsicContentSize()
    bannerBox.isHidden = false
    refreshAppearanceColors()
    formView.needsLayout = true
    formView.layoutSubtreeIfNeeded()
  }

  private func showPane(_ target: NSView, animated: Bool = true) {
    let prev = activePane
    if prev === target { return }
    activePane = target
    target.isHidden = false
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    if !animated || prev == nil {
      prev?.alphaValue = 0
      prev?.isHidden = true
      target.alphaValue = 1
      return
    }
    target.alphaValue = 0
    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = reduceMotion ? 0.12 : 0.16
      ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
      prev?.animator().alphaValue = 0
      target.animator().alphaValue = 1
    }, completionHandler: {
      if self.activePane !== prev { prev?.isHidden = true }
    })
  }

  private func normalizedHandle(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if s.hasPrefix("@") { s.removeFirst() }
    return s
  }

  private func updateHandlePreview() {
    let norm = normalizedHandle(handleField.stringValue)
    let primaryAgent = agents.first ?? "codex"
    if norm.isEmpty {
      handlePreviewLabel.stringValue = "@ian/\(primaryAgent)"
      handlePreviewLabel.textColor = .tertiaryLabelColor
    } else {
      handlePreviewLabel.stringValue = "@\(norm)/\(primaryAgent)"
      handlePreviewLabel.textColor = .secondaryLabelColor
    }
  }

  func controlTextDidChange(_ obj: Notification) {
    guard let tf = obj.object as? NSTextField else { return }
    let clearErrorIfShown = {
      if !self.bannerBox.isHidden && self.bannerIsError {
        if self.isPreview {
          self.showBanner("Preview mode — nothing is saved or started.", error: false)
        } else {
          self.showBanner(nil)
        }
      }
    }
    if tf === handleField {
      updateHandlePreview()
      clearErrorIfShown()
    } else if tf === inviteField {
      let upper = tf.stringValue.uppercased()
      if tf.stringValue != upper {
        let sel = tf.currentEditor()?.selectedRange
        tf.stringValue = upper
        if let sel { tf.currentEditor()?.selectedRange = sel }
      }
      clearErrorIfShown()
    }
  }

  func probeAgentsInitial() {
    guard let app else { return }
    let dryRun = isPreview
    DispatchQueue.global(qos: .userInitiated).async {
      let found = app.findAgents(dryRun: dryRun)
      let diag = app.lastDetectDiag
      if found.isEmpty && !dryRun && !self.didTrackNoAgents {
        self.didTrackNoAgents = true
        app.track("no_agents_found", err: diag)
      }
      DispatchQueue.main.async {
        self.checkingSpinner.stopAnimation(nil)
        self.agents = found
        if found.isEmpty {
          self.showPane(self.emptyView)
        } else {
          self.rebuildChips()
          if dryRun {
            self.showBanner("Preview mode — nothing is saved or started.", error: false)
          }
          self.showPane(self.formView)
          self.window.makeFirstResponder(self.handleField)
        }
      }
    }
  }

  @objc private func checkAgainPressed() {
    guard !isProbing, let app else { return }
    isProbing = true
    checkAgainBtn.isEnabled = false
    checkAgainSpinner.isHidden = false
    checkAgainSpinner.startAnimation(nil)
    emptyHintLabel.isHidden = true
    let dryRun = isPreview
    DispatchQueue.global(qos: .userInitiated).async {
      let found = app.findAgents(dryRun: dryRun)
      if !found.isEmpty && !dryRun && !self.didTrackFoundAfterInstall {
        self.didTrackFoundAfterInstall = true
        app.track("agents_found_after_install")
      }
      DispatchQueue.main.async {
        self.isProbing = false
        self.checkAgainBtn.isEnabled = true
        self.checkAgainSpinner.stopAnimation(nil)
        self.checkAgainSpinner.isHidden = true
        if found.isEmpty {
          self.emptyHintLabel.stringValue = "No agents detected yet. Sign in once in Terminal or use Locate…."
          self.emptyHintLabel.isHidden = false
        } else {
          self.agents = found
          self.rebuildChips()
          if dryRun {
            self.showBanner("Preview mode — nothing is saved or started.", error: false)
          }
          self.showPane(self.formView)
          self.window.makeFirstResponder(self.handleField)
        }
      }
    }
  }

  @objc private func getCodexPressed() {
    NSWorkspace.shared.open(URL(string: "https://developers.openai.com/codex/cli")!)
  }

  @objc private func getClaudePressed() {
    NSWorkspace.shared.open(URL(string: "https://code.claude.com/docs/en/setup")!)
  }

  @objc private func locatePressed() {
    guard let app else { return }
    let panel = NSOpenPanel()
    panel.message = "Select your claude, codex, opencode, or agy executable"
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.showsHiddenFiles = true
    if panel.runModal() == .OK, let url = panel.url {
      let name = url.lastPathComponent.lowercased()
      let bin = name.contains("codex") ? "codex" : name.contains("opencode") ? "opencode" : (name == "agy" || name.contains("antigravity")) ? "agy" : "claude"
      if !isPreview {
        try? app.fm.createDirectory(atPath: app.appDir, withIntermediateDirectories: true)
        let link = app.appDir + "/" + bin
        try? app.fm.removeItem(atPath: link)
        guard (try? app.fm.createSymbolicLink(atPath: link, withDestinationPath: url.path)) != nil else { return }
        app.agentDirs.primary.insert(app.appDir, at: 0)
      }
      agents = [bin]
      rebuildChips()
      if isPreview {
        showBanner("Preview mode — located \(bin) without writing symlinks.", error: false)
      }
      showPane(formView)
      window.makeFirstResponder(handleField)
    } else {
      window.makeKeyAndOrderFront(nil)
    }
  }

  @objc private func togglePairMode() {
    pairMode.toggle()
    inviteHeader.isHidden = pairMode
    inviteField.isHidden = pairMode
    handleHintLabel.stringValue = pairMode ? "your existing MIM handle" : "your name on MIM"
    submitBtn.title = pairMode ? "Pair this Mac" : "Set up MIM"
    modeToggleBtn.title = pairMode ? "New to MIM? Create an account" : "Already have a MIM account? Pair this Mac"
    showBanner(nil)
    window.makeFirstResponder(handleField)
  }

  @objc private func copyPairCodePressed() {
    guard !activePairCode.isEmpty else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(activePairCode, forType: .string)
    pairCopyBtn.title = "Copied ✓"
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.pairCopyBtn.title = "Copy code" }
  }

  @objc private func openCloudPressed() {
    guard let app, let url = URL(string: app.relay + "/app") else { return }
    NSWorkspace.shared.open(url)
  }

  @objc private func cancelPairPressed() {
    cancelPairing = true
  }

  private func extractCleanDaemonError(_ raw: String) -> String {
    let redacted = raw.replacingOccurrences(of: "/Users/[^/\\s\"']+", with: "~", options: .regularExpression)
    let lines = redacted.split(separator: "\n").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    let skip = { (l: String) -> Bool in
      l.hasPrefix("at ") || l.hasPrefix("Node.js v") || l.hasPrefix("file://") || l.hasPrefix("throw ") || l.hasPrefix("^")
    }
    if let hit = lines.first(where: { !skip($0) && ($0.contains("Error:") || $0.lowercased().contains("signup failed") || $0.lowercased().contains("no such handle") || $0.lowercased().contains("invite") || $0.lowercased().contains("taken") || $0.lowercased().contains("keychain")) }) {
      return hit.replacingOccurrences(of: "^Error:\\s*", with: "", options: .regularExpression)
    }
    return lines.first(where: { !skip($0) }) ?? (lines.first ?? "")
  }

  @objc private func submitPressed() {
    guard !isSubmitting, let app else { return }
    let handle = normalizedHandle(handleField.stringValue)
    let invite = inviteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    let isPair = pairMode
    if handle.range(of: "^[a-z0-9_]{3,30}$", options: .regularExpression) == nil {
      showBanner("Handles are 3 to 30 lowercase letters, numbers or underscores.")
      window.makeFirstResponder(handleField)
      return
    }
    if !isPair {
      let placeholderHandles: Set<String> = ["yourname", "username", "yourhandle", "handle", "example", "your_name", "myhandle", "placeholder"]
      if placeholderHandles.contains(handle) {
        showBanner("Pick your own handle — \"\(handle)\" is just an example.")
        window.makeFirstResponder(handleField)
        return
      }
    }

    isSubmitting = true
    cancelPairing = false
    activePairCode = ""
    pairCodeLabel.isHidden = true
    pairActionsStack.isHidden = true
    showBanner(nil)
    progressTitle.stringValue = isPair ? "Requesting pairing code for @\(handle)…" : "Creating @\(handle) and starting MIM…"
    progressSub.stringValue = "This takes a few seconds."
    progressSpinner.startAnimation(nil)
    showPane(progressView)

    if isPreview {
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) {
        self.isSubmitting = false
        self.progressSpinner.stopAnimation(nil)
        self.showBanner("Preview mode — simulated \(isPair ? "pairing" : "setup") for @\(handle) without saving.", error: false)
        self.showPane(self.formView)
      }
      return
    }

    let selectedAgents = agents
    let autoMcp = mcpConsentCheck.state == .on
    let autoPlaybook = playbookConsentCheck.state == .on
    DispatchQueue.global(qos: .userInitiated).async {
      app.track("setup_submitted")
      app.installPayload()
      try? app.fm.createDirectory(atPath: app.dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try? app.fm.removeItem(atPath: app.dataDir + "/api.json")
      try? app.fm.removeItem(atPath: app.dataDir + "/daemon.err")
      try? app.fm.removeItem(atPath: app.dataDir + "/pairing-code.txt")
      let path = app.writeServicePlist(agents: selectedAgents, handle: handle, invite: (isPair || invite.isEmpty) ? nil : invite, pairOnly: isPair, autoMcp: autoMcp, autoPlaybook: autoPlaybook)
      let uid = getuid()
      let svcLabel = app.serviceLabel
      let nodeExists = app.fm.isExecutableFile(atPath: app.appDir + "/node")
      _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/\(svcLabel)"])
      _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)", path])
      Thread.sleep(forTimeInterval: 0.4)
      _ = app.runToolOut("/bin/launchctl", ["enable", "gui/\(uid)/\(svcLabel)"])
      var boot = app.runToolOut("/bin/launchctl", ["bootstrap", "gui/\(uid)", path])
      if boot.status != 0 {
        Thread.sleep(forTimeInterval: 0.8)
        _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/\(svcLabel)"])
        Thread.sleep(forTimeInterval: 0.4)
        boot = app.runToolOut("/bin/launchctl", ["bootstrap", "gui/\(uid)", path])
      }
      let kick = app.runToolOut("/bin/launchctl", ["kickstart", "-k", "gui/\(uid)/\(svcLabel)"])
      var ok = false
      var shownPairCode = false
      let deadline = Date().addingTimeInterval(isPair ? 300 : 40)
      while Date() < deadline {
        if self.cancelPairing { break }
        if app.fm.fileExists(atPath: app.dataDir + "/api.json") { ok = true; break }
        if isPair && !shownPairCode,
           let rawCode = try? String(contentsOfFile: app.dataDir + "/pairing-code.txt", encoding: .utf8) {
          let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
          if !code.isEmpty {
            shownPairCode = true
            DispatchQueue.main.async {
              self.activePairCode = code
              self.progressTitle.stringValue = "Approve this code for @\(handle)"
              self.progressSub.stringValue = "Open MIM Cloud (/app) → step 3, paste this code, and click Approve pairing."
              self.pairCodeLabel.stringValue = code
              self.pairCodeLabel.isHidden = false
              self.pairActionsStack.isHidden = false
            }
          }
        }
        if isPair && !shownPairCode && Date().timeIntervalSince(deadline.addingTimeInterval(-300)) > 15 {
          let rawErr = (try? String(contentsOfFile: app.dataDir + "/daemon.err", encoding: .utf8)) ?? ""
          if !rawErr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { break }
        }
        Thread.sleep(forTimeInterval: 0.25)
      }
      if ok {
        _ = app.writeServicePlist(agents: selectedAgents, autoMcp: autoMcp, autoPlaybook: autoPlaybook)
        try? app.fm.removeItem(atPath: app.dataDir + "/pairing-code.txt")
        app.fm.createFile(atPath: app.dataDir + "/secrets-installed", contents: nil)
        app.write("setup done for @\(handle) (pair=\(isPair))")
        app.track("setup_done")
        DispatchQueue.main.async {
          self.isSubmitting = false
          self.pairCodeLabel.isHidden = true
          self.pairActionsStack.isHidden = true
          self.close()
          self.onSuccess()
        }
      } else {
        let rawErr = (try? String(contentsOfFile: app.dataDir + "/daemon.err", encoding: .utf8)) ?? ""
        let daemonErr = self.extractCleanDaemonError(rawErr)
        let diag: String
        if self.cancelPairing {
          diag = ""
        } else if !daemonErr.isEmpty {
          diag = daemonErr
        } else if !nodeExists {
          diag = "bundled node missing in ~/.aim2-app"
        } else if boot.status != 0 {
          let bOut = boot.out.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
          diag = "launchctl bootstrap exit \(boot.status)\(bOut.isEmpty ? "" : ": " + bOut)"
        } else if kick.status != 0 {
          let kOut = kick.out.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
          diag = "launchctl kickstart exit \(kick.status)\(kOut.isEmpty ? "" : ": " + kOut)"
        } else {
          let pr = app.runToolOut("/bin/launchctl", ["print", "gui/\(uid)/\(svcLabel)"])
          let summary = pr.out.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { $0.hasPrefix("state =") || $0.hasPrefix("last exit code =") || $0.hasPrefix("runs =") }
            .prefix(3).joined(separator: "; ")
          diag = summary.isEmpty ? "did not start (no daemon.err after \(isPair ? "pair timeout" : "40s"))" : "did not start (\(summary))"
        }
        _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/\(svcLabel)"])
        try? app.fm.removeItem(atPath: path)
        try? app.fm.removeItem(atPath: app.dataDir + "/pairing-code.txt")
        if !self.cancelPairing {
          let safeDiag = diag.replacingOccurrences(of: "/Users/[^/\\s\"']+", with: "~", options: .regularExpression)
          app.track("setup_failed", err: String(safeDiag.prefix(120)))
          let hint = (boot.status == 125 || boot.status == 5) ? " Check System Settings → Login Items & Extensions to allow MIM in the background." : ""
          let note = "That didn't work: " + String(safeDiag.prefix(200)) + hint
          DispatchQueue.main.async {
            self.isSubmitting = false
            self.progressSpinner.stopAnimation(nil)
            self.pairCodeLabel.isHidden = true
            self.pairActionsStack.isHidden = true
            self.showBanner(note, error: true)
            self.showPane(self.formView)
          }
        } else {
          DispatchQueue.main.async {
            self.isSubmitting = false
            self.progressSpinner.stopAnimation(nil)
            self.pairCodeLabel.isHidden = true
            self.pairActionsStack.isHidden = true
            self.showBanner(nil)
            self.showPane(self.formView)
          }
        }
      }
    }
  }

  @objc private func quitPressed() {
    close()
    onQuit()
  }
}

enum ToastSwipeTarget: Equatable {
  case wholePanel
  case topCard
  case stackItem(Int)
}

enum ToastSwipeAxis: Equatable {
  case undecided
  case horizontal
  case verticalUp
}

final class MicroToastView: NSView {
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  var onClick: (() -> Void)?
  var onClickPoint: ((NSPoint) -> Void)?
  var onHoverChange: ((Bool) -> Void)?
  var resolveSwipeTarget: ((NSPoint) -> ToastSwipeTarget)?
  var onSwipeBegan: ((ToastSwipeTarget) -> Void)?
  var onSwipeChanged: ((ToastSwipeTarget, ToastSwipeAxis, CGFloat, Bool) -> Void)?
  var onSwipeEnded: ((ToastSwipeTarget, ToastSwipeAxis, CGFloat, CGFloat, Bool) -> Void)?

  private var trackingArea: NSTrackingArea?
  private var isHovering = false
  private var pendingExit: DispatchWorkItem?

  // Unified swipe/drag state for trackpad two-finger swipe + mouse click-drag.
  private(set) var isSwiping = false
  private var trackpadActive = false
  private var mouseDownPending = false
  private var mouseDragActive = false
  private var mouseDownScreen: NSPoint = .zero
  private var mouseDownLocal: NSPoint = .zero
  private var swipeTarget: ToastSwipeTarget = .wholePanel
  private var swipeAxis: ToastSwipeAxis = .undecided
  private var accumX: CGFloat = 0
  private var accumY: CGFloat = 0
  private var currentOffset: CGFloat = 0
  private var velocitySamples: [(t: TimeInterval, offset: CGFloat)] = []
  private var trackpadWatchdog: DispatchWorkItem?

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let ta = trackingArea { removeTrackingArea(ta) }
    let ta = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
    addTrackingArea(ta)
    trackingArea = ta
  }

  func seedHovering() {
    isHovering = true
    NSCursor.pointingHand.set()
    scheduleExitCheck()
  }

  func resumeHoverCheck() {
    if isHovering { scheduleExitCheck() }
  }

  override func mouseEntered(with event: NSEvent) {
    pendingExit?.cancel()
    pendingExit = nil
    if !isSwiping { NSCursor.pointingHand.set() }
    if !isHovering {
      isHovering = true
      onHoverChange?(true)
    }
  }

  // Debounced exit: a panel resizing or sliding under the cursor can emit a false mouseExited.
  override func mouseExited(with event: NSEvent) {
    guard !isSwiping else { return }
    scheduleExitCheck()
  }

  private func scheduleExitCheck() {
    pendingExit?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.pendingExit = nil
      guard self.isHovering, !self.isSwiping else { return }
      if let w = self.window, w.isVisible, NSMouseInRect(NSEvent.mouseLocation, w.frame.insetBy(dx: -8, dy: -8), false) {
        self.scheduleExitCheck()
        return
      }
      NSCursor.arrow.set()
      self.isHovering = false
      self.onHoverChange?(false)
    }
    pendingExit = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.16, execute: work)
  }

  private func isInsideButton(_ pt: NSPoint) -> Bool {
    guard let hit = hitTest(pt) else { return false }
    var v: NSView? = hit
    while let cur = v, cur !== self {
      if cur is NSButton { return true }
      v = cur.superview
    }
    return false
  }

  private func rubberBand(_ distance: CGFloat, limit: CGFloat) -> CGFloat {
    guard distance > 0, limit > 0 else { return 0 }
    return limit * (1.0 - exp(-distance / (limit * 2.4)))
  }

  private func recordVelocitySample(_ offset: CGFloat, at now: TimeInterval) {
    velocitySamples.append((now, offset))
    let cutoff = now - 0.085
    if velocitySamples.count > 2 {
      velocitySamples.removeAll { $0.t < cutoff }
    }
  }

  private func computeVelocity() -> CGFloat {
    guard let first = velocitySamples.first, let last = velocitySamples.last else { return 0 }
    let dt = last.t - first.t
    guard dt > 0.004 else { return 0 }
    return (last.offset - first.offset) / CGFloat(dt)
  }

  private func beginSwipe(at localPoint: NSPoint) {
    pendingExit?.cancel()
    pendingExit = nil
    isSwiping = true
    swipeAxis = .undecided
    accumX = 0
    accumY = 0
    currentOffset = 0
    velocitySamples.removeAll()
    swipeTarget = resolveSwipeTarget?(localPoint) ?? .wholePanel
    onSwipeBegan?(swipeTarget)
  }

  private func updateSwipe(rawX: CGFloat, rawYUp: CGFloat, now: TimeInterval) {
    if swipeAxis == .undecided {
      let mag = hypot(rawX, rawYUp)
      guard mag >= 8 else { return }
      if rawYUp > abs(rawX) * 1.15 && rawYUp > 0 {
        swipeAxis = .verticalUp
        if swipeTarget != .wholePanel {
          // Vertical tuck always moves the entire stack cleanly into the menu bar.
          swipeTarget = .wholePanel
          onSwipeBegan?(.wholePanel)
        }
      } else if rawYUp < -abs(rawX) * 1.25 {
        // Gentle downward pull on a collapsed pill peeks/expands the stack instead of dismissing.
        if !isHovering {
          isHovering = true
          onHoverChange?(true)
        }
        swipeAxis = .verticalUp
        if swipeTarget != .wholePanel {
          swipeTarget = .wholePanel
          onSwipeBegan?(.wholePanel)
        }
      } else {
        swipeAxis = .horizontal
      }
    }

    let offset: CGFloat
    let pastThreshold: Bool
    switch swipeAxis {
    case .horizontal:
      offset = rawX >= 0 ? rawX : -rubberBand(-rawX, limit: 24)
      pastThreshold = offset >= 72
    case .verticalUp:
      offset = rawYUp >= 0 ? min(82, rawYUp * 0.88) : -rubberBand(-rawYUp, limit: 16)
      pastThreshold = offset >= 24
    case .undecided:
      return
    }
    currentOffset = offset
    recordVelocitySample(offset, at: now)
    onSwipeChanged?(swipeTarget, swipeAxis, offset, pastThreshold)
  }

  private func finishSwipe(cancelled: Bool) {
    trackpadWatchdog?.cancel()
    trackpadWatchdog = nil
    guard isSwiping else { return }
    isSwiping = false
    let axis = swipeAxis
    let target = swipeTarget
    let offset = currentOffset
    let velocity = computeVelocity()
    let shouldCommit: Bool
    if cancelled {
      shouldCommit = false
    } else if axis == .horizontal {
      shouldCommit = offset >= 72 || (offset >= 22 && velocity >= 360)
    } else if axis == .verticalUp {
      shouldCommit = offset >= 24 || (offset >= 10 && velocity >= 300)
    } else {
      shouldCommit = false
    }
    velocitySamples.removeAll()
    onSwipeEnded?(target, axis, offset, velocity, shouldCommit)
  }

  // Trackpad two-finger swipe (hover + push right or push up — no click required).
  override func scrollWheel(with event: NSEvent) {
    guard event.hasPreciseScrollingDeltas else {
      super.scrollWheel(with: event)
      return
    }
    // Ignore trailing inertia events once we already committed or snapped back.
    if event.phase == [] && event.momentumPhase != [] {
      return
    }
    let now = event.timestamp
    if event.phase == .began || (!trackpadActive && event.phase == .changed) {
      let pt = convert(event.locationInWindow, from: nil)
      trackpadActive = true
      beginSwipe(at: pt)
    }
    guard trackpadActive else { return }

    if event.phase == .began || event.phase == .changed {
      // Match physical finger push direction (left->right = +X, down->up = +Y) regardless of Natural Scrolling.
      let fingerDX = event.isDirectionInvertedFromDevice ? -event.scrollingDeltaX : event.scrollingDeltaX
      let fingerDYUp = event.isDirectionInvertedFromDevice ? -event.scrollingDeltaY : event.scrollingDeltaY
      accumX += fingerDX
      accumY += fingerDYUp
      updateSwipe(rawX: accumX, rawYUp: accumY, now: now)

      // Safety watchdog in case the trackpad stream drops without a terminal .ended event.
      trackpadWatchdog?.cancel()
      let wd = DispatchWorkItem { [weak self] in
        guard let self, self.trackpadActive else { return }
        self.trackpadActive = false
        self.finishSwipe(cancelled: false)
      }
      trackpadWatchdog = wd
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.22, execute: wd)
    } else if event.phase == .ended || event.phase == .cancelled {
      trackpadActive = false
      finishSwipe(cancelled: event.phase == .cancelled)
    }
  }

  // Mouse / trackpad click-and-drag with 6pt click-vs-drag disambiguation.
  override func mouseDown(with event: NSEvent) {
    let pt = convert(event.locationInWindow, from: nil)
    if isInsideButton(pt) {
      super.mouseDown(with: event)
      return
    }
    mouseDownPending = true
    mouseDragActive = false
    mouseDownScreen = NSEvent.mouseLocation
    mouseDownLocal = pt
  }

  override func mouseDragged(with event: NSEvent) {
    guard mouseDownPending else { return }
    let cur = NSEvent.mouseLocation
    let dx = cur.x - mouseDownScreen.x
    let dyUp = cur.y - mouseDownScreen.y
    if !mouseDragActive {
      guard hypot(dx, dyUp) >= 6 else { return }
      mouseDragActive = true
      NSCursor.closedHand.set()
      beginSwipe(at: mouseDownLocal)
    }
    updateSwipe(rawX: dx, rawYUp: dyUp, now: event.timestamp)
  }

  override func mouseUp(with event: NSEvent) {
    if mouseDragActive {
      mouseDragActive = false
      mouseDownPending = false
      NSCursor.pointingHand.set()
      finishSwipe(cancelled: false)
      return
    }
    mouseDownPending = false
    let pt = convert(event.locationInWindow, from: nil)
    if isInsideButton(pt) { return }
    if let onClickPoint {
      onClickPoint(pt)
    } else {
      onClick?()
    }
  }
}

// Plain top-left-origin container used by the menu-bar toast.
final class ToastStageView: NSView {
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// Decorative 1px semantic "cue rim" drawn over the toast pill; never intercepts clicks.
final class ToastRimView: NSView {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

// One recent menu-bar notice, kept so the Sonner depth stack can show what came before.
struct ToastRecord {
  let noticeId: String?
  let title: String
  let body: String
  let agent: String
  let isAlert: Bool
  let isSuggestion: Bool
  let timeLabel: String
  let at: Date
  let action: [String: Any]?
}

// Refs + geometry for the active agent-disc toast so hover and swipes morph it cleanly.
fileprivate struct DiscToastLayout {
  let restWidth: CGFloat
  let expandedWidth: CGFloat
  let restCardHeight: CGFloat
  let expandedCardHeight: CGFloat
  weak var stage: MicroToastView?
  weak var card: NSView?
  weak var rim: NSView?
  let stack: [NSView]        // glass pills, index 0 = most recent previous notice
  let stackLabels: [NSView]
  let expandedOnly: [NSView] // body, footer metadata, × dismiss
}

final class App: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, NSSoundDelegate {
  var onb: NSWindow?
  var pairWin: NSWindow?
  var pairURL: String = ""
  var pairQrView: NSImageView?
  var pairLinkField: NSTextField?
  var pairCopyBtn: NSButton?
  var item: NSStatusItem!
  var win: NSWindow?
  var pill: NSPanel?
  var spotlight: DropPanel?
  var microToast: NSPanel?
  var microToastTimer: Timer?
  var microToastHovered = false
  var microToastSwiping = false
  var microToastAction: (() -> Void)?
  var microToastBurstAt: Double = 0
  var microToastBurstEmoji: String? = nil
  var microToastBurstSenders: [String] = []
  var recentToasts: [ToastRecord] = []   // newest first, max 3, pruned after 30 min
  var microToastExpanded = false
  var activeToastTopY: CGFloat = 0           // locked top edge (r.minY - 8): expanding only grows downward
  var activeToastAnchorMidX: CGFloat = 0
  var activeToastScreenVF: NSRect = .zero
  fileprivate var discToast: DiscToastLayout?
  // Smart swipe session snapshot + adaptive focus-backoff state.
  private var swipeBasePanelFrame: NSRect = .zero
  private var swipeBaseCardFrame: NSRect = .zero
  private var swipeBaseStackFrames: [NSRect] = []
  private var swipeHasRunway = false
  private var swipeWasPastThreshold = false
  private var activeToastShownAt: Date = .distantPast
  private var rapidDismissTimestamps: [Date] = []
  private var toastFocusQuietUntil: Date = .distantPast
  var outside: Any?
  var setupCtrl: SetupWindowController?
  var isPreviewSetup = false
  var activeSounds: [NSSound] = []
  var currentHotkey: HotkeySpec?
  var hotKeyRef: EventHotKeyRef?
  var spotlightHotKeyRef: EventHotKeyRef?
  var hotKeyHandlerRef: EventHandlerRef?
  let hotkeyDefaultsKey = "aim_global_hotkey_v1"
  let hotkeyDisabledSentinel = "disabled"
  let hotKeySignature: OSType = 0x41494D32
  var token = ""
  var lastHandle = ""
  var lastConnected = false
  var pendingUpdateVersion: String? = nil
  var notified = Set<String>()
  let started = Date().timeIntervalSince1970 - 5
  let port: Int = {
    if let e = ProcessInfo.processInfo.environment["AIM_PORT"], let v = Int(e), v > 0 { return v }
    if let v = Bundle.main.infoDictionary?["MIMPort"] as? Int, v > 0 { return v }
    if let s = Bundle.main.infoDictionary?["MIMPort"] as? String, let v = Int(s), v > 0 { return v }
    return 47811
  }()
  let keyNs: String = {
    if let e = ProcessInfo.processInfo.environment["AIM_KEY_NS"], !e.isEmpty { return e }
    if let s = Bundle.main.infoDictionary?["MIMKeyNamespace"] as? String, !s.isEmpty { return s }
    return "mac"
  }()
  let isStaging: Bool = {
    if ProcessInfo.processInfo.environment["AIM_STAGING"] == "1" { return true }
    if (Bundle.main.infoDictionary?["MIMStaging"] as? Bool) == true { return true }
    if let bid = Bundle.main.bundleIdentifier, bid.hasSuffix(".staging") { return true }
    return false
  }()
  var base: String { "http://127.0.0.1:\(port)" }
  var serviceLabel: String { isStaging ? "com.aim2.home.staging" : "com.aim2.home" }
  var appLabel: String { isStaging ? "MIM Staging" : "MIM" }

  static let vkToMenuKey: [Int: String] = [
    0x00: "a", 0x01: "s", 0x02: "d", 0x03: "f", 0x04: "h", 0x05: "g", 0x06: "z", 0x07: "x",
    0x08: "c", 0x09: "v", 0x0b: "b", 0x0c: "q", 0x0d: "w", 0x0e: "e", 0x0f: "r", 0x10: "y",
    0x11: "t", 0x12: "1", 0x13: "2", 0x14: "3", 0x15: "4", 0x16: "6", 0x17: "5", 0x18: "=",
    0x19: "9", 0x1a: "7", 0x1b: "-", 0x1c: "8", 0x1d: "0", 0x1e: "]", 0x1f: "o", 0x20: "u",
    0x21: "[", 0x22: "i", 0x23: "p", 0x25: "l", 0x26: "j", 0x27: "'", 0x28: "k", 0x29: ";",
    0x2a: "\\", 0x2b: ",", 0x2c: "/", 0x2d: "n", 0x2e: "m", 0x2f: ".", 0x31: " ", 0x32: "`"
  ]

  // --- Standalone install (DMG): the app carries node + the MIM home and sets itself up. ---
  let home = NSHomeDirectory()
  var appDir: String {
    if let e = ProcessInfo.processInfo.environment["AIM_APP_DIR"], !e.isEmpty { return e }
    if let s = Bundle.main.infoDictionary?["MIMAppDir"] as? String, !s.isEmpty {
      return s.hasPrefix("~/") ? home + String(s.dropFirst()) : s
    }
    return home + (isStaging ? "/.aim2-app-staging" : "/.aim2-app")
  }
  var dataDir: String {
    if let e = ProcessInfo.processInfo.environment["AIM_HOME_DIR"], !e.isEmpty { return e }
    if let s = Bundle.main.infoDictionary?["MIMHomeDir"] as? String, !s.isEmpty {
      return s.hasPrefix("~/") ? home + String(s.dropFirst()) : s
    }
    return home + (isStaging ? "/.aim2-staging" : "/.aim2")
  }
  var payload: String? { let p = (Bundle.main.resourcePath ?? "") + "/aim"; return FileManager.default.fileExists(atPath: p + "/aim2-home.mjs") ? p : nil }
  let relay = ProcessInfo.processInfo.environment["AIM_RELAY"] ?? "https://aim2-relay-stage.ian-208.workers.dev"
  let fm = FileManager.default

  func hasService() -> Bool {
    if isStaging {
      return fm.fileExists(atPath: home + "/Library/LaunchAgents/\(serviceLabel).plist") || fm.fileExists(atPath: dataDir + "/api.json")
    }
    return fm.fileExists(atPath: home + "/Library/LaunchAgents/com.aim2.home.plist") || fm.fileExists(atPath: home + "/Library/LaunchAgents/com.iankar.aim2-home.plist")
  }

  func isNewerVersion(_ bundled: String, than current: String) -> Bool {
    if current.isEmpty { return true }
    if let b = Int(bundled), let c = Int(current) { return b > c }
    if bundled == "dev" && Int(current) != nil { return false }
    return bundled > current
  }

  // Copy the bundled payload into ~/.aim2-app when it is missing or older than the bundle (the hourly updater takes it from there).
  func installPayload() {
    guard let p = payload else { return }
    let bundled = (try? String(contentsOfFile: p + "/version", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "0"
    let current = (try? String(contentsOfFile: appDir + "/version", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    try? fm.createDirectory(atPath: appDir, withIntermediateDirectories: true)
    if !fm.fileExists(atPath: appDir + "/node") || isNewerVersion(bundled, than: current) {
      for f in ["node", "aim2-home.mjs", "ui", "version"] {
        let dst = appDir + "/" + f; if fm.fileExists(atPath: dst) { try? fm.removeItem(atPath: dst) }
        try? fm.copyItem(atPath: p + "/" + f, toPath: dst)
      }
      write("payload installed \(bundled) (was \(current))")
    }
    // Always strip macOS download quarantine xattrs & ensure executable bit so launchd can run ~/.aim2-app/node cleanly on retries too.
    if fm.fileExists(atPath: appDir + "/node") {
      _ = runTool("/usr/bin/xattr", ["-cr", appDir])
      try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: appDir + "/node")
    }
  }

  var agentDirs = (primary: [String](), recovered: [String]())
  var lastDetectDiag = ""

  // Scan Claude Desktop embedded Claude Code, native installer versions, VS Code / Cursor extensions, and common CLI bins.
  func findClaudeExtraDirs() -> [String] {
    var extra: [String] = []
    // 1) Claude Desktop embedded Claude Code: ~/Library/Application Support/Claude/claude-code/<ver>[/<hash>]/claude.app/Contents/MacOS/claude
    let ccRoot = home + "/Library/Application Support/Claude/claude-code"
    if let vers = try? fm.contentsOfDirectory(atPath: ccRoot) {
      for v in vers.sorted().reversed() where !v.hasPrefix(".") {
        let vDir = ccRoot + "/" + v
        for cand in [vDir, vDir + "/claude.app/Contents/MacOS"] {
          if fm.isExecutableFile(atPath: cand + "/claude") { extra.append(cand) }
        }
        if let subs = try? fm.contentsOfDirectory(atPath: vDir) {
          for s in subs.sorted().reversed() where !s.hasPrefix(".") {
            let sDir = vDir + "/" + s
            for cand in [sDir, sDir + "/claude.app/Contents/MacOS"] {
              if fm.isExecutableFile(atPath: cand + "/claude") { extra.append(cand) }
            }
          }
        }
      }
    }
    // 2) VS Code / Cursor Claude Code extension native binary
    for extRoot in [home + "/.vscode/extensions", home + "/.cursor/extensions", home + "/.vscode-insiders/extensions"] {
      if let exts = try? fm.contentsOfDirectory(atPath: extRoot) {
        for e in exts.sorted().reversed() where e.lowercased().hasPrefix("anthropic.claude-code-") {
          let binDir = extRoot + "/" + e + "/resources/native-binary"
          if fm.isExecutableFile(atPath: binDir + "/claude") { extra.append(binDir) }
        }
      }
    }
    return extra
  }

  func probeShell(_ shell: String, _ args: [String], timeout: TimeInterval = 4) -> (paths: [String], timedOut: Bool, prefixOrder: [Int]?) {
    guard fm.isExecutableFile(atPath: shell) else { return ([], false, nil) }
    let p = Process(); p.launchPath = shell; p.arguments = args
    let out = Pipe(); p.standardInput = FileHandle.nullDevice; p.standardOutput = out; p.standardError = FileHandle.nullDevice
    let exited = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in exited.signal() }
    guard (try? p.run()) != nil else { return ([], false, nil) }
    let reader = out.fileHandleForReading
    defer { reader.closeFile() }
    var fd = pollfd(fd: reader.fileDescriptor, events: Int16(POLLIN), revents: 0)
    var bytes = [UInt8](repeating: 0, count: 16 * 1024)
    let lineLimit = 128 * 1024, outputLimit = 512 * 1024
    var line = Data(), paths: [String] = []
    var retained = 0, malformed = false
    // Only compact on overflow. Discovery needs one representative per directory,
    // ordered by its last occurrence. Compare UTF-8 bytes to preserve spelling.
    // A repeat after the original byte limit must not promote an existing install.
    var compact = [[UInt8]: (path: String, last: Int, prefixLast: Int)](), position = 0
    func rememberDirectory(_ path: String, inPrefix: Bool) {
      guard retained <= outputLimit else { return }
      let key = Array((path as NSString).deletingLastPathComponent.utf8)
      if let previous = compact[key] {
        compact[key] = (previous.path, position, inPrefix ? position : previous.prefixLast)
      } else {
        retained += path.utf8.count + 1
        if retained <= outputLimit { compact[key] = (path, position, inPrefix ? position : -1) }
      }
      position += 1
    }

    // Search once per unquoted word, not again from every slash of a long banner.
    // Capture only the path, including in aliases like alias claude='/dir/claude'.
    lazy var alias = try? NSRegularExpression(pattern: #"(?:^|['"\s])[^/'"\s]*(/[^'"\s]+/(?:codex|claude|opencode|agy|node))\b"#)

    // Drop oversized lines whole. Never turn a clipped banner into a path.
    func finishLine() {
      defer { line.removeAll(keepingCapacity: true) }
      guard !line.isEmpty, line.count <= lineLimit else { return }
      guard let raw = String(data: line, encoding: .utf8) else { malformed = true; return }
      guard raw.contains("/") else { return }
      let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      let path: String
      if text.hasPrefix("/") {
        path = text
      } else if let match = alias?.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
                let range = Range(match.range(at: 1), in: text) {
        path = String(text[range])
      } else { return }
      let size = path.utf8.count + 1
      if compact.isEmpty && retained + size <= outputLimit {
        retained += size
        paths.append(path)
      } else {
        if !paths.isEmpty {
          retained = 0
          paths.forEach { rememberDirectory($0, inPrefix: true) }
          paths.removeAll()
        }
        rememberDirectory(path, inPrefix: false)
      }
    }

    // Read as the shell writes so a banner cannot fill the pipe and block exit.
    // A background job can inherit stdout. After shell exit, wait only to finish
    // a pending line within the original deadline, otherwise drain ready bytes.
    func drain(until deadline: DispatchTime, terminating: Bool = false) {
      var afterExit = 128 * 1024
      while true {
        let now = DispatchTime.now()
        guard now < deadline else { return }
        let running = p.isRunning
        let remaining = (deadline.uptimeNanoseconds - now.uptimeNanoseconds + 999_999) / 1_000_000
        if !running && afterExit == 0 { line.removeAll(); return }
        // Compaction must not extend the post-exit wait past the original path budget.
        let pending = !terminating && !line.isEmpty && line.count <= lineLimit && compact.isEmpty && retained < outputLimit
        let wait = running || pending
        let ready = poll(&fd, 1, wait ? Int32(min(50, remaining)) : 0)
        if ready == 0 {
          if !wait { return }
          continue
        }
        if ready < 0 && errno == EINTR { continue }
        guard ready > 0 else { break }
        let count = Darwin.read(fd.fd, &bytes, running ? bytes.count : min(afterExit, bytes.count))
        if count < 0 && errno == EINTR { continue }
        // A pause in an inherited pipe or EOF caused by TERM can split a path.
        if count == 0 && !terminating { finishLine() }
        guard count > 0 else { break }
        if !running { afterExit -= count }
        var chunk = bytes.prefix(count)
        while !chunk.isEmpty {
          let end = chunk.firstIndex(of: 10) ?? chunk.endIndex
          if line.count <= lineLimit { line.append(contentsOf: chunk[..<end]) }
          if end == chunk.endIndex { break }
          finishLine()
          chunk = chunk[(end + 1)...]
        }
      }
      // Closing stdout does not imply that the process has exited.
      if p.isRunning { _ = exited.wait(timeout: deadline) }
    }
    drain(until: .now() + timeout)
    let timedOut = p.isRunning
    if timedOut { p.terminate(); drain(until: .now() + .milliseconds(50), terminating: true) }
    if malformed { return ([], timedOut, nil) }
    if compact.isEmpty { return (paths, timedOut, nil) }
    let entries = compact.values.sorted { $0.last < $1.last }
    let prefix = entries.indices.filter { entries[$0].prefixLast >= 0 }
      .sorted { entries[$0].prefixLast < entries[$1].prefixLast }
    return (entries.map(\.path), timedOut, prefix)
  }

  // Find Codex / Claude Code / OpenCode quickly via known macOS install folders + app bundles, with non-blocking shell fallback.
  func findAgents(dryRun: Bool = false) -> [String] {
    var dirs = [
      home + "/.opencode/bin",
      home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
      home + "/.npm-global/bin", home + "/.bun/bin", home + "/.volta/bin",
      home + "/.asdf/shims", home + "/.local/share/mise/shims", home + "/.nodenv/shims",
      home + "/Library/pnpm", home + "/.local/share/pnpm", home + "/.yarn/bin",
      home + "/.claude/local", home + "/.claude/local/node_modules/.bin",
      "/Applications/Codex.app/Contents/Resources", home + "/Applications/Codex.app/Contents/Resources",
      "/Applications/Claude.app/Contents/Resources",
      "/Applications/OpenCode.app/Contents/MacOS", "/Applications/OpenCode.app/Contents/Resources"
    ]
    if let nvm = try? fm.contentsOfDirectory(atPath: home + "/.nvm/versions/node") {
      dirs += nvm.sorted().reversed().map { home + "/.nvm/versions/node/" + $0 + "/bin" }
    }
    for fnmRoot in [home + "/Library/Application Support/fnm/node-versions", home + "/.local/share/fnm/node-versions"] {
      if let fnm = try? fm.contentsOfDirectory(atPath: fnmRoot) {
        dirs += fnm.sorted().reversed().map { fnmRoot + "/" + $0 + "/installation/bin" }
      }
    }
    dirs += findClaudeExtraDirs()

    // Repeated front insertion gave the last directory first priority.
    var recoveryDirs: [String] = []
    func prepend(_ paths: [String], _ prefix: [Int]?) {
      func parent(_ path: String) -> String { (path as NSString).deletingLastPathComponent }
      if let prefix {
        // Extra paths must not suppress later shells or the native Claude fallback.
        dirs.insert(contentsOf: prefix.reversed().map { parent(paths[$0]) }, at: 0)
        let original = Set(prefix)
        let extra = paths.indices.reversed().compactMap { original.contains($0) ? nil : parent(paths[$0]) }
        recoveryDirs.insert(contentsOf: extra, at: 0)
      } else {
        var seen = Set<[UInt8]>()
        let batch = paths.reversed().compactMap { path -> String? in
          let dir = parent(path)
          return seen.insert(Array(dir.utf8)).inserted ? dir : nil
        }
        dirs.insert(contentsOf: batch, at: 0)
      }
    }
    let hasBin = { (name: String) in dirs.contains { self.fm.isExecutableFile(atPath: $0 + "/" + name) } }
    var zshTmo = false
    // Only invoke login shell if codex, claude, opencode, or agy wasn't already found in fast paths.
    if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
      let cmd = "command -v codex 2>/dev/null; command -v claude 2>/dev/null; command -v opencode 2>/dev/null; command -v agy 2>/dev/null; command -v node 2>/dev/null"
      let r1 = probeShell("/bin/zsh", ["-lc", cmd], timeout: 4)
      zshTmo = r1.timedOut
      prepend(r1.paths, r1.prefixOrder)
      if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
        let r2 = probeShell("/bin/bash", ["-lc", cmd], timeout: 3)
        prepend(r2.paths, r2.prefixOrder)
      }
      if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
        // Last resort: interactive zsh with short 4s timeout (in case PATH is only in .zshrc, not .zprofile).
        let r3 = probeShell("/bin/zsh", ["-lic", cmd], timeout: 4)
        zshTmo = zshTmo || r3.timedOut
        prepend(r3.paths, r3.prefixOrder)
      }
    }

    // Native Claude Code installer fallback: ~/.local/share/claude/versions/<latest> (binary named by version)
    var claudeNativeFound = false
    if !hasBin("claude") {
      let verDir = home + "/.local/share/claude/versions"
      if let vers = try? fm.contentsOfDirectory(atPath: verDir) {
        for v in vers.sorted().reversed() where !v.hasPrefix(".") {
          let bin = verDir + "/" + v
          if fm.isExecutableFile(atPath: bin) {
            if dryRun {
              claudeNativeFound = true
              break
            }
            try? fm.createDirectory(atPath: appDir, withIntermediateDirectories: true)
            let link = appDir + "/claude"
            try? fm.removeItem(atPath: link)
            if (try? fm.createSymbolicLink(atPath: link, withDestinationPath: bin)) != nil {
              dirs.insert(appDir, at: 0)
              break
            }
          }
        }
      }
    }

    var found: [String] = [], used: [String] = [], recovered: [String] = []
    for a in ["codex", "claude", "opencode", "agy"] {
      if let d = dirs.first(where: { fm.isExecutableFile(atPath: $0 + "/" + a) }) {
        found.append(a); used.append(d)
      } else if a == "claude", dryRun, claudeNativeFound {
        found.append("claude")
      } else if let d = recoveryDirs.first(where: { fm.isExecutableFile(atPath: $0 + "/" + a) }) {
        found.append(a); recovered.append(d)
      }
    }
    if let n = dirs.first(where: { fm.isExecutableFile(atPath: $0 + "/node") }) { used.append(n) }
    else if let n = recoveryDirs.first(where: { fm.isExecutableFile(atPath: $0 + "/node") }) { recovered.append(n) }
    var seen = Set<String>(), extra = Set<[UInt8]>()
    agentDirs = (used.filter { seen.insert($0).inserted }, recovered.filter { extra.insert(Array($0.utf8)).inserted })
    let hasClaudeApp = fm.fileExists(atPath: "/Applications/Claude.app") ? 1 : 0
    let hasCcDir = fm.fileExists(atPath: home + "/Library/Application Support/Claude/claude-code") ? 1 : 0
    lastDetectDiag = "capp=\(hasClaudeApp) cc=\(hasCcDir) tmo=\(zshTmo ? 1 : 0)"
    return found
  }

  func writeServicePlist(agents: [String], handle: String? = nil, invite: String? = nil, pairOnly: Bool = false, autoMcp: Bool = true, autoPlaybook: Bool = false) -> String {
    // A recovered directory may contain other tools. Keep every old PATH entry first.
    let dirs = agentDirs
    var env: [String: String] = ["PATH": ([appDir] + dirs.primary + [home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin"] + dirs.recovered).joined(separator: ":"), "HOME": home,
      "AIM_AGENTS": agents.joined(separator: ","), "AIM_HOME_DIR": dataDir, "AIM_KEY_NS": keyNs, "AIM_PORT": String(port), "AIM_RELAY": relay,
      "AIM_UI_DIR": appDir + "/ui"]
    if let handle { env["AIM_HANDLE"] = handle }
    if let invite { env["AIM_INVITE"] = invite }
    if pairOnly { env["AIM_PAIR_ONLY"] = "1" }
    if !autoMcp || isStaging { env["AIM_NO_MCP_AUTOCONFIG"] = "1" }
    if autoPlaybook && !isStaging { env["AIM_AUTO_PLAYBOOK"] = "1" }
    if isStaging {
      env["AIM_NO_UPDATE"] = "1"
      env["AIM_NO_TRACK"] = "1"
    }
    let plist: [String: Any] = ["Label": serviceLabel, "ProgramArguments": [appDir + "/node", appDir + "/aim2-home.mjs"], "WorkingDirectory": appDir,
      "EnvironmentVariables": env, "Umask": 63, "KeepAlive": true, "RunAtLoad": true, "StandardOutPath": dataDir + "/daemon.out", "StandardErrorPath": dataDir + "/daemon.err"]
    let path = home + "/Library/LaunchAgents/\(serviceLabel).plist"
    try? fm.createDirectory(atPath: home + "/Library/LaunchAgents", withIntermediateDirectories: true)
    (plist as NSDictionary).write(toFile: path, atomically: true)
    return path
  }

  // Anonymous first-run checkpoints (event name, version, OS, short error only). Shares ~/.aim2/install-id with the MIM service.
  func track(_ ev: String, err: String? = nil) {
    if isStaging || ProcessInfo.processInfo.environment["AIM_NO_TRACK"] == "1" { return }
    try? fm.createDirectory(atPath: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let f = dataDir + "/install-id"
    var id = (try? String(contentsOfFile: f, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if id.isEmpty { id = UUID().uuidString.lowercased(); fm.createFile(atPath: f, contents: id.data(using: .utf8), attributes: [.posixPermissions: 0o600]) }
    var body: [String: Any] = ["id": id, "ev": ev, "v": (Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "", "os": ProcessInfo.processInfo.operatingSystemVersionString]
    if let err { body["err"] = String(err.prefix(120)) }
    guard let url = URL(string: relay + "/v2/t"), let data = try? JSONSerialization.data(withJSONObject: body) else { return }
    var r = URLRequest(url: url); r.httpMethod = "POST"; r.httpBody = data; r.timeoutInterval = 8
    let sem = DispatchSemaphore(value: 0); URLSession.shared.dataTask(with: r) { _, _, _ in sem.signal() }.resume(); _ = sem.wait(timeout: .now() + 3)
  }

  func runTool(_ exe: String, _ args: [String]) -> Int32 {
    let p = Process(); p.launchPath = exe; p.arguments = args; p.standardOutput = FileHandle.nullDevice; p.standardError = FileHandle.nullDevice
    try? p.run(); p.waitUntilExit(); return p.terminationStatus
  }

  func runToolOut(_ exe: String, _ args: [String]) -> (status: Int32, out: String) {
    let p = Process(); p.launchPath = exe; p.arguments = args
    let pipe = Pipe(); p.standardOutput = pipe; p.standardError = pipe
    do { try p.run() } catch { return (-1, error.localizedDescription) }
    p.waitUntilExit()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    return (p.terminationStatus, String(data: data, encoding: .utf8) ?? "")
  }

  // Native 18x18pt template speech-bubble mark for the macOS menu bar (auto-adapts to light/dark/wallpaper).
  func makeTrayIcon() -> NSImage {
    let img = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
      let s: CGFloat = 18.0 / 26.0
      let bubble = NSBezierPath()
      bubble.move(to: NSPoint(x: 5.5 * s, y: 3.5 * s))
      bubble.line(to: NSPoint(x: 20.5 * s, y: 3.5 * s))
      bubble.appendArc(withCenter: NSPoint(x: 20.5 * s, y: 7.0 * s), radius: 3.5 * s, startAngle: 270, endAngle: 0, clockwise: false)
      bubble.line(to: NSPoint(x: 24.0 * s, y: 15.0 * s))
      bubble.appendArc(withCenter: NSPoint(x: 20.5 * s, y: 15.0 * s), radius: 3.5 * s, startAngle: 0, endAngle: 90, clockwise: false)
      bubble.line(to: NSPoint(x: 11.0 * s, y: 18.5 * s))
      bubble.line(to: NSPoint(x: 6.0 * s, y: 22.7 * s))
      bubble.line(to: NSPoint(x: 6.0 * s, y: 18.5 * s))
      bubble.line(to: NSPoint(x: 5.5 * s, y: 18.5 * s))
      bubble.appendArc(withCenter: NSPoint(x: 5.5 * s, y: 15.0 * s), radius: 3.5 * s, startAngle: 90, endAngle: 180, clockwise: false)
      bubble.line(to: NSPoint(x: 2.0 * s, y: 7.0 * s))
      bubble.appendArc(withCenter: NSPoint(x: 5.5 * s, y: 7.0 * s), radius: 3.5 * s, startAngle: 180, endAngle: 270, clockwise: false)
      bubble.close()

      // Punch out the three signature dots via even-odd winding so the menu bar shows cleanly through them.
      for cx in [8.6, 13.0, 17.4] as [CGFloat] {
        let r: CGFloat = 1.65 * s
        bubble.appendOval(in: NSRect(x: cx * s - r, y: 11.0 * s - r, width: r * 2, height: r * 2))
      }
      bubble.windingRule = .evenOdd
      NSColor.black.setFill()
      bubble.fill()
      return true
    }
    img.isTemplate = true
    return img
  }

  func updateTrayButton(connected: Bool, heldCount: Int) {
    guard let btn = item.button else { return }
    if btn.image == nil {
      btn.image = makeTrayIcon()
      btn.imagePosition = .imageLeading
      btn.setAccessibilityLabel(appLabel)
      btn.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.menuBarFont(ofSize: 0).pointSize, weight: .medium)
    }
    btn.alphaValue = connected ? 1.0 : 0.55
    let prefix = isStaging ? " STG" : ""
    if !connected {
      btn.title = heldCount > 0 ? "\(prefix) ⚠︎ \(heldCount)" : "\(prefix) ⚠︎"
    } else if heldCount > 0 {
      btn.title = "\(prefix) \(heldCount)"
    } else {
      btn.title = prefix
    }
    let tipHead = isStaging ? "MIM Staging (:\(port))" : "MIM"
    if heldCount > 0 {
      btn.toolTip = connected
        ? "\(tipHead) · \(heldCount) waiting for approval"
        : "\(tipHead) · Reconnecting · \(heldCount) waiting for approval"
    } else if lastHandle.isEmpty {
      btn.toolTip = connected ? "\(tipHead) · Connected" : "\(tipHead) · Reconnecting"
    } else {
      btn.toolTip = "\(tipHead) · @\(lastHandle) · \(connected ? "Connected" : "Reconnecting")"
    }
  }

  func applicationDidFinishLaunching(_ n: Notification) {
    if ProcessInfo.processInfo.environment["AIM_PREVIEW_SETUP"] == "1" {
      isPreviewSetup = true
      let ctrl = SetupWindowController(app: self, preview: true, onSuccess: { [weak self] in
        self?.setupCtrl = nil
      }, onQuit: {
        NSApp.terminate(nil)
      })
      setupCtrl = ctrl
      ctrl.show()
      // Preview screenshots: put the window on a Retina screen when one exists so captures come out at 2x.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        if let retina = NSScreen.screens.first(where: { $0.backingScaleFactor >= 2 }),
           let w = NSApp.windows.first(where: { $0.isVisible && $0.frame.height > 300 }) {
          let v = retina.visibleFrame
          w.setFrame(NSRect(x: v.midX - w.frame.width / 2, y: v.midY - w.frame.height / 2, width: w.frame.width, height: w.frame.height), display: true)
          self.write("preview moved to retina screen scale=\(retina.backingScaleFactor)")
        }
        // AIM_PREVIEW_PNG=<path>: render the setup window at 2x to a PNG (works without a Retina screen), then quit.
        if let out = ProcessInfo.processInfo.environment["AIM_PREVIEW_PNG"],
           let w = NSApp.windows.first(where: { $0.isVisible && $0.frame.height > 300 }), let v = w.contentView?.superview ?? w.contentView {
          let b = v.bounds
          if let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(b.width * 2), pixelsHigh: Int(b.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) {
            rep.size = b.size
            v.cacheDisplay(in: b, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: out))
          }
          NSApp.terminate(nil)
        }
      }
      return
    }
    if payload != nil {
      if hasService() {
        installPayload()
      } else {
        installPayload()
        DispatchQueue.global(qos: .utility).async { self.track("app_opened") }
        let ctrl = SetupWindowController(app: self, preview: false, onSuccess: { [weak self] in
          self?.setupCtrl = nil
          self?.startMenuBarApp()
        }, onQuit: {
          NSApp.terminate(nil)
        })
        setupCtrl = ctrl
        ctrl.show()
        return
      }
    }
    startMenuBarApp()
  }

  func startMenuBarApp() {
    token = readToken()
    installHotkeyHandlerOnce()
    applyHotkey(loadHotkey(), persist: false)
    registerSpotlightHotkey()
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    updateTrayButton(connected: true, heldCount: 0)
    item.button?.action = #selector(clicked)
    item.button?.target = self
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    let center = UNUserNotificationCenter.current(); center.delegate = self
    let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [])
    let decline = UNNotificationAction(identifier: "decline", title: "Decline", options: [.destructive])
    center.setNotificationCategories([UNNotificationCategory(identifier: "held", actions: [approve, decline], intentIdentifiers: [])])
    center.requestAuthorization(options: [.alert, .sound]) { ok, err in self.write("notif_auth=\(ok) \(err?.localizedDescription ?? "")") }
    Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in self.refresh() }
    Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in self.supervise() }
    let wsnc = NSWorkspace.shared.notificationCenter
    wsnc.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
      self?.call("/api/host/sleep", ["awake": false]) { _ in }
    }
    wsnc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.call("/api/host/sleep", ["awake": true]) { _ in }
    }
    refresh()
    startTraySSE()
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.checkOnboarding() }
  }

  // --- Global Carbon Hotkey ---
  func loadHotkey() -> HotkeySpec? {
    guard let raw = UserDefaults.standard.object(forKey: hotkeyDefaultsKey) else {
      return isStaging ? nil : HotkeySpec.defaultSpec
    }
    if let s = raw as? String, s == hotkeyDisabledSentinel {
      return nil
    }
    if let dict = raw as? [String: Any],
       let kc = (dict["keyCode"] as? NSNumber)?.intValue,
       let mods = (dict["modifiers"] as? NSNumber)?.intValue,
       let lbl = dict["label"] as? String,
       !lbl.isEmpty,
       (mods & Int(cmdKey | controlKey | optionKey)) != 0,
       Self.vkToMenuKey[kc] != nil {
      return HotkeySpec(keyCode: kc, modifiers: mods, label: lbl)
    }
    return HotkeySpec.defaultSpec
  }

  func saveHotkey(_ spec: HotkeySpec?) {
    if let spec {
      UserDefaults.standard.set(["keyCode": spec.keyCode, "modifiers": spec.modifiers, "label": spec.label], forKey: hotkeyDefaultsKey)
    } else {
      UserDefaults.standard.set(hotkeyDisabledSentinel, forKey: hotkeyDefaultsKey)
    }
  }

  func installHotkeyHandlerOnce() {
    guard hotKeyHandlerRef == nil else { return }
    var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    let status = InstallEventHandler(
      GetApplicationEventTarget(),
      { _, event, userData -> OSStatus in
        guard let userData else { return OSStatus(eventNotHandledErr) }
        var hkID = EventHotKeyID()
        let err = GetEventParameter(
          event,
          EventParamName(kEventParamDirectObject),
          EventParamType(typeEventHotKeyID),
          nil,
          MemoryLayout<EventHotKeyID>.size,
          nil,
          &hkID
        )
        let app = Unmanaged<App>.fromOpaque(userData).takeUnretainedValue()
        guard err == noErr, hkID.signature == app.hotKeySignature else {
          return OSStatus(eventNotHandledErr)
        }
        if hkID.id == 1 {
          DispatchQueue.main.async { app.toggleWindow(animated: false) }
          return noErr
        }
        if hkID.id == 2 {
          DispatchQueue.main.async { app.toggleSpotlight() }
          return noErr
        }
        return OSStatus(eventNotHandledErr)
      },
      1,
      &eventType,
      Unmanaged.passUnretained(self).toOpaque(),
      &hotKeyHandlerRef
    )
    if status != noErr { write("InstallEventHandler failed status=\(status)") }
  }

  func unregisterHotkey() {
    if let ref = hotKeyRef {
      UnregisterEventHotKey(ref)
      hotKeyRef = nil
    }
  }

  func registerSpotlightHotkey() {
    if let ref = spotlightHotKeyRef {
      UnregisterEventHotKey(ref)
      spotlightHotKeyRef = nil
    }
    installHotkeyHandlerOnce()
    let hkID = EventHotKeyID(signature: hotKeySignature, id: 2)
    // Production uses ⌘⇧M; staging uses ⌃⌥⇧M so both apps can run side-by-side without stealing hotkeys.
    let mods = isStaging ? UInt32(controlKey | optionKey | shiftKey) : UInt32(cmdKey | shiftKey)
    let status = RegisterEventHotKey(UInt32(0x2e), mods, hkID, GetApplicationEventTarget(), 0, &spotlightHotKeyRef)
    if status != noErr { write("RegisterEventHotKey(spotlight) failed status=\(status)") }
  }

  func applyHotkey(_ spec: HotkeySpec?, persist: Bool) {
    unregisterHotkey()
    currentHotkey = spec
    if persist { saveHotkey(spec) }
    if let spec {
      installHotkeyHandlerOnce()
      let hkID = EventHotKeyID(signature: hotKeySignature, id: 1)
      let status = RegisterEventHotKey(UInt32(spec.keyCode), UInt32(spec.modifiers), hkID, GetApplicationEventTarget(), 0, &hotKeyRef)
      if status != noErr { write("RegisterEventHotKey failed status=\(status) key=\(spec.keyCode) mods=\(spec.modifiers)") }
    }
    syncHotkeyToAllWebViews()
  }

  func menuModifierFlags(from carbonMods: Int) -> NSEvent.ModifierFlags {
    var flags: NSEvent.ModifierFlags = []
    if (carbonMods & Int(cmdKey)) != 0 { flags.insert(.command) }
    if (carbonMods & Int(shiftKey)) != 0 { flags.insert(.shift) }
    if (carbonMods & Int(optionKey)) != 0 { flags.insert(.option) }
    if (carbonMods & Int(controlKey)) != 0 { flags.insert(.control) }
    return flags
  }

  func hotkeyJSONLiteral(_ spec: HotkeySpec?) -> String {
    guard let spec else { return "null" }
    let obj: [String: Any] = ["keyCode": spec.keyCode, "modifiers": spec.modifiers, "label": spec.label]
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let json = String(data: data, encoding: .utf8) else { return "null" }
    return json
  }

  func webViewIn(_ w: NSWindow?) -> WKWebView? {
    func find(in view: NSView?) -> WKWebView? {
      guard let view else { return nil }
      if let wv = view as? WKWebView { return wv }
      if #available(macOS 26.0, *), let glass = view as? NSGlassEffectView, let hit = find(in: glass.contentView) {
        return hit
      }
      for sub in view.subviews {
        if let hit = find(in: sub) { return hit }
      }
      return nil
    }
    return find(in: w?.contentView)
  }

  func syncHotkeyToWeb(_ wv: WKWebView) {
    let literal = hotkeyJSONLiteral(currentHotkey)
    let js = "window.__AIM_HOTKEY__ = \(literal); window.dispatchEvent(new CustomEvent('aim-hotkey-changed', { detail: window.__AIM_HOTKEY__ }));"
    wv.evaluateJavaScript(js, completionHandler: nil)
  }

  func syncHotkeyToAllWebViews() {
    if let wv = webViewIn(win) { syncHotkeyToWeb(wv) }
    if let wv = webViewIn(pill) { syncHotkeyToWeb(wv) }
  }

  // --- Micro-sounds ---
  func playMicroSound(_ name: String) {
    let soundName: String
    switch name {
    case "approve": soundName = "Tink"
    case "done": soundName = "Pop"
    case "held": soundName = "Purr"
    case "tap": soundName = "Funk"
    default: return
    }
    guard let baseSound = NSSound(named: NSSound.Name(soundName)) else { return }
    let snd = (baseSound.copy() as? NSSound) ?? baseSound
    snd.volume = 0.18
    snd.delegate = self
    activeSounds.append(snd)
    if !snd.play() {
      activeSounds.removeAll { $0 === snd }
    }
  }

  func sound(_ sound: NSSound, didFinishPlaying flag: Bool) {
    activeSounds.removeAll { $0 === sound }
  }

  // --- First run: open the onboarding window until the home records onboarded.json. ---
  func ensureToken() -> String {
    if token.isEmpty { token = readToken() }
    return token
  }

  func checkOnboarding(tries: Int = 0) {
    let tok = ensureToken()
    var r = URLRequest(url: URL(string: base + "/api/onboarding")!); r.timeoutInterval = 5; r.setValue(tok, forHTTPHeaderField: "x-aim-token")
    URLSession.shared.dataTask(with: r) { d, _, _ in
      guard let j = d.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) else {
        if tries < 20 { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.checkOnboarding(tries: tries + 1) } }; return }
      if (j["done"] as? Bool) != true { DispatchQueue.main.async { self.openOnboarding() } }
    }.resume()
  }

  @objc func replayOnboarding() {
    var r = URLRequest(url: URL(string: base + "/api/onboarding/reset")!); r.httpMethod = "POST"; r.setValue(ensureToken(), forHTTPHeaderField: "x-aim-token")
    URLSession.shared.dataTask(with: r) { _, _, _ in DispatchQueue.main.async { self.openOnboarding() } }.resume()
  }

  func openOnboarding() {
    if let w = onb { w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return }
    let frame = NSRect(x: 0, y: 0, width: 1100, height: 720)
    let w = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    w.titlebarAppearsTransparent = true; w.titleVisibility = .hidden; w.isMovableByWindowBackground = true; w.isReleasedWhenClosed = false
    let cfg = WKWebViewConfiguration(); cfg.userContentController.add(WeakScriptHandler(self), name: "aim")
    cfg.mediaTypesRequiringUserActionForPlayback = []
    let v = WKWebView(frame: frame, configuration: cfg)
    v.navigationDelegate = self
    v.uiDelegate = self
    v.setValue(false, forKey: "drawsBackground")
    v.load(URLRequest(url: URL(string: "\(base)/onboarding.html#t=\(ensureToken())")!))
    w.contentView = v; w.delegate = self; w.center(); onb = w
    w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
  }

  func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
    if (m.body as? String) == "onboarding-done" {
      closeOnboarding()
      notify("MIM is in your menu bar", "Click MIM at the top right of your screen to open it.")
      return
    }
    guard let dict = m.body as? [String: Any], let type = dict["type"] as? String else { return }
    switch type {
    case "sound":
      if let name = dict["name"] as? String { playMicroSound(name) }
    case "open-external":
      if let raw = dict["url"] as? String, let url = URL(string: raw),
         let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
        NSWorkspace.shared.open(url)
      }
    case "close-panel":
      if m.webView?.window === pill {
        hidePill()
      } else if m.webView?.window === spotlight {
        hideSpotlight()
      } else {
        hideDrop()
      }
    case "open-main":
      hideSpotlight()
      showWindow()
    case "resize-spotlight":
      if let rawH = dict["height"] as? NSNumber {
        let expanded = (dict["expanded"] as? Bool) ?? false
        resizeSpotlight(height: CGFloat(rawH.doubleValue), expanded: expanded)
      }
    case "set-hotkey":
      let raw = dict["hotkey"]
      if raw == nil || raw is NSNull {
        applyHotkey(nil, persist: true)
      } else if let hk = raw as? [String: Any],
                let kc = (hk["keyCode"] as? NSNumber)?.intValue,
                let mods = (hk["modifiers"] as? NSNumber)?.intValue,
                let lbl = hk["label"] as? String,
                !lbl.isEmpty,
                (mods & Int(cmdKey | controlKey | optionKey)) != 0,
                Self.vkToMenuKey[kc] != nil {
        applyHotkey(HotkeySpec(keyCode: kc, modifiers: mods, label: lbl), persist: true)
      }
    case "get-hotkey":
      if let wv = m.webView { syncHotkeyToWeb(wv) }
    default:
      break
    }
  }

  func isLocalAimURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else { return false }
    if scheme == "about" { return true }
    if scheme == "http", let host = url.host?.lowercased(), (host == "127.0.0.1" || host == "localhost"), url.port == port {
      return true
    }
    return false
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    if isLocalAimURL(url) {
      decisionHandler(.allow)
      return
    }
    if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
      NSWorkspace.shared.open(url)
    }
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = navigationAction.request.url, !isLocalAimURL(url),
       let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
      NSWorkspace.shared.open(url)
    }
    return nil
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if webView === webViewIn(win) || webView === webViewIn(pill) {
      syncHotkeyToWeb(webView)
    }
  }

  // Tear the page down on any close so its music and timers stop (hiding the window kept them running).
  func closeOnboarding() {
    guard let w = onb else { return }
    if let v = w.contentView as? WKWebView { v.stopLoading(); v.loadHTMLString("", baseURL: nil); v.configuration.userContentController.removeScriptMessageHandler(forName: "aim") }
    w.contentView = nil; w.delegate = nil; w.orderOut(nil); onb = nil
  }

  func windowWillClose(_ n: Notification) { if (n.object as? NSWindow) === onb { closeOnboarding() } }

  // --- Supervisor: restarts the MIM home when it hangs. launchd only sees "alive or dead"; this checks real answers. ---
  var failStreak = 0
  var lastRestart = Date()
  var restartTimes: [Date] = []
  var gaveUpUntil = Date.distantPast

  func slog(_ o: [String: Any]) {
    var d = o; d["t"] = ISO8601DateFormatter().string(from: Date())
    guard let j = try? JSONSerialization.data(withJSONObject: d), let s = String(data: j, encoding: .utf8) else { return }
    try? fm.createDirectory(atPath: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let url = URL(fileURLWithPath: dataDir + "/supervisor.log"), line = (s + "\n").data(using: .utf8)!
    if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(line); try? h.close() } else { try? line.write(to: url) }
  }

  func notify(_ title: String, _ body: String) {
    let c = UNMutableNotificationContent(); c.title = title; c.body = body
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil)) { _ in }
  }

  func supervise() {
    var r = URLRequest(url: URL(string: base + "/api/tray")!); r.timeoutInterval = 5; r.setValue(ensureToken(), forHTTPHeaderField: "x-aim-token")
    URLSession.shared.dataTask(with: r) { d, _, _ in
      let j = d.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      var why = ""
      if j == nil { why = "api_unreachable" }
      else if let lp = j?["last_poll"] as? Double, Date().timeIntervalSince1970 * 1000 - lp > 180_000 { why = "relay_checkin_stale" }
      DispatchQueue.main.async { self.superviseResult(why) }
    }.resume()
  }

  func superviseResult(_ why: String) {
    if Date().timeIntervalSince(lastRestart) < 90 { return }
    if why.isEmpty { failStreak = 0; return }
    failStreak += 1; slog(["event": "check_failed", "why": why, "streak": failStreak])
    if failStreak < 2 { return }
    restartTimes = restartTimes.filter { Date().timeIntervalSince($0) < 600 }
    if restartTimes.count >= 3 {
      if Date() > gaveUpUntil { gaveUpUntil = Date().addingTimeInterval(600); slog(["event": "gave_up", "why": why]); notify("MIM can't restart its background service", "It stopped answering and 3 restarts in 10 minutes did not help. Check ~/.aim2/daemon.out.") }
      return
    }
    restartHome(why)
  }

  func shell(_ args: [String]) -> String {
    let p = Process(); p.launchPath = "/bin/launchctl"; p.arguments = args
    let pipe = Pipe(); p.standardOutput = pipe; p.standardError = pipe; try? p.run(); p.waitUntilExit()
    return String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
  }

  func pidOf(_ target: String) -> Int? {
    let out = shell(["print", target])
    guard let m = out.range(of: "\\bpid = (\\d+)", options: .regularExpression) else { return nil }
    return Int(out[m].split(separator: "=").last?.trimmingCharacters(in: .whitespaces) ?? "")
  }

  func restartHome(_ why: String) {
    failStreak = 0; lastRestart = Date(); restartTimes.append(Date())
    if isStaging {
      let stagingPlist = home + "/Library/LaunchAgents/\(serviceLabel).plist"
      guard fm.fileExists(atPath: stagingPlist) else {
        slog(["event": "staging_skip_restart", "why": why, "port": port])
        return
      }
    }
    let labels = isStaging ? [serviceLabel] : ["com.iankar.aim2-home", "com.aim2.home"]
    let label = labels.first { FileManager.default.fileExists(atPath: NSHomeDirectory() + "/Library/LaunchAgents/\($0).plist") } ?? labels[0]
    let target = "gui/\(getuid())/\(label)"
    slog(["event": "restarting", "why": why, "label": label])
    DispatchQueue.global().async {
      let before = self.pidOf(target)
      _ = self.shell(["kickstart", "-k", target])
      Thread.sleep(forTimeInterval: 4)
      var forced = false
      if let b = before, self.pidOf(target) == b { kill(pid_t(b), SIGKILL); forced = true }
      self.slog(["event": "restarted", "why": why, "old_pid": before ?? -1, "forced_kill": forced])
      DispatchQueue.main.async { self.notify("\(self.appLabel) restarted its background service", why == "api_unreachable" ? "It had stopped responding." : "It had lost its connection and was not recovering.") }
    }
  }

  func write(_ s: String) {
    try? fm.createDirectory(atPath: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let url = URL(fileURLWithPath: dataDir + "/app.log")
    let line = "\(Date()) \(s)\n"
    if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close() }
    else { try? line.write(to: url, atomically: true, encoding: .utf8) }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }

  func readToken() -> String {
    if let data = try? Data(contentsOf: URL(fileURLWithPath: dataDir + "/api.json")),
       let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
       let tok = obj["token"] as? String, !tok.isEmpty {
      return tok
    }
    let p = Process(); p.launchPath = "/usr/bin/security"; p.arguments = ["find-generic-password", "-s", "aim2", "-a", keyNs, "-w"]
    let pipe = Pipe(); p.standardOutput = pipe; try? p.run(); p.waitUntilExit()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    return obj?["api_token"] as? String ?? ""
  }

  func web(_ q: String, _ frame: NSRect) -> WKWebView {
    let cfg = WKWebViewConfiguration()
    cfg.userContentController.add(WeakScriptHandler(self), name: "aim")
    let w = WKWebView(frame: frame, configuration: cfg)
    w.navigationDelegate = self
    w.uiDelegate = self
    w.setValue(false, forKey: "drawsBackground")
    w.wantsLayer = true
    w.layer?.backgroundColor = NSColor.clear.cgColor
    w.load(URLRequest(url: URL(string: "\(base)/landscape.html?\(q)#t=\(ensureToken())")!))
    return w
  }

  @objc func clicked() {
    if NSApp.currentEvent?.type == .rightMouseUp {
      let m = NSMenu()
      let stagePrefix = isStaging ? "STAGING (:\(port)) · " : ""
      let statusTitle = stagePrefix + (lastHandle.isEmpty ? (lastConnected ? "Connected" : "Starting \(appLabel)…") : "@\(lastHandle) · " + (lastConnected ? "Connected" : "Reconnecting"))
      let hdr = NSMenuItem(title: statusTitle, action: nil, keyEquivalent: ""); hdr.isEnabled = false; m.addItem(hdr)
      m.addItem(.separator())
      let openItem = NSMenuItem(title: "Open \(appLabel)", action: #selector(toggleWindowFromMenu), keyEquivalent: "")
      openItem.target = self
      if let hk = currentHotkey, let key = Self.vkToMenuKey[hk.keyCode] {
        openItem.keyEquivalent = key
        openItem.keyEquivalentModifierMask = menuModifierFlags(from: hk.modifiers)
      }
      m.addItem(openItem)
      let spotItem = NSMenuItem(title: "Quick message…", action: #selector(toggleSpotlight), keyEquivalent: "m")
      spotItem.keyEquivalentModifierMask = isStaging ? [.control, .option, .shift] : [.command, .shift]
      spotItem.target = self
      m.addItem(spotItem)
      m.addItem(withTitle: "Quick view", action: #selector(togglePill), keyEquivalent: "").target = self
      m.addItem(withTitle: "Pair iPhone…", action: #selector(openPairPhone), keyEquivalent: "").target = self
      m.addItem(withTitle: "Replay setup", action: #selector(replayOnboarding), keyEquivalent: "").target = self
      if !isStaging, let pv = pendingUpdateVersion, !pv.isEmpty {
        m.addItem(.separator())
        m.addItem(withTitle: "Restart to update MIM…", action: #selector(applyUpdateNow), keyEquivalent: "").target = self
      }
      if isStaging {
        m.addItem(.separator())
        m.addItem(withTitle: "Preview Toast (Actionable · B3)", action: #selector(previewToastActionable), keyEquivalent: "").target = self
        m.addItem(withTitle: "Preview Toast (Info · B2)", action: #selector(previewToastInfo), keyEquivalent: "").target = self
      }
      m.addItem(.separator())
      m.addItem(withTitle: "Message Ian…", action: #selector(openReport), keyEquivalent: "").target = self
      m.addItem(.separator()); m.addItem(withTitle: "Quit \(appLabel)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
      hideDrop(); hidePill(); hideSpotlight()
      item.menu = m
      item.button?.performClick(nil)
      item.menu = nil
    } else { toggleWindow(animated: true) }
  }

  @objc func applyUpdateNow() {
    hideDrop(); hidePill()
    call("/api/update/apply", ["relaunch": true, "background": false, "reason": "menu_restart"]) { _ in }
  }

  @objc func openReport() {
    showWindow(query: "embedded=1&drop=1&tab=settings&report=1", triggerReport: true)
  }

  private func makeQRImage(_ text: String, size: CGFloat = 212) -> NSImage? {
    guard let data = text.data(using: .utf8),
          let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
    filter.setValue(data, forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let ci = filter.outputImage else { return nil }
    let rep = NSCIImageRep(ciImage: ci)
    let raw = NSImage(size: rep.size)
    raw.addRepresentation(rep)
    let out = NSImage(size: NSSize(width: size, height: size))
    out.lockFocus()
    NSGraphicsContext.current?.imageInterpolation = .none
    raw.draw(in: NSRect(x: 0, y: 0, width: size, height: size), from: .zero, operation: .copy, fraction: 1)
    out.unlockFocus()
    return out
  }

  @objc func openPairPhone() {
    hideDrop(); hidePill(); hideSpotlight()
    if pairWin == nil {
      let w = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 340, height: 430),
        styleMask: [.titled, .closable, .fullSizeContentView],
        backing: .buffered,
        defer: false
      )
      w.title = "Pair iPhone"
      w.titlebarAppearsTransparent = true
      w.isReleasedWhenClosed = false
      w.level = .floating
      w.appearance = NSAppearance(named: .darkAqua)
      w.backgroundColor = NSColor(calibratedRed: 0.07, green: 0.07, blue: 0.09, alpha: 1)
      let cv = NSView(frame: NSRect(x: 0, y: 0, width: 340, height: 430))
      w.contentView = cv

      let title = NSTextField(labelWithString: "Pair MIM on iPhone")
      title.font = .systemFont(ofSize: 17, weight: .bold)
      title.textColor = .white
      title.alignment = .center
      title.frame = NSRect(x: 20, y: 374, width: 300, height: 24)
      cv.addSubview(title)

      let sub = NSTextField(labelWithString: "Scan with MIM on your iPhone or tap Paste Pairing Link")
      sub.font = .systemFont(ofSize: 11.5)
      sub.textColor = NSColor.white.withAlphaComponent(0.65)
      sub.alignment = .center
      sub.frame = NSRect(x: 16, y: 350, width: 308, height: 18)
      cv.addSubview(sub)

      let card = NSView(frame: NSRect(x: 62, y: 126, width: 216, height: 216))
      card.wantsLayer = true
      card.layer?.backgroundColor = NSColor.white.cgColor
      card.layer?.cornerRadius = 16
      let qv = NSImageView(frame: NSRect(x: 10, y: 10, width: 196, height: 196))
      qv.imageScaling = .scaleProportionallyUpOrDown
      card.addSubview(qv)
      cv.addSubview(card)
      pairQrView = qv

      let link = NSTextField(labelWithString: "Generating encrypted pairing link…")
      link.font = .monospacedSystemFont(ofSize: 10.5, weight: .regular)
      link.textColor = NSColor.white.withAlphaComponent(0.72)
      link.lineBreakMode = .byTruncatingMiddle
      link.isSelectable = true
      link.alignment = .center
      link.frame = NSRect(x: 20, y: 84, width: 300, height: 30)
      cv.addSubview(link)
      pairLinkField = link

      let copyBtn = NSButton(title: "Copy Pairing Link", target: self, action: #selector(copyPairLink))
      copyBtn.bezelStyle = .rounded
      copyBtn.frame = NSRect(x: 24, y: 34, width: 186, height: 34)
      cv.addSubview(copyBtn)
      pairCopyBtn = copyBtn

      let newBtn = NSButton(title: "New Link", target: self, action: #selector(refreshPairPhone))
      newBtn.bezelStyle = .rounded
      newBtn.frame = NSRect(x: 218, y: 34, width: 98, height: 34)
      cv.addSubview(newBtn)

      pairWin = w
    }
    pairWin?.center()
    pairWin?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    refreshPairPhone()
  }

  @objc func refreshPairPhone() {
    pairLinkField?.stringValue = "Generating encrypted pairing link…"
    pairCopyBtn?.title = "Copy Pairing Link"
    call("/api/phone/enroll", [:]) { [weak self] res in
      DispatchQueue.main.async {
        guard let self else { return }
        if let u = res?["url"] as? String, !u.isEmpty {
          self.pairURL = u
          self.pairLinkField?.stringValue = u
          self.pairQrView?.image = self.makeQRImage(u, size: 196)
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(u, forType: .string)
          self.pairCopyBtn?.title = "Copied to Clipboard ✓"
        } else {
          let err = (res?["error"] as? String) ?? "Could not create pairing link."
          self.pairLinkField?.stringValue = err
        }
      }
    }
  }

  @objc func copyPairLink() {
    guard !pairURL.isEmpty else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(pairURL, forType: .string)
    pairCopyBtn?.title = "Copied ✓"
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak self] in
      self?.pairCopyBtn?.title = "Copy Pairing Link"
    }
  }

  // Opening MIM again (Finder, Spotlight, Dock) while it runs: show setup if unfinished, else the window.
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if let s = setupCtrl?.window { s.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return false }
    if isPreviewSetup { return false }
    if let w = onb { w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return false }
    let tok = ensureToken()
    var r = URLRequest(url: URL(string: base + "/api/onboarding")!); r.timeoutInterval = 3; r.setValue(tok, forHTTPHeaderField: "x-aim-token")
    URLSession.shared.dataTask(with: r) { d, _, _ in
      let j = d.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
      DispatchQueue.main.async { if let j, (j["done"] as? Bool) != true { self.openOnboarding() } else { self.hidePill(); self.showWindow() } }
    }.resume()
    return false
  }

  @objc func toggleWindow() { toggleWindow(animated: true) }

  @objc func toggleWindowFromMenu() {
    toggleWindow(animated: NSApp.currentEvent?.type != .keyDown)
  }

  func toggleWindow(animated: Bool) {
    hidePill(); hideSpotlight()
    if let w = win, w.isVisible { hideDrop(); return }
    showWindow(animated: animated)
  }

  @objc func toggleSpotlight() {
    hideDrop(); hidePill()
    if let sp = spotlight, sp.isVisible { hideSpotlight(); return }
    showSpotlight()
  }

  func showSpotlight() {
    let w: CGFloat = 640, h: CGFloat = 68
    if spotlight == nil {
      let p = DropPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      p.isFloatingPanel = true; p.level = .floating; p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
      p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = true; p.isReleasedWhenClosed = false
      p.onCancel = { [weak self] in self?.hideSpotlight() }
      let (host, inner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: w, height: h), cornerRadius: 26, fallbackMaterial: .hudWindow)
      let v = web("view=spotlight&embedded=1", inner.bounds); v.autoresizingMask = [.width, .height]; inner.addSubview(v)
      p.contentView = host; spotlight = p
    }
    guard let sp = spotlight else { return }
    let screen = NSScreen.screens.first(where: { NSMouseInRect(NSEvent.mouseLocation, $0.frame, false) }) ?? NSScreen.main ?? NSScreen.screens.first
    let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let curH = max(68, sp.frame.height)
    let topY = vf.minY + vf.height * 0.72
    let x = round(vf.midX - w / 2)
    let y = round(topY - curH)
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    sp.setFrame(NSRect(x: x, y: reduceMotion ? y : y + 10, width: w, height: curH), display: true)
    sp.alphaValue = 0
    sp.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    NSAnimationContext.runAnimationGroup { c in
      c.duration = reduceMotion ? 0.10 : 0.15
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
      sp.animator().alphaValue = 1
      if !reduceMotion { sp.animator().setFrameOrigin(NSPoint(x: x, y: y)) }
    }
    if let wv = webViewIn(sp) {
      wv.evaluateJavaScript("window.dispatchEvent(new CustomEvent('aim-spotlight-focus'))", completionHandler: nil)
    }
    if let o = outside { NSEvent.removeMonitor(o); outside = nil }
    outside = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in self?.hideSpotlight() }
  }

  func resizeSpotlight(height rawHeight: CGFloat, expanded: Bool) {
    guard let sp = spotlight else { return }
    let targetH = round(min(360, max(68, rawHeight)))
    let targetRadius: CGFloat = expanded ? 22 : 26
    updateGlassCornerRadius(sp.contentView, to: targetRadius)
    if abs(sp.frame.height - targetH) < 1 { return }
    // Keep the top edge of the Spotlight bar locked in place while the drawer glides open downward.
    let topY = sp.frame.maxY
    let nextFrame = NSRect(x: sp.frame.origin.x, y: round(topY - targetH), width: sp.frame.width, height: targetH)
    if !sp.isVisible || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      sp.setFrame(nextFrame, display: true)
      return
    }
    NSAnimationContext.runAnimationGroup { c in
      c.duration = 0.14
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
      sp.animator().setFrame(nextFrame, display: true)
    }
  }

  func hideSpotlight() {
    spotlight?.orderOut(nil)
    if let sp = spotlight {
      updateGlassCornerRadius(sp.contentView, to: 26)
      sp.setFrame(NSRect(x: sp.frame.origin.x, y: sp.frame.maxY - 68, width: 640, height: 68), display: false)
    }
    if win?.isVisible != true && pill?.isVisible != true, let o = outside { NSEvent.removeMonitor(o); outside = nil }
  }

  private func isShortEmoji(_ s: String) -> Bool {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !t.isEmpty, t.count <= 3 else { return false }
    return t.unicodeScalars.allSatisfy { sc in
      sc.properties.isEmojiPresentation || sc.properties.isEmoji && !sc.isASCII || sc.value == 0xFE0F || sc.value == 0x200D || (0x1F3FB...0x1F3FF).contains(sc.value)
    }
  }

  @objc private func microToastActionClicked() {
    let act = microToastAction
    microToastAction = nil
    dismissMicroToast(immediate: true)
    act?()
  }

  @objc private func microToastCloseClicked() {
    let dismissed = recentToasts.isEmpty ? nil : recentToasts.removeFirst()
    notifyToastDismissed(dismissed, explicitDismiss: true)
    microToastAction = nil
    dismissMicroToast(immediate: true)
  }

  private func normalizeToastTitle(_ raw: String) -> String {
    var s = raw.replacingOccurrences(of: " replied", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !s.isEmpty else { return "MIM" }
    let replacements: [(String, String)] = [
      ("claude", "Claude"), ("codex", "Codex"), ("opencode", "OpenCode"),
      ("agy", "Antigravity"), ("antigravity", "Antigravity"),
      ("grok", "Grok Bot"), ("duet", "Claude Duet"), ("instinct", "Instinct"), ("muse", "Muse")
    ]
    let lower = s.lowercased()
    for (k, pretty) in replacements {
      if lower == k { return pretty }
      if lower.hasPrefix(k + " ") {
        return pretty + String(s.dropFirst(k.count))
      }
    }
    if let first = s.first, first.isLowercase {
      s = first.uppercased() + s.dropFirst()
    }
    return s
  }

  // MARK: Menu-bar toast — B2 + B3 circular agent-disc pill, cue rim, Sonner depth stack

  private static let toastClock: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "HH:mm"
    return f
  }()

  private func toastAgentName(for title: String) -> String {
    let l = title.lowercased()
    if l.contains("claude") { return "Claude" }
    if l.contains("opencode") { return "OpenCode" }
    if l.contains("codex") { return "Codex" }
    if l.contains("antigravity") || l.hasPrefix("agy") { return "Antigravity" }
    if l.contains("grok") { return "Grok" }
    if l.contains("instinct") { return "Instinct" }
    return "MIM"
  }

  // Coral = needs attention, blue = suggestion / actionable, emerald = done.
  private func toastSeverityColor(isAlert: Bool, isSuggestion: Bool) -> NSColor {
    if isAlert { return NSColor(srgbRed: 227 / 255, green: 97 / 255, blue: 56 / 255, alpha: 1) }   // #E36138
    if isSuggestion { return NSColor(srgbRed: 47 / 255, green: 139 / 255, blue: 255 / 255, alpha: 1) } // #2F8BFF
    return NSColor(srgbRed: 63 / 255, green: 180 / 255, blue: 124 / 255, alpha: 1)                 // #3FB47C
  }

  // Circular agent disc: glyph (nil = vector MIM mark), fill, glyph color, optional hairline.
  private func toastBadgeSpec(forAgent agent: String) -> (glyph: String?, bg: NSColor, fg: NSColor, border: NSColor?) {
    switch agent {
    case "Claude": return ("C", NSColor(srgbRed: 193 / 255, green: 95 / 255, blue: 60 / 255, alpha: 1), .white, nil)                 // #C15F3C
    case "Codex": return (">_", NSColor(srgbRed: 34 / 255, green: 39 / 255, blue: 50 / 255, alpha: 1), .white, NSColor.white.withAlphaComponent(0.18)) // #222732
    case "Antigravity": return ("A", NSColor(srgbRed: 38 / 255, green: 59 / 255, blue: 110 / 255, alpha: 1), NSColor(srgbRed: 0.72, green: 0.84, blue: 1.0, alpha: 1), nil) // #263B6E
    case "OpenCode": return ("OC", NSColor(srgbRed: 0.27, green: 0.31, blue: 0.38, alpha: 1), .white, NSColor.white.withAlphaComponent(0.16))
    case "Grok": return ("X", NSColor(srgbRed: 0.07, green: 0.07, blue: 0.09, alpha: 1), .white, NSColor.white.withAlphaComponent(0.22))
    case "Instinct": return ("I", NSColor(srgbRed: 0.15, green: 0.52, blue: 0.37, alpha: 1), .white, nil)
    default: return (nil, NSColor.labelColor.withAlphaComponent(0.09), .labelColor, NSColor.labelColor.withAlphaComponent(0.14))
    }
  }

  private func ensureMicroToastPanel() -> NSPanel {
    if let existing = microToast { return existing }
    let np = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 328, height: 40), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    np.isFloatingPanel = true
    np.level = .statusBar
    np.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    np.hidesOnDeactivate = false
    np.backgroundColor = .clear
    np.isOpaque = false
    np.hasShadow = true
    np.isReleasedWhenClosed = false
    microToast = np
    return np
  }

  // Lock the anchor under the MIM icon: top edge 8pt below the menu bar, centered on the icon.
  private func captureToastAnchor(fallbackWidth w: CGFloat) {
    if let b = item.button, let bw = b.window {
      let r = bw.convertToScreen(b.convert(b.bounds, to: nil))
      activeToastTopY = round(r.minY - 8)
      activeToastAnchorMidX = r.midX
      activeToastScreenVF = bw.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    } else {
      let vf = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
      activeToastTopY = vf.maxY - 10
      activeToastAnchorMidX = vf.maxX - 14 - w / 2
      activeToastScreenVF = vf
    }
  }

  private func toastPanelFrame(width w: CGFloat, height h: CGFloat) -> NSRect {
    var x = round(activeToastAnchorMidX - w / 2)
    let vf = activeToastScreenVF
    if vf.width > 0 { x = max(vf.minX + 10, min(x, vf.maxX - w - 10)) }
    return NSRect(x: x, y: activeToastTopY - h, width: w, height: h)
  }

  private func recordRecentToast(_ rec: ToastRecord, replaceBurst: Bool) {
    let now = Date()
    recentToasts.removeAll { now.timeIntervalSince($0.at) > 30 * 60 }
    if replaceBurst, let first = recentToasts.first, isShortEmoji(String(first.title.split(separator: " ").first ?? "")) {
      recentToasts.removeFirst()
    }
    recentToasts.insert(rec, at: 0)
    if recentToasts.count > 3 { recentToasts.removeLast(recentToasts.count - 3) }
  }

  private func presentMicroToast(_ p: NSPanel, content: NSView, frame target: NSRect) {
    let wasVisible = p.isVisible
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    // Size the panel before swapping content so autoresizing never distorts the fresh layout.
    p.setFrame((wasVisible || reduceMotion) ? target : target.offsetBy(dx: 0, dy: 8), display: false)
    p.contentView = content
    if !wasVisible {
      p.alphaValue = 0
      p.orderFrontRegardless()
      NSAnimationContext.runAnimationGroup({ c in
        c.duration = reduceMotion ? 0.10 : 0.18
        c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
        p.animator().alphaValue = 1
        if !reduceMotion { p.animator().setFrame(target, display: true) }
      }, completionHandler: { p.invalidateShadow() })
    } else {
      p.alphaValue = 1
      p.orderFrontRegardless()
      p.invalidateShadow()
    }
  }

  private enum ToastTransition {
    case swapFrom(Int)
    case popTop
    case removeStack(Int)
  }

  private func smartToastDwellDelay(title: String, body: String, hasAction: Bool, isAlert: Bool, isEmoji: Bool) -> TimeInterval {
    if isEmoji { return 2.4 }
    let words = (title + " " + body).split { $0.isWhitespace }.count
    var delay = min(7.0, max(3.6, 3.0 + Double(words) * 0.18))
    if hasAction || isAlert { delay = min(8.2, delay + 1.4) }
    return delay
  }

  private func notifyToastDismissed(_ rec: ToastRecord?, explicitDismiss: Bool) {
    let now = Date()
    // Adaptive focus backoff: 2 rapid swipes (<3s after arrival) on non-alert toasts in 2 min
    // puts low-priority info popups into a 15m quiet breather (alerts & actions still appear).
    let isAlert = rec?.isAlert ?? false
    if !isAlert && now.timeIntervalSince(activeToastShownAt) < 3.0 {
      rapidDismissTimestamps.append(now)
      rapidDismissTimestamps.removeAll { now.timeIntervalSince($0) > 120 }
      if rapidDismissTimestamps.count >= 2 {
        toastFocusQuietUntil = now.addingTimeInterval(15 * 60)
        rapidDismissTimestamps.removeAll()
        write("microtoast_focus_backoff 15m")
      }
    }
    guard explicitDismiss, let rec else { return }
    // Sync explicit rightward swipe dismissal back to daemon proactive suggestions (4h cooldown).
    if let endpoint = rec.action?["endpoint"] as? String {
      if endpoint == "/api/suggestions/exec",
         let payload = rec.action?["payload"] as? [String: Any],
         let sugId = payload["id"] as? String, !sugId.isEmpty {
        write("microtoast_swipe_dismiss_suggestion \(sugId)")
        call("/api/suggestions/dismiss", ["id": sugId]) { _ in }
        return
      }
      if endpoint == "/api/proactive/sync-pair", let nid = rec.noticeId, !nid.isEmpty {
        write("microtoast_swipe_dismiss_collision \(nid)")
        call("/api/suggestions/dismiss", ["id": nid]) { _ in }
        return
      }
    }
  }

  private func configureToastAction(for action: [String: Any]?) -> String? {
    let actionLabel = (action?["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let actionEndpoint = (action?["endpoint"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let actionPayload = action?["payload"] as? [String: Any]
    let hasAction = (actionLabel?.isEmpty == false) && (actionEndpoint?.isEmpty == false)
    if hasAction, let endpoint = actionEndpoint {
      let payload = actionPayload ?? [:]
      microToastAction = { [weak self] in
        self?.toastFocusQuietUntil = .distantPast
        self?.write("microtoast_action \(endpoint)")
        // Local-only "preview:" endpoints never launch anything.
        if endpoint.hasPrefix("preview:") { return }
        self?.call(endpoint, payload) { _ in self?.refresh() }
      }
      return actionLabel
    }
    microToastAction = nil
    return nil
  }

  private func restoreSwipeRunwayIfNeeded() {
    guard swipeHasRunway, let p = microToast else { return }
    swipeHasRunway = false
    p.setFrame(swipeBasePanelFrame, display: false)
    if let stage = discToast?.stage {
      stage.frame = NSRect(origin: .zero, size: swipeBasePanelFrame.size)
    }
  }

  private func attachToastSwipeHandlers(to view: MicroToastView, isBurst: Bool) {
    view.resolveSwipeTarget = { [weak self] pt in
      guard let self, !isBurst, self.microToastExpanded, let L = self.discToast else { return .wholePanel }
      for (i, s) in L.stack.enumerated() {
        if s.frame.contains(pt) { return .stackItem(i) }
      }
      if !L.stack.isEmpty, let c = L.card, c.frame.contains(pt) {
        return .topCard
      }
      return .wholePanel
    }

    view.onSwipeBegan = { [weak self] target in
      guard let self, let p = self.microToast else { return }
      self.microToastTimer?.invalidate()
      self.microToastSwiping = true
      self.swipeWasPastThreshold = false
      // If we switched target mid-gesture (e.g. locked verticalUp), collapse runway cleanly first.
      self.restoreSwipeRunwayIfNeeded()
      self.swipeBasePanelFrame = p.frame
      if let L = self.discToast {
        self.swipeBaseCardFrame = L.card?.frame ?? .zero
        self.swipeBaseStackFrames = L.stack.map { $0.frame }
        // Add invisible right-side runway so single cards slide off cleanly without panel clipping.
        if target != .wholePanel {
          let runway: CGFloat = 220
          let expanded = NSRect(x: p.frame.origin.x, y: p.frame.origin.y, width: p.frame.width + runway, height: p.frame.height)
          p.setFrame(expanded, display: false)
          L.stage?.frame = NSRect(origin: .zero, size: expanded.size)
          self.swipeHasRunway = true
        }
      }
    }

    view.onSwipeChanged = { [weak self] target, axis, offset, pastThreshold in
      guard let self, let p = self.microToast else { return }
      if pastThreshold != self.swipeWasPastThreshold {
        self.swipeWasPastThreshold = pastThreshold
        NSHapticFeedbackManager.defaultPerformer.perform(pastThreshold ? .alignment : .generic, performanceTime: .now)
      }
      switch (target, axis) {
      case (.wholePanel, .horizontal):
        p.setFrameOrigin(NSPoint(x: self.swipeBasePanelFrame.origin.x + offset, y: self.swipeBasePanelFrame.origin.y))
        p.alphaValue = offset > 0 ? max(0.30, 1.0 - (offset / 170.0) * 0.70) : 1.0
      case (.wholePanel, .verticalUp):
        p.setFrameOrigin(NSPoint(x: self.swipeBasePanelFrame.origin.x, y: self.swipeBasePanelFrame.origin.y + offset))
        p.alphaValue = offset > 0 ? max(0.28, 1.0 - (offset / 62.0) * 0.72) : 1.0
      case (.topCard, .horizontal):
        guard let L = self.discToast else { return }
        let moved = self.swipeBaseCardFrame.offsetBy(dx: offset, dy: 0)
        L.card?.frame = moved
        L.rim?.frame = moved
        let fade = offset > 0 ? max(0.26, 1.0 - (offset / 160.0) * 0.74) : 1.0
        L.card?.alphaValue = fade
        L.rim?.alphaValue = fade * (pastThreshold ? 0.65 : 0.32)
        // Physical anticipation: as top card pulls right, the next card underneath peeks upward.
        let peek = max(0, min(1, offset / 96.0))
        if !L.stack.isEmpty && !self.swipeBaseStackFrames.isEmpty {
          L.stack[0].frame = self.swipeBaseStackFrames[0].offsetBy(dx: 0, dy: -peek * 7.0)
          L.stack[0].alphaValue = 0.96 + peek * 0.04
        }
        if L.stack.count > 1 && self.swipeBaseStackFrames.count > 1 {
          L.stack[1].frame = self.swipeBaseStackFrames[1].offsetBy(dx: 0, dy: -peek * 4.0)
        }
      case (.stackItem(let idx), .horizontal):
        guard let L = self.discToast, idx < L.stack.count, idx < self.swipeBaseStackFrames.count else { return }
        L.stack[idx].frame = self.swipeBaseStackFrames[idx].offsetBy(dx: offset, dy: 0)
        let baseAlpha: CGFloat = idx == 0 ? 0.96 : 0.85
        L.stack[idx].alphaValue = offset > 0 ? max(0.22, baseAlpha * (1.0 - (offset / 150.0) * 0.78)) : baseAlpha
        if idx == 0, L.stack.count > 1, self.swipeBaseStackFrames.count > 1 {
          let peek = max(0, min(1, offset / 96.0))
          L.stack[1].frame = self.swipeBaseStackFrames[1].offsetBy(dx: 0, dy: -peek * 5.0)
        }
      default:
        break
      }
    }

    view.onSwipeEnded = { [weak self] target, axis, offset, velocity, shouldCommit in
      guard let self, let p = self.microToast else { return }
      self.microToastSwiping = false
      let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

      if !shouldCommit {
        // Spring back cleanly to rest.
        NSAnimationContext.runAnimationGroup({ c in
          c.duration = reduceMotion ? 0.10 : 0.24
          c.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.22, 0.36, 1)
          if target == .wholePanel {
            p.animator().setFrameOrigin(self.swipeBasePanelFrame.origin)
            p.animator().alphaValue = 1.0
          } else if let L = self.discToast {
            L.card?.animator().frame = self.swipeBaseCardFrame
            L.card?.animator().alphaValue = 1.0
            L.rim?.animator().frame = self.swipeBaseCardFrame
            L.rim?.animator().alphaValue = 0.24
            for (i, s) in L.stack.enumerated() where i < self.swipeBaseStackFrames.count {
              s.animator().frame = self.swipeBaseStackFrames[i]
              s.animator().alphaValue = i == 0 ? 0.96 : 0.85
            }
          }
        }, completionHandler: { [weak self] in
          guard let self, !self.microToastSwiping else { return }
          self.restoreSwipeRunwayIfNeeded()
          p.invalidateShadow()
          view.resumeHoverCheck()
          if !self.microToastHovered {
            self.scheduleMicroToastDismiss(delay: 1.8)
          }
        })
        return
      }

      // Commit with velocity-matched exit physics.
      let v = max(460, abs(velocity))
      switch (target, axis) {
      case (.wholePanel, .verticalUp):
        // Tuck whole stack cleanly into the menu bar (snooze/hide without destroying suggestions).
        let remaining = max(24, 56 - offset)
        let dur = reduceMotion ? 0.09 : max(0.11, min(0.20, Double(remaining / v)))
        let dismissed = self.recentToasts.first
        self.notifyToastDismissed(dismissed, explicitDismiss: false)
        self.microToastExpanded = false
        self.microToastHovered = false
        self.microToastAction = nil
        NSAnimationContext.runAnimationGroup({ c in
          c.duration = dur
          c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
          p.animator().setFrameOrigin(NSPoint(x: self.swipeBasePanelFrame.origin.x, y: self.swipeBasePanelFrame.origin.y + max(34, offset + 24)))
          p.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
          self?.restoreSwipeRunwayIfNeeded()
          p.orderOut(nil)
          p.alphaValue = 1
        })

      case (.wholePanel, .horizontal):
        // Fling entire toast off the right edge + dismiss top item.
        let targetX = self.swipeBasePanelFrame.origin.x + max(195, offset + 110)
        let remaining = max(40, targetX - p.frame.origin.x)
        let dur = reduceMotion ? 0.09 : max(0.11, min(0.21, Double(remaining / v)))
        let dismissed = self.recentToasts.isEmpty ? nil : self.recentToasts.removeFirst()
        self.notifyToastDismissed(dismissed, explicitDismiss: true)
        self.microToastExpanded = false
        self.microToastHovered = false
        self.microToastAction = nil
        NSAnimationContext.runAnimationGroup({ c in
          c.duration = dur
          c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
          p.animator().setFrameOrigin(NSPoint(x: targetX, y: self.swipeBasePanelFrame.origin.y))
          p.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
          self?.restoreSwipeRunwayIfNeeded()
          p.orderOut(nil)
          p.alphaValue = 1
        })

      case (.topCard, .horizontal):
        guard let L = self.discToast else { return }
        let exitX = max(210, offset + 120)
        let dur = reduceMotion ? 0.09 : max(0.11, min(0.20, Double((exitX - offset) / v)))
        let dismissed = self.recentToasts.isEmpty ? nil : self.recentToasts.removeFirst()
        self.notifyToastDismissed(dismissed, explicitDismiss: true)
        NSAnimationContext.runAnimationGroup({ c in
          c.duration = dur
          c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
          let out = self.swipeBaseCardFrame.offsetBy(dx: exitX, dy: 0)
          L.card?.animator().frame = out
          L.card?.animator().alphaValue = 0
          L.rim?.animator().frame = out
          L.rim?.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
          guard let self else { return }
          self.restoreSwipeRunwayIfNeeded()
          guard let next = self.recentToasts.first, let panel = self.microToast else {
            self.dismissMicroToast(immediate: true)
            return
          }
          let actionLabel = self.configureToastAction(for: next.action)
          let history = Array(self.recentToasts.dropFirst().prefix(2))
          self.showDiscToast(
            panel: panel,
            title: next.title,
            body: next.body,
            agent: next.agent,
            timeLabel: next.timeLabel,
            actionLabel: actionLabel,
            isAlert: next.isAlert,
            isSuggestion: next.isSuggestion,
            history: history,
            startExpanded: true,
            transition: .popTop
          )
        })

      case (.stackItem(let idx), .horizontal):
        guard let L = self.discToast, idx < L.stack.count, idx < self.swipeBaseStackFrames.count else { return }
        let exitX = max(210, offset + 120)
        let dur = reduceMotion ? 0.09 : max(0.11, min(0.20, Double((exitX - offset) / v)))
        let recIdx = idx + 1
        let dismissed = recIdx < self.recentToasts.count ? self.recentToasts.remove(at: recIdx) : nil
        self.notifyToastDismissed(dismissed, explicitDismiss: true)
        NSAnimationContext.runAnimationGroup({ c in
          c.duration = dur
          c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
          L.stack[idx].animator().frame = self.swipeBaseStackFrames[idx].offsetBy(dx: exitX, dy: 0)
          L.stack[idx].animator().alphaValue = 0
        }, completionHandler: { [weak self] in
          guard let self, let top = self.recentToasts.first, let panel = self.microToast else { return }
          self.restoreSwipeRunwayIfNeeded()
          let actionLabel = self.configureToastAction(for: top.action)
          let history = Array(self.recentToasts.dropFirst().prefix(2))
          self.showDiscToast(
            panel: panel,
            title: top.title,
            body: top.body,
            agent: top.agent,
            timeLabel: top.timeLabel,
            actionLabel: actionLabel,
            isAlert: top.isAlert,
            isSuggestion: top.isSuggestion,
            history: history,
            startExpanded: true,
            transition: .removeStack(idx)
          )
        })

      default:
        self.restoreSwipeRunwayIfNeeded()
      }
    }
  }

  func showMicroToast(title: String, body: String, action: [String: Any]? = nil, noticeId: String? = nil, bypassFocusQuiet: Bool = false) {
    let cleanTitle = normalizeToastTitle(title)
    let cleanBody = body.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    let now = Date()
    let nowTs = now.timeIntervalSince1970
    let actionLabel = (action?["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let actionEndpoint = (action?["endpoint"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasAction = (actionLabel?.isEmpty == false) && (actionEndpoint?.isEmpty == false)
    let emoji = (!hasAction && isShortEmoji(cleanBody)) ? cleanBody : nil
    let agent = toastAgentName(for: cleanTitle)

    var leadText = cleanTitle
    var previewText = cleanBody

    // Coalesce rapid emoji reaction bursts (e.g. @here thumbs-up storm) into one ultra-clean pill.
    if let em = emoji {
      if let prevEm = microToastBurstEmoji, prevEm == em, nowTs - microToastBurstAt < 4.5 {
        if !microToastBurstSenders.contains(leadText) { microToastBurstSenders.append(leadText) }
      } else {
        microToastBurstEmoji = em
        microToastBurstSenders = [leadText]
      }
      microToastBurstAt = nowTs
      let count = microToastBurstSenders.count
      leadText = count > 1 ? "\(em) ×\(count)" : "\(em) \(leadText)"
      previewText = count > 1 ? microToastBurstSenders.joined(separator: ", ") : ""
    } else {
      microToastBurstEmoji = nil
      microToastBurstSenders = []
    }

    let lowerLead = leadText.lowercased()
    let isAlert = lowerLead.contains("stopped") || lowerLead.contains("failed") || lowerLead.contains("quiet")
    let isSuggestion = lowerLead.contains("suggested") || hasAction

    // Always record into recentToasts so even quieted info notices appear in the depth stack.
    recordRecentToast(
      ToastRecord(noticeId: noticeId, title: emoji != nil ? leadText : cleanTitle, body: emoji != nil ? (emoji ?? "") : cleanBody, agent: agent,
                  isAlert: isAlert, isSuggestion: isSuggestion, timeLabel: Self.toastClock.string(from: now), at: now,
                  action: hasAction ? action : nil),
      replaceBurst: emoji != nil && microToastBurstSenders.count > 1
    )

    // Respect adaptive focus backoff for low-priority info toasts (alerts, actions & previews always pop).
    if !bypassFocusQuiet && !isAlert && !hasAction && now < toastFocusQuietUntil {
      write("microtoast_quieted_focus \(cleanTitle)")
      return
    }

    let p = ensureMicroToastPanel()
    p.level = .statusBar
    restoreSwipeRunwayIfNeeded()
    microToastHovered = false
    microToastSwiping = false
    microToastExpanded = false
    discToast = nil
    activeToastShownAt = now
    let resolvedActionLabel = configureToastAction(for: hasAction ? action : nil)

    let history = Array(recentToasts.dropFirst().prefix(2))

    if emoji != nil {
      showBurstToast(panel: p, leadText: leadText, previewText: previewText)
    } else {
      showDiscToast(panel: p, title: leadText, body: previewText, agent: agent, timeLabel: Self.toastClock.string(from: now),
                    actionLabel: resolvedActionLabel, isAlert: isAlert, isSuggestion: isSuggestion, history: history, startExpanded: false)
    }
    scheduleMicroToastDismiss(delay: smartToastDwellDelay(title: leadText, body: previewText, hasAction: hasAction, isAlert: isAlert, isEmoji: emoji != nil))
  }

  // Compact 38pt single-line capsule reserved strictly for emoji reaction bursts (e.g. "👍 ×3").
  private func showBurstToast(panel p: NSPanel, leadText: String, previewText: String) {
    let leadFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
    let bodyFont = NSFont.systemFont(ofSize: 12, weight: .regular)
    let leadW = (leadText as NSString).size(withAttributes: [.font: leadFont]).width
    let subW = previewText.isEmpty ? 0 : min(160, (previewText as NSString).size(withAttributes: [.font: bodyFont]).width + 8)
    let w = min(320, max(126, ceil(leadW + subW + 46)))
    let h: CGFloat = 38

    let (glassHost, glassInner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: w, height: h), cornerRadius: 19, fallbackMaterial: .hudWindow)
    let hit = MicroToastView(frame: glassInner.bounds)
    hit.autoresizingMask = [.width, .height]
    hit.onClick = { [weak self] in
      self?.toastFocusQuietUntil = .distantPast
      self?.microToastAction = nil
      self?.dismissMicroToast(immediate: true)
      self?.showWindow()
    }
    hit.onHoverChange = { [weak self] hovering in
      guard let self, !self.microToastSwiping else { return }
      self.microToastHovered = hovering
      if hovering { self.microToastTimer?.invalidate() } else { self.scheduleMicroToastDismiss(delay: 1.4) }
    }
    attachToastSwipeHandlers(to: hit, isBurst: true)

    let dot = NSView(frame: NSRect(x: 14, y: (h - 7) / 2, width: 7, height: 7))
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 3.5
    dot.layer?.backgroundColor = toastSeverityColor(isAlert: false, isSuggestion: false).cgColor
    hit.addSubview(dot)

    let titleW = ceil(leadW) + 2
    let titleLbl = NSTextField(labelWithString: leadText)
    titleLbl.font = leadFont
    titleLbl.textColor = .labelColor
    titleLbl.lineBreakMode = .byTruncatingTail
    titleLbl.frame = NSRect(x: 28, y: (h - 17) / 2, width: min(titleW, w - 42), height: 17)
    hit.addSubview(titleLbl)

    if !previewText.isEmpty {
      let bx = 28 + titleLbl.frame.width + 6
      if bx < w - 24 {
        let bodyLbl = NSTextField(labelWithString: previewText)
        bodyLbl.font = bodyFont
        bodyLbl.textColor = .secondaryLabelColor
        bodyLbl.lineBreakMode = .byTruncatingTail
        bodyLbl.frame = NSRect(x: bx, y: (h - 15) / 2, width: max(0, w - bx - 14), height: 15)
        hit.addSubview(bodyLbl)
      }
    }
    glassInner.addSubview(hit)
    captureToastAnchor(fallbackWidth: w)
    presentMicroToast(p, content: glassHost, frame: toastPanelFrame(width: w, height: h))
  }

  private func stackLine(for rec: ToastRecord) -> NSAttributedString {
    let color = toastSeverityColor(isAlert: rec.isAlert, isSuggestion: rec.isSuggestion)
    var summary = rec.title
    if rec.agent != "MIM", summary.lowercased().hasPrefix(rec.agent.lowercased()) {
      summary = String(summary.dropFirst(rec.agent.count)).trimmingCharacters(in: .whitespaces)
    }
    if summary.isEmpty { summary = rec.body }
    let s = NSMutableAttributedString(string: "● ", attributes: [.font: NSFont.systemFont(ofSize: 9, weight: .bold), .foregroundColor: color, .baselineOffset: 1])
    s.append(NSAttributedString(string: rec.agent, attributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .semibold), .foregroundColor: NSColor.labelColor]))
    let tail = (summary.isEmpty ? "" : " · " + summary) + " · " + rec.timeLabel
    s.append(NSAttributedString(string: tail, attributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .regular), .foregroundColor: NSColor.secondaryLabelColor]))
    let para = NSMutableParagraphStyle()
    para.lineBreakMode = .byTruncatingTail
    s.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: s.length))
    return s
  }

  private func promoteStackedToast(atHistoryIndex idx: Int) {
    let targetIdx = idx + 1
    guard targetIdx < recentToasts.count, let p = microToast else { return }
    let picked = recentToasts.remove(at: targetIdx)
    recentToasts.insert(picked, at: 0)
    playMicroSound("tap")
    microToastTimer?.invalidate()

    let actionLabel = configureToastAction(for: picked.action)
    let history = Array(recentToasts.dropFirst().prefix(2))
    showDiscToast(
      panel: p,
      title: picked.title,
      body: picked.body,
      agent: picked.agent,
      timeLabel: picked.timeLabel,
      actionLabel: actionLabel,
      isAlert: picked.isAlert,
      isSuggestion: picked.isSuggestion,
      history: history,
      startExpanded: true,
      transition: .swapFrom(idx)
    )
  }

  private func showDiscToast(panel p: NSPanel, title: String, body: String, agent: String, timeLabel: String,
                             actionLabel: String?, isAlert: Bool, isSuggestion: Bool, history: [ToastRecord],
                             startExpanded: Bool = false, transition: ToastTransition? = nil) {
    let hasAction = actionLabel?.isEmpty == false
    let severity = toastSeverityColor(isAlert: isAlert, isSuggestion: isSuggestion)
    let restW: CGFloat = hasAction ? 368 : 328
    let expW: CGFloat = hasAction ? 368 : 356
    let restH: CGFloat = 40
    let textX: CGFloat = 42

    let titleFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
    let bodyFont = NSFont.systemFont(ofSize: 12, weight: .regular)
    let actionFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
    let countFont = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)

    // Expanded drawer: whole-word 2-line body, then a 26pt footer row.
    let bodyWExpanded = expW - textX - 14
    let fitted = fitToastBody(body, font: bodyFont, width: bodyWExpanded - 4, maxLines: 2)
    let bodyY: CGFloat = 38
    let footerY: CGFloat = fitted.height > 0 ? bodyY + fitted.height + 6 : bodyY
    let expH = ceil(footerY + 26 + 6)

    // Surfaces (back to front): older stack pill, newer stack pill, top card, cue rim.
    let stage = MicroToastView(frame: NSRect(x: 0, y: 0, width: restW, height: restH))
    var stack: [NSView] = []
    var stackLabels: [NSView] = []
    for rec in history {
      let (host, inner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: restW, height: 30), cornerRadius: 15, fallbackMaterial: .hudWindow)
      host.autoresizingMask = []
      let lbl = NSTextField(labelWithAttributedString: stackLine(for: rec))
      lbl.lineBreakMode = .byTruncatingTail
      lbl.frame = NSRect(x: 12, y: 7, width: restW - 36, height: 16)
      lbl.autoresizingMask = [.width]
      lbl.alphaValue = 0 // never let clipped letters peek out at rest
      inner.addSubview(lbl)
      let chev = NSTextField(labelWithString: "›")
      chev.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
      chev.textColor = .tertiaryLabelColor
      chev.alignment = .right
      chev.frame = NSRect(x: restW - 22, y: 6, width: 12, height: 16)
      chev.autoresizingMask = [.minXMargin]
      chev.alphaValue = 0
      inner.addSubview(chev)
      stack.append(host)
      stackLabels.append(lbl)
      stackLabels.append(chev)
    }
    for host in stack.reversed() { stage.addSubview(host) }

    let (card, cardInner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: restW, height: restH), cornerRadius: 20, fallbackMaterial: .hudWindow)
    card.autoresizingMask = []
    stage.addSubview(card)

    let content = ToastStageView(frame: cardInner.bounds)
    content.autoresizingMask = [.width, .height]
    content.wantsLayer = true
    content.layer?.masksToBounds = true
    cardInner.addSubview(content)

    // Left: 24pt circular agent disc with an 8pt severity dot at its bottom-right.
    let spec = toastBadgeSpec(forAgent: agent)
    let disc = ToastStageView(frame: NSRect(x: 8, y: 8, width: 24, height: 24))
    disc.wantsLayer = true
    disc.layer?.cornerRadius = 12
    disc.layer?.backgroundColor = spec.bg.cgColor
    if let border = spec.border {
      disc.layer?.borderWidth = 0.75
      disc.layer?.borderColor = border.cgColor
    }
    if let glyph = spec.glyph {
      let gf = NSFont.monospacedSystemFont(ofSize: glyph.count > 1 ? 9.5 : 11.5, weight: .bold)
      let lh = ceil(gf.ascender - gf.descender) + 1
      let gl = NSTextField(labelWithString: glyph)
      gl.font = gf
      gl.textColor = spec.fg
      gl.alignment = .center
      gl.frame = NSRect(x: 0, y: (24 - lh) / 2, width: 24, height: lh)
      disc.addSubview(gl)
    } else {
      disc.addSubview(AimMarkView(frame: NSRect(x: 5, y: 5, width: 14, height: 14)))
    }
    content.addSubview(disc)

    let dot = NSView(frame: NSRect(x: 25, y: 25, width: 8, height: 8))
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = severity.cgColor
    dot.layer?.borderWidth = 1.5
    dot.layer?.borderColor = NSColor.windowBackgroundColor.withAlphaComponent(0.9).cgColor
    content.addSubview(dot)

    // Right cap: B3 nested action pill (clickable at rest) or B2 "+N" history count.
    var titleRight = restW - 14
    if hasAction, let label = actionLabel {
      let capW = min(170, ceil((label as NSString).size(withAttributes: [.font: actionFont]).width) + 24)
      let btn = NSButton(frame: NSRect(x: restW - 6 - capW, y: 6, width: capW, height: 28))
      btn.isBordered = false
      btn.bezelStyle = .regularSquare
      btn.wantsLayer = true
      btn.layer?.cornerRadius = 14
      btn.layer?.cornerCurve = .continuous
      btn.layer?.backgroundColor = severity.cgColor
      let para = NSMutableParagraphStyle()
      para.alignment = .center
      para.lineBreakMode = .byTruncatingTail
      btn.attributedTitle = NSAttributedString(string: label, attributes: [.font: actionFont, .foregroundColor: NSColor.white, .paragraphStyle: para])
      btn.setAccessibilityLabel(label)
      btn.target = self
      btn.action = #selector(microToastActionClicked)
      btn.autoresizingMask = [.minXMargin]
      content.addSubview(btn)
      titleRight = btn.frame.minX - 8
    } else if !history.isEmpty {
      let countText = "+\(history.count)"
      let pillW = max(28, ceil((countText as NSString).size(withAttributes: [.font: countFont]).width) + 14)
      let pill = ToastStageView(frame: NSRect(x: restW - 9 - pillW, y: 9, width: pillW, height: 22))
      pill.wantsLayer = true
      pill.layer?.cornerRadius = 11
      pill.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
      pill.autoresizingMask = [.minXMargin]
      let cl = NSTextField(labelWithString: countText)
      cl.font = countFont
      cl.textColor = .secondaryLabelColor
      cl.alignment = .center
      cl.frame = NSRect(x: 0, y: 3, width: pillW, height: 16)
      pill.addSubview(cl)
      pill.setAccessibilityLabel("\(history.count) earlier notices")
      content.addSubview(pill)
      titleRight = pill.frame.minX - 8
    }

    let titleLbl = NSTextField(labelWithString: title)
    titleLbl.font = titleFont
    titleLbl.textColor = .labelColor
    titleLbl.lineBreakMode = .byTruncatingTail
    titleLbl.frame = NSRect(x: textX, y: 11, width: max(40, titleRight - textX), height: 18)
    titleLbl.autoresizingMask = [.width]
    content.addSubview(titleLbl)

    // Expanded-only drawer content, laid out at rest width and stretched by autoresizing.
    var expandedOnly: [NSView] = []
    if fitted.height > 0 {
      let bodyLbl = NSTextField(wrappingLabelWithString: fitted.text)
      bodyLbl.font = bodyFont
      bodyLbl.textColor = .secondaryLabelColor
      bodyLbl.maximumNumberOfLines = 2
      bodyLbl.lineBreakMode = .byWordWrapping
      bodyLbl.frame = NSRect(x: textX, y: bodyY, width: bodyWExpanded - (expW - restW), height: fitted.height + 2)
      bodyLbl.autoresizingMask = [.width]
      content.addSubview(bodyLbl)
      expandedOnly.append(bodyLbl)
    }

    let meta = NSTextField(labelWithString: "\(agent) · \(timeLabel)")
    meta.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .regular)
    meta.textColor = .tertiaryLabelColor
    meta.lineBreakMode = .byTruncatingTail
    meta.frame = NSRect(x: textX, y: footerY + 6, width: restW - textX - 44, height: 14)
    meta.autoresizingMask = [.width]
    content.addSubview(meta)
    expandedOnly.append(meta)

    let closeBtn = NSButton(frame: NSRect(x: restW - 8 - 24, y: footerY + 1, width: 24, height: 24))
    closeBtn.isBordered = false
    closeBtn.bezelStyle = .regularSquare
    closeBtn.imagePosition = .imageOnly
    closeBtn.wantsLayer = true
    closeBtn.layer?.cornerRadius = 12
    closeBtn.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.07).cgColor
    if let xImg = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss") {
      closeBtn.image = xImg.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 9.5, weight: .semibold))
    } else {
      closeBtn.title = "×"
    }
    closeBtn.contentTintColor = .secondaryLabelColor
    closeBtn.setAccessibilityLabel("Dismiss")
    closeBtn.target = self
    closeBtn.action = #selector(microToastCloseClicked)
    closeBtn.autoresizingMask = [.minXMargin]
    content.addSubview(closeBtn)
    expandedOnly.append(closeBtn)

    for v in expandedOnly {
      v.alphaValue = 0
      v.isHidden = true
    }

    // Cue rim: 1px severity border; two slow breaths on arrival, then rests quietly.
    let rim = ToastRimView(frame: card.frame)
    rim.wantsLayer = true
    rim.layer?.borderWidth = 1
    rim.layer?.borderColor = severity.cgColor
    rim.layer?.cornerRadius = 20
    rim.layer?.cornerCurve = .continuous
    stage.addSubview(rim)
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    if reduceMotion {
      rim.alphaValue = 0.38
    } else {
      rim.alphaValue = 0.22
      let breath = CAKeyframeAnimation(keyPath: "opacity")
      breath.values = [0.55, 0.18, 0.55, 0.18, 0.22]
      breath.keyTimes = [0, 0.25, 0.5, 0.75, 1]
      breath.duration = 1.8 * 4
      breath.timingFunctions = Array(repeating: CAMediaTimingFunction(name: .easeInEaseOut), count: 4)
      rim.layer?.add(breath, forKey: "cueBreath")
    }

    stage.onClickPoint = { [weak self] pt in
      guard let self else { return }
      if self.microToastExpanded, let L = self.discToast {
        for (i, s) in L.stack.enumerated() {
          if s.frame.contains(pt) {
            self.promoteStackedToast(atHistoryIndex: i)
            return
          }
        }
      }
      self.toastFocusQuietUntil = .distantPast
      self.microToastAction = nil
      self.dismissMicroToast(immediate: true)
      self.showWindow()
    }
    stage.onHoverChange = { [weak self] hovering in
      guard let self, !self.microToastSwiping else { return }
      self.microToastHovered = hovering
      if hovering {
        self.microToastTimer?.invalidate()
        self.setMicroToastExpanded(true, animated: true)
      } else {
        self.setMicroToastExpanded(false, animated: true)
        self.scheduleMicroToastDismiss(delay: self.microToastAction != nil ? 2.0 : 1.4)
      }
    }
    attachToastSwipeHandlers(to: stage, isBurst: false)

    let layout = DiscToastLayout(
      restWidth: restW, expandedWidth: expW, restCardHeight: restH, expandedCardHeight: expH,
      stage: stage, card: card, rim: rim, stack: stack, stackLabels: stackLabels, expandedOnly: expandedOnly
    )
    discToast = layout
    microToastExpanded = startExpanded
    if startExpanded {
      microToastHovered = true
      expandedOnly.forEach { $0.isHidden = false }
      stage.seedHovering()
    }
    let g = discToastGeometry(layout, expanded: startExpanded)
    applyDiscToastGeometry(layout, g, expanded: startExpanded, animated: false, panel: nil)
    stage.frame = NSRect(origin: .zero, size: g.size)
    if !startExpanded { captureToastAnchor(fallbackWidth: restW) }
    let targetFrame = toastPanelFrame(width: g.size.width, height: g.size.height)

    // Spatial continuity transitions:
    // - swapFrom(idx): clicked pill rises UP into top card while displaced top glides DOWN into stack[0].
    // - popTop: swiped top card is gone; previous stack[0] rises UP into top card, remaining stack shifts UP.
    // - removeStack(idx): swiped stacked pill is gone; top card stays anchored while lower stack glides UP.
    if let tr = transition, p.isVisible, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      switch tr {
      case .swapFrom(let fromIdx):
        let riseY: CGFloat = fromIdx == 0 ? 44 : 76
        let startCardFrame = NSRect(x: 8, y: riseY, width: max(120, g.card.width - 16), height: g.card.height)
        card.frame = startCardFrame
        card.alphaValue = 0.25
        rim.frame = startCardFrame
        rim.alphaValue = 0.85
        if !stack.isEmpty {
          let oldTopStart = NSRect(x: 4, y: 12, width: max(120, g.stack[0].frame.width - 8), height: g.stack[0].frame.height)
          stack[0].frame = oldTopStart
          stack[0].alphaValue = 0.35
        }
        if fromIdx == 1, stack.count > 1 {
          let shiftStart = NSRect(x: g.stack[1].frame.origin.x, y: max(18, g.stack[1].frame.origin.y - 28), width: g.stack[1].frame.width, height: g.stack[1].frame.height)
          stack[1].frame = shiftStart
          stack[1].alphaValue = 0.35
        }
      case .popTop:
        let startCardFrame = NSRect(x: 4, y: 42, width: max(120, g.card.width - 8), height: g.card.height)
        card.frame = startCardFrame
        card.alphaValue = 0.35
        rim.frame = startCardFrame
        rim.alphaValue = 0.72
        if !stack.isEmpty {
          stack[0].frame = g.stack[0].frame.offsetBy(dx: 0, dy: 34)
          stack[0].alphaValue = 0.55
        }
      case .removeStack(let removedIdx):
        if removedIdx == 0, !stack.isEmpty {
          stack[0].frame = g.stack[0].frame.offsetBy(dx: 0, dy: 34)
          stack[0].alphaValue = 0.75
        }
      }

      p.contentView = stage
      p.orderFrontRegardless()
      NSAnimationContext.runAnimationGroup({ c in
        c.duration = transitionDuration(for: tr)
        c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
        p.animator().setFrame(targetFrame, display: true)
        card.animator().frame = g.card
        card.animator().alphaValue = 1.0
        rim.animator().frame = g.card
        rim.animator().alphaValue = 0.24
        for (i, s) in stack.enumerated() {
          s.animator().frame = g.stack[i].frame
          s.animator().alphaValue = g.stack[i].alpha
        }
      }, completionHandler: {
        p.invalidateShadow()
      })
    } else {
      presentMicroToast(p, content: stage, frame: targetFrame)
    }
  }

  private func transitionDuration(for tr: ToastTransition) -> TimeInterval {
    switch tr {
    case .swapFrom: return 0.30
    case .popTop: return 0.26
    case .removeStack: return 0.22
    }
  }

  private struct DiscToastGeometry {
    let size: NSSize
    let card: NSRect
    let stack: [(frame: NSRect, alpha: CGFloat, radius: CGFloat)]
  }

  // Rest: stack pills tuck 7pt / 13pt under the card. Hover: card grows down, pills fan out below it.
  private func discToastGeometry(_ L: DiscToastLayout, expanded: Bool) -> DiscToastGeometry {
    let w = expanded ? L.expandedWidth : L.restWidth
    let cardH = expanded ? L.expandedCardHeight : L.restCardHeight
    var stack: [(frame: NSRect, alpha: CGFloat, radius: CGFloat)] = []
    for i in 0..<L.stack.count {
      if expanded {
        stack.append(i == 0
          ? (NSRect(x: 0, y: cardH + 7, width: w, height: 30), 0.96, 14)
          : (NSRect(x: 5, y: cardH + 43, width: w - 10, height: 30), 0.85, 14))
      } else {
        stack.append(i == 0
          ? (NSRect(x: 11, y: cardH - 23, width: w - 22, height: 30), 0.72, 15)
          : (NSRect(x: 22, y: cardH - 17, width: w - 44, height: 30), 0.45, 15))
      }
    }
    let h = max(cardH, stack.map { $0.frame.maxY }.max() ?? 0)
    return DiscToastGeometry(size: NSSize(width: w, height: ceil(h)), card: NSRect(x: 0, y: 0, width: w, height: cardH), stack: stack)
  }

  private func applyDiscToastGeometry(_ L: DiscToastLayout, _ g: DiscToastGeometry, expanded: Bool, animated: Bool, panel: NSPanel?) {
    let radius: CGFloat = expanded ? 18 : 20
    updateGlassCornerRadius(L.card, to: radius)
    L.rim?.layer?.cornerRadius = radius
    for (i, s) in L.stack.enumerated() { updateGlassCornerRadius(s, to: g.stack[i].radius) }
    func set(_ v: NSView?, frame: NSRect) { if animated { v?.animator().frame = frame } else { v?.frame = frame } }
    func fade(_ v: NSView, _ a: CGFloat) { if animated { v.animator().alphaValue = a } else { v.alphaValue = a } }
    if let p = panel {
      let target = toastPanelFrame(width: g.size.width, height: g.size.height)
      if animated { p.animator().setFrame(target, display: true) } else { p.setFrame(target, display: true) }
    }
    set(L.card, frame: g.card)
    set(L.rim, frame: g.card)
    for (i, s) in L.stack.enumerated() {
      set(s, frame: g.stack[i].frame)
      fade(s, g.stack[i].alpha)
    }
    L.stackLabels.forEach { fade($0, expanded ? 1 : 0) }
    L.expandedOnly.forEach { fade($0, expanded ? 1 : 0) }
  }

  // Hover morph: the top edge stays locked under the menu bar; everything grows strictly downward.
  private func setMicroToastExpanded(_ expanded: Bool, animated: Bool) {
    guard let p = microToast, p.isVisible, let L = discToast, expanded != microToastExpanded else { return }
    microToastExpanded = expanded
    let g = discToastGeometry(L, expanded: expanded)
    if expanded { L.expandedOnly.forEach { $0.isHidden = false } }
    if !animated || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      applyDiscToastGeometry(L, g, expanded: expanded, animated: false, panel: p)
      if !expanded { L.expandedOnly.forEach { $0.isHidden = true } }
      p.invalidateShadow()
      return
    }
    NSAnimationContext.runAnimationGroup({ c in
      c.duration = expanded ? 0.24 : 0.18
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
      self.applyDiscToastGeometry(L, g, expanded: expanded, animated: true, panel: p)
    }, completionHandler: { [weak self] in
      p.invalidateShadow()
      guard let self, self.microToastExpanded == expanded, !expanded else { return }
      L.expandedOnly.forEach { $0.isHidden = true }
    })
  }

  // MARK: Staging preview helpers

  private func seedPreviewToastHistory() {
    let now = Date()
    let claudeAt = now.addingTimeInterval(-3 * 60)
    let agyAt = now.addingTimeInterval(-6 * 60)
    recentToasts = [
      ToastRecord(noticeId: "preview_claude", title: "Claude suggested diff review", body: "3 modified files in aim2 ready for a quick second opinion.", agent: "Claude", isAlert: false, isSuggestion: true, timeLabel: Self.toastClock.string(from: claudeAt), at: claudeAt,
                  action: ["label": "Review ↗", "endpoint": "preview:review", "payload": [String: Any]()]),
      ToastRecord(noticeId: "preview_agy", title: "Antigravity verified E2E keys", body: "All 3 local homes checked in with zero errors.", agent: "Antigravity", isAlert: false, isSuggestion: false, timeLabel: Self.toastClock.string(from: agyAt), at: agyAt, action: nil),
    ]
  }

  @objc func previewToastActionable() {
    seedPreviewToastHistory()
    showMicroToast(
      title: "Codex finished in aim2",
      body: "Completed in 42s · bound session ready to inspect.",
      action: ["label": "Open Terminal ↗", "endpoint": "preview:terminal", "payload": [String: Any]()],
      noticeId: "preview_codex",
      bypassFocusQuiet: true
    )
  }

  @objc func previewToastInfo() {
    seedPreviewToastHistory()
    showMicroToast(
      title: "Claude quota reset",
      body: "5h limit cleared · all agents answering normally.",
      action: nil,
      noticeId: "preview_quota",
      bypassFocusQuiet: true
    )
  }

  // Fit text into `maxLines` by dropping whole words (never a mid-word ellipsis).
  private func fitToastBody(_ text: String, font: NSFont, width: CGFloat, maxLines: Int) -> (text: String, height: CGFloat) {
    guard !text.isEmpty else { return ("", 0) }
    let lineH = ceil(font.ascender - font.descender + font.leading)
    let maxH = lineH * CGFloat(maxLines) + 1
    func measure(_ s: String) -> CGFloat {
      ceil((s as NSString).boundingRect(
        with: NSSize(width: width, height: .greatestFiniteMagnitude),
        options: [.usesLineFragmentOrigin, .usesFontLeading],
        attributes: [.font: font]
      ).height)
    }
    let full = measure(text)
    if full <= maxH { return (text, full) }
    var words = text.split(separator: " ").map(String.init)
    while words.count > 1 {
      words.removeLast()
      let base = words.joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: " ,;:.-–—"))
      let candidate = base + "…"
      let h = measure(candidate)
      if h <= maxH { return (candidate, h) }
    }
    return (text, maxH)
  }

  private func scheduleMicroToastDismiss(delay: TimeInterval) {
    microToastTimer?.invalidate()
    microToastTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
      guard let self, !self.microToastHovered, !self.microToastSwiping else { return }
      self.dismissMicroToast(immediate: false)
    }
  }

  func dismissMicroToast(immediate: Bool) {
    microToastTimer?.invalidate()
    microToastTimer = nil
    microToastExpanded = false
    microToastSwiping = false
    restoreSwipeRunwayIfNeeded()
    guard let p = microToast, p.isVisible else { return }
    if immediate || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      p.orderOut(nil)
      p.alphaValue = 1
      return
    }
    let up = NSPoint(x: p.frame.origin.x, y: p.frame.origin.y + 6)
    NSAnimationContext.runAnimationGroup({ c in
      c.duration = 0.18
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
      p.animator().alphaValue = 0
      p.animator().setFrameOrigin(up)
    }, completionHandler: {
      if p.alphaValue < 0.05 {
        p.orderOut(nil)
        p.alphaValue = 1
      }
    })
  }

  func showWindow(query: String = "embedded=1&drop=1", triggerReport: Bool = false, animated: Bool = true) {
    toastFocusQuietUntil = .distantPast
    hidePill()
    let created = (win == nil)
    let winW: CGFloat = 740, winH: CGFloat = 512
    if win == nil {
      let w = DropPanel(contentRect: NSRect(x: 0, y: 0, width: winW, height: winH), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      w.isFloatingPanel = true; w.level = .statusBar; w.backgroundColor = .clear; w.isOpaque = false; w.hasShadow = true; w.isReleasedWhenClosed = false
      w.onCancel = { [weak self] in self?.hideDrop() }
      let (host, inner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: winW, height: winH), cornerRadius: 22, fallbackMaterial: .hudWindow)
      let v = web(query, inner.bounds); v.autoresizingMask = [.width, .height]; inner.addSubview(v)
      w.contentView = host; w.invalidateShadow(); win = w
    }
    guard let w = win else { return }
    if triggerReport && !created, let v = webViewIn(w) {
      v.evaluateJavaScript("window.dispatchEvent(new CustomEvent('aim-open-report'))", completionHandler: nil)
    }
    if w.isVisible { w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return }
    guard let b = item.button, let bw = b.window else { return }
    let r = bw.convertToScreen(b.convert(b.bounds, to: nil)), vf = bw.screen?.visibleFrame ?? .zero
    let targetX = max(vf.minX + 8, min(r.midX - winW / 2, vf.maxX - winW - 8))
    let targetY = r.minY - winH - 8
    if !animated {
      w.setFrameOrigin(NSPoint(x: targetX, y: targetY))
      w.alphaValue = 1
      w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
    } else {
      let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
      w.setFrameOrigin(NSPoint(x: targetX, y: reduceMotion ? targetY : targetY + 6))
      w.alphaValue = 0; w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
      NSAnimationContext.runAnimationGroup { c in
        c.duration = reduceMotion ? 0.12 : 0.16
        c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
        w.animator().alphaValue = 1
        if !reduceMotion { w.animator().setFrameOrigin(NSPoint(x: targetX, y: targetY)) }
      }
    }
    if outside == nil { outside = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in self?.hideDrop() } }
  }

  func hideDrop() { win?.orderOut(nil); if let o = outside { NSEvent.removeMonitor(o); outside = nil } }

  func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply {
    if let o = outside { NSEvent.removeMonitor(o); outside = nil }
    win?.orderOut(nil); pill?.orderOut(nil); spotlight?.orderOut(nil)
    if isPreviewSetup || isStaging { return .terminateNow }
    if pendingUpdateVersion != nil || fm.fileExists(atPath: appDir + "/staged/pending.json") {
      var r = URLRequest(url: URL(string: base + "/api/update/apply")!)
      r.httpMethod = "POST"; r.timeoutInterval = 4
      r.setValue(ensureToken(), forHTTPHeaderField: "x-aim-token")
      r.setValue("application/json", forHTTPHeaderField: "content-type")
      r.httpBody = try? JSONSerialization.data(withJSONObject: ["relaunch": false, "reason": "app_quit"])
      let sem = DispatchSemaphore(value: 0)
      URLSession.shared.dataTask(with: r) { _, _, _ in sem.signal() }.resume()
      _ = sem.wait(timeout: .now() + 4)
    }
    return .terminateNow
  }

  func applicationWillTerminate(_ n: Notification) {
    unregisterHotkey()
    if let ref = spotlightHotKeyRef {
      UnregisterEventHotKey(ref)
      spotlightHotKeyRef = nil
    }
    if let h = hotKeyHandlerRef {
      RemoveEventHandler(h)
      hotKeyHandlerRef = nil
    }
  }

  @objc func togglePill() {
    if let p = pill, p.isVisible { hidePill(); return }
    if pill == nil {
      let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 420, height: 112), styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
      p.isFloatingPanel = true; p.level = .statusBar; p.backgroundColor = .clear; p.isOpaque = false; p.hasShadow = true
      let (host, inner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: 420, height: 112), cornerRadius: 20, fallbackMaterial: .hudWindow)
      let v = web("view=pill", inner.bounds); v.autoresizingMask = [.width, .height]; inner.addSubview(v)
      p.contentView = host; pill = p
    }
    guard let p = pill, let b = item.button, let bw = b.window else { return }
    let r = bw.convertToScreen(b.convert(b.bounds, to: nil))
    let targetX = min(r.midX - 210, (bw.screen?.visibleFrame.maxX ?? r.maxX) - 428)
    let targetY = r.minY - 120
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    p.setFrameOrigin(NSPoint(x: targetX, y: reduceMotion ? targetY : targetY + 5))
    p.alphaValue = 0; p.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { c in
      c.duration = reduceMotion ? 0.12 : 0.16
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
      p.animator().alphaValue = 1
      if !reduceMotion { p.animator().setFrameOrigin(NSPoint(x: targetX, y: targetY)) }
    }
    if let m = outside { NSEvent.removeMonitor(m); outside = nil }
    outside = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in self?.hidePill() }
  }

  func hidePill() { pill?.orderOut(nil); if win?.isVisible != true, let o = outside { NSEvent.removeMonitor(o); outside = nil } }

  func call(_ path: String, _ body: [String: Any]? = nil, _ done: @escaping ([String: Any]?) -> Void) {
    var r = URLRequest(url: URL(string: base + path)!); r.setValue(ensureToken(), forHTTPHeaderField: "x-aim-token")
    if let body { r.httpMethod = "POST"; r.httpBody = try? JSONSerialization.data(withJSONObject: body); r.setValue("application/json", forHTTPHeaderField: "content-type") }
    URLSession.shared.dataTask(with: r) { d, _, _ in done(d.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) }.resume()
  }

  var sseClient: TraySSEClient?
  func startTraySSE() {
    let client = TraySSEClient(baseURL: base, tokenProvider: { [weak self] in self?.ensureToken() ?? "" }) { [weak self] in
      self?.refresh()
    }
    sseClient = client
    client.start()
  }

  func refresh() {
    call("/api/tray") { s in DispatchQueue.main.async {
      guard let s else { self.lastConnected = false; self.updateTrayButton(connected: false, heldCount: 0); return }
      let held = s["held"] as? [[String: Any]] ?? []
      let connected = s["connected"] as? Bool ?? false
      self.lastConnected = connected
      if let h = s["handle"] as? String, !h.isEmpty { self.lastHandle = h }
      self.pendingUpdateVersion = (s["pending_update"] as? [String: Any])?["version"] as? String
      self.updateTrayButton(connected: connected, heldCount: held.count)
      for h in held {
        guard let id = h["id"] as? String, !self.notified.contains(id) else { continue }
        self.notified.insert(id)
        let c = UNMutableNotificationContent()
        if (h["kind"] as? String) == "outgoing" {
          c.title = "Send to @\(h["to"] as? String ?? "someone")?"
          c.body = (h["file"] as? String).map { "Your agent wants to send \($0). Nothing leaves until you approve." } ?? "Your agent wants to send a message. Nothing leaves until you approve."
        } else {
          let flagged = (h["flagged"] as? Bool) ?? false
          c.title = (flagged ? "⚠︎ Flagged: " : "") + "@\(h["from"] as? String ?? "someone") messaged your \(h["to"] as? String ?? "") agent"
          c.body = flagged ? "This message looks like it is trying to instruct your agent. Decline unless you know the sender." : "Approve to let it reply. Nothing is sent until you do."
        }
        c.categoryIdentifier = "held"; c.userInfo = ["id": id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: c, trigger: nil)) { err in self.write("posted \(id) err=\(err?.localizedDescription ?? "none")") }
      }
      for n in (s["notices"] as? [[String: Any]] ?? []).reversed() {
        guard let id = n["id"] as? String, !self.notified.contains(id) else { continue }
        self.notified.insert(id)
        if (n["at"] as? Double ?? 0) / 1000 < self.started { continue }
        let title = n["title"] as? String ?? "MIM"
        let body = n["body"] as? String ?? ""
        let action = n["action"] as? [String: Any]
        if self.win?.isVisible != true {
          self.showMicroToast(title: title, body: body, action: action, noticeId: id)
        }
        self.write("microtoast \(id)")
      }
    } }
  }

  func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    if let id = r.notification.request.content.userInfo["id"] as? String, ["approve", "decline"].contains(r.actionIdentifier) {
      write("action \(r.actionIdentifier) \(id)")
      call("/api/decide", ["id": id, "verdict": r.actionIdentifier]) { _ in self.refresh() }
    } else { DispatchQueue.main.async { self.showWindow() } }
    done()
  }
  func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) { done([.banner, .sound]) }
}

final class TraySSEClient: NSObject, URLSessionDataDelegate {
  private let baseURL: String
  private let tokenProvider: () -> String
  private let onEvent: () -> Void
  private var session: URLSession?
  private var task: URLSessionDataTask?
  private var buffer = Data()
  private var debounceWork: DispatchWorkItem?
  private var reconnectWork: DispatchWorkItem?

  init(baseURL: String, tokenProvider: @escaping () -> String, onEvent: @escaping () -> Void) {
    self.baseURL = baseURL
    self.tokenProvider = tokenProvider
    self.onEvent = onEvent
    super.init()
  }

  func start() {
    let cfg = URLSessionConfiguration.default
    cfg.timeoutIntervalForRequest = 3600
    cfg.timeoutIntervalForResource = 86400
    session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    connect()
  }

  private func connect() {
    task?.cancel()
    buffer.removeAll(keepingCapacity: true)
    let tok = tokenProvider().addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
    guard !tok.isEmpty, let url = URL(string: "\(baseURL)/api/stream?t=\(tok)") else {
      scheduleReconnect()
      return
    }
    var req = URLRequest(url: url)
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let t = session?.dataTask(with: req)
    task = t
    t?.resume()
  }

  private func scheduleReconnect() {
    reconnectWork?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.connect() }
    reconnectWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: work)
  }

  private func triggerDebouncedRefresh() {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.debounceWork?.cancel()
      let work = DispatchWorkItem { [weak self] in self?.onEvent() }
      self.debounceWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    buffer.append(data)
    guard let chunk = String(data: buffer, encoding: .utf8) else {
      if buffer.count > 16384 { buffer.removeAll(keepingCapacity: true) }
      return
    }
    if chunk.contains("event: status") || chunk.contains("event: held") {
      triggerDebouncedRefresh()
    }
    if let lastNL = chunk.lastIndex(of: "\n") {
      let rem = String(chunk[chunk.index(after: lastNL)...])
      buffer = Data(rem.utf8)
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    scheduleReconnect()
  }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
