import AppKit
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import QuartzCore
import WebKit

// Native macOS WKWebView host daemon for Herdr Workbench (`web-viewer` mod).
// Zero external dependencies: AppKit + WebKit + CoreGraphics + POSIX loopback HTTP/1.1.
// Delivers 120 FPS ProMotion Metal GPU scrolling, <3% CPU, ~45 MB RAM, and native Annotator bridge.

// The mods look for this number: a host of an earlier version is replaced. Raise it with every change of what the host does.
let DAEMON_VERSION = 20
let MAX_BODY_BYTES = 16 * 1024 * 1024
let IDLE_EXIT_SECONDS: TimeInterval = 1800.0
let PRELOAD_TTL_SECONDS: TimeInterval = 90.0
let MAX_PRELOAD_SLOTS = 2
// 1 level above .normal (0) while Herdr is frontmost: prevents WindowServer from burying panel behind
// Herdr's L=0 window on toolbar mouseDown/mouseUp (0ms flicker), while staying below .floating (3) & menus (101).
// Drops immediately back to .normal (0) whenever another app activates so it NEVER floats over other apps.
let DOCKED_ACTIVE_LEVEL = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue + 1)
// The annotator and its bridge can send text to a terminal. In a script world of their own, no page or iframe can call them.
let ANNOTATOR_WORLD = WKContentWorld.world(name: "herdr-annotator")
typealias AnnotatorScripts = (overlay: String, child: String, component: String)

// MARK: - Minimal POSIX Loopback HTTP Server (127.0.0.1:0)

struct HttpRequest {
  let method: String
  let path: String
  let query: [String: String]
  let headers: [String: String]
  let body: Data
}

final class LoopbackHttpServer {
  private var listenFd: Int32 = -1
  private var acceptSource: DispatchSourceRead?
  private let ioQueue = DispatchQueue(label: "dev.herdr.webview.http", qos: .userInitiated)
  private let handler: (HttpRequest, @escaping (Int, Data) -> Void) -> Void
  private(set) var port: UInt16 = 0

  init(handler: @escaping (HttpRequest, @escaping (Int, Data) -> Void) -> Void) {
    self.handler = handler
  }

  func start() throws -> UInt16 {
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw NSError(domain: "socket", code: Int(errno)) }
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
    _ = fcntl(fd, F_SETFL, O_NONBLOCK)

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

    let bindRes = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bindRes == 0 else {
      let e = errno
      Darwin.close(fd)
      throw NSError(domain: "bind", code: Int(e))
    }
    guard Darwin.listen(fd, 64) == 0 else {
      let e = errno
      Darwin.close(fd)
      throw NSError(domain: "listen", code: Int(e))
    }

    var bound = sockaddr_in()
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &bound) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.getsockname(fd, $0, &len)
      }
    }
    port = UInt16(bigEndian: bound.sin_port)
    listenFd = fd

    let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: ioQueue)
    src.setEventHandler { [weak self] in
      self?.acceptPending()
    }
    src.setCancelHandler {
      Darwin.close(fd)
    }
    acceptSource = src
    src.resume()
    return port
  }

  func stop() {
    acceptSource?.cancel()
    acceptSource = nil
    listenFd = -1
  }

  private func acceptPending() {
    while true {
      var cliAddr = sockaddr_in()
      var cliLen = socklen_t(MemoryLayout<sockaddr_in>.size)
      let cfd = withUnsafeMutablePointer(to: &cliAddr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          Darwin.accept(listenFd, $0, &cliLen)
        }
      }
      if cfd < 0 { break }
      _ = fcntl(cfd, F_SETFL, 0)
      var yes: Int32 = 1
      setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
      setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
      var tv = timeval(tv_sec: 4, tv_usec: 0)
      setsockopt(cfd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
      setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        self?.handleClient(cfd)
      }
    }
  }

  private func handleClient(_ cfd: Int32) {
    var buf = Data()
    var tmp = [UInt8](repeating: 0, count: 16384)
    var headerEnd: Int? = nil
    var contentLen = 0

    while true {
      let n = Darwin.read(cfd, &tmp, tmp.count)
      if n <= 0 { break }
      buf.append(tmp, count: n)
      if buf.count > MAX_BODY_BYTES + 65536 {
        sendResponse(cfd, status: 413, body: Data("{\"error\":\"Payload too large\"}".utf8))
        Darwin.close(cfd)
        return
      }
      if headerEnd == nil, let range = buf.range(of: Data("\r\n\r\n".utf8)) {
        headerEnd = range.upperBound
        let headStr = String(decoding: buf.subdata(in: 0..<range.lowerBound), as: UTF8.self)
        for line in headStr.split(separator: "\r\n").dropFirst() {
          if let idx = line.firstIndex(of: ":") {
            let k = line[..<idx].trimmingCharacters(in: .whitespaces).lowercased()
            if k == "content-length" {
              contentLen = Int(line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)) ?? 0
            }
          }
        }
      }
      if let he = headerEnd, buf.count >= he + contentLen { break }
    }

    guard let he = headerEnd else {
      Darwin.close(cfd)
      return
    }
    let headData = buf.subdata(in: 0..<(he - 4))
    let headStr = String(decoding: headData, as: UTF8.self)
    let lines = headStr.components(separatedBy: "\r\n")
    guard let reqLine = lines.first else {
      Darwin.close(cfd)
      return
    }
    let parts = reqLine.split(separator: " ", omittingEmptySubsequences: true)
    guard parts.count >= 2 else {
      Darwin.close(cfd)
      return
    }
    let method = String(parts[0]).uppercased()
    let rawTarget = String(parts[1])
    var pathStr = rawTarget
    var query: [String: String] = [:]
    if let qIdx = rawTarget.firstIndex(of: "?") {
      pathStr = String(rawTarget[..<qIdx])
      let qPart = String(rawTarget[rawTarget.index(after: qIdx)...])
      for pair in qPart.split(separator: "&") {
        let kv = pair.split(separator: "=", maxSplits: 1)
        if let k = kv.first {
          let key = String(k).removingPercentEncoding ?? String(k)
          let val = kv.count > 1 ? (String(kv[1]).removingPercentEncoding ?? String(kv[1])) : ""
          query[key] = val
        }
      }
    }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      if let idx = line.firstIndex(of: ":") {
        let k = line[..<idx].trimmingCharacters(in: .whitespaces).lowercased()
        let v = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
        headers[k] = v
      }
    }
    let bodyEnd = min(buf.count, he + max(0, contentLen))
    let body = bodyEnd > he ? buf.subdata(in: he..<bodyEnd) : Data()
    let req = HttpRequest(method: method, path: pathStr, query: query, headers: headers, body: body)

    var replied = false
    handler(req) { status, respBody in
      guard !replied else { return }
      replied = true
      self.sendResponse(cfd, status: status, body: respBody)
      Darwin.close(cfd)
    }
  }

  private func sendResponse(_ cfd: Int32, status: Int, body: Data) {
    let reason: String
    switch status {
    case 200: reason = "OK"
    case 400: reason = "Bad Request"
    case 401: reason = "Unauthorized"
    case 404: reason = "Not Found"
    case 413: reason = "Payload Too Large"
    default: reason = "Internal Server Error"
    }
    let head = "HTTP/1.1 \(status) \(reason)\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    var packet = Data(head.utf8)
    packet.append(body)
    packet.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      var sent = 0
      while sent < packet.count {
        let w = Darwin.write(cfd, base.advanced(by: sent), packet.count - sent)
        if w <= 0 { break }
        sent += w
      }
    }
  }
}

// MARK: - Helpers

func jsonData(_ obj: Any) -> Data {
  (try? JSONSerialization.data(withJSONObject: obj, options: [])) ?? Data("{}".utf8)
}

func randomHexToken(_ bytes: Int = 24) -> String {
  var buf = [UInt8](repeating: 0, count: bytes)
  _ = SecRandomCopyBytes(kSecRandomDefault, bytes, &buf)
  return buf.map { String(format: "%02x", $0) }.joined()
}

func sanitizedEnv() -> [String: String] {
  var env = ProcessInfo.processInfo.environment
  env.removeValue(forKey: "HC_TERMINAL_ID")
  env.removeValue(forKey: "HC_SCOPE")
  env.removeValue(forKey: "HC_TERMINAL_SOCKET")
  let home = NSHomeDirectory()
  let extra = ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"]
  let cur = env["PATH"] ?? "/usr/bin:/bin"
  env["PATH"] = (extra + [cur]).joined(separator: ":")
  return env
}

func runTool(_ executable: String, _ args: [String], env: [String: String] = [:]) -> (code: Int32, stdout: String, stderr: String) {
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
  proc.arguments = [executable] + args
  proc.environment = sanitizedEnv().merging(env) { _, new in new }
  let outPipe = Pipe()
  let errPipe = Pipe()
  proc.standardOutput = outPipe
  proc.standardError = errPipe
  do {
    try proc.run()
    proc.waitUntilExit()
    let out = String(decoding: outPipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    let err = String(decoding: errPipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    return (proc.terminationStatus, out, err)
  } catch {
    return (-1, "", error.localizedDescription)
  }
}

/// Another one after every save, which may replace the file or rewrite it in place. Empty when it is not there.
func fileStamp(_ path: String) -> String {
  var info = stat()
  guard stat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return "" }
  let m = info.st_mtimespec, c = info.st_ctimespec
  return "\(info.st_dev):\(info.st_ino):\(info.st_size):\(m.tv_sec):\(m.tv_nsec):\(c.tv_sec):\(c.tv_nsec)"
}

// MARK: - Custom Borderless Key-Capable Panel

final class WebHostPanel: NSPanel {
  weak var page: Page?
  var onAnnotate: (() -> Void)?
  /// ⌘W, and ⇧⌘W with `true`, in the docked page. Says whether it took the key. A window that a page opened has none and closes itself.
  var onClose: ((Bool) -> Bool)?

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    keyed(event) // ⌘V does not come to sendEvent
    let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    let chars = event.charactersIgnoringModifiers?.lowercased() ?? ""
    if flags == [.command] {
      switch chars {
      case "r": page?.act("reload"); return true
      case "[": page?.act("back"); return true
      case "]": page?.act("forward"); return true
      case "=", "+": page?.act("zoom-in"); return true
      case "-": page?.act("zoom-out"); return true
      case "0": page?.act("zoom-reset"); return true
      case "f": page?.act("find"); return true
      case "g": page?.act("find-next"); return true
      case "w" where styleMask.contains(.closable): performClose(nil); return true
      default: break
      }
    }
    if flags == [.command, .shift] && chars == "g" { page?.act("find-prev"); return true }
    if chars == "w", flags == [.command] || flags == [.command, .shift], let onClose = onClose {
      if event.isARepeat || onClose(flags.contains(.shift)) { return true }
    }
    if flags == [.option] && event.keyCode == 0, let onAnnotate = onAnnotate { // Option+A
      onAnnotate()
      return true
    }
    return super.performKeyEquivalent(with: event)
  }

  /// What the person does in the page itself, not on a card over it, is known here before the page has it.
  override func sendEvent(_ event: NSEvent) {
    if event.type == .keyDown { keyed(event) }
    if [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event.type), let page = page, contentView?.hitTest(event.locationInWindow)?.isDescendant(of: page.webView) == true { page.personActed() }
    super.sendEvent(event)
  }

  private func keyed(_ event: NSEvent) {
    guard let page = page, (firstResponder as? NSView)?.isDescendant(of: page.webView) == true else { return }
    page.personActed(wrote: ![36, 48, 53, 76].contains(event.keyCode)) // Return, Tab, Esc, Enter
  }
}

/// What the person does that does not come through the window: a drop, and the words of dictation, the emoji panel and input methods.
final class PageView: WKWebView {
  var given: () -> Void = {}
  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    given()
    return super.performDragOperation(sender)
  }
  /// WebKit takes these two, but Swift is not told so.
  private func webKits<F>(_ name: Selector, _: F.Type) -> F { unsafeBitCast(class_getMethodImplementation(WKWebView.self, name)!, to: F.self) }
  @objc(insertText:replacementRange:) func insert(_ text: Any, at range: NSRange) {
    given()
    let name = #selector(NSTextInputClient.insertText(_:replacementRange:))
    webKits(name, (@convention(c) (AnyObject, Selector, Any, NSRange) -> Void).self)(self, name, text, range)
  }
  @objc(setMarkedText:selectedRange:replacementRange:) func mark(_ text: Any, selected: NSRange, at range: NSRange) {
    given()
    let name = #selector(NSTextInputClient.setMarkedText(_:selectedRange:replacementRange:))
    webKits(name, (@convention(c) (AnyObject, Selector, Any, NSRange, NSRange) -> Void).self)(self, name, text, selected, range)
  }
}

// MARK: - Cards: what the host shows over a page

final class CardButton: NSButton {
  var press: () -> Void = {}
  /// A click while it is off.
  var early: () -> Void = {}
  /// The second half of a double click on the button that lay here before does not press it.
  var wary = false
  convenience init(_ title: String, key: String = "", press: @escaping () -> Void) {
    self.init(frame: .zero)
    self.title = title
    self.press = press
    bezelStyle = .rounded
    keyEquivalent = key
    target = self
    action = #selector(pressed)
  }
  @objc private func pressed() { press() }
  override func mouseDown(with event: NSEvent) { if !isEnabled { early() } else if !wary || event.clickCount < 2 { super.mouseDown(with: event) } }
  override func performClick(_ sender: Any?) { if isEnabled { super.performClick(sender) } else { early() } }
}

/// A question, a notice or the find bar. It lies over its own page, so no other tab shows it.
final class Card: NSView {
  let label = NSTextField(wrappingLabelWithString: "")
  private(set) var buttons: [CardButton] = []
  private var answer: ((String?) -> Void)?
  /// See `keepAside`.
  private(set) var aside = false
  private var place: NSRect?
  private var armed = 0
  private var fields: [(field: NSTextField, began: String)] = []
  private var texts: [NSTextField] = []
  /// The person has put something into it.
  var written: Bool { fields.contains { $0.field.stringValue != $0.began } }

  /// `answer` gets the button that was pressed, or nil when the card goes without one. The last button is for Enter, the one before it for Esc.
  init(_ title: String, _ text: String, site: String = "", fields: [NSView] = [], buttons: [String], answer: @escaping (String?) -> Void) {
    self.answer = answer
    super.init(frame: .zero)
    wantsLayer = true
    // Never cut: a site that calls itself accounts.google.com.its.own.name must not get to show only the start of it.
    let head = NSTextField(wrappingLabelWithString: title), at = NSTextField(wrappingLabelWithString: "")
    head.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
    at.attributedStringValue = siteText(site)
    at.isHidden = site.isEmpty
    label.stringValue = text
    label.maximumNumberOfLines = 12
    label.cell?.truncatesLastVisibleLine = true
    self.fields = fields.compactMap { $0 as? NSTextField }.map { ($0, $0.stringValue) }
    texts = [head, at, label]
    for one in texts {
      one.preferredMaxLayoutWidth = 352
      one.isSelectable = false
      one.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }
    self.buttons = buttons.enumerated().map { i, title in
      CardButton(title, key: i == buttons.count - 1 ? "\r" : i == buttons.count - 2 ? "\u{1b}" : "") { [weak self] in self?.end(title) }
    }
    for button in self.buttons { button.early = { [weak self] in self?.arm() } }
    let row = NSStackView()
    row.setViews(self.buttons, in: .trailing)
    let column = NSStackView(views: [head, at, label] + fields + [row])
    head.isHidden = title.isEmpty
    column.orientation = .vertical
    column.alignment = .leading
    column.spacing = 8
    column.translatesAutoresizingMaskIntoConstraints = false
    addSubview(column)
    let width = widthAnchor.constraint(equalToConstant: 380)
    width.priority = .dragThatCannotResizeWindow // a stronger wish makes a narrow window wider
    NSLayoutConstraint.activate([
      width,
      column.topAnchor.constraint(equalTo: topAnchor, constant: 12), column.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -12),
      column.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), column.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
      label.widthAnchor.constraint(equalTo: column.widthAnchor), head.widthAnchor.constraint(lessThanOrEqualTo: column.widthAnchor),
      at.widthAnchor.constraint(lessThanOrEqualTo: column.widthAnchor),
      row.trailingAnchor.constraint(equalTo: column.trailingAnchor),
    ] + fields.map { $0.widthAnchor.constraint(equalTo: column.widthAnchor) })
  }
  required init?(coder: NSCoder) { fatalError("not from a nib") }

  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() {
    layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
    layer?.borderColor = NSColor.separatorColor.cgColor
    layer?.borderWidth = 1
    layer?.cornerRadius = 10
  }
  override var acceptsFirstResponder: Bool { true }
  /// Not to the page below. While its buttons are off someone clicks here who has not read it: they wait again.
  override func mouseDown(with event: NSEvent) { if buttons.contains(where: { !$0.isEnabled }) { arm() } }
  override func keyDown(with event: NSEvent) { if !performKeyEquivalent(with: event) { super.keyDown(with: event) } }

  override func viewDidMoveToSuperview() {
    if let column = enclosingScrollView?.documentView { widthAnchor.constraint(lessThanOrEqualTo: column.widthAnchor, constant: -16).isActive = true }
  }

  /// For what the person does not expect: no key answers it, nor a click that was on its way when it came, or when it moved.
  func keepAside() {
    aside = true
    for button in buttons { button.keyEquivalent = "" }
    arm()
  }

  /// In a narrow tab its text takes more lines.
  override func layout() {
    super.layout()
    let wide = min(352, bounds.width - 28)
    if wide > 0, label.preferredMaxLayoutWidth != wide {
      for one in texts { one.preferredMaxLayoutWidth = wide }
      super.layout()
    }
  }

  /// The cards were laid out anew, or moved.
  func moved() {
    let now = convert(bounds, to: nil), before = place
    place = now
    if aside, let before = before, before != now { arm() }
  }

  private func arm() {
    armed += 1
    let now = armed
    for button in buttons { button.isEnabled = false }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
      if let self = self, self.armed == now { for button in self.buttons { button.isEnabled = true } }
    }
  }

  func end(_ pressed: String?) {
    guard let said = answer else { return }
    answer = nil
    removeFromSuperview()
    said(pressed)
  }
}

final class CardColumn: NSStackView {
  override var isFlipped: Bool { true }
  override func layout() {
    super.layout()
    for case let card as Card in arrangedSubviews { card.moved() }
  }
}

/// The cards lie over the page in this. They do not make a small tab any bigger: what does not fit is scrolled to.
final class CardScroll: NSScrollView {
  init(_ cards: CardColumn, over view: NSView) {
    super.init(frame: view.bounds)
    autoresizingMask = [.width, .height]
    drawsBackground = false
    scrollerStyle = .legacy
    hasVerticalScroller = true
    autohidesScrollers = true
    contentInsets = NSEdgeInsets(top: 8, left: 0, bottom: 8, right: 0)
    automaticallyAdjustsContentInsets = false
    documentView = cards
    view.addSubview(self)
    NSLayoutConstraint.activate([
      cards.topAnchor.constraint(equalTo: contentView.topAnchor), cards.leadingAnchor.constraint(equalTo: contentView.leadingAnchor), cards.widthAnchor.constraint(equalTo: contentView.widthAnchor),
    ])
  }
  required init?(coder: NSCoder) { fatalError("not from a nib") }
  /// Beside the cards it is the page that takes the mouse.
  override func hitTest(_ point: NSPoint) -> NSView? {
    let hit = super.hitTest(point)
    return hit === self || hit === contentView || hit === documentView ? nil : hit
  }
  override func reflectScrolledClipView(_ clip: NSClipView) {
    super.reflectScrolledClipView(clip)
    for case let card as Card in (documentView as? CardColumn)?.arrangedSubviews ?? [] { card.moved() }
  }
}

/// The whole name of a site, with the part that says whose it is in bold.
func siteText(_ site: String) -> NSAttributedString {
  let size = NSFont.systemFontSize + 1, text = NSMutableAttributedString(string: site, attributes: [.font: NSFont.systemFont(ofSize: size), .foregroundColor: NSColor.secondaryLabelColor])
  let whose = (site as NSString).range(of: ownDomain(site), options: .backwards)
  if whose.location != NSNotFound { text.addAttributes([.font: NSFont.boldSystemFont(ofSize: size), .foregroundColor: NSColor.labelColor], range: whose) }
  return text
}

/// google.com of accounts.google.com, ana.github.io of www.ana.github.io. An address in numbers is one whole.
func ownDomain(_ site: String) -> String {
  let parts = site.split(separator: ".")
  if site.contains(":") || parts.last?.allSatisfy(\.isNumber) != false { return site }
  // The list that macOS and WebKit go by. Without it, the last two parts.
  typealias Shared = @convention(c) (CFString) -> Bool
  let shared = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_CFHostIsDomainTopLevel").map { unsafeBitCast($0, to: Shared.self) }
  for from in parts.indices.dropLast().reversed() {
    let domain = parts[from...].joined(separator: ".")
    if shared.map({ !$0(domain as CFString) }) ?? (parts.count - from == 2) { return domain }
  }
  return site
}

// MARK: - A page: its web view, and what it may ask of the person

/// How wide a page can be made, in its own pixels.
let WIDTHS: [(name: String, px: Double)] = [("phone", 390), ("tablet", 820), ("desktop", 1280)]
/// Why a page did not come. For a certificate, whose it is: that decides what the person can do about it.
func loadFailure(_ error: NSError) -> String {
  guard error.domain == NSURLErrorDomain, (NSURLErrorClientCertificateRequired...NSURLErrorSecureConnectionFailed).contains(error.code) else { return error.localizedDescription }
  guard let raw = error.userInfo[NSURLErrorFailingURLPeerTrustErrorKey], CFGetTypeID(raw as CFTypeRef) == SecTrustGetTypeID() else { return "没能建立安全连接（HTTPS）：\(error.localizedDescription)" }
  let trust = raw as! SecTrust
  var why: CFError?
  if SecTrustEvaluateWithError(trust, &why) { return "没能建立安全连接（HTTPS）：\(error.localizedDescription)" }
  var by = ""
  let last = SecTrustGetCertificateCount(trust) - 1
  if last >= 0, let cert = SecTrustGetCertificateAtIndex(trust, last),
     let all = SecCertificateCopyValues(cert, [kSecOIDX509V1IssuerName] as CFArray, nil) as? [CFString: [CFString: Any]],
     let names = all[kSecOIDX509V1IssuerName]?[kSecPropertyKeyValue] as? [[CFString: Any]] {
    by = names.first { $0[kSecPropertyKeyLabel] as? String == kSecOIDCommonName as String }?[kSecPropertyKeyValue] as? String ?? ""
  }
  switch why.map({ OSStatus(truncatingIfNeeded: CFErrorGetCode($0)) }) {
  case errSecCertificateExpired: return "网站的证书已过期，所以没有打开。"
  case errSecCertificateNotValidYet: return "网站的证书还没到生效时间，所以没有打开。"
  case errSecHostNameMismatch: return "网站的证书不是发给这个地址的，所以没有打开。"
  default: return "这台 Mac 不信任网站的证书\(by.isEmpty ? "" : "（签发者：\(by)）")，所以没有打开。"
  }
}

func isDark(_ appearance: NSAppearance) -> Bool { appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua }

/// What lies around a page that is narrower than its tab.
final class Stage: NSView {
  var place: () -> Void = {}
  override func setFrameSize(_ size: NSSize) { super.setFrameSize(size); place() }
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() { layer?.backgroundColor = NSColor.underPageBackgroundColor.cgColor }
}

/// What a tab and a sign-in window have in common. WebKit ends the program when a question of a page never gets its answer: see leave().
class Page: NSObject, WKNavigationDelegate, WKUIDelegate, NSSearchFieldDelegate {
  let webView: PageView
  let view = Stage()
  weak var owner: WebViewDaemon?
  /// The tab it belongs to: itself, or for a sign-in window the tab that opened it.
  var tab: TabSlot? { nil }
  /// Loaded ahead of a click, so nobody sees it yet.
  var unseen: Bool { false }
  private(set) var pageZoom: Double = 1.0
  /// One of WIDTHS, or empty: as wide as the tab.
  private(set) var width = ""
  private let cards = CardColumn()
  private var notices: [Card] = []
  /// Stays on top of the others, whatever the page does.
  private(set) var standing: Card?
  private var finder: Card?
  /// The person is filling in what a site asked for: a name and a password, or a line of text.
  var writing: Bool { cards.arrangedSubviews.contains { $0 !== finder && ($0 as? Card)?.written == true } }
  private let query = NSSearchField()
  private var chooser: NSOpenPanel?
  // What the page did since the person last clicked or typed in it, or loaded it.
  private var asked = 0
  private var opened = 0
  private var saved = 0
  /// The person wants no more of its questions.
  private(set) var refused = false
  private var leaving = false
  private var maySaveMore: Bool?
  private var waiting: [(Bool) -> Void] = []
  private var lastHost: String?

  init(webView: PageView, owner: WebViewDaemon?) {
    self.webView = webView
    self.owner = owner
    super.init()
    if #available(macOS 13.3, *) { webView.isInspectable = true }
    view.frame = webView.frame
    view.wantsLayer = true
    view.autoresizingMask = [.width, .height]
    webView.autoresizingMask = []
    view.addSubview(webView)
    view.place = { [weak self] in self?.place() }
    cards.orientation = .vertical
    cards.spacing = 6
    cards.translatesAutoresizingMaskIntoConstraints = false
    _ = CardScroll(cards, over: view)
    query.placeholderString = "在网页中查找"
    query.delegate = self
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.given = { [weak self] in self?.personActed(wrote: true) }
  }

