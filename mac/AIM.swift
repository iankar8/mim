import Cocoa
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
    let glass = NSGlassEffectView(frame: frame)
    glass.style = .regular
    glass.cornerRadius = cornerRadius
    let inner = NSView(frame: glass.bounds)
    inner.autoresizingMask = [.width, .height]
    glass.contentView = inner
    return (glass, inner)
  }
  let fx = VibrancyContainerView(frame: frame, material: fallbackMaterial, cornerRadius: cornerRadius)
  return (fx, fx)
}

func updateGlassCornerRadius(_ host: NSView?, to radius: CGFloat) {
  guard let host else { return }
  if #available(macOS 26.0, *), let glass = host as? NSGlassEffectView {
    glass.cornerRadius = radius
  } else {
    host.layer?.cornerRadius = radius
  }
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
  private let handleField = NSTextField()
  private let handlePreviewLabel = NSTextField(labelWithString: "")
  private let inviteField = NSTextField()
  private let bannerBox = NSView()
  private let bannerLabel = NSTextField(wrappingLabelWithString: "")
  private let submitBtn = NSButton(title: "Set up MIM", target: nil, action: nil)

  private let progressView = NSView()
  private let progressSpinner = NSProgressIndicator()
  private let progressTitle = NSTextField(labelWithString: "")
  private let progressSub = NSTextField(labelWithString: "This takes a few seconds.")

  private var activePane: NSView?
  private var agents: [String] = []
  private var didTrackNoAgents = false
  private var didTrackFoundAfterInstall = false
  private var isSubmitting = false
  private var isProbing = false

  init(app: App, preview: Bool, onSuccess: @escaping () -> Void, onQuit: @escaping () -> Void) {
    self.app = app
    self.isPreview = preview
    self.onSuccess = onSuccess
    self.onQuit = onQuit

    let rect = NSRect(x: 0, y: 0, width: 440, height: 470)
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

    let handleHint = NSTextField(labelWithString: "your name on MIM")
    handleHint.translatesAutoresizingMaskIntoConstraints = false
    handleHint.font = .systemFont(ofSize: 11)
    handleHint.textColor = .secondaryLabelColor
    handleHint.alignment = .right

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

    let inviteHeader = NSTextField(labelWithString: "Invite code")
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

    handleField.nextKeyView = inviteField
    inviteField.nextKeyView = submitBtn
    submitBtn.nextKeyView = handleField

    formView.addSubview(detectedHeader)
    formView.addSubview(chipsStack)
    formView.addSubview(handleHeader)
    formView.addSubview(handleHint)
    formView.addSubview(handleField)
    formView.addSubview(handlePreviewLabel)
    formView.addSubview(inviteHeader)
    formView.addSubview(inviteField)
    formView.addSubview(bannerBox)
    formView.addSubview(submitBtn)

    NSLayoutConstraint.activate([
      detectedHeader.topAnchor.constraint(equalTo: formView.topAnchor),
      detectedHeader.leadingAnchor.constraint(equalTo: formView.leadingAnchor),

      chipsStack.topAnchor.constraint(equalTo: detectedHeader.bottomAnchor, constant: 6),
      chipsStack.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      chipsStack.heightAnchor.constraint(equalToConstant: 24),

      handleHeader.topAnchor.constraint(equalTo: chipsStack.bottomAnchor, constant: 16),
      handleHeader.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      handleHint.centerYAnchor.constraint(equalTo: handleHeader.centerYAnchor),
      handleHint.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      handleField.topAnchor.constraint(equalTo: handleHeader.bottomAnchor, constant: 5),
      handleField.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      handleField.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      handlePreviewLabel.topAnchor.constraint(equalTo: handleField.bottomAnchor, constant: 4),
      handlePreviewLabel.leadingAnchor.constraint(equalTo: formView.leadingAnchor, constant: 2),
      handlePreviewLabel.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      inviteHeader.topAnchor.constraint(equalTo: handlePreviewLabel.bottomAnchor, constant: 12),
      inviteHeader.leadingAnchor.constraint(equalTo: formView.leadingAnchor),

      inviteField.topAnchor.constraint(equalTo: inviteHeader.bottomAnchor, constant: 5),
      inviteField.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      inviteField.trailingAnchor.constraint(equalTo: formView.trailingAnchor),

      bannerBox.topAnchor.constraint(equalTo: inviteField.bottomAnchor, constant: 12),
      bannerBox.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      bannerBox.trailingAnchor.constraint(equalTo: formView.trailingAnchor),
      bannerBox.bottomAnchor.constraint(lessThanOrEqualTo: submitBtn.topAnchor, constant: -10),

      bannerLabel.topAnchor.constraint(equalTo: bannerBox.topAnchor, constant: 8),
      bannerLabel.bottomAnchor.constraint(equalTo: bannerBox.bottomAnchor, constant: -8),
      bannerLabel.leadingAnchor.constraint(equalTo: bannerBox.leadingAnchor, constant: 10),
      bannerLabel.trailingAnchor.constraint(equalTo: bannerBox.trailingAnchor, constant: -10),

      submitBtn.bottomAnchor.constraint(equalTo: formView.bottomAnchor),
      submitBtn.leadingAnchor.constraint(equalTo: formView.leadingAnchor),
      submitBtn.trailingAnchor.constraint(equalTo: formView.trailingAnchor)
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

    progressView.addSubview(progressSpinner)
    progressView.addSubview(progressTitle)
    progressView.addSubview(progressSub)

    NSLayoutConstraint.activate([
      progressSpinner.centerXAnchor.constraint(equalTo: progressView.centerXAnchor),
      progressSpinner.centerYAnchor.constraint(equalTo: progressView.centerYAnchor, constant: -24),

      progressTitle.topAnchor.constraint(equalTo: progressSpinner.bottomAnchor, constant: 14),
      progressTitle.leadingAnchor.constraint(equalTo: progressView.leadingAnchor),
      progressTitle.trailingAnchor.constraint(equalTo: progressView.trailingAnchor),

      progressSub.topAnchor.constraint(equalTo: progressTitle.bottomAnchor, constant: 4),
      progressSub.leadingAnchor.constraint(equalTo: progressView.leadingAnchor),
      progressSub.trailingAnchor.constraint(equalTo: progressView.trailingAnchor)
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

  private func rebuildChips() {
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
        app.agentDirs.insert(app.appDir, at: 0)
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

  @objc private func submitPressed() {
    guard !isSubmitting, let app else { return }
    let handle = normalizedHandle(handleField.stringValue)
    let invite = inviteField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    if handle.range(of: "^[a-z0-9_]{3,30}$", options: .regularExpression) == nil {
      showBanner("Handles are 3 to 30 lowercase letters, numbers or underscores.")
      window.makeFirstResponder(handleField)
      return
    }
    let placeholderHandles: Set<String> = ["yourname", "username", "yourhandle", "handle", "example", "your_name", "myhandle", "placeholder"]
    if placeholderHandles.contains(handle) {
      showBanner("Pick your own handle — \"\(handle)\" is just an example.")
      window.makeFirstResponder(handleField)
      return
    }
    if invite.range(of: "^AIM-[A-Z0-9]{4}-[A-Z0-9]{4}$", options: .regularExpression) == nil {
      showBanner("Invite codes look like AIM-XXXX-XXXX.")
      window.makeFirstResponder(inviteField)
      return
    }

    isSubmitting = true
    showBanner(nil)
    progressTitle.stringValue = "Creating @\(handle) and starting MIM…"
    progressSub.stringValue = "This takes a few seconds."
    progressSpinner.startAnimation(nil)
    showPane(progressView)

    if isPreview {
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.1) {
        self.isSubmitting = false
        self.progressSpinner.stopAnimation(nil)
        self.showBanner("Preview mode — simulated setup for @\(handle) without saving.", error: false)
        self.showPane(self.formView)
      }
      return
    }

    let selectedAgents = agents
    DispatchQueue.global(qos: .userInitiated).async {
      app.track("setup_submitted")
      app.installPayload()
      try? app.fm.createDirectory(atPath: app.dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try? app.fm.removeItem(atPath: app.dataDir + "/api.json")
      try? app.fm.removeItem(atPath: app.dataDir + "/daemon.err")
      let path = app.writeServicePlist(agents: selectedAgents, handle: handle, invite: invite)
      let uid = getuid()
      let nodeExists = app.fm.isExecutableFile(atPath: app.appDir + "/node")
      _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/com.aim2.home"])
      _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)", path])
      Thread.sleep(forTimeInterval: 0.4)
      _ = app.runToolOut("/bin/launchctl", ["enable", "gui/\(uid)/com.aim2.home"])
      var boot = app.runToolOut("/bin/launchctl", ["bootstrap", "gui/\(uid)", path])
      if boot.status != 0 {
        Thread.sleep(forTimeInterval: 0.8)
        _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/com.aim2.home"])
        Thread.sleep(forTimeInterval: 0.4)
        boot = app.runToolOut("/bin/launchctl", ["bootstrap", "gui/\(uid)", path])
      }
      _ = app.runToolOut("/bin/launchctl", ["kickstart", "-k", "gui/\(uid)/com.aim2.home"])
      var ok = false
      let deadline = Date().addingTimeInterval(40)
      while Date() < deadline {
        if app.fm.fileExists(atPath: app.dataDir + "/api.json") { ok = true; break }
        Thread.sleep(forTimeInterval: 0.25)
      }
      if ok {
        _ = app.writeServicePlist(agents: selectedAgents)
        app.fm.createFile(atPath: app.dataDir + "/secrets-installed", contents: nil)
        app.write("setup done for @\(handle)")
        app.track("setup_done")
        DispatchQueue.main.async {
          self.isSubmitting = false
          self.close()
          self.onSuccess()
        }
      } else {
        let daemonErr = (try? String(contentsOfFile: app.dataDir + "/daemon.err", encoding: .utf8))?.split(separator: "\n").suffix(3).joined(separator: " ") ?? ""
        let diag: String
        if !daemonErr.isEmpty {
          diag = daemonErr
        } else if !nodeExists {
          diag = "bundled node missing in ~/.aim2-app"
        } else if boot.status != 0 {
          let bOut = boot.out.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
          diag = "launchctl bootstrap exit \(boot.status)\(bOut.isEmpty ? "" : ": " + bOut)"
        } else {
          diag = "did not start (no daemon.err after 40s)"
        }
        _ = app.runToolOut("/bin/launchctl", ["bootout", "gui/\(uid)/com.aim2.home"])
        try? app.fm.removeItem(atPath: path)
        app.track("setup_failed", err: String(diag.suffix(120)))
        let hint = (boot.status == 125 || boot.status == 5) ? " Check System Settings → Login Items & Extensions to allow MIM in the background." : ""
        let note = "That didn't work: " + String(diag.prefix(200)) + hint
        DispatchQueue.main.async {
          self.isSubmitting = false
          self.progressSpinner.stopAnimation(nil)
          self.showBanner(note, error: true)
          self.showPane(self.formView)
        }
      }
    }
  }

  @objc private func quitPressed() {
    close()
    onQuit()
  }
}

final class MicroToastView: NSView {
  var onClick: (() -> Void)?
  var onHoverChange: ((Bool) -> Void)?
  private var trackingArea: NSTrackingArea?

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let ta = trackingArea { removeTrackingArea(ta) }
    let ta = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
    addTrackingArea(ta)
    trackingArea = ta
  }
  override func mouseEntered(with event: NSEvent) { NSCursor.pointingHand.set(); onHoverChange?(true) }
  override func mouseExited(with event: NSEvent) { NSCursor.arrow.set(); onHoverChange?(false) }
  override func mouseUp(with event: NSEvent) { onClick?() }
}

final class App: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, NSSoundDelegate {
  var onb: NSWindow?
  var item: NSStatusItem!
  var win: NSWindow?
  var pill: NSPanel?
  var spotlight: DropPanel?
  var microToast: NSPanel?
  var microToastTimer: Timer?
  var microToastHovered = false
  var microToastBurstAt: Double = 0
  var microToastBurstEmoji: String? = nil
  var microToastBurstSenders: [String] = []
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
  let base = "http://127.0.0.1:47811"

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
  var appDir: String { home + "/.aim2-app" }
  var dataDir: String { home + "/.aim2" }
  var payload: String? { let p = (Bundle.main.resourcePath ?? "") + "/aim"; return FileManager.default.fileExists(atPath: p + "/aim2-home.mjs") ? p : nil }
  let relay = "https://aim2-relay-stage.ian-208.workers.dev"
  let fm = FileManager.default

  func hasService() -> Bool {
    fm.fileExists(atPath: home + "/Library/LaunchAgents/com.aim2.home.plist") || fm.fileExists(atPath: home + "/Library/LaunchAgents/com.iankar.aim2-home.plist")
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
      // Strip macOS download quarantine xattrs so launchd can execute ~/.aim2-app/node cleanly.
      _ = runTool("/usr/bin/xattr", ["-cr", appDir])
      try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: appDir + "/node")
      write("payload installed \(bundled) (was \(current))")
    }
  }

  var agentDirs: [String] = []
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

  func probeShell(_ shell: String, _ args: [String], timeout: TimeInterval = 4) -> (paths: [String], timedOut: Bool) {
    guard fm.isExecutableFile(atPath: shell) else { return ([], false) }
    let p = Process(); p.launchPath = shell; p.arguments = args
    let out = Pipe(); p.standardInput = FileHandle.nullDevice; p.standardOutput = out; p.standardError = FileHandle.nullDevice
    var timedOut = false
    guard (try? p.run()) != nil else { return ([], false) }
    let deadline = Date().addingTimeInterval(timeout)
    while p.isRunning && Date() < deadline { usleep(50_000) }
    if p.isRunning { timedOut = true; p.terminate(); usleep(50_000) }
    let txt = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    var paths: [String] = []
    for raw in txt.split(separator: "\n") {
      let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if line.hasPrefix("/") {
        paths.append(line)
      } else if let r = line.range(of: "(/[^'\"\\s]+/(codex|claude|opencode|agy|node))\\b", options: .regularExpression) {
        // Handles aliases like: alias claude='/Users/.../.claude/local/claude'
        paths.append(String(line[r]))
      }
    }
    return (paths, timedOut)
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

    let hasBin = { (name: String) in dirs.contains { self.fm.isExecutableFile(atPath: $0 + "/" + name) } }
    var zshTmo = false
    // Only invoke login shell if codex, claude, opencode, or agy wasn't already found in fast paths.
    if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
      let cmd = "command -v codex 2>/dev/null; command -v claude 2>/dev/null; command -v opencode 2>/dev/null; command -v agy 2>/dev/null; command -v node 2>/dev/null"
      let r1 = probeShell("/bin/zsh", ["-lc", cmd], timeout: 4)
      zshTmo = r1.timedOut
      for p in r1.paths { dirs.insert((p as NSString).deletingLastPathComponent, at: 0) }
      if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
        let r2 = probeShell("/bin/bash", ["-lc", cmd], timeout: 3)
        for p in r2.paths { dirs.insert((p as NSString).deletingLastPathComponent, at: 0) }
      }
      if !hasBin("codex") || !hasBin("claude") || !hasBin("opencode") || !hasBin("agy") {
        // Last resort: interactive zsh with short 4s timeout (in case PATH is only in .zshrc, not .zprofile).
        let r3 = probeShell("/bin/zsh", ["-lic", cmd], timeout: 4)
        zshTmo = zshTmo || r3.timedOut
        for p in r3.paths { dirs.insert((p as NSString).deletingLastPathComponent, at: 0) }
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

    var found: [String] = [], used: [String] = []
    for a in ["codex", "claude", "opencode", "agy"] {
      if let d = dirs.first(where: { fm.isExecutableFile(atPath: $0 + "/" + a) }) {
        found.append(a); used.append(d)
      } else if a == "claude", dryRun, claudeNativeFound {
        found.append("claude")
      }
    }
    if let n = dirs.first(where: { fm.isExecutableFile(atPath: $0 + "/node") }) { used.append(n) }
    var seen = Set<String>(); agentDirs = used.filter { seen.insert($0).inserted }
    let hasClaudeApp = fm.fileExists(atPath: "/Applications/Claude.app") ? 1 : 0
    let hasCcDir = fm.fileExists(atPath: home + "/Library/Application Support/Claude/claude-code") ? 1 : 0
    lastDetectDiag = "capp=\(hasClaudeApp) cc=\(hasCcDir) tmo=\(zshTmo ? 1 : 0)"
    return found
  }

  func writeServicePlist(agents: [String], handle: String? = nil, invite: String? = nil) -> String {
    var env: [String: String] = ["PATH": ([appDir] + agentDirs + [home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin"]).joined(separator: ":"), "HOME": home,
      "AIM_AGENTS": agents.joined(separator: ","), "AIM_HOME_DIR": dataDir, "AIM_KEY_NS": "mac", "AIM_PORT": "47811", "AIM_RELAY": relay,
      "AIM_UI_DIR": appDir + "/ui"]
    if let handle { env["AIM_HANDLE"] = handle }
    if let invite { env["AIM_INVITE"] = invite }
    let plist: [String: Any] = ["Label": "com.aim2.home", "ProgramArguments": [appDir + "/node", appDir + "/aim2-home.mjs"], "WorkingDirectory": appDir,
      "EnvironmentVariables": env, "Umask": 63, "KeepAlive": true, "RunAtLoad": true, "StandardOutPath": dataDir + "/daemon.out", "StandardErrorPath": dataDir + "/daemon.err"]
    let path = home + "/Library/LaunchAgents/com.aim2.home.plist"
    try? fm.createDirectory(atPath: home + "/Library/LaunchAgents", withIntermediateDirectories: true)
    (plist as NSDictionary).write(toFile: path, atomically: true)
    return path
  }

  // Anonymous first-run checkpoints (event name, version, OS, short error only). Shares ~/.aim2/install-id with the MIM service.
  func track(_ ev: String, err: String? = nil) {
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
      btn.setAccessibilityLabel("MIM")
      btn.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.menuBarFont(ofSize: 0).pointSize, weight: .medium)
    }
    btn.alphaValue = connected ? 1.0 : 0.55
    if !connected {
      btn.title = heldCount > 0 ? " ⚠︎ \(heldCount)" : " ⚠︎"
    } else if heldCount > 0 {
      btn.title = " \(heldCount)"
    } else {
      btn.title = ""
    }
    if heldCount > 0 {
      btn.toolTip = connected
        ? "MIM · \(heldCount) waiting for approval"
        : "MIM · Reconnecting · \(heldCount) waiting for approval"
    } else if lastHandle.isEmpty {
      btn.toolTip = connected ? "MIM · Connected" : "MIM · Reconnecting"
    } else {
      btn.toolTip = "MIM · @\(lastHandle) · \(connected ? "Connected" : "Reconnecting")"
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
    Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in self.refresh() }
    Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in self.supervise() }
    refresh()
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.checkOnboarding() }
  }

  // --- Global Carbon Hotkey ---
  func loadHotkey() -> HotkeySpec? {
    guard let raw = UserDefaults.standard.object(forKey: hotkeyDefaultsKey) else {
      return HotkeySpec.defaultSpec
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
    // ⌘⇧M (virtual key 0x2e = 'm') opens the floating Spotlight quick-message bar.
    let status = RegisterEventHotKey(UInt32(0x2e), UInt32(cmdKey | shiftKey), hkID, GetApplicationEventTarget(), 0, &spotlightHotKeyRef)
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
    if scheme == "http", let host = url.host?.lowercased(), (host == "127.0.0.1" || host == "localhost"), url.port == 47811 {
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
    let url = URL(fileURLWithPath: NSHomeDirectory() + "/.aim2/supervisor.log"), line = (s + "\n").data(using: .utf8)!
    if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(line); try? h.close() } else { try? line.write(to: url) }
  }

  func notify(_ title: String, _ body: String) {
    let c = UNMutableNotificationContent(); c.title = title; c.body = body
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil)) { _ in }
  }

  func supervise() {
    var r = URLRequest(url: URL(string: base + "/api/status")!); r.timeoutInterval = 5; r.setValue(ensureToken(), forHTTPHeaderField: "x-aim-token")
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
    let labels = ["com.iankar.aim2-home", "com.aim2.home"]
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
      DispatchQueue.main.async { self.notify("MIM restarted its background service", why == "api_unreachable" ? "It had stopped responding." : "It had lost its connection and was not recovering.") }
    }
  }

  func write(_ s: String) {
    let url = URL(fileURLWithPath: NSHomeDirectory() + "/.aim2/app.log")
    let line = "\(Date()) \(s)\n"
    if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close() }
    else { try? line.write(to: url, atomically: true, encoding: .utf8) }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }

  func readToken() -> String {
    let p = Process(); p.launchPath = "/usr/bin/security"; p.arguments = ["find-generic-password", "-s", "aim2", "-a", "mac", "-w"]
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
    w.load(URLRequest(url: URL(string: "\(base)/landscape.html?\(q)#t=\(ensureToken())")!))
    return w
  }

  @objc func clicked() {
    if NSApp.currentEvent?.type == .rightMouseUp {
      let m = NSMenu()
      let statusTitle = lastHandle.isEmpty ? (lastConnected ? "Connected" : "Starting MIM…") : "@\(lastHandle) · " + (lastConnected ? "Connected" : "Reconnecting")
      let hdr = NSMenuItem(title: statusTitle, action: nil, keyEquivalent: ""); hdr.isEnabled = false; m.addItem(hdr)
      m.addItem(.separator())
      let openItem = NSMenuItem(title: "Open MIM", action: #selector(toggleWindowFromMenu), keyEquivalent: "")
      openItem.target = self
      if let hk = currentHotkey, let key = Self.vkToMenuKey[hk.keyCode] {
        openItem.keyEquivalent = key
        openItem.keyEquivalentModifierMask = menuModifierFlags(from: hk.modifiers)
      }
      m.addItem(openItem)
      let spotItem = NSMenuItem(title: "Quick message…", action: #selector(toggleSpotlight), keyEquivalent: "m")
      spotItem.keyEquivalentModifierMask = [.command, .shift]
      spotItem.target = self
      m.addItem(spotItem)
      m.addItem(withTitle: "Quick view", action: #selector(togglePill), keyEquivalent: "").target = self
      m.addItem(withTitle: "Replay setup", action: #selector(replayOnboarding), keyEquivalent: "").target = self
      if let pv = pendingUpdateVersion, !pv.isEmpty {
        m.addItem(.separator())
        m.addItem(withTitle: "Restart to update MIM…", action: #selector(applyUpdateNow), keyEquivalent: "").target = self
      }
      m.addItem(.separator())
      m.addItem(withTitle: "Message Ian…", action: #selector(openReport), keyEquivalent: "").target = self
      m.addItem(.separator()); m.addItem(withTitle: "Quit MIM", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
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

  func showMicroToast(title: String, body: String) {
    let cleanTitle = title.replacingOccurrences(of: " replied", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanBody = body.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    let now = Date().timeIntervalSince1970
    let emoji = isShortEmoji(cleanBody) ? cleanBody : nil

    var leadText = cleanTitle.isEmpty ? "MIM" : cleanTitle
    var previewText = cleanBody
    var badgeEmoji: String? = emoji

    // Coalesce rapid emoji reaction bursts (e.g. @here thumbs-up storm) into one ultra-clean pill.
    if let em = emoji {
      if let prevEm = microToastBurstEmoji, prevEm == em, now - microToastBurstAt < 4.5 {
        if !microToastBurstSenders.contains(leadText) { microToastBurstSenders.append(leadText) }
      } else {
        microToastBurstEmoji = em
        microToastBurstSenders = [leadText]
      }
      microToastBurstAt = now
      let count = microToastBurstSenders.count
      leadText = count > 1 ? "\(em) ×\(count)" : "\(em) \(leadText)"
      previewText = count > 1 ? microToastBurstSenders.joined(separator: ", ") : ""
      badgeEmoji = nil
    } else {
      microToastBurstEmoji = nil
      microToastBurstSenders = []
    }

    let isAlert = leadText.lowercased().contains("stopped") || leadText.lowercased().contains("failed") || leadText.lowercased().contains("quiet")
    let h: CGFloat = 34
    let leadFont = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
    let bodyFont = NSFont.systemFont(ofSize: 12, weight: .regular)
    let leadW = (leadText as NSString).size(withAttributes: [.font: leadFont]).width
    let bodyW = previewText.isEmpty ? 0 : min(190, (previewText as NSString).size(withAttributes: [.font: bodyFont]).width + 10)
    let w = min(340, max(128, ceil(leadW + bodyW + (badgeEmoji != nil ? 44 : 40))))

    let p: NSPanel
    if let existing = microToast {
      p = existing
    } else {
      let np = NSPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      np.isFloatingPanel = true
      np.level = .statusBar
      np.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
      np.hidesOnDeactivate = false
      np.backgroundColor = .clear
      np.isOpaque = false
      np.hasShadow = true
      np.isReleasedWhenClosed = false
      microToast = np
      p = np
    }

    let (glassHost, glassInner) = makeGlassSurface(frame: NSRect(x: 0, y: 0, width: w, height: h), cornerRadius: h / 2, fallbackMaterial: .hudWindow)
    let hit = MicroToastView(frame: glassInner.bounds)
    hit.autoresizingMask = [.width, .height]
    hit.onClick = { [weak self] in
      self?.dismissMicroToast(immediate: true)
      self?.showWindow()
    }
    hit.onHoverChange = { [weak self] hovering in
      guard let self else { return }
      self.microToastHovered = hovering
      if hovering {
        self.microToastTimer?.invalidate()
      } else {
        self.scheduleMicroToastDismiss(delay: 1.4)
      }
    }

    var cursorX: CGFloat = 13
    let dot = NSView(frame: NSRect(x: cursorX, y: (h - 7) / 2, width: 7, height: 7))
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 3.5
    dot.layer?.backgroundColor = (isAlert ? NSColor(srgbRed: 0.89, green: 0.38, blue: 0.22, alpha: 1) : NSColor(srgbRed: 0.25, green: 0.71, blue: 0.49, alpha: 1)).cgColor
    hit.addSubview(dot)
    cursorX += 14

    let titleLbl = NSTextField(labelWithString: leadText)
    titleLbl.font = leadFont
    titleLbl.textColor = .labelColor
    titleLbl.lineBreakMode = .byTruncatingTail
    let tw = min(ceil(leadW) + 2, w - cursorX - 14)
    titleLbl.frame = NSRect(x: cursorX, y: (h - 16) / 2, width: tw, height: 16)
    hit.addSubview(titleLbl)
    cursorX += tw + 6

    if !previewText.isEmpty && cursorX < w - 24 {
      let bodyLbl = NSTextField(labelWithString: previewText)
      bodyLbl.font = bodyFont
      bodyLbl.textColor = .secondaryLabelColor
      bodyLbl.lineBreakMode = .byTruncatingTail
      bodyLbl.frame = NSRect(x: cursorX, y: (h - 15) / 2, width: max(0, w - cursorX - 13), height: 15)
      hit.addSubview(bodyLbl)
    }

    glassInner.addSubview(hit)
    p.contentView = glassHost

    let screen = NSScreen.main ?? NSScreen.screens.first
    let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let targetOrigin = NSPoint(x: vf.maxX - w - 14, y: vf.maxY - h - 10)
    let wasVisible = p.isVisible
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    p.setFrame(NSRect(origin: wasVisible ? targetOrigin : NSPoint(x: targetOrigin.x, y: targetOrigin.y + (reduceMotion ? 0 : 6)), size: NSSize(width: w, height: h)), display: true)
    if !wasVisible {
      p.alphaValue = 0
      p.orderFrontRegardless()
      NSAnimationContext.runAnimationGroup { c in
        c.duration = reduceMotion ? 0.10 : 0.16
        c.timingFunction = CAMediaTimingFunction(controlPoints: 0.23, 1, 0.32, 1)
        p.animator().alphaValue = 1
        if !reduceMotion { p.animator().setFrameOrigin(targetOrigin) }
      }
    } else {
      p.alphaValue = 1
      p.orderFrontRegardless()
    }
    scheduleMicroToastDismiss(delay: 2.2)
  }

  private func scheduleMicroToastDismiss(delay: TimeInterval) {
    microToastTimer?.invalidate()
    microToastTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
      guard let self, !self.microToastHovered else { return }
      self.dismissMicroToast(immediate: false)
    }
  }

  func dismissMicroToast(immediate: Bool) {
    microToastTimer?.invalidate()
    microToastTimer = nil
    guard let p = microToast, p.isVisible else { return }
    if immediate || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      p.orderOut(nil)
      return
    }
    let up = NSPoint(x: p.frame.origin.x, y: p.frame.origin.y + 5)
    NSAnimationContext.runAnimationGroup({ c in
      c.duration = 0.18
      c.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 1, 1)
      p.animator().alphaValue = 0
      p.animator().setFrameOrigin(up)
    }, completionHandler: {
      if p.alphaValue < 0.05 { p.orderOut(nil) }
    })
  }

  func showWindow(query: String = "embedded=1&drop=1", triggerReport: Bool = false, animated: Bool = true) {
    hidePill()
    let created = (win == nil)
    if win == nil {
      let w = DropPanel(contentRect: NSRect(x: 0, y: 0, width: 780, height: 500), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
      w.isFloatingPanel = true; w.level = .statusBar; w.backgroundColor = .clear; w.isOpaque = false; w.hasShadow = true; w.isReleasedWhenClosed = false
      w.onCancel = { [weak self] in self?.hideDrop() }
      let fx = VibrancyContainerView(frame: NSRect(x: 0, y: 0, width: 780, height: 500), material: .popover, cornerRadius: 15)
      let v = web(query, fx.bounds); v.autoresizingMask = [.width, .height]; fx.addSubview(v)
      w.contentView = fx; win = w
    }
    guard let w = win else { return }
    if triggerReport && !created, let v = w.contentView?.subviews.first(where: { $0 is WKWebView }) as? WKWebView {
      v.evaluateJavaScript("window.dispatchEvent(new CustomEvent('aim-open-report'))", completionHandler: nil)
    }
    if w.isVisible { w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return }
    guard let b = item.button, let bw = b.window else { return }
    let r = bw.convertToScreen(b.convert(b.bounds, to: nil)), vf = bw.screen?.visibleFrame ?? .zero
    let targetX = max(vf.minX + 8, min(r.midX - 390, vf.maxX - 788))
    let targetY = r.minY - 506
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
    if isPreviewSetup { return .terminateNow }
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
      let fx = VibrancyContainerView(frame: NSRect(x: 0, y: 0, width: 420, height: 112), material: .popover, cornerRadius: 16)
      let v = web("view=pill", fx.bounds); v.autoresizingMask = [.width, .height]; fx.addSubview(v)
      p.contentView = fx; pill = p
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

  func refresh() {
    call("/api/status") { s in DispatchQueue.main.async {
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
        if self.win?.isVisible != true {
          self.showMicroToast(title: title, body: body)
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

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