  func personActed(wrote: Bool = false) {
    called = nil
    askAnew()
  }

  private func askAnew() {
    asked = 0
    opened = 0
    saved = 0
    refused = false
    if maySaveMore == false { maySaveMore = nil }
  }

  /// The person goes on: whatever the page still waits for is answered, and it can't ask again before the next page is there.
  func leave() {
    leaving = true
    chooser?.cancel(nil)
    for case let card as Card in cards.arrangedSubviews where !notices.contains(card) && card !== standing { card.end(nil) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.arrive() }
  }

  private func arrive() {
    if leaving { leaving = false; askAnew() }
  }

  func dispose() {
    leave()
    clearNotices()
    webView.stopLoading()
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    view.removeFromSuperview()
  }

  @discardableResult
  func act(_ action: String) -> Bool {
    switch action {
    case "back": if webView.canGoBack { leave(); called = (.backForward, nil); webView.goBack() }
    case "forward": if webView.canGoForward { leave(); called = (.backForward, nil); webView.goForward() }
    case "reload": leave(); called = (.reload, nil); webView.reload()
    case "zoom-in": zoom(min(2.5, (pageZoom * 10 + 1).rounded() / 10))
    case "zoom-out": zoom(max(0.5, (pageZoom * 10 - 1).rounded() / 10))
    case "zoom-reset": zoom(1.0)
    case "width":
      let names = [""] + WIDTHS.map(\.name), next = names[(names.firstIndex(of: width)! + 1) % names.count]
      width = next == "desktop" && view.bounds.width / pageZoom >= WIDTHS.last!.px ? "" : next
      place()
    case "scheme":
      let dark = !isDark(webView.effectiveAppearance)
      webView.appearance = dark == isDark(view.effectiveAppearance) ? nil : NSAppearance(named: dark ? .darkAqua : .aqua)
    case "find": openFind()
    case "find-next": search(back: false)
    case "find-prev": search(back: true)
    default: return false
    }
    return true
  }

  private func zoom(_ to: Double) {
    pageZoom = to
    place()
  }

  /// A page wider than its tab is made smaller, so it still lays itself out for its width.
  private func place() {
    let all = view.bounds.size, full = all.width / pageZoom, px = WIDTHS.first { $0.name == width }?.px ?? full
    let wide = width == "desktop" ? max(px, full) : px, scale = min(pageZoom, all.width / wide)
    guard scale > 0 else { return }
    webView.frame = NSRect(x: ((all.width - wide * scale) / 2).rounded(), y: 0, width: (wide * scale).rounded(), height: all.height)
    webView.pageZoom = scale
  }

  func resetLook() {
    width = ""
    webView.appearance = nil
    zoom(1.0)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    arrive()
    underWay = false
    sentTo = nil
    if webView.url?.host != lastHost && maySaveMore == true { maySaveMore = nil }
    lastHost = webView.url?.host
  }

  // MARK: Cards

  private func show(_ card: Card) {
    // What an agent set off takes no keys: the person may be typing.
    if tab?.traces == true { card.keepAside() }
    cards.addArrangedSubview(card)
    // The keyboard goes to it only from this page. It may be in a terminal.
    if !card.aside, let window = view.window, window.isKeyWindow { window.makeFirstResponder(card) }
  }

  @discardableResult
  private func ask(_ title: String, _ text: String, fields: [NSView] = [], buttons: [String], answer: @escaping (String?) -> Void) -> Card {
    let card = Card(title, String(text.prefix(1000)), fields: fields, buttons: buttons) { [weak self] pressed in
      answer(pressed)
      guard let self = self, let window = self.view.window, window.isKeyWindow, !self.leaving, !(window.firstResponder is WKWebView) else { return }
      window.makeFirstResponder(self.cards.arrangedSubviews.last ?? self.webView)
    }
    show(card)
    if !card.aside, let field = fields.first, let window = view.window, window.isKeyWindow { window.makeFirstResponder(field) }
    return card
  }

  /// Something to know, gone by itself after a while on screen.
  @discardableResult
  func say(_ text: String, buttons: [String] = ["关闭"], fades: Bool = true, answer: @escaping (String?) -> Void = { _ in }) -> Card {
    let card = Card("", text, buttons: buttons, answer: answer)
    // No keys of its own: Enter and Esc stay the page's.
    for button in card.buttons { button.keyEquivalent = "" }
    cards.addArrangedSubview(card)
    notices = notices.filter { $0.superview != nil } + [card]
    if notices.count > 4 { notices.removeFirst().end(nil) }
    if fades { fade(card) }
    return card
  }

  /// Something here waits for the person's answer.
  var asks: Bool { cards.arrangedSubviews.contains { one in one !== finder && one !== standing && !notices.contains { $0 === one } } }

  func clearNotices() {
    for card in notices { card.end(nil) }
    clearBar()
  }

  func clearBar() { standing?.end(nil) }

  /// The bar that says whose turn it is.
  func stand(_ text: String, _ buttons: [String], aside: Bool, pressed: @escaping (String) -> Void) {
    standing?.end(nil)
    let card = Card("", text, buttons: buttons) { if let it = $0 { pressed(it) } }
    for button in card.buttons { button.keyEquivalent = ""; button.wary = true }
    if aside { card.keepAside() }
    cards.insertArrangedSubview(card, at: 0)
    standing = card
  }

  func askAside(_ title: String, _ text: String, site: String, buttons: [String], answer: @escaping (String?) -> Void) -> Card {
    let card = Card(title, text, site: site, buttons: buttons, answer: answer)
    card.keepAside()
    cards.addArrangedSubview(card)
    return card
  }

  private func fade(_ card: Card) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self, weak card] in
      guard let self = self, let card = card, card.superview != nil else { return }
      if self.view.window?.isVisible == true { card.end(nil) } else { self.fade(card) }
    }
  }

  private func name(_ frame: WKFrameInfo) -> String {
    let at = frame.securityOrigin
    return at.host.isEmpty ? "这个网页" : at.port > 0 ? "\(at.host):\(at.port)" : at.host
  }

  // MARK: Dialogs

  /// From the second one on, the person can end them.
  private func dialog(_ title: String, _ text: String, fields: [NSView] = [], buttons: [String], done: @escaping (Bool) -> Void) {
    if refused || leaving { done(false); return }
    asked += 1
    ask(title, text, fields: fields, buttons: (asked > 1 ? ["不再弹出"] : []) + buttons) { [weak self] pressed in
      if pressed == "不再弹出" { self?.refused = true }
      done(pressed == buttons.last)
    }
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    dialog("\(name(frame)) 说", message, buttons: ["确定"]) { _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    dialog("\(name(frame)) 问", message, buttons: ["取消", "确定"], done: completionHandler)
  }

  func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
    // Not a page but the script of an agent's command, which waits for this right before it does something. No page can know the word.
    if let go = (self as? TabSlot)?.mays[prompt] { completionHandler(go() == nil ? "yes" : "no"); return }
    let field = NSTextField(string: defaultText ?? "")
    dialog("\(name(frame)) 问", prompt, fields: [field], buttons: ["取消", "确定"]) { completionHandler($0 ? field.stringValue : nil) }
  }

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    let space = challenge.protectionSpace
    let methods = [NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest, NSURLAuthenticationMethodNTLM]
    // A picture from another site must not get to ask for a password under this one's name.
    guard methods.contains(space.authenticationMethod), space.host == webView.url?.host else { completionHandler(.performDefaultHandling, nil); return }
    arrive() // the page that asks is the next one
    let user = NSTextField(), password = NSSecureTextField()
    user.placeholderString = "用户名"
    password.placeholderString = "密码"
    let wrong = challenge.previousFailureCount > 0 ? "用户名或密码不对，请再试一次。" : "请输入这个网站的用户名和密码。"
    let bare = space.receivesCredentialSecurely ? "" : "连接没有加密，同一网络里的人可能看到密码。"
    dialog("\(space.host):\(space.port) 需要登录", wrong + bare, fields: [user, password], buttons: ["取消", "登录"]) { yes in
      if yes { completionHandler(.useCredential, URLCredential(user: user.stringValue, password: password.stringValue, persistence: .forSession)) }
      else { completionHandler(.performDefaultHandling, nil) }
    }
  }

  @available(macOS 12.0, *)
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(.deny)
  }

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    guard chooser == nil, !leaving else { completionHandler(nil); return }
    // It would open over what the person does, and take their keys.
    if let tab = tab, tab.agentHas() { tab.agentBarred = no(AGENT_FILE); completionHandler(nil); return }
    if let tab = tab, !tab.mayChoose() {
      say("网页要打开选择文件的窗口，可能是 Agent 刚才的操作引起的，所以没有打开。要选文件的话，请在网页里再点一次。")
      completionHandler(nil)
      return
    }
    let open = NSOpenPanel()
    open.allowsMultipleSelection = parameters.allowsMultipleSelection
    open.canChooseDirectories = parameters.allowsDirectories
    open.message = "选择要交给 \(name(frame)) 的文件"
    open.level = .modalPanel // over the docked panel, which is over Herdr
    chooser = open
    NSApp.activate(ignoringOtherApps: true)
    open.begin { [weak self] response in
      completionHandler(response == .OK ? open.urls : nil)
      self?.chooser = nil
      self?.owner?.returnToHerdr(self?.view.window)
    }
  }

  // MARK: Windows a page opens

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    // A link to a new tab opens here: it does not need the page it came from.
    if navigationAction.navigationType == .linkActivated {
      if navigationAction.targetFrame == nil { go(navigationAction.request, theirs: isPress(navigationAction)) }
      return nil
    }
    guard let tab = tab, !unseen else { return nil }
    opened += 1
    if opened == 2 { say("已拦下 \(name(navigationAction.sourceFrame)) 弹出的更多窗口。要打开的话，请在网页里再点一次。") }
    if opened > 1 { return nil }
    let popup = Popup(tab: tab, configuration: configuration, features: windowFeatures), to = navigationAction.request.url
    let empty = agentSite(to?.scheme, to?.host) == nil
    popup.waits = tab.traces && !empty
    tab.popups.append(popup)
    if empty { popup.mayGo(nil, Going()) { _ in } }
    owner?.placePopups()
    return popup.webView
  }

  // MARK: Where a page goes, and downloads

  /// What the page is about to do: go to another address itself, send something into a frame in it, open a window, or save a file.
  enum Way { case page, frame, window, file }
  struct Going {
    var way = Way.page
    /// It loads itself again.
    var again = false
    /// The person's own doing for certain, whatever an agent did here before.
    var theirs = false
    /// The site that has a form of this page already, when this is what comes of it.
    var sent: String?
  }
  var going = Going()
  /// The load that the host is about to begin for the person.
  fileprivate var called: (type: WKNavigationType, host: String?)?
  /// The page itself, not a frame in it, may go on, and has not arrived.
  var underWay = false
  /// The site that a form went to, until its answer is there. Its server may have acted on it, so that load is not stopped.
  var sentTo: String?
  private var frameSentTo: String?
  /// Asked before any of that.
  func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) { then(true) }
  func frameCame(from url: URL?) {}

  /// A link or a button of a form that was pressed with a real mouse. For what a script does WebKit has no button.
  private func isPress(_ action: WKNavigationAction) -> Bool { [.linkActivated, .formSubmitted, .formResubmitted].contains(action.navigationType) && action.buttonNumber > 0 }

  func go(_ request: URLRequest, theirs: Bool) {
    if theirs { called = (.other, request.url?.host?.lowercased()) }
    webView.load(request)
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let policy: WKNavigationActionPolicy = !navigationAction.shouldPerformDownload ? .allow : unseen ? .cancel : .download, type = navigationAction.navigationType, url = navigationAction.request.url
    let sent = [.formSubmitted, .formResubmitted].contains(type)
    // Where a server sends the page on to, it is still whose doing it was.
    let on = navigationAction.responds(to: Selector(("_isRedirect"))) && navigationAction.value(forKey: "_isRedirect") as? Bool == true
    guard navigationAction.targetFrame?.isMainFrame == true else {
      // A frame that moves by itself is the page's own: no agent works in there.
      guard navigationAction.targetFrame != nil, sent || type == .linkActivated, navigationAction.sourceFrame.isMainFrame else { decisionHandler(policy); return }
      let from = on ? frameSentTo : nil
      mayGo(url, Going(way: .frame, theirs: isPress(navigationAction), sent: from)) { [weak self] yes in
        if yes { self?.frameSentTo = from != nil || navigationAction.request.httpMethod != "GET" ? domain(url) : nil } else if from != nil { self?.saySent() }
        decisionHandler(yes ? policy : .cancel)
      }
      return
    }
    if type == .backForward { frameCame(from: nil) }
    let host = called.map { $0.type == type && ($0.host == nil || $0.host == url?.host?.lowercased()) } == true
    if host { called = nil }
    let to = url?.absoluteString.components(separatedBy: "#") ?? []
    // To a place in the same page is no other page.
    if policy == .allow, !sent, type != .reload, to.count > 1, to[0] == webView.url?.absoluteString.components(separatedBy: "#")[0] { decisionHandler(.allow); return }
    going = Going(way: policy == .allow ? .page : .file, again: type == .reload, theirs: on ? going.theirs : host || isPress(navigationAction), sent: on ? sentTo : nil)
    let after = going.sent
    mayGo(url, going) { [weak self] yes in
      if yes && policy == .allow {
        self?.underWay = true
        self?.sentTo = after != nil || navigationAction.request.httpMethod != "GET" ? domain(url) : nil
      }
      decisionHandler(yes ? policy : .cancel)
      // Another page that wanted to come in the meantime ended that load, too.
      if !yes && self?.sentTo != nil { self?.saySent() }
    }
  }

  /// The page stands there with its form, as if nothing had been sent.
  private func saySent() { tab?.say("刚才提交的内容可能已经生效，只是结果没有打开。再次提交之前，请先确认。", fades: false) }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard navigationResponse.isForMainFrame else { frameCame(from: navigationResponse.response.url); decide(navigationResponse, decisionHandler); return }
    let sent = sentTo
    mayGo(navigationResponse.response.url, Going(way: isFile(navigationResponse) ? .file : .page, again: going.again, theirs: going.theirs, sent: sent)) { [weak self] in
      if $0, let self = self { self.decide(navigationResponse, decisionHandler) } else { decisionHandler(.cancel); if sent != nil { self?.saySent() } }
    }
  }

  private func isFile(_ navigationResponse: WKNavigationResponse) -> Bool {
    !navigationResponse.canShowMIMEType || (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") == true
  }

  private func decide(_ navigationResponse: WKNavigationResponse, _ decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    if !isFile(navigationResponse) { decisionHandler(.allow); return }
    if unseen {
      decisionHandler(.cancel)
      owner?.forgetPreload(self)
    } else { decisionHandler(.download) }
  }

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { owner?.downloads.take(download, from: self, theirs: isPress(navigationAction)) }
  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { owner?.downloads.take(download, from: self, theirs: navigationResponse.isForMainFrame && going.theirs) }

  /// One file for each time the person did something here. After that the page has to ask, and each time when it may be an agent's doing.
  func maySave(_ file: String, theirs: Bool, _ then: @escaping (Bool) -> Void) {
    if let tab = tab, tab.traces, !theirs { tab.agentSaves(file, then); return }
    if let yes = maySaveMore { then(yes); return }
    if saved == 0 { saved = 1; then(true); return }
    waiting.append(then)
    if waiting.count > 1 { return }
    ask(webView.url?.host ?? "这个网页", "这个网页还想下载更多文件，下一个是 \(file)。", buttons: ["拒绝", "允许"]) { [weak self] pressed in
      guard let self = self else { return }
      self.maySaveMore = pressed == "允许"
      let all = self.waiting
      self.waiting = []
      for one in all { one(pressed == "允许") }
    }
  }

  // MARK: Find

  func openFind(_ text: String? = nil) {
    if finder == nil {
      let bar = Card("", "", fields: [query], buttons: ["上一个", "关闭", "下一个"]) { [weak self] _ in
        guard let self = self else { return }
        self.finder = nil
        if self.view.window?.isKeyWindow == true { self.view.window?.makeFirstResponder(self.webView) }
      }
      bar.label.isHidden = true
      bar.buttons[0].press = { [weak self] in self?.search(back: true) }
      bar.buttons[2].press = { [weak self] in self?.search(back: false) }
      finder = bar
      cards.insertArrangedSubview(bar, at: 0)
    }
    view.window?.makeFirstResponder(query)
    if let text = text, !text.isEmpty { query.stringValue = text; search(back: false) }
  }

  private func search(back: Bool) {
    if finder == nil { openFind() }
    guard !query.stringValue.isEmpty else { finder?.label.isHidden = true; return }
    let how = WKFindConfiguration()
    how.backwards = back
    webView.find(query.stringValue, configuration: how) { [weak self] result in
      self?.finder?.label.stringValue = "没有找到"
      self?.finder?.label.isHidden = result.matchFound
    }
  }

  func controlTextDidChange(_ note: Notification) {
    let typed = query.stringValue
    // What is typed on is looked for from the match it has, not from the one after it.
    webView.evaluateJavaScript("getSelection().rangeCount && getSelection().collapseToStart()", in: nil, in: ANNOTATOR_WORLD) { [weak self] _ in
      if self?.query.stringValue == typed { self?.search(back: false) }
    }
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
    if selector == #selector(NSResponder.insertNewline(_:)) { search(back: NSApp.currentEvent?.modifierFlags.contains(.shift) ?? false) }
    else if selector == #selector(NSResponder.cancelOperation(_:)) { finder?.end(nil) }
    else { return false }
    return true
  }
}

/// A window that a page opened, for a sign-in most of the time. It keeps `window.opener`.
final class Popup: Page, NSWindowDelegate {
  let window: WebHostPanel
  private weak var opener: TabSlot?
  private var watching: [NSKeyValueObservation] = []
  /// An agent may have opened it, and the person has not said yet whether it may go to its site. The question is on the tab, so the window stays away.
  var waits = false
  /// It has a page. No agent works in here, so where it goes from that is the person's own way.
  private var came = false
  override var tab: TabSlot? { opener }

  init(tab: TabSlot, configuration: WKWebViewConfiguration, features: WKWindowFeatures) {
    opener = tab
    // Not the scripts of the tab: they can send to an agent.
    configuration.userContentController = WKUserContentController()
    let screen = tab.view.window?.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
    let w = min(max(features.width?.doubleValue ?? 520, 360), screen.width - 40), h = min(max(features.height?.doubleValue ?? 680, 300), screen.height - 60)
    window = WebHostPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.titled, .closable, .resizable, .nonactivatingPanel], backing: .buffered, defer: false)
    super.init(webView: PageView(frame: NSRect(x: 0, y: 0, width: w, height: h), configuration: configuration), owner: tab.owner)
    window.isReleasedWhenClosed = false
    window.hidesOnDeactivate = false
    window.delegate = self
    window.page = self
    window.contentView = view
    window.appearance = tab.view.window?.appearance
    let over = tab.view.window?.frame ?? screen
    window.setFrameOrigin(NSPoint(x: min(max(over.midX - w / 2, screen.minX), screen.maxX - w), y: min(max(over.midY - h / 2, screen.minY), screen.maxY - window.frame.height)))
    // Where it is comes first: a password may be asked for here.
    watching = [
      webView.observe(\.url, options: [.initial]) { [weak self] web, _ in self?.window.title = web.url.flatMap { $0.host.map { ($0.isEmpty ? "" : "\(web.url?.scheme ?? "")://\($0)") } } ?? "新窗口" },
      webView.observe(\.title) { [weak self] web, _ in self?.window.subtitle = web.title ?? "" },
    ]
  }

  override func personActed(wrote: Bool = false) {
    super.personActed(wrote: wrote)
    opener?.personActed(wrote: wrote)
    opener?.pressedAt = Date() // no agent works in here
  }

  override func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) {
    guard let tab = opener, tab.agentHas() || !came else { then(true); return }
    var answered = false
    tab.mayGo(url, Going(way: .window, sent: how.sent)) { [weak self] yes in
      if yes && answered { self?.came = true }
      answered = true
      then(yes)
      if !yes { DispatchQueue.main.async { self?.window.close() } } else if self?.waits == true { self?.waits = false; self?.owner?.placePopups() }
    }
    if !answered { answered = true; waits = true; owner?.placePopups() }
  }

  override func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    super.webView(webView, didCommit: navigation)
    if webView.url?.scheme != "about" { came = true }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let ns = error as NSError
    if ns.code != NSURLErrorCancelled && !(ns.domain == "WebKitErrorDomain" && ns.code == 102) { say("网页没有打开：\(loadFailure(ns))", fades: false) }
  }

  func webViewDidClose(_ webView: WKWebView) { window.close() }
  func windowWillClose(_ notification: Notification) {
    let had = window.isKeyWindow
    dispose()
    window.parent?.removeChildWindow(window)
    opener?.popups.removeAll { $0 === self }
    if had { owner?.returnToHerdr(opener?.view.window) }
  }
}

/// The files pages save. They go on when their tab closes.
final class Downloads: NSObject, WKDownloadDelegate {
  private struct Item { weak var page: Page?; var theirs: Bool; var file: URL?; var card: Card?; var watch: NSKeyValueObservation? }
  private var items: [ObjectIdentifier: (download: WKDownload, item: Item)] = [:]
  weak var owner: WebViewDaemon?
  var busy: Bool { !items.isEmpty }

  func take(_ download: WKDownload, from page: Page, theirs: Bool) {
    var at: Page? = page
    // A window that was opened only for the file has nothing to show.
    if let popup = page as? Popup, popup.webView.backForwardList.currentItem == nil {
      at = popup.tab
      DispatchQueue.main.async { popup.window.close() }
    }
    items[ObjectIdentifier(download)] = (download, Item(page: at, theirs: theirs))
    download.delegate = self
  }

  private func page(_ id: ObjectIdentifier) -> Page? {
    if let page = items[id]?.item.page, !page.unseen { return page }
    return owner?.shownPage
  }

  /// A name that nobody has: a file that is there, or on its way, is never written over.
  private func free(_ suggested: String) -> URL {
    let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()).appendingPathComponent("Downloads", isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var name = String(String.UnicodeScalarView(suggested.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })).replacingOccurrences(of: "/", with: "_")
    while name.hasPrefix(".") { name.removeFirst() }
    let ext = String((name as NSString).pathExtension.prefix(20))
    var stem = String((name as NSString).deletingPathExtension.prefix(120))
    while stem.utf8.count > 200 { stem.removeLast() }
    if stem.isEmpty { stem = "download" }
    for n in 0... {
      let url = folder.appendingPathComponent(stem + (n > 0 ? " (\(n))" : "") + (ext.isEmpty ? "" : ".\(ext)"))
      let there = (try? FileManager.default.attributesOfItem(atPath: url.path)) != nil // a broken link too
      if !there && !items.values.contains(where: { $0.item.file == url }) { return url }
    }
    fatalError("no end")
  }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
    let id = ObjectIdentifier(download)
    guard let asking = page(id) else { items[id] = nil; completionHandler(nil); return }
    asking.maySave(free(suggestedFilename).lastPathComponent, theirs: items[id]?.item.theirs == true) { [weak self] yes in
      guard let self = self, yes else { self?.items[id] = nil; completionHandler(nil); return }
      let url = self.free(suggestedFilename), name = url.lastPathComponent
      let card = self.page(id)?.say("正在下载 \(name)…", buttons: ["取消"], fades: false) { [weak self] pressed in
        if pressed != nil { self?.items.removeValue(forKey: id)?.download.cancel { _ in try? FileManager.default.removeItem(at: url) } }
      }
      self.items[id]?.item.file = url
      self.items[id]?.item.card = card
      self.items[id]?.item.watch = download.progress.observe(\.fractionCompleted) { [weak card] progress, _ in
        let text = progress.isIndeterminate ? "正在下载 \(name)…" : "正在下载 \(name)（\(Int(progress.fractionCompleted * 100))%）"
        DispatchQueue.main.async { if let card = card, card.label.stringValue != text { card.label.stringValue = text } }
      }
      completionHandler(url)
    }
  }

  private func end(_ download: WKDownload) -> (URL, Page?)? {
    let id = ObjectIdentifier(download), at = page(id)
    guard let item = items.removeValue(forKey: id)?.item, let url = item.file else { return nil }
    item.card?.end(nil)
    return (url, at)
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard let (url, at) = end(download) else { return }
    // As a browser does it: macOS then checks the file before it opens for the first time.
    var mark = URLResourceValues(), file = url
    mark.quarantineProperties = [kLSQuarantineTypeKey as String: kLSQuarantineTypeWebDownload as String, kLSQuarantineAgentNameKey as String: "Herdr"]
    try? file.setResourceValues(mark)
    // macOS 26.2 drops kLSQuarantineAgentNameKey via URLResourceValues; fill field 3 directly when empty.
    url.path.withCString { cPath in
      let name = "com.apple.quarantine"
      let len = getxattr(cPath, name, nil, 0, 0, 0)
      var fields = ["0081", String(Int(Date().timeIntervalSince1970), radix: 16), "", UUID().uuidString]
      if len > 0 {
        var buf = [UInt8](repeating: 0, count: len)
        if getxattr(cPath, name, &buf, len, 0, 0) == len,
           let cur = String(bytes: buf, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) {
          let parts = cur.split(separator: ";", omittingEmptySubsequences: false).map(String.init)
          if parts.count == 4 { fields = parts }
        }
      }
      if fields[2].isEmpty {
        fields[2] = "Herdr"
        let out = fields.joined(separator: ";")
        out.withCString { _ = setxattr(cPath, name, $0, out.utf8.count, 0, 0) }
      }
    }
    at?.say("已下载到“下载”文件夹：\(url.lastPathComponent)", buttons: ["关闭", "在访达中显示"]) { if $0 == "在访达中显示" { NSWorkspace.shared.activateFileViewerSelecting([url]) } }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    guard let (url, at) = end(download) else { return }
    // When it could not be made, what is there now is someone else's.
    if (error as NSError).code != NSURLErrorCannotCreateFile { try? FileManager.default.removeItem(at: url) }
    at?.say("没有下载成功：\(url.lastPathComponent)。\(error.localizedDescription)", fades: false)
  }
}

// MARK: - Tab Slot & Main Daemon Controller

struct StageRect {
  var x: Double
  var y: Double
  var w: Double
  var h: Double
  var vpW: Double
  var vpH: Double
}

final class TabSlot: Page, WKScriptMessageHandler {
  var tabId: String
  var popups: [Popup] = []
  var currentUrl: String = ""
  var currentTitle: String = ""
  /// Why the last page did not come, until one does. So it is still there while the page is tried again.
  var lastError: String = ""
  /// There is no page to show, and the tab says why. A question that came up on the way must be seen, though.
  var hides: Bool { !lastError.isEmpty && !asks }
  /// The page it was on when the way to the next one failed.
  private var behind: String? { lastError.isEmpty ? nil : webView.url.flatMap { $0.scheme == "about" || $0.absoluteString == currentUrl ? nil : $0.absoluteString } }
  var canGoBack: Bool { behind != nil || webView.canGoBack }
  var isLoading: Bool = false
  var overlayMounted: Bool = false
  var pendingOverlayExpand: Bool = false
  var childPickerRegistered: Bool = false
  /// Its file was saved, and the page was not loaded again over what is filled in.
  private var stale = false
  // The local files of the page as they were when it was loaded, and as the last look found them.
  private var files: [String: String] = [:]
  private var seen: [String: String] = [:]
  /// The frames in the page, by the name each gave itself.
  private var frames: [String: WKFrameInfo] = [:]
  private var held: Card?
  /// In whose hand the page is: a person and an agent never work on it at the same time. `paused` is the person's hand too, with a bar that offers to give the page to the agent again.
  enum Hand: String { case person, agent, paused }
  private(set) var hand = Hand.person
  /// Grows each time the page changes hands. What an agent began in one turn ends with it.
  private(set) var turn = 0
  /// An agent worked in this page. What the page wants later may come of that, until the person has gone on to another one.
  private(set) var traces = false
  /// The person put something into the page since they have it.
  private var wrote = false
  /// When the person last did something in the page, when that was a press on something to press there, and when they were told to press again for a file.
  private var didAt = Date.distantPast
  fileprivate var pressedAt = Date.distantPast
  private var toldAt: Date?
  private var led = 0
  private var calls = 0
  /// What the agent's scripts in the page ask before they act, each with its own word.
  var mays: [String: () -> No?] = [:]
  /// The word that the agent's command and the tab it had Herdr make both have.
  var ticket = "" { didSet { awaited = !ticket.isEmpty } }
  /// Nothing has come to that tab yet.
  private(set) var awaited = false
  /// What the person said about each site, for as long as this tab is open.
  private var agentSites: [String: Bool] = [:]
  /// The question about an agent that waits for the person: one at a time.
  private var agentWaits: Card?
  /// The person said no since the agent's last command, or since they last did something here, and is not asked about what the page tries next.
  private var agentDenied = false
  /// Why something the agent's last command led to did not happen.
  var agentBarred: No?
  /// The sites of the frames in the page, or nil when it came back from the history and nobody saw them load.
  private var frameSites: Set<String>? = []
  private var cameBack = false
  private var pages = 0
  private var wanted: (url: String?, file: String?, root: String?)
  /// Its first page did not come. The address stays, for the bar and to load it again.
  var unopened: Bool { webView.url?.scheme ?? "about" == "about" && !currentUrl.isEmpty && !currentUrl.hasPrefix("about:") }
  override var tab: TabSlot? { self }
  override var unseen: Bool { tabId.hasPrefix("__") }

  init(tabId: String, owner: WebViewDaemon, frame: NSRect, annotatorScripts: AnnotatorScripts?) {
    self.tabId = tabId
    let cfg = WKWebViewConfiguration()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    cfg.defaultWebpagePreferences.allowsContentJavaScript = true
    let ucc = WKUserContentController()
    cfg.userContentController = ucc
    super.init(webView: PageView(frame: frame, configuration: cfg), owner: owner)
    ucc.add(self, contentWorld: ANNOTATOR_WORLD, name: "herdrAnnotator")
    ucc.addUserScript(WKUserScript(source: BOOT_JS, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: ANNOTATOR_WORLD))
    registerChildPicker(annotatorScripts)
  }

  func registerChildPicker(_ scripts: AnnotatorScripts?) {
    guard !childPickerRegistered, let s = scripts, !s.child.isEmpty else { return }
    let ucc = webView.configuration.userContentController
    ucc.addUserScript(WKUserScript(source: s.child, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: ANNOTATOR_WORLD))
    ucc.addUserScript(WKUserScript(source: s.component, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: .page))
    childPickerRegistered = true
  }

  override func leave() {
    super.leave()
    for popup in popups { popup.window.close() }
  }

  func resetForReuse() {
    tabId = "__spare__"
    leave()
    clearNotices()
    webView.stopLoading()
    view.removeFromSuperview()
    currentUrl = ""
    currentTitle = ""
    lastError = ""
    isLoading = false
    if hand != .person { pass(to: .person) }
    traces = false
    agentSites = [:]
    mays = [:]
    ticket = ""
    resetLook()
    overlayMounted = false
    pendingOverlayExpand = false
    webView.loadHTMLString("<!doctype html><html><body></body></html>", baseURL: nil)
  }

  override func dispose() {
    super.dispose()
    webView.configuration.userContentController.removeScriptMessageHandler(forName: "herdrAnnotator", contentWorld: ANNOTATOR_WORLD)
  }

  func load(urlStr: String?, filePath: String?, readRoot: String?) {
    leave()
    wanted = (urlStr, filePath, readRoot)
    if let f = filePath, !f.isEmpty {
      let fileUrl = URL(fileURLWithPath: f)
      let rootUrl: URL
      if let rr = readRoot, !rr.isEmpty {
        rootUrl = URL(fileURLWithPath: rr, isDirectory: true)
      } else {
        rootUrl = fileUrl.deletingLastPathComponent()
      }
      currentUrl = fileUrl.absoluteString
      isLoading = true
      if hand != .agent { called = (.other, nil) }
      webView.loadFileURL(fileUrl, allowingReadAccessTo: rootUrl)
      return
    }
    if let u = urlStr, let parsed = URL(string: u) {
      currentUrl = u
      isLoading = true
      go(URLRequest(url: parsed), theirs: hand != .agent)
    }
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    isLoading = true
    if let u = webView.url?.absoluteString { currentUrl = u }
    files = [:]
    if let url = webView.url, url.isFileURL { files[url.path] = fileStamp(url.path) }
  }

  override func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    super.webView(webView, didCommit: navigation)
    if going.theirs && hand != .agent { traces = false }
    frames = [:]
    if webView.url?.scheme != "about" { awaited = false }
    held?.end(nil)
    stale = false
    lastError = ""
    owner?.pageChanged(self)
    pages += 1
    frameSites = cameBack ? nil : []
    cameBack = false
  }

  @discardableResult
  override func act(_ action: String) -> Bool {
    if !["width", "scheme"].contains(action) { takeBack() }
    if action == "back", let page = behind {
      webView.stopLoading()
      currentUrl = page
      isLoading = false
      lastError = ""
      owner?.pageChanged(self)
      return true
    }
    if action == "reload" && (unopened || !lastError.isEmpty) {
      // The one that failed, not the one it was on before.
      let file = wanted.file.map { URL(fileURLWithPath: $0) }
      if behind == nil || currentUrl == wanted.url || currentUrl == file?.absoluteString { load(urlStr: wanted.url, filePath: wanted.file, readRoot: wanted.root) }
      else if let url = URL(string: currentUrl), url.isFileURL { load(urlStr: nil, filePath: url.path, readRoot: wanted.root ?? file?.deletingLastPathComponent().path) }
      else { load(urlStr: currentUrl, filePath: nil, readRoot: nil) }
      return true
    }
    return super.act(action)
  }

  // MARK: Whose turn it is

  /// The only place where the page changes hands.
  func pass(to next: Hand) {
    let had = hand
    hand = next
    turn += 1
    if had == .agent { wrote = false }
    toldAt = nil
    led = owner?.stops ?? 0
    clearBar()
    switch next {
    case .person: break
    case .agent:
      traces = true
      stand("Agent 正在操作这个网页。", ["停止"], aside: false) { [weak self] _ in if let self = self { self.owner?.stopAgents(in: self) } }
    case .paused:
      stand("你在操作，Agent 已暂停。交给 Agent 后，它能看到和改动这一页的内容，也包括你写的。", ["关闭", "交给 Agent"], aside: true) { [weak self] pressed in
        guard let self = self else { return }
        let stopped = self.owner?.agentsStopped == true
        self.pass(to: pressed == "交给 Agent" && !stopped ? .agent : .person)
        if stopped { self.owner?.sayStopped(in: self) }
      }
    }
    agentIsHere()
    agentWaits?.end(nil)
    guard had == .agent else { return }
    if underWay && sentTo == nil { underWay = false; isLoading = false; webView.stopLoading() }
    owner?.endAgents(in: tabId)
  }

  func takeBack() { if hand == .agent { pass(to: .paused) } }

  override func personActed(wrote: Bool = false) {
    super.personActed(wrote: wrote)
    takeBack()
    didAt = Date()
    agentDenied = false
    if wrote { self.wrote = true }
  }

  /// A file chooser is the person's when it comes right after their press. Once they were told, the page may take longer: some ask their server first.
  func mayChoose() -> Bool {
    if !traces || -pressedAt.timeIntervalSinceNow < 0.7 || toldAt.map({ didAt > $0 }) == true && -didAt.timeIntervalSinceNow < 10 { return true }
    toldAt = Date()
    return false
  }

  /// Has an agent the page? Not when someone has pressed 停止 since, in any window of Herdr.
  func agentHas() -> Bool {
    if hand == .agent, owner?.stopped(since: led) != false { pass(to: .person) }
    return hand == .agent
  }

  /// An agent that says nothing for so long has gone.
  private func agentIsHere() {
    calls += 1
    let now = calls
    DispatchQueue.main.asyncAfter(deadline: .now() + AGENT_IDLE) { [weak self] in
      guard let self = self, self.calls == now else { return }
      if self.hand != .person { self.pass(to: .person) }
      self.traces = false
    }
  }

  /// Why an agent's command ended before it was done.
  private var over: No { no(owner?.agentsStopped == true ? AGENT_STOPPED : hand == .paused ? AGENT_TAKEN : AGENT_MOVED) }

  // MARK: An agent at work in this page

  override func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) {
    let site = agentSite(url?.scheme, url?.host)
    if agentHas() {
      guard let site = site else { then(true); return }
      agentMay(site) { [weak self] why in
        if let why = why {
          if how.way != .window { self?.isLoading = false }
          self?.agentBarred = no("The page was to go on to another site, or to open a window there. \(why["error"]!)\(how.sent == nil ? "" : " \(AGENT_SENT)")", site)
        }
        then(why == nil)
      }
      return
    }
    // The person has it, but what an agent began can still come. A page that loads itself again may, as long as it takes nothing with it that they wrote. A file is asked for in maySave.
    // The answer to a form that was sent is let in: without it nothing would say that it was, and the person would send it again.
    if !traces || how.theirs || how.way == .file || how.again && !wrote || how.sent != nil && how.sent == domain(url) { then(true); return }
    askLate(how.way == .window ? "网页要打开一个窗口" : how.way == .frame && how.sent == nil ? "网页要发送内容" : "网页要打开另一页", how.sent != nil ? "刚才提交的内容可能已经生效，这是提交后的下一页。" : how.way == .page ? "允许后，这一页没有提交的内容会丢失。" : "", site: site ?? "") { [weak self] yes in
      if yes && how.way == .page { self?.going.theirs = true }
      then(yes)
    }
  }

  private func askLate(_ title: String, _ text: String, site: String = "", _ then: @escaping (Bool) -> Void) {
    if agentDenied { then(false); return }
    agentAsks(title, "可能是 Agent 刚才的操作引起的。\(text)", site: site) { [weak self] pressed in
      if pressed == "不允许" { self?.agentDenied = true }
      then(pressed == "允许")
    }
  }

  override func frameCame(from url: URL?) {
    guard let url = url else { cameBack = true; return }
    if let site = agentSite(url.scheme, url.host) { frameSites?.insert(site) }
  }

  /// Nil when the agent has the page and may see this site, or why not. A page of this computer needs no word for its site, but still for the page.
  /// After a no there is no other question: a page can try one site after the other.
  func agentMay(_ site: String, replaces: Bool = false, _ then: @escaping (No?) -> Void) {
    let has = agentHas(), known = isThisComputer(site) || agentSites[site] == true
    if owner?.agentsStopped == true || hand == .paused { then(over); return }
    if agentSites[site] != false && has && known { then(nil); return }
    if agentWaits != nil { then(no(AGENT_WAITS)); return }
    if agentSites[site] == false || agentDenied { then(no(AGENT_REFUSED, site)); return }
    let began = owner?.stops ?? 0
    let may = known ? "允许后，Agent 能看到和改动这个标签页的内容，也包括你写的。" : "你可能登录了它。允许后，Agent 能看到这个网站上的内容，也能替你点击和填写，包括改动你写的：整个网站都可以，不只是这一页，也包括它的其他端口和没有加密的 http 页面。只对这个标签页有效。"
    agentAsks(known ? "Agent 想操作这个标签页" : "Agent 想看和操作这个网站", (replaces ? "它要在这个标签页打开另一个地址，现在这一页会关掉。" : "") + may + "你一动手，它就停下。", site: site) { [weak self] pressed in
      guard let self = self else { return }
      let stopped = self.owner?.stopped(since: began) != false, yes = pressed == "允许"
      if pressed != nil { self.agentSites[site] = yes; self.agentDenied = !yes }
      if yes && !stopped && !self.agentHas() { self.pass(to: .agent) }
      then(stopped || pressed == nil ? self.over : yes ? nil : no(AGENT_REFUSED, site))
    }
  }

  /// `then` gets the button, or nil when there is no answer.
  private func agentAsks(_ title: String, _ text: String, site: String = "", _ then: @escaping (String?) -> Void) {
    if agentWaits != nil { then(nil); return }
    agentWaits = askAside(title, text, site: site, buttons: ["不允许", "允许"]) { [weak self] pressed in
      self?.agentWaits = nil
      then(pressed)
    }
  }

  func agentSaves(_ file: String, _ then: @escaping (Bool) -> Void) {
    let name = asWritten(file)
    if !agentHas() { askLate("网页要下载一个文件", "\n\(name)\n允许后会存到“下载”文件夹。", then); return }
    agentAsks("Agent 点的按钮要下载一个文件", "\(name)\n允许后会存到“下载”文件夹。") { [weak self] pressed in
      if let self = self, pressed != "允许" { self.agentBarred = pressed == nil ? self.over : no("The user did not allow a download. The name of the file follows.", name) }
      then(pressed == "允许")
    }
  }

  /// Runs in the world of the host's own scripts, where the page sees nothing of it and changes nothing. It checks the site itself:
  /// the address the web view gives can be that of the next page already. That something ran the page can tell: for WebKit it is an act of the person.
  private func inPage(_ what: String, _ more: [String: Any] = [:], frame: WKFrameInfo? = nil, _ then: @escaping ([String: Any]) -> Void) {
    let given: [String: Any] = ["what": what, "site": more["site"] ?? "", "ref": more["ref"] ?? "", "text": more["text"] ?? "", "may": more["may"] ?? "", "turn": turn]
    webView.callAsyncJavaScript(AGENT_JS, arguments: given, in: frame, in: ANNOTATOR_WORLD) { answer in
      switch answer {
      case .success(let value): then(value as? [String: Any] ?? no("The page gave no answer."))
      case .failure(let error):
        let ns = error as NSError
        let unscripted = frame != nil
          && ns.code == WKError.javaScriptExceptionOccurred.rawValue
          && (ns.userInfo["WKJavaScriptExceptionMessage"] as? String) == "Cannot execute JavaScript in this document"
        then(["error": "The page gave no answer.", "gone": (error as? WKError)?.code == .javaScriptInvalidFrameTarget, "unscripted": unscripted])
      }
    }
  }

  /// The answers of the page and of every frame in it (dispatched concurrently across frames).
  private func everywhere(_ what: String, _ then: @escaping ([[String: Any]]) -> Void) {
    let targets: [(String, WKFrameInfo?)] = [("", nil)] + frames.map { ($0.key, $0.value) }
    var results = Array<[String: Any]?>(repeating: nil, count: targets.count)
    var remaining = targets.count
    for (idx, (name, frame)) in targets.enumerated() {
      inPage(what, frame: frame) { [weak self] answer in
        if answer["gone"] as? Bool == true {
          self?.frames[name] = nil
        } else {
          results[idx] = answer
        }
        remaining -= 1
        if remaining == 0 {
          then(results.compactMap { $0 })
        }
      }
    }
  }

  /// Which page is here, if the agent may know. It waits for the person's answer, and no script runs in the page before that. The address the web view gives
  /// can be that of the next page already, so the page is asked too.
  private func agentPage(_ then: @escaping ([String: Any]) -> Void) {
    guard let site = agentSite(webView.url?.scheme, webView.url?.host) else { then(no("There is no web page here.")); return }
    agentMay(site) { [weak self] why in
      if let why = why { then(why); return }
      self?.inPage("where") { at in
        guard at["error"] == nil, let real = agentSite(at["scheme"] as? String, at["site"] as? String) else { then(at.merging(no(AGENT_MOVED)) { old, _ in old }); return }
        self?.agentMay(real) { then($0 ?? at.merging(["site": real]) { $1 }) }
      }
    }
  }

  /// A new command of an agent: what became of the one before does not count for it.
  func agentBegins() {
    agentBarred = nil
    agentDenied = false
  }

  /// `go` says whether the command may still go on: nil, or why not. What it does in the page asks that once more, right before it does it.
  func agentActs(_ what: String, _ body: [String: Any], go: @escaping () -> No?, _ done: @escaping ([String: Any]) -> Void) {
    agentBegins()
    agentPage { [weak self] at in
      guard let self = self else { return }
      if at["error"] != nil { done(at); return }
      let turn = self.turn
      let go = { [weak self] () -> No? in
        guard let self = self else { return no(AGENT_CLOSED) }
        return self.agentHas() && self.turn == turn ? go() : self.over
      }
      if let why = go() { done(why); return }
      self.agentIsHere()
      if what == "screenshot" { self.agentShot(body, go, done); return }
      if what != "read" && self.writing { done(no(AGENT_CARD)); return }
      // What the person is asked about stays as it is until they have answered.
      if what != "read" && self.agentWaits != nil { done(no(AGENT_WAITS)); return }
      let word = randomHexToken()
      self.mays[word] = go
      self.inPage(what, body.merging(["site": at["site"]!, "may": word]) { $1 }) { answer in
        self.mays[word] = nil
        if what == "read" || answer["error"] != nil { done(go() ?? self.noted(answer)) } else { self.agentRests { done($0.merging(answer) { rest, _ in rest }) } }
      }
    }
  }

  /// A picture shows the frames and the embedded files too, so it needs the person's word for their sites as well.
  private func agentShot(_ body: [String: Any], _ go: @escaping () -> No?, _ done: @escaping ([String: Any]) -> Void) {
    guard let sites = frameSites else { done(no("This page came back from the history, so it is not known what the frames in it show. Open its address again, then take the picture.")); return }
    let page = pages
    everywhere("sights") { [weak self] sights in
      if let bad = sights.first(where: { $0["error"] != nil && $0["unscripted"] as? Bool != true }) { done(bad); return }
      func next(_ left: [String]) {
        guard let self = self else { return }
        if let one = left.first {
          self.agentMay(one) { if let why = $0 { done(why) } else { next(Array(left.dropFirst())) } }
          return
        }
        self.picture { image, why in
          // What was looked at before the person's answers must still be what the picture shows.
          self.everywhere("sights") { after in
            if let bad = after.first(where: { $0["error"] != nil && $0["unscripted"] as? Bool != true }) { done(bad); return }
            guard self.pages == page, self.frameSites == sites, sitesIn(after) == sitesIn(sights) else { done(no(AGENT_MOVED)); return }
            if let why = go() { done(why); return }
            done(self.noted(savePicture(image.map { NSImage(cgImage: $0, size: .zero) }, to: body["path"] as? String ?? "") ?? no(image == nil ? why : "The picture could not be saved.")))
          }
        }
      }
      next(sites.union(sitesIn(sights)).sorted())
    }
  }

  /// The page as it looks, with grey over what an agent may not see. An agent can also read the file of the picture behind a dialog.
  func picture(_ done: @escaping (CGImage?, String) -> Void) {
    let page = pages
    covers { [weak self] before in
      guard let self = self else { done(nil, AGENT_CLOSED); return }
      self.webView.takeSnapshot(with: nil) { image, error in
        self.covers { after in
          guard let image = image, let whole = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { done(nil, "The page gave no picture."); return }
          guard let before = before, let after = after, self.pages == page, before.count == after.count else { done(nil, AGENT_MOVED); return }
          // Something that moves was anywhere between the two.
          done(covered(whole, zip(before, after).map { $0.union($1) }, scale: CGFloat(whole.width) / image.size.width * self.webView.pageZoom), AGENT_MOVED)
        }
      }
    }
  }

  /// Where the page and its frames show what an agent may not see, or nil when one of them does not say.
  private func covers(_ then: @escaping ([CGRect]?) -> Void) {
    everywhere("cover") { all in
      if all.contains(where: { $0["cover"] == nil && $0["unscripted"] as? Bool != true }) { then(nil); return }
      let lost = all.contains { $0["lost"] as? Bool == true || $0["unscripted"] as? Bool == true }
      let places = all.flatMap { one in (lost ? ["cover", "frames"] : ["cover"]).flatMap { one[$0] as? [[Double]] ?? [] } }
      then(places.filter { $0.count == 4 }.map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) })
    }
  }

  /// With what else the agent should know.
  private func noted(_ answer: [String: Any]) -> [String: Any] {
    guard answer["error"] == nil else { return answer }
    let note = !popups.isEmpty ? "A window of the page is open over it. Only the user can use that one." : stale ? AGENT_STALE : nil
    return answer.merging(note.map { ["note": $0] } ?? [:]) { $1 }
  }

  /// Says where the page is once it has come to rest, or that the person has a question to answer.
  func agentRests(_ done: @escaping ([String: Any]) -> Void) {
    agentIsHere()
    let began = Date(), tab = tabId, turn = self.turn
    var quiet = false // seen once already: a page that may go on does not load at once
    func look() {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
        guard let self = self, self.tabId == tab else { done(no(AGENT_CLOSED)); return }
        guard self.agentHas(), self.turn == turn else { done(self.over); return }
        let waited = Date().timeIntervalSince(began), loads = self.isLoading || self.webView.isLoading
        if self.agentWaits != nil {
          quiet = false
          if waited > 90 { done(no(AGENT_WAITS)) } else { look() }
        } else if let why = self.agentBarred {
          done(why)
        } else if loads ? waited < 15 : !quiet { quiet = !loads; look() } else if !loads && !self.lastError.isEmpty {
          done(no("The page did not load: \(self.lastError)"))
        } else {
          self.agentPage { at in
            done(self.noted(at).merging(["tab": self.tabId, "loading": self.isLoading]) { $1 })
          }
        }
      }
    }
    look()
  }

  /// Not the person's doing, so whose turn it is stays.
  private func loadAgain() { super.act("reload") }

  /// Loads the page again once its files have been saved, and the saving is over.
  func followFiles() {
    guard let path = webView.url?.path, webView.url?.isFileURL == true, files[path] != nil, !webView.isLoading else { return }
    let now = Dictionary(uniqueKeysWithValues: files.keys.map { ($0, fileStamp($0)) })
    defer { seen = now }
    guard now != files, now == seen, now[path] != "" else { return }
    files = now
    everywhere("work") { [weak self] all in
      guard let self = self else { return }
      let holds = self.writing || all.contains { $0["work"] as? Bool != false }
      if !holds && self.popups.isEmpty { self.loadAgain(); return }
      self.held?.end(nil)
      self.stale = true
      self.held = self.say("文件改了。页面里有填写的内容，所以没有自动刷新。", buttons: ["关闭", "刷新"], fades: false) { [weak self] in if $0 == "刷新" { self?.act("reload") } }
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    isLoading = false
    if let u = webView.url?.absoluteString { currentUrl = u }
    if let t = webView.title, !t.isEmpty { currentTitle = t }
    if webView.url?.isFileURL == true {
      webView.evaluateJavaScript("[...document.querySelectorAll('link[href], script[src], img[src], iframe[src]')].map((el) => el.href || el.src)", in: nil, in: ANNOTATOR_WORLD) { [weak self] found in
        for case let at as String in (try? found.get()) as? [Any] ?? [] {
          if let url = URL(string: at), url.isFileURL { self?.files[url.path] = fileStamp(url.path) }
        }
      }
    }
    if overlayMounted {
      owner?.injectOverlay(into: self, expand: pendingOverlayExpand)
      pendingOverlayExpand = false
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    isLoading = false
    underWay = false
    failed(error as NSError)
  }

  private func failed(_ error: NSError) {
    if error.code != NSURLErrorCancelled {
      if let at = error.userInfo[NSURLErrorFailingURLStringErrorKey] as? String { currentUrl = at }
      // WebKit's 102: the address was a file to download, so the page stays.
      lastError = error.domain == "WebKitErrorDomain" && error.code == 102 ? "" : loadFailure(error)
    }
    owner?.pageChanged(self)
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    isLoading = false
    underWay = false
    let ns = error as NSError
    if ns.code != NSURLErrorCancelled { sentTo = nil }
    failed(ns)
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let raw = message.body as? String,
          let data = raw.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let action = req["action"] as? String else { return }
    if action == "frame", let name = req["name"] as? String {
      if !message.frameInfo.isMainFrame { frames[name] = req["gone"] as? Bool == true ? nil : message.frameInfo }
      return
    }
    // What the person does here without a key or the mouse, as with VoiceOver. A script of the page can make it look so too, but not a press: it takes the page back and frees nothing.
    if action == "acted" {
      takeBack()
      if req["wrote"] as? Bool == true { wrote = true }
      if req["pressed"] as? Bool == true { pressedAt = Date() }
      return
    }
    let reqId = (req["reqId"] as? String) ?? ""
    let payload = (req["payload"] as? [String: Any]) ?? [:]
    owner?.handleAnnotatorBridge(slot: self, reqId: reqId, action: action, payload: payload)
  }
}

final class WebViewDaemon: NSObject, NSApplicationDelegate {
  let stateFile: String
  let dataRoot: String
  let herdrAppHome: String
  let annotatorDataRoot: String
  let overlayScriptPath: String
  let annotatorDaemonScriptPath: String
  let token = randomHexToken(24)
  let downloads = Downloads()
  /// The person pressed 停止. Only the person takes it back. It is a file, so any other host and page-cli.mjs find it too, and it is looked at each time.
  var agentsStopped: Bool { unwritten.stopped || FileManager.default.fileExists(atPath: "\(dataRoot)/agents-stopped") }
  /// How often anyone pressed 停止, as the length of a file: it only grows, so what began before a press never goes on, also not after 重新允许.
  var stops: Int { unwritten.stops + ((try? FileManager.default.attributesOfItem(atPath: "\(dataRoot)/agents-stops")[.size] as? Int) ?? 0) }
  /// What a full disk did not take.
  private var unwritten = (stopped: false, stops: 0)
  func stopped(since: Int) -> Bool { agentsStopped || stops != since }
  private var stoppedCard: Card?
  private var stoppedSaid = Date.distantPast
  /// Agents that wait for a tab they had Herdr make, by its ticket.
  private var agentOpens: [String: ([String: Any]) -> Void] = [:]
  /// Every command that has no answer yet, with its tab: a page that is gone gives none.
  private var agentAsks: [Int: (tab: String, done: ([String: Any]) -> Void)] = [:]
  private var commands = 0

  private var server: LoopbackHttpServer!
  private var panel: WebHostPanel!
  private var slots: [String: TabSlot] = [:]
  private var spareSlot: TabSlot? = nil
  private var preloadedSlots: [String: (slot: TabSlot, at: Date)] = [:]
  private var activeTabId: String = ""
  private var desiredVisible: Bool = false
  private var stageRect = StageRect(x: 272, y: 80, w: 1200, h: 800, vpW: 1600, vpH: 960)
  private struct CutoutRect: Equatable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let r: Double
  }
  private var cutouts: [CutoutRect] = []
  private var lastCutoutSig: String = ""
  private var lastBgColor: NSColor = .windowBackgroundColor
  private var herdrPid: Int32 = 0
  private var herdrWinId: Int = 0
  private var lastHerdrBounds = CGRect.zero
  private var ours: [Int32: Bool] = [:]
  private var unsure = false
  private var trackTimer: Timer?
  private var ticks = 0
  private var movedAt = Date.distantPast
  /// Is Herdr the app in front, or hidden? AppKit takes longer to say so than all the rest of a look at the windows.
  private var herdrApp: (at: Date, active: Bool, hidden: Bool)?
  private var fileAsks: DispatchSourceFileSystemObject?
  private var filesRoot = ""
  private var idleTimer: Timer?
  private var fileTimer: Timer?
  private var lastActivity = Date()
  private var lastActiveHeartbeat = Date()
  private var cachedAnnotatorScripts: (mtime: Date, scripts: AnnotatorScripts)? = nil
  private let annotatorLock = NSLock()
  private var backdropFiles: [String: String] = [:]
  /// The capture whose picture each tab still wants.
  private var backdropWanted: [String: Int] = [:]
  private let backdropMine = "backdrop-\(ProcessInfo.processInfo.processIdentifier)-"
  private var ending: DispatchSourceSignal?
  private var backdropSeq: Int = 0
  private var transitionSeq: Int = 0
  private var lastTransitionReason: String = "boot"
  private var lastBackdropMs: Double = 0
  private var lastBackdropBytes: Int = 0
  private var lastBackdropFormat: String = "png"
  private var lastErrorText: String = ""

  private func recordTransition(_ reason: String) {
    transitionSeq += 1
    lastTransitionReason = reason
  }

  init(stateFile: String, dataRoot: String) {
    self.stateFile = stateFile
    self.dataRoot = dataRoot
    let herdrDataDir = URL(fileURLWithPath: dataRoot).deletingLastPathComponent().path
    self.annotatorDataRoot = "\(herdrDataDir)/browser-annotator"
    self.herdrAppHome = URL(fileURLWithPath: herdrDataDir).deletingLastPathComponent().path
    self.overlayScriptPath = "\(herdrAppHome)/mods/browser-annotator/annotator-overlay.js"
    self.annotatorDaemonScriptPath = "\(herdrAppHome)/mods/browser-annotator/annotator-daemon.mjs"
    super.init()
    downloads.owner = self
  }

  private func sanitizeBackdropId(_ tabId: String) -> String {
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
    let out = tabId.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    let s = String(out)
    return s.isEmpty ? "tab" : String(s.prefix(80))
  }

  private func backdropRelPath(for absPath: String) -> String {
    let prefix = herdrAppHome.hasSuffix("/") ? herdrAppHome : "\(herdrAppHome)/"
    return absPath.hasPrefix(prefix) ? String(absPath.dropFirst(prefix.count)) : ""
  }

  private func clearBackdropFile(for tabId: String) {
    backdropWanted[tabId] = nil
    if let old = backdropFiles.removeValue(forKey: tabId) {
      try? FileManager.default.removeItem(atPath: old)
    }
  }

  private func ensureSecureDataRoot() {
    try? FileManager.default.createDirectory(at: URL(fileURLWithPath: dataRoot), withIntermediateDirectories: true)
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dataRoot)
  }

  /// The files of hosts that are gone. One that started at the same moment keeps its own.
  private func purgeOrphanedBackdrops() {
    ensureSecureDataRoot()
    for name in (try? FileManager.default.contentsOfDirectory(atPath: dataRoot)) ?? [] where name.hasPrefix("backdrop-") || name.hasPrefix("files-") {
      let path = "\(dataRoot)/\(name)", owner = name.hasPrefix("files-") ? try? String(contentsOfFile: "\(path)/pid", encoding: .utf8) : name.split(separator: "-").dropFirst().first.map(String.init)
      if let pid = owner.flatMap({ Int32($0) }), isHost(pid, of: stateFile) { continue }
      try? FileManager.default.removeItem(atPath: path)
    }
  }

  /// Asked to end from outside, it leaves no picture of a page behind. Not on the main queue, which may hang: that is why it is asked.
  private func watchForEnd() {
    Darwin.signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    source.setEventHandler { [dataRoot, backdropMine] in
      for name in (try? FileManager.default.contentsOfDirectory(atPath: dataRoot)) ?? [] where name.hasPrefix(backdropMine) { try? FileManager.default.removeItem(atPath: "\(dataRoot)/\(name)") }
      Darwin.signal(SIGTERM, SIG_DFL)
      Darwin.kill(ProcessInfo.processInfo.processIdentifier, SIGTERM)
    }
    source.resume()
    ending = source
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    purgeOrphanedBackdrops()
    watchForEnd()
    installEditMenu()
    setupPanel()
    observeWorkspace()
    startServer()
    scheduleIdleWatch()
    // Pre-warm annotator scripts on background queue + 1 spare WKWebView so first HTML/Web click has 0ms cold boot
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      _ = self?.loadAnnotatorScripts()
      DispatchQueue.main.async { [weak self] in
        self?.ensureSpareSlot()
      }
    }
  }

  private func ensureSpareSlot() {
    if spareSlot != nil { return }
    let s = TabSlot(tabId: "__spare__", owner: self, frame: NSRect(origin: .zero, size: panel.frame.size), annotatorScripts: loadAnnotatorScripts())
    s.webView.loadHTMLString("<!doctype html><html><body></body></html>", baseURL: nil)
    spareSlot = s
  }

  private func scheduleSpareReplenish() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
      self?.ensureSpareSlot()
    }
  }

  private func targetKey(urlStr: String?, filePath: String?) -> String {
    if let f = filePath, !f.isEmpty {
      let path = URL(fileURLWithPath: f).path, stamp = fileStamp(path)
      return stamp.isEmpty ? "" : "file:\(path):\(stamp)"
    }
    if let u = urlStr, !u.isEmpty { return "url:\(u)" }
    return ""
  }

  private func reapExpiredPreloads() {
    let now = Date()
    for (k, entry) in preloadedSlots {
      if now.timeIntervalSince(entry.at) > PRELOAD_TTL_SECONDS {
        preloadedSlots.removeValue(forKey: k)
        if spareSlot == nil {
          entry.slot.resetForReuse()
          spareSlot = entry.slot
        } else {
          entry.slot.dispose()
        }
      }
    }
  }

  /// What was loaded ahead turned out to be a file. A click on it starts anew.
  func forgetPreload(_ page: Page) {
    guard let key = preloadedSlots.first(where: { $0.value.slot === page })?.key, let slot = preloadedSlots.removeValue(forKey: key)?.slot else { return }
    DispatchQueue.main.async { slot.dispose() }
  }

  private func popWarmSlot(tabId: String) -> TabSlot {
    if let s = spareSlot {
      spareSlot = nil
      s.tabId = tabId
      s.view.frame = NSRect(origin: .zero, size: panel.frame.size)
      s.registerChildPicker(loadAnnotatorScripts())
      scheduleSpareReplenish()
      return s
    }
    let s = TabSlot(tabId: tabId, owner: self, frame: NSRect(origin: .zero, size: panel.frame.size), annotatorScripts: loadAnnotatorScripts())
    scheduleSpareReplenish()
    return s
  }

  private func installEditMenu() {
    let mainMenu = NSMenu()
    let appItem = NSMenuItem()
    mainMenu.addItem(appItem)
    let editItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = editMenu
    mainMenu.addItem(editItem)
    NSApp.mainMenu = mainMenu
  }

  private func setupPanel() {
    panel = WebHostPanel(
      contentRect: NSRect(x: 200, y: 200, width: 900, height: 640),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.level = .normal
    panel.hasShadow = false
    panel.isOpaque = true
    panel.backgroundColor = .windowBackgroundColor
    panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    panel.hidesOnDeactivate = false
    panel.animationBehavior = .none
    panel.acceptsMouseMovedEvents = true
    panel.onAnnotate = { [weak self] in
      guard let self = self, let slot = self.slots[self.activeTabId] else { return }
      self.handleAnnotateCommand(slot: slot, mode: "toggle")
    }
    panel.onClose = { [weak self] shift in
      guard let self = self, !self.activeTabId.isEmpty else { return false }
      let inFiles = self.activeTabId.hasPrefix("fe-wv-"), home = self.herdrAppHome
      if inFiles && shift { return false }
      DispatchQueue.global(qos: .userInitiated).async { // HERDR_APP_HOME: of all Herdrs that run, the one of this page
        _ = runTool("herdr-app", ["do", inFiles ? "file-editor.close" : "web-viewer.close"], env: ["HERDR_APP_HOME": home])
      }
      return true
    }
  }

  var shownPage: Page? { slots[activeTabId] }

  /// The keyboard goes back to the page, and Herdr to the front of the other apps.
  func returnToHerdr(_ window: NSWindow?) {
    if herdrPid > 0 && NSApp.isActive { NSRunningApplication(processIdentifier: herdrPid)?.activate(options: []) }
    guard let window = window as? WebHostPanel, window.isVisible else { return }
    window.makeKey()
    window.makeFirstResponder(window.page?.webView)
  }

  /// The windows a page opened show only with their tab.
  func placePopups() {
    for slot in slots.values {
      for popup in slot.popups {
        let shown = panel.isVisible && slot.tabId == activeTabId && !popup.waits, window = popup.window
        if shown && window.parent == nil {
          panel.addChildWindow(window, ordered: .above)
          window.makeFirstResponder(popup.webView)
          // One that an agent opened leaves the keyboard where it is.
          if slot.traces { window.orderFront(nil) } else { window.makeKeyAndOrderFront(nil) }
        } else if !shown && window.parent != nil {
          panel.removeChildWindow(window)
          window.orderOut(nil)
        }
        if shown && window.level != panel.level { window.level = panel.level }
      }
    }
  }

  private func observeWorkspace() {
    let nc = NSWorkspace.shared.notificationCenter
    for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification, NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification] {
      nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.herdrApp = nil }
    }
    nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      // Only re-assert relative Z-order when Herdr or this panel activates; never disturb other frontmost apps
      self.reconcileVisibilityAndFrame(forceOrder: self.isHostAppActive())
    }
    nc.addObserver(forName: NSWorkspace.didHideApplicationNotification, object: nil, queue: .main) { [weak self] _ in
      self?.reconcileVisibilityAndFrame(forceOrder: false)
    }
    nc.addObserver(forName: NSWorkspace.didUnhideApplicationNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      if self.desiredVisible { self.lastActiveHeartbeat = Date() }
      self.reconcileVisibilityAndFrame(forceOrder: self.isHostAppActive())
    }
    nc.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      if self.desiredVisible { self.lastActiveHeartbeat = Date() }
      self.reconcileVisibilityAndFrame(forceOrder: self.isHostAppActive())
      // Follow-up after Space transition animation settles in case findHerdrWindow() was momentarily nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
        guard let self = self, self.desiredVisible, (!self.panel.isVisible || !self.panel.isOnActiveSpace) else { return }
        self.reconcileVisibilityAndFrame(forceOrder: true)
      }
    }
    nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      if self.desiredVisible { self.lastActiveHeartbeat = Date() }
      self.reconcileVisibilityAndFrame(forceOrder: self.isHostAppActive())
    }
    nc.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      if self.desiredVisible { self.lastActiveHeartbeat = Date() }
      self.reconcileVisibilityAndFrame(forceOrder: self.isHostAppActive())
    }
  }

  private func scheduleIdleWatch() {
    idleTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      self.reapExpiredPreloads()
      // No tab has asked for anything since: Herdr is gone, and nobody looks at the picture behind its dialog.
      if Date().timeIntervalSince(self.lastActivity) > 25 { for tab in Array(self.backdropFiles.keys) { self.clearBackdropFile(for: tab) } }
      // Two parts of the app can each start a host at the same moment. The one the file names stays.
      if otherHost(self.stateFile) != nil { self.shutdownClean(); return }
      if self.slots.isEmpty && self.preloadedSlots.isEmpty && !self.downloads.busy && Date().timeIntervalSince(self.lastActivity) > IDLE_EXIT_SECONDS {
        self.shutdownClean()
      }
    }
  }

  private func startTrackingTimer() {
    if trackTimer != nil { return }
    trackTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      self?.track()
    }
  }

  /// Has Herdr a dialog, a menu or the palette open? The page is a window over Herdr's and would lie on top of it. Only Herdr knows of all of them:
  /// its own and those of other people's mods tell nobody else.
  private var covered = false
  /// The mods with a small window beside the page, as the tab says: Herdr names the mod only, not where its window lies.
  private var beside: [String] = []
  /// The Herdr tab ID (`tb...`) that owns the currently visible web panel, if reported by JS.
  private var activeHerdrTabId: String = ""
  private var asking = false
  private var waiting: [() -> Void] = []
  private var heard = Date.distantPast
  private func askHerdr(_ then: (() -> Void)? = nil) {
    if let then = then { waiting.append(then) }
    if asking { return }
    asking = true
    let socket = "\(herdrAppHome)/herdr-app.sock", served = waiting
    waiting = []
    DispatchQueue.global(qos: .userInteractive).async { [weak self] in
      let status = herdrStatus(of: socket)
      DispatchQueue.main.async {
        guard let self = self else { return }
        self.asking = false
        // Filter against LIVE `self.beside` as a Set on main thread so duplicate overlay names
        // and in-flight /sync updates to `beside` never falsely trigger `covered = true` (panel.orderOut).
        let allowed = Set(self.beside)
        // Safety net: if Herdr already switched away from or closed `activeHerdrTabId`, hide immediately (<=50ms)
        // even if JS teardown was cancelled before `/close` landed.
        let tabGone = !self.activeHerdrTabId.isEmpty
          && (status?.tab.map { !$0.isEmpty && $0 != self.activeHerdrTabId } ?? false)
        // Not for a notice, nor for a terminal in a window of its own ("layout"): that can stay open for hours.
        let open = status.map { st in
          tabGone || st.overlays.contains { !$0.hasPrefix("toast") && $0 != "layout" && !allowed.contains($0) }
        }
        if open != nil { self.heard = Date() }
        // One that is busy has not closed its dialog. One that says nothing for ten seconds counts no more.
        let covers = open ?? (self.covered && Date().timeIntervalSince(self.heard) < 10)
        if covers != self.covered { self.covered = covers; self.reconcileVisibilityAndFrame(forceOrder: !covers) }
        for done in served { done() }
        if !self.waiting.isEmpty { self.askHerdr() }
      }
    }
  }

  /// A window moves while the mouse is held down, or just after that. Otherwise ten looks a second are enough.
  private func track() {
    ticks += 1
    if ticks % 3 == 0 { askHerdr() }
    if ticks % 6 != 0, NSEvent.pressedMouseButtons == 0, Date().timeIntervalSince(movedAt) > 0.5 { return }
    reconcileVisibilityAndFrame(forceOrder: false)
  }

  private func lookAtHerdr() -> (at: Date, active: Bool, hidden: Bool) {
    if let last = herdrApp, Date().timeIntervalSince(last.at) < 2 { return last }
    let now = (at: Date(), active: isHostAppActive(), hidden: NSRunningApplication(processIdentifier: herdrPid)?.isHidden == true)
    herdrApp = now
    return now
  }

  private func stopTrackingTimer() {
    trackTimer?.invalidate()
    trackTimer = nil
  }

  /// Is it the Herdr this host works for? Another one, as for a test, has a folder and pages of its own. Nil when it can't be told.
  private func isOurs(_ pid: Int32) -> Bool? {
    if let known = ours[pid] { return known }
    guard let home = appHome(of: pid) else { return nil }
    ours[pid] = home == URL(fileURLWithPath: herdrAppHome).resolvingSymlinksInPath().path
    return ours[pid]
  }

  private func findHerdrWindow() -> (pid: Int32, num: Int, bounds: CGRect, buriedBehindHerdr: Bool)? {
    guard let list = windowList() else { return nil }
    unsure = false
    var running: Set<Int32> = []
    defer { ours = ours.filter { running.contains($0.key) } }
    let selfNum = panel?.windowNumber ?? 0
    var panelZ: Int = -1
    var best: (Int32, Int, CGRect, Int)? = nil
    var bestArea: CGFloat = 0
    for (idx, w) in list.enumerated() {
      guard let num = w[kCGWindowNumber as String] as? Int else { continue }
      // Check our own panel BEFORE filtering layer == 0, because panel uses DOCKED_ACTIVE_LEVEL (layer 1) while Herdr is active
      if selfNum > 0 && num == selfNum {
        panelZ = idx
        continue
      }
      guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
            let owner = w[kCGWindowOwnerName as String] as? String,
            let pid = w[kCGWindowOwnerPID as String] as? Int32,
            let bd = w[kCGWindowBounds as String] as? [String: Any],
            let r = CGRect(dictionaryRepresentation: bd as CFDictionary) else { continue }
      if owner != "Herdr" { continue }
      running.insert(pid)
      guard let mine = isOurs(pid) else { unsure = true; continue }
      if !mine { continue }
      let area = r.width * r.height
      if area > bestArea {
        bestArea = area
        best = (pid, num, r, idx)
      }
    }
    guard let b = best else { return nil }
    let buried = (panelZ < 0) || (panelZ > b.3)
    return (b.0, b.1, b.2, buried)
  }

  private func isHostAppActive() -> Bool {
    guard let front = NSWorkspace.shared.frontmostApplication else { return false }
    let selfPid = ProcessInfo.processInfo.processIdentifier
    if front.processIdentifier == selfPid { return true }
    return front.localizedName == "Herdr" && isOurs(front.processIdentifier) == true
  }

  private func computePanelFrame(herdrBounds: CGRect) -> NSRect? {
    guard herdrBounds.width > 40, herdrBounds.height > 40,
          stageRect.vpW > 40, stageRect.vpH > 40,
          stageRect.w > 20, stageRect.h > 20 else { return nil }
    let primaryH = NSScreen.screens.first?.frame.height ?? 1440.0
    let scale = max(1.0, panel?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0)
    func snapPx(_ v: CGFloat) -> CGFloat { (v * scale).rounded() / scale }
    let sx = herdrBounds.width / CGFloat(stageRect.vpW)
    let sy = herdrBounds.height / CGFloat(stageRect.vpH)
    let cgX = herdrBounds.origin.x + CGFloat(stageRect.x) * sx
    let cgY = herdrBounds.origin.y + CGFloat(stageRect.y) * sy
    let w = max(40.0, min(herdrBounds.width, CGFloat(stageRect.w) * sx))
    let h = max(40.0, min(herdrBounds.height, CGFloat(stageRect.h) * sy))
    let akY = primaryH - (cgY + h)
    guard cgX.isFinite, akY.isFinite, w.isFinite, h.isFinite else { return nil }
    return NSRect(x: snapPx(cgX), y: snapPx(akY), width: snapPx(w), height: snapPx(h))
  }

  /// Looks at the files of the page shown. Of no other, and not while the tab is hidden.
  private func watchFiles() {
    let on = desiredVisible && slots[activeTabId]?.webView.url?.isFileURL == true
    if on == (fileTimer != nil) { return }
    fileTimer?.invalidate()
    fileTimer = on ? Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
      guard let self = self, Date().timeIntervalSince(self.lastActiveHeartbeat) <= 8.0 else { return }
      self.slots[self.activeTabId]?.followFiles()
    } : nil
  }

  /// A page came or failed to: what the tab shows in its place changes with it.
  func pageChanged(_ slot: TabSlot) {
    if slot.tabId == activeTabId { reconcileVisibilityAndFrame(forceOrder: !panel.isVisible) }
  }

  private func reconcileVisibilityAndFrame(forceOrder: Bool) {
    defer { placePopups(); watchFiles() }
    guard desiredVisible, !activeTabId.isEmpty, slots[activeTabId] != nil else {
      activeHerdrTabId = ""
      if !cutouts.isEmpty || !beside.isEmpty || panel.ignoresMouseEvents {
        cutouts = []
        beside = []
        applyCutouts()
      }
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
      return
    }
    // Failsafe: if active view vanished abnormally (crash / dropped close), auto-hide after 8s silence
    if Date().timeIntervalSince(lastActiveHeartbeat) > 8.0 {
      desiredVisible = false
      activeHerdrTabId = ""
      if !cutouts.isEmpty || !beside.isEmpty || panel.ignoresMouseEvents {
        cutouts = []
        beside = []
        applyCutouts()
      }
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
      return
    }
    if covered || slots[activeTabId]?.hides == true {
      if panel.isVisible { panel.orderOut(nil) }
      startTrackingTimer()
      return
    }
    let window = findHerdrWindow()
    if let pid = window?.pid, pid != herdrPid { herdrPid = pid; herdrApp = nil }
    guard let hw = window, !lookAtHerdr().hidden else {
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
      return
    }
    herdrWinId = hw.num
    guard let nextFrame = computePanelFrame(herdrBounds: hw.bounds) else {
      if panel.isVisible { panel.orderOut(nil) }
      return
    }
    let boundsChanged = !panel.frame.equalTo(nextFrame) || !lastHerdrBounds.equalTo(hw.bounds)
    lastHerdrBounds = hw.bounds
    if boundsChanged {
      movedAt = Date()
      panel.setFrame(nextFrame, display: true, animate: false)
      lastCutoutSig = ""
    }
    applyCutouts()
    applyDockedWindowPolicy(
      hostActive: lookAtHerdr().active,
      herdrWinId: herdrWinId,
      buriedBehindHerdr: hw.buriedBehindHerdr,
      forceOrder: forceOrder
    )
    startTrackingTimer()
  }

  // Single-source-of-truth window level & ordering policy:
  // L1 (DOCKED_ACTIVE_LEVEL) uses orderFrontRegardless() (cross-level order(.above, relativeTo: L0) fails on macOS);
  // L0 (.normal) uses order(.above, relativeTo: herdrWinId) so panel never floats over other foreground apps.
  private func applyDockedWindowPolicy(hostActive: Bool, herdrWinId: Int, buriedBehindHerdr: Bool, forceOrder: Bool) {
    let desiredLevel: NSWindow.Level = hostActive ? DOCKED_ACTIVE_LEVEL : .normal
    let levelChanged = panel.level != desiredLevel
    if levelChanged {
      panel.level = desiredLevel
    }
    if desiredLevel == DOCKED_ACTIVE_LEVEL {
      if !panel.isVisible || buriedBehindHerdr || levelChanged || forceOrder || !panel.isOnActiveSpace {
        panel.orderFrontRegardless()
      }
    } else if !panel.isVisible || buriedBehindHerdr || levelChanged || forceOrder || !panel.isOnActiveSpace {
      panel.order(.above, relativeTo: herdrWinId)
    }
  }

  private func mountSlot(_ slot: TabSlot) {
    activeTabId = slot.tabId
    // The page is on the screen again: also a picture of it that came too late for its dialog goes.
    clearBackdropFile(for: slot.tabId)
    if panel.contentView !== slot.view {
      panel.contentView?.layer?.mask = nil
      slot.view.frame = NSRect(origin: .zero, size: panel.frame.size)
      panel.contentView = slot.view
      panel.page = slot
      lastCutoutSig = ""
      applyCutouts()
    }
  }

  private func parseCutouts(_ list: [[String: Any]]?) {
    guard let list = list else { return }
    var out: [CutoutRect] = []
    for item in list {
      guard
        let x = (item["x"] as? NSNumber)?.doubleValue,
        let y = (item["y"] as? NSNumber)?.doubleValue,
        let w = (item["w"] as? NSNumber)?.doubleValue,
        let h = (item["h"] as? NSNumber)?.doubleValue,
        x.isFinite, y.isFinite, w.isFinite, h.isFinite, w > 0, h > 0
      else { continue }
      let r = max(0, (item["r"] as? NSNumber)?.doubleValue ?? 8.0)
      out.append(CutoutRect(x: x, y: y, w: w, h: h, r: r.isFinite ? r : 8.0))
    }
    cutouts = out
  }

  /// What stays opaque of `bounds`: each hole is taken away on its own, so where two of them overlap it is a hole too.
  @available(macOS 13.0, *)
  static func buildCutoutMaskPath(bounds: CGRect, holes: [(CGRect, CGFloat)]) -> CGPath {
    var result = CGPath(rect: bounds, transform: nil)
    for (hole, cr) in holes {
      let c = min(max(0, cr), hole.width * 0.5, hole.height * 0.5)
      let holePath = c > 0.5
        ? CGPath(roundedRect: hole, cornerWidth: c, cornerHeight: c, transform: nil)
        : CGPath(rect: hole, transform: nil)
      result = result.subtracting(holePath, using: .winding)
      if result.isEmpty { break }
    }
    return result
  }

  /// The same as an alpha picture: CGPath has no subtracting() before macOS 13.
  static func buildCutoutMaskImage(bounds: CGRect, holes: [(CGRect, CGFloat)], scale: CGFloat) -> CGImage? {
    let pxW = Int((bounds.width * scale).rounded(.up)), pxH = Int((bounds.height * scale).rounded(.up))
    guard let ctx = CGContext(data: nil, width: pxW, height: pxH, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return nil }
    ctx.scaleBy(x: CGFloat(pxW) / bounds.width, y: CGFloat(pxH) / bounds.height)
    ctx.translateBy(x: -bounds.minX, y: -bounds.minY)
    ctx.setFillColor(gray: 0, alpha: 1)
    ctx.fill(bounds)
    ctx.setBlendMode(.clear)
    for (hole, cr) in holes {
      let c = min(max(0, cr), hole.width * 0.5, hole.height * 0.5)
      ctx.addPath(c > 0.5
        ? CGPath(roundedRect: hole, cornerWidth: c, cornerHeight: c, transform: nil)
        : CGPath(rect: hole, transform: nil))
      ctx.fillPath()
    }
    return ctx.makeImage()
  }

  // Punches the union of transparent holes in panel.contentView.layer for overlapping GPUI popups/dialogs,
  // and sets ignoresMouseEvents=true so both menu clicks and outside-click dismissal pass straight to Herdr.
  private func applyCutouts() {
    guard let view = panel?.contentView else {
      panel?.ignoresMouseEvents = false
      lastCutoutSig = ""
      return
    }
    let bounds = view.bounds
    guard bounds.width > 0, bounds.height > 0 else {
      panel.ignoresMouseEvents = false
      lastCutoutSig = ""
      return
    }
    let sx = stageRect.w > 0 ? bounds.width / CGFloat(stageRect.w) : 1.0
    let sy = stageRect.h > 0 ? bounds.height / CGFloat(stageRect.h) : 1.0
    var localHoles: [(CGRect, CGFloat)] = []
    for c in cutouts {
      let lx = CGFloat(c.x - stageRect.x) * sx
      let ly = bounds.height - CGFloat((c.y - stageRect.y) + c.h) * sy
      let rawHole = CGRect(x: lx, y: ly, width: CGFloat(c.w) * sx, height: CGFloat(c.h) * sy)
      let visiblePart = rawHole.intersection(bounds)
      if !visiblePart.isNull && visiblePart.width > 0.5 && visiblePart.height > 0.5 {
        let cr = min(CGFloat(c.r) * min(sx, sy), rawHole.width * 0.5, rawHole.height * 0.5)
        // Use unclipped rawHole so popups crossing the top edge of stageRect have flush straight cuts at y=stageRect.y
        // rather than spurious rounded corners sticking into the middle of the popup.
        localHoles.append((rawHole, cr))
      }
    }
    var sig = "\(Int(bounds.width.rounded()))x\(Int(bounds.height.rounded()))|"
      + localHoles.map { "\(Int($0.0.minX.rounded())),\(Int($0.0.minY.rounded())),\(Int($0.0.width.rounded())),\(Int($0.0.height.rounded())),\(Int($0.1.rounded()))" }.sorted().joined(separator: ";")
    let scale = panel?.backingScaleFactor ?? 1.0
    if #unavailable(macOS 13.0) { sig += "|\(scale)" } // the mask is a picture there
    if sig == lastCutoutSig { return }
    lastCutoutSig = sig
    if localHoles.isEmpty {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      view.layer?.mask = nil
      CATransaction.commit()
      panel.isOpaque = true
      panel.backgroundColor = lastBgColor
      panel.ignoresMouseEvents = false
      CATransaction.flush()
    } else {
      view.wantsLayer = true
      let maskLayer: CALayer
      if #available(macOS 13.0, *) {
        let mask = CAShapeLayer()
        mask.path = Self.buildCutoutMaskPath(bounds: bounds, holes: localHoles)
        mask.fillRule = .nonZero
        maskLayer = mask
      } else {
        maskLayer = CALayer()
        maskLayer.contents = Self.buildCutoutMaskImage(bounds: bounds, holes: localHoles, scale: scale)
        maskLayer.contentsScale = scale
      }
      maskLayer.frame = bounds
      maskLayer.masksToBounds = true
      panel.isOpaque = false
      panel.backgroundColor = .clear
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      view.layer?.mask = maskLayer
      CATransaction.commit()
      panel.ignoresMouseEvents = true
      CATransaction.flush()
    }
  }

  private func parseRect(_ dict: [String: Any]?) {
    guard let r = dict else { return }
    let x = (r["x"] as? NSNumber)?.doubleValue ?? stageRect.x
    let y = (r["y"] as? NSNumber)?.doubleValue ?? stageRect.y
    let w = (r["w"] as? NSNumber)?.doubleValue ?? stageRect.w
    let h = (r["h"] as? NSNumber)?.doubleValue ?? stageRect.h
    let vpW = (r["vpW"] as? NSNumber)?.doubleValue ?? stageRect.vpW
    let vpH = (r["vpH"] as? NSNumber)?.doubleValue ?? stageRect.vpH
    if x.isFinite, y.isFinite, w.isFinite, h.isFinite, vpW.isFinite, vpH.isFinite, w > 0, h > 0, vpW > 0, vpH > 0 {
      stageRect = StageRect(x: x, y: y, w: w, h: h, vpW: vpW, vpH: vpH)
    }
  }

  private func applyAppearance(_ appearance: String?) {
    guard let ap = appearance else { return }
    if ap == "dark" {
      panel.appearance = NSAppearance(named: .darkAqua)
      lastBgColor = NSColor(calibratedWhite: 0.11, alpha: 1.0)
      if cutouts.isEmpty { panel.backgroundColor = lastBgColor }
    } else if ap == "light" {
      panel.appearance = NSAppearance(named: .aqua)
      lastBgColor = .white
      if cutouts.isEmpty { panel.backgroundColor = lastBgColor }
    }
  }

  // MARK: - Native Annotator v7 Integration

  private func loadAnnotatorScripts() -> AnnotatorScripts? {
    let mtime = (try? FileManager.default.attributesOfItem(atPath: overlayScriptPath)[.modificationDate] as? Date) ?? Date.distantPast
    annotatorLock.lock()
    if let c = cachedAnnotatorScripts, c.mtime == mtime {
      annotatorLock.unlock()
      return c.scripts
    }
    annotatorLock.unlock()
    // Use node to cleanly evaluate the ES module exports from annotator-overlay.js (exact single source of truth)
    let res = runTool("node", [
      "-e",
      "import(process.argv[1]).then(m => process.stdout.write(JSON.stringify({ overlay: m.OVERLAY_SCRIPT, child: m.CHILD_FRAME_PICKER_SCRIPT, component: m.COMPONENT_NAME_SCRIPT })))",
      "file://\(overlayScriptPath)",
    ])
    guard res.code == 0,
          let data = res.stdout.data(using: .utf8),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let ov = obj["overlay"] as? String,
          let ch = obj["child"] as? String,
          let co = obj["component"] as? String else { return nil }
    annotatorLock.lock()
    cachedAnnotatorScripts = (mtime: mtime, scripts: (ov, ch, co))
    annotatorLock.unlock()
    return (ov, ch, co)
  }

  func injectOverlay(into slot: TabSlot, expand: Bool) {
    guard let scripts = loadAnnotatorScripts() else { return }
    slot.overlayMounted = true
    slot.webView.evaluateJavaScript(scripts.overlay, in: nil, in: ANNOTATOR_WORLD) { _ in
      if expand {
        slot.webView.evaluateJavaScript("window.__herdrAnnotatorSetVisibility?.('expand')", in: nil, in: ANNOTATOR_WORLD)
      }
    }
  }

  private func handleAnnotateCommand(slot: TabSlot, mode: String) {
    if mode == "hide" {
      slot.webView.evaluateJavaScript("window.__herdrAnnotatorSetVisibility?.('hide')", in: nil, in: ANNOTATOR_WORLD)
      return
    }
    if !slot.overlayMounted {
      injectOverlay(into: slot, expand: mode == "expand" || mode == "toggle")
      return
    }
    let mJson = String(decoding: jsonData(["m": mode]), as: UTF8.self)
    slot.webView.evaluateJavaScript("window.__herdrAnnotatorSetVisibility?.((\(mJson)).m)", in: nil, in: ANNOTATOR_WORLD)
  }

  private func replyBridge(slot: TabSlot, reqId: String, data: Any?, error: String? = nil) {
    var obj: [String: Any] = ["reqId": reqId]
    if let d = data { obj["data"] = d }
    if let e = error { obj["error"] = e }
    let payloadStr = String(decoding: jsonData(obj), as: UTF8.self)
    let quoted = String(decoding: jsonData(["s": payloadStr]), as: UTF8.self)
    DispatchQueue.main.async {
      slot.webView.evaluateJavaScript("window.__herdrAnnotatorReply?.((\(quoted)).s)", in: nil, in: ANNOTATOR_WORLD)
    }
  }

  func handleAnnotatorBridge(slot: TabSlot, reqId: String, action: String, payload: [String: Any]) {
    if action == "lazy_expand" {
      handleAnnotateCommand(slot: slot, mode: "expand")
      replyBridge(slot: slot, reqId: reqId, data: ["ok": true])
      return
    }
    if action == "capture_viewport" {
      let cfg = WKSnapshotConfiguration()
      slot.webView.takeSnapshot(with: cfg) { [weak self] img, err in
        guard let self = self else { return }
        guard let img = img,
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
          self.replyBridge(slot: slot, reqId: reqId, data: nil, error: err?.localizedDescription ?? "Snapshot failed")
          return
        }
        self.replyBridge(slot: slot, reqId: reqId, data: ["dataUrl": "data:image/png;base64,\(png.base64EncodedString())"])
      }
      return
    }
    // Delegate list_agents / submit_to_agent / list_history / resend_history to annotator-daemon if running,
    // or fallback directly to local annotator dataRoot + hc send so both modes share 100% identical history & captures.
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self = self else { return }
      let bridgeResult = self.forwardToAnnotatorDaemon(action: action, payload: payload)
      self.replyBridge(slot: slot, reqId: reqId, data: bridgeResult.data, error: bridgeResult.error)
    }
  }

  private func readLiveAnnotatorDaemon() -> (port: Int, token: String)? {
    let daemonFile = "\(annotatorDataRoot)/daemon.json"
    guard let raw = try? Data(contentsOf: URL(fileURLWithPath: daemonFile)),
          let st = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
          (st["v"] as? NSNumber)?.intValue == 2,
          let port = (st["port"] as? NSNumber)?.intValue,
          let tok = st["token"] as? String, port > 0 else { return nil }
    if syncLocalHttp(method: "GET", url: "http://127.0.0.1:\(port)/health", token: tok, body: nil) != nil {
      return (port, tok)
    }
    return nil
  }

  private func ensureAnnotatorDaemon() -> (port: Int, token: String)? {
    if let live = readLiveAnnotatorDaemon() { return live }
    guard FileManager.default.fileExists(atPath: annotatorDaemonScriptPath) else { return nil }
    let boot = "mkdir -p \"$2\"; nohup node \"$1\" \"$2/daemon.json\" \"$2\" </dev/null >/dev/null 2>&1 &"
    _ = runTool("sh", ["-c", boot, "wv-annot-boot", annotatorDaemonScriptPath, annotatorDataRoot])
    for _ in 0..<40 {
      usleep(60_000)
      if let live = readLiveAnnotatorDaemon() { return live }
    }
    return nil
  }

  private func forwardToAnnotatorDaemon(action: String, payload: [String: Any]) -> (data: Any?, error: String?) {
    if let st = ensureAnnotatorDaemon() {
      let port = st.port
      let tok = st.token
      if action == "list_agents" {
        if let res = syncLocalHttp(method: "GET", url: "http://127.0.0.1:\(port)/agents", token: tok, body: nil) {
          return (res["agents"] ?? [], nil)
        }
      } else if action == "list_history" {
        let limit = (payload["limit"] as? NSNumber)?.intValue ?? 15
        if let res = syncLocalHttp(method: "GET", url: "http://127.0.0.1:\(port)/history?limit=\(limit)", token: tok, body: nil) {
          return (res["history"] ?? [], nil)
        }
      } else if action == "submit_to_agent" || action == "resend_history" {
        let ep = action == "submit_to_agent" ? "submit" : "resend"
        guard let res = syncLocalHttp(method: "POST", url: "http://127.0.0.1:\(port)/\(ep)", token: tok, body: payload, timeout: 40) else {
          return (nil, "批注后台没有回应，请先看 Agent 有没有收到")
        }
        if let err = res["error"] as? String { return (nil, err) }
        return (res["record"] ?? res, nil)
      }
    }
    // Fallback if annotator-daemon isn't running yet: list_agents via herdr-app ls
    if action == "list_agents" {
      let r = runTool("herdr-app", ["ls"])
      if r.code == 0,
         let data = r.stdout.data(using: .utf8),
         let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
         let spaces = obj["spaces"] as? [[String: Any]] {
        var out: [[String: Any]] = []
        let shells: Set<String> = ["shell", "zsh", "bash", "sh", "fish", "nu", "pwsh", "powershell", "cmd"]
        for sp in spaces {
          let spName = (sp["name"] as? String) ?? "Space"
          for tb in (sp["tabs"] as? [[String: Any]]) ?? [] {
            let tbName = (tb["name"] as? String) ?? "Tab"
            for tm in (tb["terminals"] as? [[String: Any]]) ?? [] {
              guard let tid = tm["terminal"] as? String, !tid.isEmpty else { continue }
              let appName = (tm["app"] as? String) ?? "shell"
              guard !shells.contains(appName.lowercased()) else { continue }
              out.append([
                "terminal": tid,
                "label": "[\(spName)] \(tbName) (\(appName))",
                "isAgent": true,
              ])
            }
          }
        }
        return (out, nil)
      }
      return ([], nil)
    }
    return (nil, "批注后台没有启动，请确认已安装 Node.js 22.5 或更新版本")
  }

  private func syncLocalHttp(method: String, url: String, token: String, body: [String: Any]?, timeout: TimeInterval = 8) -> [String: Any]? {
    guard let u = URL(string: url) else { return nil }
    var req = URLRequest(url: u, timeoutInterval: timeout)
    req.httpMethod = method
    req.setValue(token, forHTTPHeaderField: "x-annotator-token")
    if let b = body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = jsonData(b)
    }
    let sem = DispatchSemaphore(value: 0)
    var result: [String: Any]? = nil
    URLSession.shared.dataTask(with: req) { data, _, _ in
      if let d = data, let obj = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
        result = obj
      }
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + timeout + 1)
    return result
  }

  // MARK: - HTTP Router

  private func startServer() {
    server = LoopbackHttpServer { [weak self] req, reply in
      guard let self = self else { reply(500, jsonData(["error": "Daemon stopped"])); return }
      if req.headers["x-webview-token"] != self.token {
        reply(401, jsonData(["error": "Unauthorized"]))
        return
      }
      DispatchQueue.main.async {
        self.lastActivity = Date()
        self.route(req, reply: reply)
      }
    }
    do {
      let port = try server.start()
      watchFileAsks(port: Int(port))
      writeStateFile(port: port)
    } catch {
      fputs("herdr-webview listen failed: \(error)\n", stderr)
      NSApp.terminate(nil)
    }
  }

  private func writeStateFile(port: UInt16) {
    let dir = URL(fileURLWithPath: stateFile).deletingLastPathComponent()
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let tmp = "\(stateFile).tmp.\(ProcessInfo.processInfo.processIdentifier)"
    let payload = jsonData([
      "v": DAEMON_VERSION,
      "pid": Int(ProcessInfo.processInfo.processIdentifier),
      "port": Int(port),
      "token": token,
    ])
    FileManager.default.createFile(atPath: tmp, contents: payload, attributes: [.posixPermissions: 0o600])
    _ = Darwin.rename(tmp, stateFile)
  }

  private func parseBody(_ req: HttpRequest) -> [String: Any]? {
    if req.body.isEmpty { return [:] }
    return (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]
  }

  /// What a tab says and asks all the time comes as a file, and so does the answer: see host-files.js. The folder has the
  /// port in its name, so that no host takes what is meant for another.
  private func watchFileAsks(port: Int) {
    let fm = FileManager.default
    filesRoot = "\(dataRoot)/files-\(port)"
    // It says whose it is from its first moment on: another host that starts now removes what is nobody's.
    let making = "\(dataRoot)/new-files-\(port)"
    for old in [filesRoot, making] { try? fm.removeItem(atPath: old) }
    for part in ["", "/ask", "/answer"] { try? fm.createDirectory(atPath: making + part, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
    fm.createFile(atPath: "\(making)/pid", contents: Data("\(ProcessInfo.processInfo.processIdentifier)".utf8))
    try? fm.moveItem(atPath: making, toPath: filesRoot)
    let folder = Darwin.open("\(filesRoot)/ask", O_EVTONLY)
    guard folder >= 0 else { return }
    let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: folder, eventMask: .write, queue: .main)
    source.setEventHandler { [weak self] in self?.takeFileAsks() }
    source.setCancelHandler { Darwin.close(folder) }
    source.resume()
    fileAsks = source
  }

  private func takeFileAsks(again: Int = 0) {
    let fm = FileManager.default
    let when = { (name: String) in name.drop { $0 != "." } }
    var unread = false
    for name in ((try? fm.contentsOfDirectory(atPath: "\(filesRoot)/ask")) ?? []).sorted(by: { when($0) < when($1) }) {
      let path = "\(filesRoot)/ask/\(name)"
      guard let ask = fm.contents(atPath: path).flatMap({ try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] else {
        // The word of it comes before its content.
        if again < 20 { unread = true } else { try? fm.removeItem(atPath: path) }
        continue
      }
      try? fm.removeItem(atPath: path)
      guard let ep = ask["ep"] as? String, let body = ask["body"] as? [String: Any], let tab = body["tabId"] as? String, name.hasPrefix("\(tab)."), !tab.contains("/") else { continue }
      // A picture takes longer than what is asked meanwhile, and its answer has a place of its own.
      let place = ep == "/backdrop" ? "\(tab).picture" : tab
      let answer = { [filesRoot] (_: Int, data: Data) in
        let whole = Data("{\"n\":\"\(when(name).dropFirst())\",\"a\":".utf8) + data + Data("}".utf8)
        try? whole.write(to: URL(fileURLWithPath: "\(filesRoot)/answer/\(place)"), options: .atomic)
      }
      lastActivity = Date()
      if ep == "/state" { state(of: tab, reply: answer) } else if ep == "/sync" || ep == "/backdrop" || ep == "/close" { act(ep, body, reply: answer) }
    }
    if unread { DispatchQueue.main.asyncAfter(deadline: .now() + 0.003) { [weak self] in self?.takeFileAsks(again: again + 1) } }
  }

  private func noSlot(_ tid: String) -> [String: Any] {
    ["ok": true, "exists": false, "tabId": tid, "activeTabId": activeTabId, "desiredVisible": desiredVisible, "panelVisible": panel.isVisible]
  }

  private func slotStateDict(_ slot: TabSlot) -> [String: Any] {
    let loading = slot.isLoading || slot.webView.isLoading
    return [
      "ok": true,
      "exists": true,
      "tabId": slot.tabId,
      "url": slot.unopened || !slot.lastError.isEmpty ? slot.currentUrl : slot.webView.url?.absoluteString ?? slot.currentUrl,
      "title": (slot.webView.title?.isEmpty == false ? slot.webView.title! : slot.currentTitle),
      "canGoBack": slot.canGoBack,
      "canGoForward": slot.webView.canGoForward,
      "loading": loading,
      "zoom": slot.pageZoom,
      "width": slot.width,
      "dark": isDark(slot.webView.effectiveAppearance),
      "error": slot.lastError.isEmpty && unsure ? "认不出哪个窗口是这个 Herdr，所以没有显示网页。可以用外部浏览器打开。" : loading ? "" : slot.lastError,
      // Still true while it is tried again: the panel stays away until a page came.
      "failed": !slot.lastError.isEmpty,
      // An agent had the tab made, and no page has come to it yet. Until then the tab says so with every /open.
      "byAgent": slot.awaited,
      "hand": slot.hand.rawValue,
      "turn": slot.turn,
      "overlayMounted": slot.overlayMounted,
      "childPickerRegistered": slot.childPickerRegistered,
      "activeTabId": activeTabId,
      "desiredVisible": desiredVisible,
      "panelVisible": panel.isVisible,
    ]
  }

  private func state(of tid: String, reply: (Int, Data) -> Void) {
    if !tid.isEmpty && tid == activeTabId {
      lastActiveHeartbeat = Date()
      if desiredVisible && (!panel.isVisible || !panel.isOnActiveSpace || trackTimer == nil) {
        reconcileVisibilityAndFrame(forceOrder: true)
      }
    }
    if let slot = slots[tid] {
      reply(200, jsonData(slotStateDict(slot)))
    } else {
      reply(200, jsonData(noSlot(tid)))
    }
  }

  private func route(_ req: HttpRequest, reply: @escaping (Int, Data) -> Void) {
    if req.method == "GET" && req.path == "/health" {
      reapExpiredPreloads()
      let bScale = Double(max(1.0, panel?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0))
      let pf = panel.frame
      let health: [String: Any] = [
        "ok": true,
        "v": DAEMON_VERSION,
        "pid": Int(ProcessInfo.processInfo.processIdentifier),
        "tabs": Array(slots.keys),
        "activeTabId": activeTabId,
        "visible": panel.isVisible,
        "panelWinId": panel?.windowNumber ?? 0,
        "panelLevel": panel?.level.rawValue ?? 0,
        "animationBehavior": "none",
        "herdrWinId": herdrWinId,
        "spareReady": spareSlot != nil,
        "preloaded": preloadedSlots.count,
        "backingScale": bScale,
        "panelFrame": [pf.minX, pf.minY, pf.width, pf.height],
        "panelFrameBackingPx": [Int((pf.minX * bScale).rounded()), Int((pf.minY * bScale).rounded()), Int((pf.width * bScale).rounded()), Int((pf.height * bScale).rounded())],
        "stageRect": [stageRect.x, stageRect.y, stageRect.w, stageRect.h, stageRect.vpW, stageRect.vpH],
        "transitionSeq": transitionSeq,
        "lastTransitionReason": lastTransitionReason,
        "backdropCaptureMs": (lastBackdropMs * 100.0).rounded() / 100.0,
        "backdropBytes": lastBackdropBytes,
        "backdropFormat": lastBackdropFormat,
        "overlayBackdropCount": backdropFiles.count,
        "cutoutCount": cutouts.count,
        "ignoresMouseEvents": panel?.ignoresMouseEvents ?? false,
        "lastError": lastErrorText,
      ]
      reply(200, jsonData(health))
      return
    }
    if req.method == "GET" && req.path == "/state" {
      state(of: req.query["tabId"] ?? activeTabId, reply: reply)
      return
    }
    guard req.method == "POST" else {
      reply(404, jsonData(["error": "Not found"]))
      return
    }
    guard let body = parseBody(req) else {
      reply(400, jsonData(["error": "Invalid JSON body"]))
      return
    }

    act(req.path, body, reply: reply)
  }

  private func act(_ path: String, _ body: [String: Any], reply: @escaping (Int, Data) -> Void) {
    applyAppearance(body["appearance"] as? String)
    // The place of a page that is not here must not move the one that is.
    let missing = path == "/sync" ? (body["activeTabId"] as? String).flatMap { !$0.isEmpty && slots[$0] == nil ? $0 : nil } : nil
    if (body["visible"] as? Bool) != false && missing == nil {
      parseRect(body["rect"] as? [String: Any])
      if let mods = body["beside"] as? [String] { beside = mods }
      if let list = body["cutouts"] as? [[String: Any]] { parseCutouts(list) }
      if let htid = body["herdrTabId"] as? String { activeHerdrTabId = htid }
    }

    switch path {
    case "/preload":
      let urlStr = body["url"] as? String
      let filePath = body["file"] as? String
      let readRoot = body["readRoot"] as? String
      let tKey = targetKey(urlStr: urlStr, filePath: filePath)
      guard !tKey.isEmpty else {
        reply(400, jsonData(["error": "Missing url or file"]))
        return
      }
      reapExpiredPreloads()
      if preloadedSlots[tKey] != nil {
        reply(200, jsonData(["ok": true, "preloaded": true, "alreadyPreloaded": true, "preloadedCount": preloadedSlots.count]))
        return
      }
      while preloadedSlots.count >= MAX_PRELOAD_SLOTS {
        if let oldest = preloadedSlots.min(by: { $0.value.at < $1.value.at }) {
          preloadedSlots.removeValue(forKey: oldest.key)
          oldest.value.slot.dispose()
        } else { break }
      }
      let slot = popWarmSlot(tabId: "__preload__")
      slot.load(urlStr: urlStr, filePath: filePath, readRoot: readRoot)
      preloadedSlots[tKey] = (slot: slot, at: Date())
      reply(200, jsonData(["ok": true, "preloaded": true, "alreadyPreloaded": false, "preloadedCount": preloadedSlots.count]))

    case "/open":
      guard let tabId = body["tabId"] as? String, !tabId.isEmpty else {
        reply(400, jsonData(["error": "Missing tabId"]))
        return
      }
      let urlStr = body["url"] as? String
      let filePath = body["file"] as? String
      let readRoot = body["readRoot"] as? String
      let tKey = targetKey(urlStr: urlStr, filePath: filePath)
      reapExpiredPreloads()
      let slot: TabSlot
      var adoptedPreload = false
      if let existing = slots[tabId] {
        slot = existing
      } else if !tKey.isEmpty, let pre = preloadedSlots.removeValue(forKey: tKey) {
        slot = pre.slot
        slot.tabId = tabId
        slot.view.frame = NSRect(origin: .zero, size: panel.frame.size)
        slots[tabId] = slot
        adoptedPreload = true
      } else {
        slot = popWarmSlot(tabId: tabId)
        slots[tabId] = slot
      }
      let force = (body["force"] as? Bool == true)
      let ticket = body["agent"] as? String ?? "", byAgent = !ticket.isEmpty
      // Its number is when the agent asked for the tab.
      let asked = Date(timeIntervalSince1970: (Double(ticket.prefix { $0 != "-" }) ?? 0) / 1000)
      let stopped = byAgent && (agentsStopped || asked < (try? FileManager.default.attributesOfItem(atPath: "\(dataRoot)/agents-stops")[.modificationDate] as? Date) ?? .distantPast)
      // The tab says the same again until a page has come.
      let begins = byAgent && slot.ticket != ticket
      if begins {
        slot.ticket = ticket
        slot.agentBegins()
        if stopped { slot.say("Agent 已停止，所以没有打开这个网页。", fades: false) } else { slot.pass(to: .agent) }
      }
      let again = adoptedPreload && !slot.lastError.isEmpty // it failed before anyone looked
      if !stopped && (!adoptedPreload || force || again) {
        let targetChanged = (urlStr != nil && !urlStr!.isEmpty && urlStr != slot.currentUrl)
          || (filePath != nil && !filePath!.isEmpty && URL(fileURLWithPath: filePath!).absoluteString != slot.currentUrl)
          || force || again
        if targetChanged || slot.currentUrl.isEmpty {
          if !byAgent { slot.takeBack() }
          slot.load(urlStr: urlStr, filePath: filePath, readRoot: readRoot)
        }
      }
      if begins, let done = agentOpens.removeValue(forKey: ticket) { slot.agentRests(done) }
      let wantVis = (body["visible"] as? Bool) ?? true
      if wantVis {
        mountSlot(slot)
        lastActiveHeartbeat = Date()
        desiredVisible = true
        reconcileVisibilityAndFrame(forceOrder: true)
      } else if activeTabId == tabId {
        desiredVisible = false
        reconcileVisibilityAndFrame(forceOrder: false)
      }
      var st = slotStateDict(slot)
      st["adoptedPreload"] = adoptedPreload
      reply(200, jsonData(st))

    case "/sync":
      let reqActiveId = (body["activeTabId"] as? String) ?? ""
      if !reqActiveId.isEmpty {
        guard let slot = slots[reqActiveId] else {
          reply(200, jsonData(noSlot(reqActiveId)))
          return
        }
        mountSlot(slot)
        lastActiveHeartbeat = Date()
      }
      let senderId = (body["tabId"] as? String) ?? ""
      if let vis = body["visible"] as? Bool {
        if vis || senderId.isEmpty || senderId == activeTabId {
          desiredVisible = vis
          recordTransition(vis ? "sync-show" : "sync-hide")
          if vis { lastActiveHeartbeat = Date() }
        }
      }
      let settle = { [weak self] in
        guard let self = self else { return }
        self.reconcileVisibilityAndFrame(forceOrder: self.desiredVisible && (!self.panel.isVisible || !self.panel.isOnActiveSpace))
        let own = senderId.isEmpty ? self.activeTabId : senderId
        reply(200, jsonData(self.slots[own].map(self.slotStateDict) ?? self.noSlot(own)))
      }
      // A page that comes back, as after a menu, asks now and not at the next look: the picture in its place goes with this answer.
      if desiredVisible && !panel.isVisible { askHerdr(settle) } else { settle() }

    case "/action":
      let tid = (body["tabId"] as? String) ?? activeTabId
      guard let slot = slots[tid] else {
        reply(404, jsonData(["error": "Tab not found", "tabId": tid]))
        return
      }
      let act = (body["action"] as? String) ?? ""
      switch act {
      case "focus", "find":
        desiredVisible = true
        mountSlot(slot)
        reconcileVisibilityAndFrame(forceOrder: true)
        if slot.hides { break }
        panel.makeKey()
        if act == "find" { slot.takeBack(); slot.openFind(body["query"] as? String) } else { panel.makeFirstResponder(slot.webView) }
      case let act where slot.act(act): break
      default:
        reply(400, jsonData(["error": "Unknown action: \(act)"]))
        return
      }
      lastActiveHeartbeat = Date()
      reconcileVisibilityAndFrame(forceOrder: true)
      reply(200, jsonData(slotStateDict(slot)))

    case "/annotate":
      let tid = (body["tabId"] as? String) ?? activeTabId
      guard let slot = slots[tid] else {
        reply(404, jsonData(["error": "Tab not found", "tabId": tid]))
        return
      }
      let mode = (body["mode"] as? String) ?? "toggle"
      guard ["expand", "collapse", "hide", "toggle"].includes(mode) else {
        reply(400, jsonData(["error": "Invalid mode: \(mode)"]))
        return
      }
      if mode != "hide" {
        desiredVisible = true
        mountSlot(slot)
        lastActiveHeartbeat = Date()
        reconcileVisibilityAndFrame(forceOrder: false)
      }
      if slot.hides && mode != "hide" { reply(409, jsonData(["error": "网页没有打开，不能标注。", "tabId": tid])); return }
      handleAnnotateCommand(slot: slot, mode: mode)
      if mode != "hide" && !panel.isKeyWindow {
        panel.makeKey()
        panel.makeFirstResponder(slot.webView)
      }
      reply(200, jsonData(["ok": true, "tabId": tid, "mode": mode, "childPickerRegistered": slot.childPickerRegistered]))

    case "/snapshot":
      let tid = (body["tabId"] as? String) ?? activeTabId
      guard let slot = slots[tid], let outPath = body["outPath"] as? String, !outPath.isEmpty else {
        reply(400, jsonData(["error": "Missing tabId or outPath"]))
        return
      }
      slot.webView.takeSnapshot(with: nil) { img, err in
        if let saved = savePicture(img, to: outPath) { reply(200, jsonData(saved)) } else { reply(500, jsonData(["error": err?.localizedDescription ?? "Snapshot failed"])) }
      }

    case "/agent":
      agent(body) { reply(200, jsonData($0)) }

    case "/backdrop":
      let tid = (body["tabId"] as? String) ?? activeTabId
      let action = (body["action"] as? String) ?? "capture"
      if action == "clear" {
        clearBackdropFile(for: tid)
        recordTransition("backdrop-clear")
        reply(200, jsonData(["ok": true, "tabId": tid, "cleared": true]))
        return
      }
      guard action == "capture" else {
        reply(400, jsonData(["error": "Invalid backdrop action: \(action)"]))
        return
      }
      guard let slot = slots[tid], !tid.isEmpty, activeTabId == tid, !slot.hides else { // a page that has just left can still be drawn
        reply(200, jsonData(["ok": false, "tabId": tid, "reason": "not-visible"]))
        return
      }
      let reqFmt = ((body["format"] as? String) ?? "png").lowercased()
      let useJpg = reqFmt == "jpg" || reqFmt == "jpeg"
      let ext = useJpg ? "jpg" : "png"
      let tStart = CFAbsoluteTimeGetCurrent()
      backdropSeq += 1
      let seq = backdropSeq
      let safeId = sanitizeBackdropId(tid)
      let outPath = "\(dataRoot)/\(backdropMine)\(safeId)-\(seq).\(ext)"
      backdropWanted[tid] = seq
      slot.picture { [weak self] image, why in
        guard let self = self else {
          reply(500, jsonData(["error": "Daemon stopped"]))
          return
        }
        guard let cg = image else {
          self.lastErrorText = why
          reply(500, jsonData(["error": why]))
          return
        }
        let targetDir = self.dataRoot
        let pid = ProcessInfo.processInfo.processIdentifier
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
          let outBuf = NSMutableData()
          let uti: CFString = (useJpg ? "public.jpeg" : "public.png") as CFString
          var encoded: Data? = nil
          if let dst = CGImageDestinationCreateWithData(outBuf, uti, 1, nil) {
            let opts: [CFString: Any] = useJpg
              ? [kCGImageDestinationLossyCompressionQuality: 0.85]
              : [kCGImagePropertyPNGDictionary: [kCGImagePropertyPNGCompressionFilter: 0x08]]
            CGImageDestinationAddImage(dst, cg, opts as CFDictionary)
            if CGImageDestinationFinalize(dst), outBuf.length > 0 {
              encoded = outBuf as Data
            }
          }
          if encoded == nil {
            let rep = NSBitmapImageRep(cgImage: cg)
            encoded = useJpg
              ? rep.representation(using: .jpeg, properties: [.compressionFactor: 0.82])
              : rep.representation(using: .png, properties: [:])
          }
          guard let payload = encoded else {
            DispatchQueue.main.async {
              self?.lastErrorText = "Backdrop encode failed"
              reply(500, jsonData(["error": "Backdrop encode failed"]))
            }
            return
          }
          try? FileManager.default.createDirectory(at: URL(fileURLWithPath: targetDir), withIntermediateDirectories: true)
          try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: targetDir)
          let tmp = "\(outPath).tmp.\(pid)"
          do {
            try payload.write(to: URL(fileURLWithPath: tmp))
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp)
            _ = Darwin.rename(tmp, outPath)
            let elapsedMs = (CFAbsoluteTimeGetCurrent() - tStart) * 1000.0
            DispatchQueue.main.async {
              guard let self = self, self.backdropWanted[tid] == seq else {
                try? FileManager.default.removeItem(atPath: outPath)
                reply(200, jsonData(["ok": false, "tabId": tid, "reason": "late"]))
                return
              }
              if let prev = self.backdropFiles[tid], prev != outPath {
                try? FileManager.default.removeItem(atPath: prev)
              }
              self.backdropFiles[tid] = outPath
              self.lastBackdropMs = elapsedMs
              self.lastBackdropBytes = payload.count
              self.lastBackdropFormat = ext
              self.lastErrorText = ""
              self.recordTransition("backdrop-capture")
              reply(200, jsonData([
                "ok": true,
                "tabId": tid,
                "seq": seq,
                "format": ext,
                "captureMs": (elapsedMs * 100.0).rounded() / 100.0,
                "backdropPath": outPath,
                "backdropRel": self.backdropRelPath(for: outPath),
                "bytes": payload.count,
              ]))
            }
          } catch {
            try? FileManager.default.removeItem(atPath: tmp)
            DispatchQueue.main.async {
              self?.lastErrorText = error.localizedDescription
              reply(500, jsonData(["error": error.localizedDescription]))
            }
          }
        }
      }

    case "/close":
      let tid = (body["tabId"] as? String) ?? ""
      clearBackdropFile(for: tid)
      if let slot = slots.removeValue(forKey: tid) {
        for name in ["", ".picture"] { try? FileManager.default.removeItem(atPath: "\(filesRoot)/answer/\((tid as NSString).lastPathComponent)\(name)") } // it has the page's address
        for (tab, done) in agentAsks.values where tab == tid { done(no(AGENT_CLOSED)) }
        // One that would not stop asking may still be busy: it is not used again.
        if spareSlot == nil && !slot.refused {
          slot.resetForReuse()
          spareSlot = slot
        } else {
          slot.dispose()
        }
      }
      if activeTabId == tid {
        activeTabId = ""
        activeHerdrTabId = ""
        desiredVisible = false
        recordTransition("close")
        if !cutouts.isEmpty || !beside.isEmpty || panel.ignoresMouseEvents {
          cutouts = []
          beside = []
          applyCutouts()
        }
        panel.orderOut(nil)
        stopTrackingTimer()
        watchFiles()
      }
      reply(200, jsonData(["ok": true, "tabId": tid, "remaining": slots.count, "spareReady": spareSlot != nil]))

    case "/shutdown":
      reply(200, jsonData(["ok": true]))
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
        self?.shutdownClean()
      }

    default:
      reply(404, jsonData(["error": "Not found"]))
    }
  }

  // MARK: Agents

  /// What an agent asks through page-cli.mjs. Every answer is one object, with "error" when it did not work.
  private func agent(_ body: [String: Any], _ reply: @escaping ([String: Any]) -> Void) {
    lastActivity = Date()
    // What it still waits for when the person stops it, it does not get either.
    commands += 1
    let command = commands, began = stops
    let done = { [weak self] (answer: [String: Any]) in
      guard let self = self, self.agentAsks.removeValue(forKey: command) != nil else { return }
      reply(self.stopped(since: began) ? no(AGENT_STOPPED) : answer)
    }
    agentAsks[command] = ("", done)
    // page-cli.mjs waits a little longer than this. What an agent was told did not happen must not happen later.
    DispatchQueue.main.asyncAfter(deadline: .now() + 105) { done(no(AGENT_SLOW)) }
    let what = body["do"] as? String ?? "", ticket = body["ticket"] as? String ?? ""
    if agentsStopped { sayStopped(in: slots[activeTabId]); done([:]); return }
    let tid = body["tab"] as? String ?? (what == "open" ? "" : activeTabId)
    // The tab comes from Herdr, as for the person. First the agent asks only whether it may have one.
    if what == "open" && tid.isEmpty { done(["ok": true]); return }
    if what == "opened" {
      if let slot = slots.values.first(where: { $0.ticket == ticket }) { slot.agentRests(done); return }
      agentOpens[ticket] = done
      DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.agentOpens.removeValue(forKey: ticket)?(no("Herdr did not open the tab.")) }
      return
    }
    guard let slot = slots[tid] else { done(no("There is no such web tab in Herdr.")); return }
    // Where a page failed the agent may try another address: the tab with the reason is what the person sees.
    let seen = { [weak self] (slot: TabSlot) in self.map { $0.shows(slot) || what == "open" && slot.hides && slot.tabId == $0.activeTabId && $0.desiredVisible && !$0.covered } ?? false }
    guard seen(slot) else { done(no(AGENT_UNSEEN)); return }
    agentAsks[command] = (tid, done)
    let go = { [weak self, weak slot] () -> No? in
      guard let self = self, let slot = slot, slot.tabId == tid else { return no(AGENT_CLOSED) }
      return self.stopped(since: began) ? no(AGENT_STOPPED) : !seen(slot) ? no(AGENT_UNSEEN) : self.agentAsks[command] == nil ? no(AGENT_SLOW) : nil
    }
    guard what == "open" else { slot.agentActs(what, body, go: go, done); return }
    let to = URL(string: body["url"] as? String ?? "file:")
    guard let site = agentSite(to?.scheme, to?.host) else { done(no("That is no address of a web page.")); return }
    if !slot.popups.isEmpty { done(no(AGENT_WINDOW)); return }
    slot.agentBegins()
    slot.agentMay(site, replaces: true) { why in
      if let why = why ?? go() { done(why); return }
      slot.load(urlStr: body["url"] as? String, filePath: body["file"] as? String, readRoot: nil)
      slot.agentRests(done)
    }
  }

  /// Every command that waits for this tab gets its answer: the person has the page now.
  func endAgents(in tab: String) {
    for (its, done) in agentAsks.values where its == tab { done(no(AGENT_TAKEN)) }
  }

  /// An agent works only where the person can see it.
  func shows(_ slot: TabSlot) -> Bool { slot.tabId == activeTabId && desiredVisible && panel.isVisible }

  func stopAgents(in slot: TabSlot) {
    if !FileManager.default.createFile(atPath: "\(dataRoot)/agents-stopped", contents: Data(AGENT_STOPPED.utf8)) { unwritten.stopped = true }
    let count = Darwin.open("\(dataRoot)/agents-stops", O_WRONLY | O_APPEND | O_CREAT, 0o600)
    if count < 0 || Darwin.write(count, ".", 1) != 1 { unwritten.stops += 1 }
    if count >= 0 { Darwin.close(count) }
    // At once, also when a page is too busy to answer.
    for one in slots.values { one.pass(to: .person) }
    for ask in Array(agentAsks.values) { ask.done([:]) }
    agentOpens = [:]
    stoppedSaid = .distantPast
    sayStopped(in: slot)
  }

  /// An agent that tries on and on does not get to fill the page with this.
  func sayStopped(in slot: TabSlot?) {
    guard let slot = slot, stoppedCard?.superview == nil, Date().timeIntervalSince(stoppedSaid) > 60 else { return }
    stoppedSaid = Date()
    stoppedCard = slot.say("已停止。Agent 不能再看或操作网页。", buttons: ["关闭", "重新允许"], fades: false) { [weak self] in
      guard $0 == "重新允许", let self = self else { return }
      self.unwritten.stopped = false
      try? FileManager.default.removeItem(atPath: "\(self.dataRoot)/agents-stopped")
    }
  }

  private func shutdownClean() {
    stopTrackingTimer()
    idleTimer?.invalidate()
    for (_, s) in slots { s.dispose() }
    slots.removeAll()
    for (_, p) in preloadedSlots { p.slot.dispose() }
    preloadedSlots.removeAll()
    for (_, path) in backdropFiles { try? FileManager.default.removeItem(atPath: path) }
    backdropFiles.removeAll()
    spareSlot?.dispose()
    spareSlot = nil
    server?.stop()
    try? FileManager.default.removeItem(atPath: filesRoot)
    if let raw = try? Data(contentsOf: URL(fileURLWithPath: stateFile)),
       let st = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
       let pid = (st["pid"] as? NSNumber)?.int32Value,
       pid == ProcessInfo.processInfo.processIdentifier {
      try? FileManager.default.removeItem(atPath: stateFile)
    }
    NSApp.terminate(nil)
  }
}

private extension Array where Element == String {
  func includes(_ s: String) -> Bool { contains(s) }
}

/// Ends the host from before an update, or one that hangs. One like this that answers stays, with its pages and what was typed
/// in them: on a busy Mac the part of the app that asked for a host had only not heard from it in time.
func terminatePreviousDaemon(stateFile: String) {
  guard let old = otherHost(stateFile) else { return }
  if answers(stateFile) { exit(0) }
  _ = Darwin.kill(old, SIGTERM)
}

func answers(_ stateFile: String) -> Bool {
  guard let raw = try? Data(contentsOf: URL(fileURLWithPath: stateFile)),
        let st = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
        st["v"] as? Int == DAEMON_VERSION, let port = st["port"] as? Int, let token = st["token"] as? String,
        let url = URL(string: "http://127.0.0.1:\(port)/health") else { return false }
  var req = URLRequest(url: url, timeoutInterval: 10)
  req.setValue(token, forHTTPHeaderField: "x-webview-token")
  let plain = URLSessionConfiguration.ephemeral, done = DispatchSemaphore(value: 0)
  plain.connectionProxyDictionary = [:]
  var ok = false
  URLSession(configuration: plain).dataTask(with: req) { _, reply, _ in
    ok = (reply as? HTTPURLResponse)?.statusCode == 200
    done.signal()
  }.resume()
  _ = done.wait(timeout: .now() + 11)
  return ok
}

/// The host named in the state file, when that is another one and it runs.
func otherHost(_ stateFile: String) -> Int32? {
  guard let raw = try? Data(contentsOf: URL(fileURLWithPath: stateFile)),
        let st = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
        let pid = (st["pid"] as? NSNumber)?.int32Value,
        pid > 1, pid != ProcessInfo.processInfo.processIdentifier, isHost(pid, of: stateFile) else { return nil }
  return pid
}

/// Was this process started with that state file? After a crash the number in the file may be any program's.
func isHost(_ pid: Int32, of stateFile: String) -> Bool { startedWith(pid).contains(stateFile) }

/// The path, the arguments and the environment a program was started with. Empty when macOS does not tell.
func startedWith(_ pid: Int32) -> [String] {
  var mib = [CTL_KERN, KERN_PROCARGS2, pid], size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0 else { return [] }
  var raw = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &raw, &size, nil, 0) == 0 else { return [] }
  return raw[..<size].split(separator: 0).map { String(decoding: $0, as: UTF8.self) }
}

/// The folder a running Herdr uses, or nil when it can't be told.
func appHome(of pid: Int32) -> String? {
  let started = startedWith(pid)
  func variable(_ name: String) -> String? { started.last { $0.hasPrefix("\(name)=") }.map { String($0.dropFirst(name.count + 1)) } }
  guard let home = variable("HERDR_APP_HOME") ?? variable("HOME").map({ "\($0)/.config/herdr-app" }) else { return nil }
  return URL(fileURLWithPath: home).resolvingSymlinksInPath().path
}

/// Every window on the screen. A test puts its own here.
var windowList: () -> [[String: Any]]? = { CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] }

// MARK: - What an agent does in a page

/// Seconds without a command after which the page is the person's again.
var AGENT_IDLE = 600.0

let AGENT_STOPPED = "The user stopped agents in the built-in browser. Do not try again. Only the user can allow it, with 重新允许 on a web page in Herdr."
let AGENT_TAKEN = "The user works on this page now, so you may not see or use it. What you began last may be half done. Tell the user, and wait until they give the page to you again with 交给 Agent. Then read it again."
let AGENT_MOVED = "The page changed just now. Read it again."
let AGENT_SENT = "What was sent before that may have arrived all the same. Do not send it again: tell the user."
let AGENT_STALE = "The file of this page was saved since, but the page was not loaded again, because something is filled in here. This is the page from before. Open the file again to see the new one: what is filled in is gone then."
let AGENT_CARD = "The user is filling in something that the page asked for. Wait until they are done, or ask them."
let AGENT_WINDOW = "A window of this page is open over it, and only the user can use or close it. Wait until it is gone, or ask the user."
let AGENT_FILE = "The page asked for a file, and only the user can choose one. Ask the user to click it."
let AGENT_CLOSED = "The user closed this tab."
let AGENT_UNSEEN = "This page is not on the screen, and an agent works only where the user can see it. Ask the user to show the tab."
let AGENT_SLOW = "The page does not answer. It may wait for the user: ask the user to look at it."
let AGENT_WAITS = "The user has not answered the question on the page yet. Tell the user, and try again after that."
let AGENT_REFUSED = "The user did not allow agents on this site. Do not ask for it again."

/// Why something did not happen, as an answer for the agent. In `page` are words that a page or a server chose, also the name of a site or a file: page-cli.mjs shows them as such.
typealias No = [String: Any]
func no(_ error: String, _ page: String = "") -> No { ["error": error, "page": page] }

/// What Herdr has open over its window and which tab is currently active. Nothing when it does not run; nil when it gives no whole answer in half a second.
func herdrStatus(of socket: String) -> (overlays: [String], tab: String?)? {
  var at = sockaddr_un(), on: Int32 = 1
  let end = DispatchTime.now() + 0.5
  at.sun_family = sa_family_t(AF_UNIX)
  guard socket.utf8.count < MemoryLayout.size(ofValue: at.sun_path) else { return ([], nil) }
  withUnsafeMutableBytes(of: &at.sun_path) { $0.copyBytes(from: socket.utf8) }
  let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { return nil }
  defer { close(fd) }
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
  let there = withUnsafePointer(to: &at) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
  if there != 0 { return errno == ECONNREFUSED || errno == ENOENT ? ([], nil) : nil }
  let ask = Array("{\"status\":true}\n".utf8)
  guard write(fd, ask, ask.count) == ask.count else { return nil }
  var answer = Data(), part = [UInt8](repeating: 0, count: 65536)
  while answer.last != 10, answer.count < 1 << 20 {
    let now = DispatchTime.now()
    var ready = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    guard now < end, poll(&ready, 1, Int32((end.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000) + 1) == 1 else { return nil }
    let n = read(fd, &part, part.count)
    if n <= 0 { break }
    answer.append(contentsOf: part[0..<n])
  }
  guard let json = (try? JSONSerialization.jsonObject(with: answer)) as? [String: Any],
        let ovs = json["overlays"] as? [String] else { return nil }
  return (ovs, json["tab"] as? String)
}

/// The host's name, empty for a local file, nil for what is no page of its own.
func agentSite(_ scheme: String?, _ host: String?) -> String? {
  switch scheme?.lowercased().replacingOccurrences(of: ":", with: "") {
  case "file": return ""
  case "http", "https": return host.flatMap { $0.isEmpty ? nil : $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[].")) }
  default: return nil
  }
}

/// Whose site it is, over all its names.
func domain(_ url: URL?) -> String? { agentSite(url?.scheme, url?.host).map(ownDomain) }

func sitesIn(_ sights: [[String: Any]]) -> Set<String> { Set(sights.flatMap { $0["sites"] as? [String] ?? [] }.compactMap { agentSite("https", $0) }) }

func isThisComputer(_ site: String) -> Bool {
  site.isEmpty || site == "localhost" || site == "::1" || site.range(of: #"^127\.\d+\.\d+\.\d+$"#, options: .regularExpression) != nil
}

/// Without the marks that nobody sees, and that turn the order of the letters around.
func asWritten(_ name: String) -> String { String(String.UnicodeScalarView(name.unicodeScalars.filter { ![.control, .format].contains($0.properties.generalCategory) })) }

/// The picture with these places, from its upper left corner, painted over.
func covered(_ image: CGImage, _ places: [CGRect], scale: CGFloat) -> CGImage? {
  let shown = places.map { CGRect(x: $0.minX * scale, y: CGFloat(image.height) - $0.maxY * scale, width: $0.width * scale, height: $0.height * scale) }.filter { $0.width > 0 && $0.height > 0 }
  if shown.isEmpty { return image }
  let whole = CGRect(x: 0, y: 0, width: image.width, height: image.height)
  func canvas(_ colors: CGColorSpace) -> CGContext? { CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0, space: colors, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) }
  guard let to = image.colorSpace.flatMap(canvas) ?? CGColorSpace(name: CGColorSpace.sRGB).flatMap(canvas) else { return nil }
  to.draw(image, in: whole)
  to.setFillColor(CGColor(gray: 0.6, alpha: 1))
  to.fill(shown)
  return to.makeImage()
}

func savePicture(_ image: NSImage?, to path: String) -> [String: Any]? {
  guard !path.isEmpty, let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return nil }
  let tmp = "\(path).tmp.\(ProcessInfo.processInfo.processIdentifier)"
  try? FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(), withIntermediateDirectories: true)
  guard (try? png.write(to: URL(fileURLWithPath: tmp))) != nil, Darwin.rename(tmp, path) == 0 else { return nil }
  return ["ok": true, "path": path, "bytes": png.count]
}

/// Runs in every page and frame before its own scripts do. It knows where passwords and codes stand, and what the person did without a key or the mouse.
let BOOT_JS = #"""
(() => {
  if (window.__herdrWvBridgeInit) return;
  window.__herdrWvBridgeInit = true;
  // An element of the page answers to its id where there is no such name yet.
  for (const name of ["__herdrAnnotatorUnsent", "__herdrAnnotatorSetVisibility", "__herdrAnnotatorReply"]) window[name] = undefined;
  const bridge = window.__herdrAnnotatorBridge = (payload) => {
    try { window.webkit.messageHandlers.herdrAnnotator.postMessage(String(payload)); } catch {}
  };
  const own = window.__herdr = { agentActs: false, words: new Set() };
  // The page's elements answer to their names on its document too, and on its forms: those are left out.
  const doc = own.doc = new Proxy({}, { get: (_, name) => { const is = Reflect.get(Document.prototype, name, document); return typeof is === "function" ? is.bind(document) : is; } });
  own.all = (root = doc) => [...root.querySelectorAll("*")].flatMap((el) => (el instanceof HTMLFormElement ? [] : el.shadowRoot ? [el, ...own.all(el.shadowRoot)] : [el]));
  const of = own.of = (el, name) => Reflect.get(HTMLElement.prototype, name, el);
  const up = own.up = (el) => of(el, "assignedSlot") ?? of(el, "parentElement") ?? Node.prototype.getRootNode.call(el).host;
  const inner = own.inner = (el) => (el instanceof HTMLElement ? of(el, "innerText") : "");

  own.is = (el, css) => Element.prototype.matches.call(el, css);
  own.field = (el) => el.isContentEditable || own.is(el, "textarea, select, input:not([type=button], [type=submit], [type=reset], [type=image], [type=hidden])");
  // An editor is one field, however many elements it has.
  own.host = (el) => { while (el.isContentEditable && up(el)?.isContentEditable) el = up(el); return el; };
  own.fields = () => own.all().filter((el) => own.field(el) && own.host(el) === el);
  const choice = own.choice = (el) => own.is(el, "select, input:is([type=checkbox], [type=radio], [type=range], [type=color])");
  own.text = (el) => {
    if (el.isContentEditable) return [inner(el).trim(), ...[...el.querySelectorAll("img[src], video, audio, canvas, iframe, object, embed")].map((at) => at.src || at.localName)].join(" ").trim();
    if (/^(checkbox|radio)$/.test(el.type)) return el.checked ? "checked" : "not checked";
    return el instanceof HTMLSelectElement ? [...el.selectedOptions].map((o) => o.text).join(", ") : String(el.value ?? "");
  };
  own.seen = (el) => {
    const r = el.getBoundingClientRect(), faint = !own.field(el);
    // A field that is drawn by other means lies over the drawing with no colour of its own. A button like that is hidden.
    return r.width > 0 && r.height > 0 && (el.checkVisibility?.({ checkOpacity: faint, opacityProperty: faint, checkVisibilityCSS: true, visibilityProperty: true }) ?? getComputedStyle(el).visibility === "visible");
  };

  // What the person or an agent typed or chose here, and what it was then: the page may have put another element in the place of that one.
  const typed = new Map();
  own.wrote = (el) => typed.set(el, !own.field(el) ? null : el.isContentEditable ? "" : own.text(el)); // null: nobody can look into it
  const changed = (el) => (el instanceof HTMLSelectElement ? el.selectedIndex !== Math.max(0, [...el.options].findIndex((o) => o.defaultSelected)) : /^(checkbox|radio)$/.test(el.type) ? el.checked !== el.defaultChecked : el.value !== el.defaultValue);
  own.work = () => Boolean(window.__herdrAnnotatorUnsent?.()) || [...typed].some(([el, text]) => (!el.isConnected ? text && own.fields().some((at) => own.text(at) === text) : !own.field(el) || (choice(el) ? changed(el) : own.text(el))));

  // Passwords and codes, for people and for programs: an agent neither fills them in nor sees them, whoever wrote them.
  const plain = own.plain = (s) => s.normalize("NFC").replace(/([a-z\d])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4").replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").toLowerCase();
  // "Token name" and "PIN type" are not the token and the PIN.
  const ITSELF = "(?! ?(names?|types?|titles?|labels?|locations?|levels?|status|limits?|counts?|budgets?|dates?|descriptions?|名|类型|類型|数量|數量|状态|狀態|说明|描述|备注))";
  const SECRET = new RegExp([
    `password|passwd|passcode|passphrase|pwd|\\b(pass|secret|pin\\d*|(?<!\\b(max|min|count|total) )tokens?)\\b${ITSELF}|\\bpass ?(word|code|phrase)\\b|cvv|\\b(otp|otc|totp|mfa|2fa|cv[cn]|csc)\\d*\\b|\\bpin ?code|captcha|steam guard`,
    "\\b(one ?time|security|verif\\w*|check|auth\\w*|log ?in|sign ?in|sms|access|confirm\\w*|recovery|backup|activation|factor|card) ?(codes?|pin)\\b|security number|cryptogram",
    "\\b(api|private|secret|access|encryption|signing) ?keys?\\b|\\b(seed|recovery|secret|backup|mnemonic) ?(phrase|words?)\\b|mnemonic|connection ?string",
    "passwort|kennwort|geheimzahl|prüfnummer|prüfziffer|\\b(i|m|push|sms|photo)? ?tan\\b|mot de passe|\\bmdp\\b|contraseña|contrasenya|(?<!palabras? )\\bclave\\b|senha|palavra passe|parola|wachtwoord|hasło|heslo|jelszó|lösenord|adgangskode|passord|salasana|parool|lozinka|şifre|пароль|парола|κωδικ|סיסמ|كلمة ?(المرور|السر)|رمز|पासवर्ड|รหัส|mật khẩu|kata (sandi|laluan)",
    `密\\s?[码碼钥鑰]|口令|令牌${ITSELF}|助记词|助記詞|(验证|驗證|校验|校驗|动态|動態|安全|短信|短訊|簡訊|认证|認證|授权|授權|激活|登录|登錄|确认|確認|支付|付款)\\s?[码碼]|[后後末]\\s?[三3]\\s?[位码碼]|パスワード|暗証|認証|確認コード|ワンタイム|비밀 ?번호|암호|비번|인증 ?(번호|코드)|보안 ?코드`,
  ].join("|"), "u");
  // Any code, or so many digits. Whose code it is, the words with it say: most are for everybody to know.
  const CODES = "(codes?|kode?|kód|codice|código|codigo|код|コード|코드|(?<![号號])[码碼])", DIGITS = "(digits?|stellig\\p{L}*|chiffres|cifr\\p{L}*|dígitos|цифр\\p{L}*|haneli|位|자리|桁)";
  const CODE = new RegExp(`${CODES}(?!\\p{L})|\\d ?${DIGITS}|\\bdigit \\d`, "u");
  // "Enter the code": it does not say which.
  const ANY = new RegExp(`\\b(the|your|a|this|enter|type|digit|\\d) (${CODES}|digits)(?!\\p{L})`, "u");
  // Words that do not say what a field is for.
  const BLANK = new RegExp(`^( |\\d|\\b(please|type|enter|input|insert|your|the|this|an?|it|here|numbers?|characters?|of|eg?|g|ex)\\b|bitte|hier|ici|aqu[ií]|saisi\\p{L}*|eingeben|introdu\\p{L}*|ingres\\p{L}*|inser\\p{L}*|digit[ae]|введите|입력|入力|请|請|輸入|输入|在此|这里|此处|您的|你的|号码|號碼|数字|數字|个|${CODES}|${DIGITS})*$`, "u");
  // What speaks of a check who someone is, by a code that is sent or shown to them.
  const CHECK = "two ?(step|factor)|2 ?(step|fa\\b)|verif|vérif|weryf|authenti[ck]at|authentif|\\bsms\\b|text message|one time|bestätig|подтвержд|sécurit|sicherheit|segur(id|an)|sicurezz|验证|驗證|校验|校驗|短信|短訊|簡訊|认证|認証|인증";
  const ASKS = new RegExp(`${CHECK}|(sent|texted|mailed) .{0,80}(${CODES}|${DIGITS})|send.{0,12} ${CODES}|${CODES}.{0,60}(sent|e ?mail|phone)|\\bcheck your (phone|e ?mail|inbox|messages|device)`, "u"), ITS = new RegExp(CHECK, "u");
  own.names = (s) => SECRET.test(plain(s));
  const blank = (s) => BLANK.test(plain(s)), codes = (s) => CODE.test(plain(s)), asks = (s) => ASKS.test(plain(s)) || own.names(s);
  const itsCode = (s) => own.names(s) || (codes(s) && ITS.test(plain(s))) || /^ ?(enter |the |please )*\d ?digits\b/.test(plain(s));
  // The label of a row, and not a sentence or a heading.
  const rowLabel = (s) => s.trim().length <= 40 && !/[。，！？,!?]|\b(the|your|you|we|it)\b|[请請您你我]/i.test(s);
  const byIds = (el, ids) => { const root = el.getRootNode() === document ? doc : el.getRootNode(); return (ids ?? "").split(/\s+/).map((id) => (id && root.getElementById?.(id)) || null); };
  own.byIds = byIds;
  const secrets = new Set(), swapped = new Set();
  // What a code looks like, as "ABC-123" and "XXXX". A label in capitals is none.
  const LIKE = /\d|^(.)\1+$|^ABC/;
  const line = (el) => el instanceof HTMLInputElement && /^(text|tel|number|search)$/.test(el.type), slim = (el) => el.getBoundingClientRect().width < 80;
  /** What a field is called: by its own label, and else by what stands with it or before it. */
  const called = (el) => {
    const at = (name) => el.getAttribute?.(name) ?? "", labels = [...(el.labels ?? [])];
    const label = [at("aria-label"), at("placeholder"), at("title"), ...byIds(el, at("aria-labelledby")).map((l) => l && inner(l)), ...labels.map(inner)].filter((s) => s?.trim()), clear = label.filter((s) => !blank(s) && !(odd(s) && LIKE.test(bare(s))));
    return { ids: [at("name"), at("id")], label, clear, near: clear.length ? "" : beside(el) || before(el, labels) };
  };
  /** The few words around a field that has them for itself. An editor has none: they are what was written in it. */
  const beside = (el) => {
    let near = el.isContentEditable || !own.field(el) ? null : up(el);
    for (let n = 0; near && n < 6 && !of(near, "textContent").trim(); n++) near = up(near);
    const words = near && of(near, "textContent").length < 1000 && Element.prototype.querySelectorAll.call(near, "input:not([type=hidden]), textarea, select, [contenteditable]").length < 2 ? inner(near).trim() : "";
    return words.length < 200 && !blank(words) ? words : "";
  };
  const shows = (el) => Element.prototype.checkVisibility.call(el), holds = (el, other) => Node.prototype.contains.call(el, other);
  /** The nearest words before it. Not beyond another field, which they are for, but the boxes of one code have them together. */
  const before = (el, labels = []) => {
    let n = el, root = el.getRootNode(), walk = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    walk.currentNode = el;
    for (let steps = 0; steps < 300; steps++) {
      n = walk.previousNode();
      if (!n) {
        if (!root.host) return "";
        const { host } = root;
        root = host.getRootNode();
        walk = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        walk.currentNode = host;
        continue;
      }
      if (n.nodeType !== Node.TEXT_NODE) {
        if (own.field(n) && !choice(n) && shows(n) && !holds(n, el) && !(slim(n) && slim(el))) return "";
        continue;
      }
      let by = of(n, "parentElement");
      if (!by || !/\p{L}/u.test(n.data) || of(by, "isContentEditable") || own.is(by, "script, style, noscript, option, textarea") || !shows(by) || labels.some((l) => holds(l, n)) || n.data.trim() === own.text(el)) continue;
      while (/^inline/.test(getComputedStyle(by).display) && up(by) && !holds(up(by), el)) by = up(by);
      const words = inner(by).trim();
      if (words.length > 200) return "";
      if (blank(words) && !codes(words)) continue;
      const within = (css) => Element.prototype.closest.call(by, css), other = within("a, button, [role=button]"), head = within("h1, h2, h3, h4, h5, h6, legend, [role=heading]");
      if (!(other || head) || asks(words) || codes(words)) return words;
      if (head) return "";
    }
    return "";
  };
  /** Do the words near it speak of such a code? In a small part of the page, a form or a card. */
  const around = (el) => {
    for (let p = up(el), had = null; p; p = up(p)) {
      const text = of(p, "textContent"), root = of(p, "shadowRoot");
      if (text.length > 5000) return false;
      if (text === had && !root) continue;
      had = text;
      const words = [p, ...(root?.children ?? [])].filter((at) => !own.is(at, "script, style")).map(inner).join(" ");
      if (words.length > 500) return false;
      if (asks(words)) return true;
    }
    return false;
  };
  const isSecret = (el) => {
    const at = (name) => el.getAttribute(name) ?? "", style = getComputedStyle(el), auto = at("autocomplete");
    if (el.type === "password" || /one-time-code|cc-csc/i.test(auto) || (style.webkitTextSecurity ?? "none") !== "none" || /text-security|dotsfont|password/i.test(style.fontFamily)) return true;
    const { ids, label, clear, near } = called(el);
    if ([auto, ...ids, ...label].some(own.names)) return true;
    // The same field, drawn anew by the page without its mask.
    if (swapped.has(at("name") || at("id") || null) || (own.words.has(own.text(el)) && !maybes.has(own.text(el)))) return true;
    if (!(line(el) || (el.isContentEditable ? slim(el) : own.names(near) && rowLabel(near))) || /^(tel|postal|country|address|name|email|username|given|family|organization)/i.test(auto)) return false;
    if (el.maxLength > 0 && el.maxLength < 5 && [...ids, ...label, near].some((s) => /\bci[dv]\b/.test(plain(s)))) return true;
    // One box for each letter of a code, however deep each lies.
    if (el.maxLength === 1 || el.size === 1) for (let p = up(el), n = 0; p && n < 7; p = up(p), n++) { const boxes = own.all(p).filter((b) => b instanceof HTMLInputElement && (b.maxLength === 1 || b.size === 1)).length; if (boxes > 3) return boxes < 13; }
    if (clear.length) return clear.some(itsCode);
    if (!near) return [...ids, ...label].some((s) => blank(s) && codes(s));
    return itsCode(near) || (blank(near) && codes(near)) || (asks(near) && (!rowLabel(near) || el.type !== "text" || el.inputMode === "numeric" || (el.maxLength > 0 && el.maxLength < 9)));
  };
  // Is it as long as a code, and as odd? A date, an amount, a time and half of a phone number are none.
  const bare = own.bare = (s) => s.replace(/[^\p{L}\p{N}]+/gu, ""), odd = (s) => !/[^\p{L}\p{N}\s–—-]|^\s*\d{4}-\d\d-\d\d\s*$/u.test(s) && (/^(?=.*\d)[a-z\d]{4,10}$/i.test(bare(s)) || /^[A-Z]{4,10}$/.test(bare(s)));
  /** May this be a code, though the field is not clearly one for a code? An agent is not told what it holds, and may still fill it. */
  const maybe = (el) => {
    if (!(line(el) || el instanceof HTMLTextAreaElement || el.isContentEditable) || !odd(own.text(el))) return false;
    const { ids, label, clear, near } = called(el);
    if (clear.length) return false;
    if (asks(near) || ANY.test(plain(near)) || (codes(near) && !rowLabel(near))) return true;
    if ([...ids, ...label, near].some((s) => blank(s) && codes(s))) return !codes(near) || blank(near);
    return !(near && rowLabel(near)) && around(el);
  };
  const maybes = new Set();
  own.held = (el) => own.secret(el) || (maybe(el) && Boolean(own.words.add(own.text(el)) && maybes.add(own.text(el))));
  own.secret = (el) => {
    if (choice(el) || !own.field(el)) return false;
    if (!secrets.has(el)) {
      if (!isSecret(el)) return false;
      secrets.add(el);
      const name = el.getAttribute("name") || el.id;
      if (name && !el.isContentEditable) swapped.add(name);
    }
    remember(el);
    return true;
  };
  const remember = (el) => { const text = own.text(el); if (text.length > 3) own.words.add(text); maybes.delete(text); };
  // Before the page's own button shows or moves one.
  const look = () => { for (const el of own.all()) if (el.type === "password") own.secret(el); for (const at of secrets) if (at.isConnected) remember(at); else secrets.delete(at); };
  const touched = (ev) => { const el = ev.composedPath()[0]; if (el instanceof Element && own.field(el)) own.secret(own.host(el)); look(); };

  // Some pages draw what is typed themselves, and the field for it is too small or too pale to see: then the box around it is what holds the text.
  const tiny = (el) => { const r = el.getBoundingClientRect(); return r.width < 12 || r.height < 8; };
  const faint = (el) => { const s = getComputedStyle(el), p = up(el); return tiny(el) || !el.checkVisibility({ checkOpacity: true, opacityProperty: true }) || /^rgba.*, 0\)$|\/ 0\)$/.test(s.webkitTextFillColor) || Boolean(p && tiny(p) && getComputedStyle(p).overflow !== "visible"); };
  const box = (el) => { while (up(el) && faint(el)) el = up(el); return el; };
  /** Codes that the page draws itself: in parts, each letter in an element of its own, or whole, after words that speak of one. */
  const drawn = () => {
    const found = new Set(), known = new Set([...own.words].map(bare)), hide = (els) => {
      let all = els[0];
      while (all && !els.every((el) => { while (el && el !== all) el = up(el); return el; })) all = up(all);
      for (const el of all && bare(of(all, "textContent")) === els.map(says).join("") ? [all] : els) found.add(el);
    };
    const says = (el) => bare(own.field(el) ? own.text(el) : [...of(el, "childNodes")].map((n) => (n.nodeType === Node.TEXT_NODE ? n.data : "")).join(""));
    let row = [], letters = [];
    const end = () => {
      const code = letters.map(says).join("");
      if (letters.length > 1 && odd(code) && (asks(before(letters[0])) || around(letters[0]))) { own.words.add(code); hide(letters); }
      letters = [];
    };
    for (const el of own.all()) {
      if (/^(SCRIPT|STYLE|SELECT|OPTION)$/.test(el.tagName) || (own.field(el) && (choice(el) || own.host(el) !== el))) continue;
      const text = says(el), mine = !el.closest("a, button, [role=button]"), letter = mine && /^(.|\d{2,4})$/u.test(text);
      if (!text) continue;
      if (!letter) end(); else letters.push(el);
      row = [...row.slice(-9), el];
      if (known.size) for (let i = row.length - 1, all = ""; i >= 0 && all.length < 11; i--) if (known.has(all = says(row[i]) + all) && i < row.length - 1) hide(row.slice(i));
      if (own.field(el)) continue;
      const whole = el.textContent.trim(), lines = whole.split(/\s*\n\s*/);
      if (!el.firstElementChild && mine && lines.every((line) => /\d/.test(line) && odd(line))) {
        const near = before(el);
        if (asks(near) || ANY.test(plain(near)) || (!(near && rowLabel(near)) && !/^(19|20)\d\d$/.test(whole) && around(el))) { for (const line of lines) own.words.add(line); found.add(el); }
      }
      // shortcut: in a sentence it is found from six digits on, as shorter ones may be a year or a price. Look at the words around it if pages do that.
      if (whole.length < 1000 && own.names(whole)) for (const [code] of whole.matchAll(/(?<![\d*•+-])\d{6,8}(?!\d)/g)) own.words.add(code);
    }
    end();
    return [...found];
  };
  // The secrets that hold something, and where the person typed into what can't be looked into.
  own.hidden = () => [...new Set([...[...typed.keys()].filter((el) => el.isConnected && typed.get(el) === null).concat(own.fields().filter((el) => own.text(el) && el.checkVisibility() && own.held(el))).map(box), ...drawn()])];
  // Where that is in the picture of the whole page, or null when a page of another site lies between.
  own.place = (el) => {
    const range = doc.createRange();
    range.selectNodeContents(el);
    const all = [el.getBoundingClientRect(), range.getBoundingClientRect()].filter((r) => r.width || r.height);
    if (!all.length) return [0, 0, 0, 0];
    let [x, y, right, bottom] = [Math.min(...all.map((r) => r.left)), Math.min(...all.map((r) => r.top)), Math.max(...all.map((r) => r.right)), Math.max(...all.map((r) => r.bottom))];
    for (let w = window; w !== top; w = w.parent) {
      const f = w.frameElement;
      if (!f) return null;
      const r = f.getBoundingClientRect(), s = getComputedStyle(f), k = r.width / f.offsetWidth || 1, dx = r.left + (f.clientLeft + parseFloat(s.paddingLeft)) * k, dy = r.top + (f.clientTop + parseFloat(s.paddingTop)) * k;
      [x, y, right, bottom] = [Math.max(r.left, dx + x * k), Math.max(r.top, dy + y * k), Math.min(r.right, dx + right * k), Math.min(r.bottom, dy + bottom * k)];
    }
    return [x - 2, y - 2, Math.max(0, right - x) + 4, Math.max(0, bottom - y) + 4];
  };

  const writes = (ev) => { const el = own.host(ev.composedPath()[0]); if (ev.isTrusted && own.field(el) && !typed.has(el)) typed.set(el, ""); };
  const acted = (is) => bridge(JSON.stringify({ action: "acted", ...is }));
  const listeners = {
    // A page can take a key or a paste for itself, and write it into the field on its own.
    paste: writes,
    drop: writes,
    keydown: (ev) => {
      if (ev.key?.length === 1 && !ev.metaKey && !ev.ctrlKey) writes(ev);
      if (ev.isTrusted && ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA" && !window.__herdrAnnotatorSetVisibility) {
        ev.preventDefault();
        bridge(JSON.stringify({ reqId: "lazy", action: "lazy_expand", payload: {} }));
      }
    },
    pointerdown: touched,
    focusin: touched,
    // No script can make a click that counts as the person's.
    click: (ev) => { touched(ev); if (ev.isTrusted) acted({ pressed: ev.composedPath().some((el) => el instanceof Element && own.is(el, "a, button, label, summary, input:is([type=file], [type=button], [type=submit], [type=image]), [role=button], [onclick], [tabindex]")) || getComputedStyle(ev.composedPath()[0]).cursor === "pointer" }); },
    // But an input event it can, by a tick or execCommand: that is the person's only where they have the keyboard, and a tick has its click.
    input: (ev) => {
      const el = own.host(ev.composedPath()[0]);
      if (own.field(el)) own.secret(el);
      if (!ev.isTrusted || own.agentActs) return;
      if (el.id !== "__herdr_annotator_host") own.wrote(el);
      if (doc.hasFocus() && !/^(checkbox|radio)$/.test(el.type)) acted({ wrote: true });
    },
  };
  if (window !== top) {
    const name = `${Math.random()}`, tell = (gone) => bridge(JSON.stringify({ action: "frame", name, gone }));
    listeners.pageshow = () => tell(false);
    listeners.pagehide = () => tell(true);
    tell(false);
  }
  const on = EventTarget.prototype.addEventListener.bind(window);
  const listen = () => { for (const [name, does] of Object.entries(listeners)) on(name, does, true); };
  listen();
  // document.open() takes every listener away.
  new MutationObserver(listen).observe(document, { childList: true });
  // A page takes the mask off, maybe before anyone looked.
  new MutationObserver((all) => { for (const { target: el, oldValue } of all) if (/^password$/i.test(oldValue ?? "") && own.field(el)) { secrets.add(el); own.secret(el); } }).observe(document, { subtree: true, attributeFilter: ["type"], attributeOldValue: true });
})();
"""#

/// The body of a function of (what, site, ref, text, may, turn). With an error, "page" is what the page says itself. Nothing it finds or does is written into the page's own code or marks.
let AGENT_JS = #"""
const own = window.__herdr;
if (!own) return { error: "Nothing can be read on this page.", work: false, cover: [] };
const { doc, field, of, up, seen, inner, byIds } = own;
const one = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
// Parts of an address that open something for whoever has them.
const GLUED = /(token|secret|passw(or)?d|passcode|pwd|psw?d?|pw|jwt|otp|sess(ion)?(id)?|^sid|(api|auth|access|secret|private|client|session|user|login|reset)key|(auth|sms|otp|login|reset|access|verif[a-z]*|v)code)\d*$/;
const KEY = /\b(code|token|jwt|ticket|reset|key|sig|signature|session|sess|sid|invit\w*|magic\w*|mima|yzm|captcha|sign|otp|pin|verifier|auth\w*|state|nonce|secret|password|passwd|pass|pwd|credentials?|assertion|saml\w*)\b/;
const decoded = (s) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s; } };
const address = (s) => s.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "…").replace(/\/\/[^/@\s]*:[^/@\s]*@/, "//…@")
  .replace(/([?&#;]([^=&#;?]*)=)([^&#;]+)/g, (all, start, name, value) => (KEY.test(own.plain(decoded(name)).replace(/\d+$/, "")) || GLUED.test(own.bare(decoded(name)).toLowerCase()) || (/[=/]/.test(decoded(value)) && address(decoded(value)) !== decoded(value)) || (/^[\w~.-]{32,}$/.test(value) && /\d/.test(value)) ? `${start}…` : all))
  .replace(/(\/(?:reset|recover|verif|confirm|activat|invit|magic|token|ticket|auth|session|otp|login|log-in|signin|sign-in|password|unsubscribe)[\w-]*\/)([^/?#]{8,})/gi, (all, start, value) => (/\d/.test(value) || value.length > 19 ? `${start}…` : all));
// The page may put an element in the place of document.title, and a password in its address.
const here = () => ({ url: address(location.href).slice(0, 2000), title: String(doc.title).slice(0, 300) });
if (what === "where") return { scheme: location.protocol, site: location.hostname, ...here() };
if (what === "work") return { work: own.work() };

const has = (el, other) => Node.prototype.contains.call(el, other);
const input = (el) => el instanceof HTMLInputElement;
const behind = own.hidden();
// A password that the page writes out as text.
const spelled = own.words.size ? own.all().filter((el) => !el.firstElementChild && [...own.words].some((word) => (word.length > 5 ? el.textContent.includes(word) : el.textContent.trim() === word)) && seen(el)) : [];

if (what === "cover") {
  const places = [...behind, ...spelled].map(own.place), frames = own.all().filter((el) => /^(I?FRAME|OBJECT|EMBED)$/.test(el.tagName) && seen(el));
  // A frame that can't tell where it is has the one it lies in covered whole.
  return { cover: places.filter(Boolean), lost: places.includes(null), frames: frames.map(own.place).filter(Boolean) };
}

if (what === "sights") {
  const sites = [];
  for (const el of own.all()) {
    if (!el.matches("embed[src], object[data]") || !seen(el)) continue;
    const at = new URL(el.src || el.data, location.href);
    if (!/^https?:$/.test(at.protocol)) continue;
    sites.push(at.hostname);
    // Nobody says where a file in the page came from in the end.
    if (at.origin === location.origin && at.href !== location.href && (await fetch(at, { redirect: "manual" }).catch(() => ({ type: "opaqueredirect" }))).type === "opaqueredirect") return { error: "The page shows a file that comes from another address than it says. Ask the user to open that file itself." };
  }
  return { sites };
}

const at = /^https?:$/.test(location.protocol) ? location.hostname.toLowerCase().replace(/^\[|[\].]$/g, "") : location.protocol === "file:" ? "" : null;
if (at !== site) return { error: "The page changed just now. Read it again." };
const mine = own.mine ??= { count: 0, refs: new WeakMap(), byRef: new Map(), did: new Map() };
// A box to tick is often hidden behind its label.
const spot = (el) => (seen(el) ? el : [...(el.labels ?? [])].find(seen));

// What an agent does not get, and what that stands in.
const HELD = "(a password or a code)", hidden = new Set(behind), holders = new Set();
for (const el of hidden) for (let p = up(el); p; p = up(p)) holders.add(p);
const inside = (el) => { for (let p = el; p; p = up(p)) if (hidden.has(p)) return true; return false; };
const bared = [...own.words].filter((word) => word.length > 5 || spelled.some((el) => el.textContent.trim() === word)), hide = (s) => bared.reduce((all, word) => all.split(word).join("••••••"), s);
// As innerText has it, without those.
const shown = (el) => {
  if (hidden.has(el)) return HELD;
  if (!holders.has(el)) return inner(el);
  return [...of(el, "childNodes")].map((n) => {
    if (n.nodeType === Node.TEXT_NODE) return n.data.replace(/\s+/g, " ");
    if (n.nodeName === "BR") return "\n";
    if (n.nodeType !== Node.ELEMENT_NODE || /^(SELECT|TEXTAREA|IFRAME|OBJECT|VIDEO|AUDIO|CANVAS)$/.test(n.tagName)) return "";
    const { display } = getComputedStyle(n);
    return display === "none" ? "" : /inline|contents/.test(display) ? shown(n) : `\n${shown(n)}\n`;
  }).join("");
};
const label = (el) => (el && !inside(el) ? shown(el).replaceAll(HELD, "") : "");
const named = (el) => hide(one([el.getAttribute("aria-label"), ...byIds(el, el.getAttribute("aria-labelledby")).map(label),
  el.labels?.[0] ? tell(el.labels[0], true, el).replaceAll(HELD, "") : "", field(el) ? "" : label(el), el.placeholder,
  ["submit", "button", "reset"].includes(el.type) && input(el) ? el.value : "", el.title, el.alt, el.querySelector("img[alt]")?.alt, el.getAttribute("name")].find((s) => one(s, 1)), 120));
const kind = (el) => el.getAttribute("role")?.match(/^\s*([a-z]{1,30})\b/i)?.[1] || (input(el) ? (el.type === "text" ? "textbox" : el.type) : { A: "link", BUTTON: "button", SUMMARY: "button", SELECT: "select", TEXTAREA: "textbox" }[el.tagName]) || (el.isContentEditable ? "textbox" : "element");

// What an element is for is said by itself and by what stands around it. All of that has to be as the agent read it, but for what the agent has done since: `did` has how that was before.
const STATES = ["checked", "pressed", "selected", "expanded", "current"], PRESS = "button, [role=button], input:is([type=button], [type=submit], [type=reset], [type=image])";
const now = (el) => ({ says: [field(el) ? own.text(el) : "", ...STATES.map((name) => el.getAttribute(`aria-${name}`) ?? "")].join("|"), on: own.is(el, "select, input:checked, [aria-checked=true], [aria-pressed=true], [aria-selected=true], [aria-expanded=true], [aria-current]:not([aria-current=false])") });
const state = (el) => { const is = now(el), did = mine.did.get(el); return did?.now === is.says ? did.was : is; };
/** Does something to an element, and remembers what came of it as the agent's own. */
const noting = (all) => { const before = all.map((el) => [el, state(el)]); return () => { for (const [el, was] of before) mine.did.set(el, { was, now: now(el).says }); }; };
const over = (el) => of(el, "parentElement") ?? Node.prototype.getRootNode.call(el).host;
const within = (el, p) => { while (el && el !== p) el = over(el); return Boolean(el); };
const around = (el, css) => { for (let p = over(el); p; p = over(p)) if (own.is(p, css)) return p; return null; };
/** All that a part of the page says: text, names, values and states, pictures too, and those that only the style has. `bare` is without buttons, for a reader, and the start of it is enough where one element is left out. */
const tell = (part, bare = false, but = null, others = "") => {
  const found = [], left = [part], say = (s) => { const its = one(s, 1e6); if (its) found.push(its); };
  while (left.length && !(but && found.length > 30)) {
    const n = left.pop();
    if (n === but || (others && n.nodeType === Node.ELEMENT_NODE && kind(n) === others)) continue;
    if (n.nodeType === Node.TEXT_NODE) { say(n.data); continue; }
    if (n.nodeType === Node.ELEMENT_NODE) {
      const name = (a) => Element.prototype.getAttribute.call(n, a) ?? "";
      if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/i.test(n.nodeName) || (bare && (own.is(n, PRESS) || !n.checkVisibility()))) continue;
      if (hidden.has(n) && bare) { found.push(HELD); continue; }
      say(name("alt"));
      if (!bare) {
        for (const a of n.attributes) if (/^(id|name|for|href|title|aria-label|placeholder|action|formaction|data-([\w-]*-)?(id|key|value|url|name))$/i.test(a.name)) say(a.value);
        if (n.localName === "img") say(`${n.src.length} ${n.src.slice(-80)}`);
        if (!field(n)) say(n.value);
        say(state(n).says.replace(/^\|+$/, ""));
        for (const pseudo of [null, "::before", "::after"]) { const s = getComputedStyle(n, pseudo); say(`${pseudo && s.content !== "none" && s.content !== "normal" ? s.content : ""} ${s.backgroundImage === "none" ? "" : s.backgroundImage.slice(-80)}`); }
      } else if (field(n) && !own.choice(n)) say(inside(n) || own.secret(n) ? HELD : own.text(n));
      if (field(n)) continue;
      if (n.shadowRoot) left.push(n.shadowRoot);
    }
    left.push(...[...of(n, "childNodes")].reverse());
  }
  return found.join(bare ? " " : "\n");
};
/** What stands on the page about everything on it: its headings, and what is chosen or ticked, each with its row. */
const chosen = () => own.all().filter((el) => own.is(el, "h1, h2, h3, h4, h5, h6, [role=heading]") ? seen(el) : own.is(el, "input, select, [aria-checked], [aria-pressed], [aria-selected], [aria-expanded], [aria-current]") && state(el).on)
  .map((el) => { const row = around(el, ROW); return [inner(el) || named(el), state(el).says, el instanceof HTMLSelectElement ? "" : el.value ?? "", row ? inner(row) : ""].join("|"); }).join("\n");
/** The name that a group of choices has of its own. With `by` only a group inside that part of the page. */
const group = (el, by = doc.documentElement) => { const p = around(el, "fieldset, [aria-label]:not(form), [aria-labelledby]:not(form)"), legend = p && [...p.children].find((n) => n.localName === "legend"); return p && within(p, by) ? [p.getAttribute("aria-label"), ...byIds(p, p.getAttribute("aria-labelledby")).map(label), legend && label(legend)].find((s) => one(s, 1)) ?? "" : ""; };
const ROW = "tr, li, article, [role=row], [role=listitem], [role=article], [role=option], [role=treeitem]", DIALOG = "dialog, [role=dialog], [role=alertdialog]";
const textBefore = (el, part) => { const walk = doc.createTreeWalker(part, NodeFilter.SHOW_TEXT); walk.currentNode = el; let n; while ((n = walk.previousNode()) && !n.data.trim()); return n?.data; };
const cache = new Map(), told = (part) => cache.get(part) ?? cache.set(part, tell(part)).get(part), words = new Map(), talk = (part) => words.get(part) ?? words.set(part, tell(part, true)).get(part);
const page = () => cache.get(page) ?? cache.set(page, chosen()).get(page);
const facts = ({ el, by, dialog, row }) => [told(by), dialog ? told(dialog) : "", row ? "" : page(), location.href].join("\n\n");

if (what === "read") {
  const every = own.all();
  mine.byRef = new Map();
  mine.did = new Map();
  const parts = [inside(doc.body) ? HELD : shown(doc.body), ...every.filter((el) => el.shadowRoot && !inside(el)).flatMap((el) => [...el.shadowRoot.children].filter((at) => getComputedStyle(at).display !== "none").map(shown))];
  const text = hide(parts.join("\n").replace(/\n{3,}/g, "\n\n").trim());
  const controls = every.filter((el) => el.matches("a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable]:not([contenteditable=false]), [onclick], [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], [role=textbox]") && spot(el) && !(up(el) && inside(up(el))));
  const some = controls.slice(0, 300), prints = some.map((el) => `${kind(el)} ${named(el)}`), elements = [], kin = new Map();
  // How many elements with the same name each part of the page has.
  some.forEach((el, i) => { const count = kin.get(prints[i]) ?? kin.set(prints[i], new Map()).get(prints[i]); for (let p = el; p; p = over(p)) count.set(p, (count.get(p) ?? 0) + 1); });
  let room = 60000;
  for (const [i, el] of some.entries()) {
    const ref = mine.refs.get(el) ?? `e${++mine.count}`, name = named(el), count = kin.get(prints[i]);
    // Its row, or the largest part of the page with no other like it, if that says more than its buttons do. Or else the nearest part that does, and for a field the one with its label:
    // a form that counts what is filled in would make every field unknown after each, and the button that sends it is looked at with all of the form.
    const says = (p) => talk(p) && talk(p) !== name, near = around(el, ROW), row = near && says(near) ? near : null, twins = count.get(doc.documentElement) > 1;
    let by = row;
    if (!row) for (let p = over(el); p && p !== doc.documentElement; p = over(p)) {
      const alone = count.get(p) === 1;
      if (!alone && by && says(by)) break;
      by = p;
      if (twins ? !alone && says(p) : field(el) ? !el.labels?.[0] || within(el.labels[0], p) : says(p)) break;
    }
    by ??= el;
    // The other choices of a group, and other links beside this one, do not say what this one is for.
    const choice = /^(option|radio|checkbox|tab|switch|menuitem\w*)$/.test(kind(el)), others = !row && (choice || !twins) ? kind(el) : "";
    const beside = by === el || by === doc.body || (field(el) && !own.choice(el) && !row && !twins) ? "" : one(count.get(by) > 1 ? textBefore(el, by) : tell(by, true, el, others), 80), its = hide((!row && choice && one(group(el, by), 80)) || (beside && beside !== name ? beside : choice ? one(group(el), 80) : "")), secret = field(el) && own.secret(own.host(el));
    const item = { ref, kind: kind(el), name, in: its, disabled: el.matches(":disabled"), states: STATES.filter((s) => (s === "checked" && /^(checkbox|radio)$/.test(el.type) ? el.checked : /^(?!false)./.test(el.getAttribute(`aria-${s}`) ?? ""))),
      ...(secret ? { secret } : { holds: field(el) && !/^(checkbox|radio)$/.test(el.type) ? (inside(own.host(el)) ? HELD : hide(one(own.text(own.host(el)), 200))) : "" }), ...(el instanceof HTMLSelectElement ? { options: [...el.options].slice(0, 30).map((o) => one(o.text, 60)) } : {}) };
    if ((room -= JSON.stringify(item).length) < 0) break;
    mine.refs.set(el, ref);
    const was = { el, by, dialog: around(el, DIALOG), row, turn };
    mine.byRef.set(ref, { ...was, facts: facts(was) });
    elements.push(item);
  }
  return { ...here(), text: text.slice(0, 20000), length: text.length, elements, controls: controls.length, frames: every.filter((el) => /^I?FRAME$/.test(el.tagName) && seen(el)).length };
}

const was = mine.byRef.get(ref), el = was?.el;
if (was && was.turn !== turn) return { error: "The page was in the user's hands since you read it. Read it again." };
if (!el?.isConnected || !spot(el)) return { error: `There is no ${ref} on this page now. Read it again.` };
const host = own.host(el);
if (own.secret(host) && what === "type") return { error: "This is a password or a code. Agents never fill one in: ask the user to." };
if (!was.by.isConnected || !within(el, was.by) || facts(was) !== was.facts) return { error: `The page has changed around ${ref} since you read it, so it may be for something else now. Read the page again, or ask the user to click it if that always changes, as a clock does. What stands there now follows.`, page: hide(one(`${kind(el)} ${named(el)}, ${talk(was.by)}`, 400)) };
let still = el;
while (still && !still.inert) still = up(still);
if (still || el.matches(":disabled")) return { error: `${ref} is disabled.` };
if (input(el) && el.type === "file") return { error: "Only the user can choose a file. Ask the user to click it." };
// The last thing before anything happens. The host answers while this waits, so nothing comes in between, and the page hears nothing of it.
const ended = { error: "It ended before anything was done." };
const begin = () => {
  const said = prompt(may);
  if (said === null) ended.error = "Nothing was done: the server of this page forbids it dialogs (a CSP sandbox without allow-modals), and without one an agent can't act here safely. It can only read. Ask the user to do it.";
  return said === "yes";
};

if (what === "click") {
  const top = spot(el);
  if (!begin()) return ended;
  top.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = top.getClientRects()[0], x = r.x + r.width / 2, y = r.y + r.height / 2, root = top.getRootNode() === document ? doc : top.getRootNode();
  const above = () => { const is = root.elementFromPoint(x, y); return is && !has(top, is) && !has(is, top) ? is : null; };
  let cover = above();
  if (!cover) {
    // A sheet that lets clicks through hides what is under it all the same.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("* { pointer-events: auto !important }");
    root.adoptedStyleSheets.push(sheet);
    try { cover = above(); } finally { root.adoptedStyleSheets.splice(root.adoptedStyleSheets.indexOf(sheet), 1); }
    const filled = (p) => { const s = getComputedStyle(p), [, , , a = 1] = s.backgroundColor.match(/[\d.]+/g) ?? [0, 0, 0, 0]; return a * s.opacity > 0.8 || /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(p.tagName); };
    let p = cover;
    while (p && !has(p, top) && !filled(p)) p = up(p);
    if (!p || has(p, top)) cover = null;
  }
  if (cover) return { error: `Something lies over ${ref}, so the user could not click it either.`, page: hide(one(label(cover) || cover.tagName, 80)) };
  let light = 1;
  for (let p = top; p; p = up(p)) light *= getComputedStyle(p).opacity;
  if (light < 0.1 && !field(el)) return { error: `${ref} is on the page but cannot be seen, so the user could not click it either.` };
  const note = noting(el.type === "radio" ? own.fields().filter((at) => at.type === "radio" && at.name === el.name && at.form === el.form) : [el]);
  const how = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y };
  if (!begin()) return ended;
  // A tick that is set by click() counts as an event of the person elsewhere.
  own.agentActs = true;
  try {
    for (const [name, Kind] of [["pointerdown", PointerEvent], ["mousedown", MouseEvent], ["pointerup", PointerEvent], ["mouseup", MouseEvent]]) el.dispatchEvent(new Kind(name, how));
    // As with a mouse in Safari, a button does not get the focus: the person's next Enter would press it again.
    if (field(el) && !["checkbox", "radio"].includes(el.type)) el.focus({ preventScroll: true });
    if (el.click) el.click(); else el.dispatchEvent(new MouseEvent("click", how));
  } finally { own.agentActs = false; }
  note();
  if (own.choice(el)) own.wrote(el);
  setTimeout(note, 50); // a page may draw it a moment later
  return {};
}

if (what === "type") {
  if (el.readOnly) return { error: `${ref} can only be read.` };
  const send = (...names) => { for (const name of names) el.dispatchEvent(name === "input" ? new InputEvent(name, { bubbles: true, composed: true, inputType: "insertText", data: text }) : new Event(name, { bubbles: true, composed: true })); };
  const note = noting([host]), called = `${kind(host)} ${named(host)}`;
  /** The field once the page has had its say: it may put things in order a moment later, as spaces in a phone number, and one that draws the field anew has another element for it then. */
  const settled = async () => {
    await new Promise((r) => setTimeout(r, 50));
    note();
    const to = host.isConnected ? host : own.fields().find((at) => called === `${kind(at)} ${named(at)}`) ?? host;
    own.wrote(to);
    return to;
  };
  if (el instanceof HTMLSelectElement) {
    // The text is what the user sees. A value may be the text of another option.
    const wish = one(text, 1e6), free = [...el.options].filter((o) => !own.is(o, ":disabled")), its = (say) => free.filter((o) => one(say(o), 1e6) === wish), texts = its((o) => o.text), found = texts.length ? texts : its((o) => o.value);
    if (found.length > 1) return { error: `${ref} has ${found.length} options like that, so it is not clear which one is meant. Ask the user to choose.` };
    if (!found.length) return { error: `${ref} has no such option, or it can't be chosen now. What can be chosen follows.`, page: free.slice(0, 30).map((o) => one(o.text, 60)).join("\n") };
    if (!begin()) return ended;
    const wanted = one(found[0].text, 200);
    el.selectedIndex = found[0].index;
    send("input", "change");
    const to = await settled(), is = one(own.text(to), 200);
    return is === wanted ? { chose: is } : { error: `${ref} did not take the choice. What is chosen now follows.`, page: is };
  }
  if (!el.isContentEditable && !input(el) && !(el instanceof HTMLTextAreaElement) || ["checkbox", "radio", "button", "submit", "reset", "image"].includes(el.type)) return { error: `${ref} takes no text. Click it.` };
  if (!begin()) return ended;
  own.agentActs = true;
  try {
    if (el.isContentEditable) {
      el.focus({ preventScroll: true });
      getSelection().selectAllChildren(el);
      // A page can send the cursor on as it comes.
      let to = doc.activeElement;
      while (to?.shadowRoot?.activeElement) to = to.shadowRoot.activeElement;
      if (!to?.isContentEditable || !(has(to, el) || has(el, to))) return { error: `The page moved the cursor away from ${ref}, so nothing was typed.` };
      doc.execCommand(text ? "insertText" : "delete", false, text);
    } else {
      // The field itself takes it, wherever the cursor is.
      const whole = input(el) ? text.replace(/\s*\n\s*/g, " ") : text;
      const before = el.value;
      el.value = el.maxLength >= 0 ? whole.slice(0, el.maxLength) : whole;
      if (whole && !el.value) { el.value = before; return { error: `${ref} takes no such text, so it was left as it is. A day is written 2027-01-31, a time 09:30.` }; }
      send("input", "change");
    }
  } finally { own.agentActs = false; }
  const to = await settled(), is = one(el === host ? own.text(to) : inner(el), 1e6), bare = (s) => own.bare(s).toLowerCase();
  const picks = host.getAttribute("role") === "combobox" || /^(list|both)$/.test(host.getAttribute("aria-autocomplete") ?? "");
  if (is === one(text, 1e6)) return { picks };
  // Marks in between are the page's own way, but not in an amount: -5 is not 5, nor 12.50 the same as 1250.
  const amount = (s) => { const [, mark, cents] = /([.,])(\d{1,2})\D*$/.exec(s) ?? []; return [/^\D*[-−]\D*\d/.test(s), mark && s.split(mark).length === 2 ? cents : ""].join(); };
  const same = bare(is) === bare(text) && (/\p{L}/u.test(text) || amount(is) === amount(text));
  return is && same ? { picks, became: is.slice(0, 200) } : { error: `${ref} did not take the text as it is. What it holds now follows.`, page: own.held(to) ? "" : one(is, 200) };
}
return { error: "Unknown command." };
"""#

// MARK: - Entry Point

let args = CommandLine.arguments
guard args.count >= 3 else {
  fputs("Usage: herdr-webview <stateFile> <dataRoot>\n", stderr)
  exit(2)
}
let stateFileArg = args[1]
let dataRootArg = args[2]
terminatePreviousDaemon(stateFile: stateFileArg)

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let daemon = WebViewDaemon(stateFile: stateFileArg, dataRoot: dataRootArg)
app.delegate = daemon
app.run()
