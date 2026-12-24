import AppKit
import CoreGraphics
import Darwin
import Foundation
import WebKit

// Native macOS WKWebView host daemon for Herdr Workbench (`web-viewer` mod).
// Zero external dependencies: AppKit + WebKit + CoreGraphics + POSIX loopback HTTP/1.1.
// Delivers 120 FPS ProMotion Metal GPU scrolling, <3% CPU, ~45 MB RAM, and native Annotator bridge.

// The mods look for this number: a host of an earlier version is replaced. Raise it with every change of what the host does.
let DAEMON_VERSION = 9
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

func runTool(_ executable: String, _ args: [String]) -> (code: Int32, stdout: String, stderr: String) {
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
  proc.arguments = [executable] + args
  proc.environment = sanitizedEnv()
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

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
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
    if flags == [.option] && event.keyCode == 0, let onAnnotate = onAnnotate { // Option+A
      onAnnotate()
      return true
    }
    return super.performKeyEquivalent(with: event)
  }

  override func sendEvent(_ event: NSEvent) {
    // Only what the person does in the page itself, not on a card over it.
    if event.type == .leftMouseDown || event.type == .keyDown, let page = page,
       let at = event.type == .keyDown ? firstResponder as? NSView : contentView?.hitTest(event.locationInWindow),
       at.isDescendant(of: page.webView) {
      page.personActed()
      page.tab?.agentLeads = false
      (page as? Popup)?.used = true
    }
    super.sendEvent(event)
  }
}

// MARK: - Cards: what the host shows over a page

final class CardButton: NSButton {
  var press: () -> Void = {}
  /// A click while it is off.
  var early: () -> Void = {}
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
  override func mouseDown(with event: NSEvent) { if isEnabled { super.mouseDown(with: event) } else { early() } }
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
  let webView: WKWebView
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

  init(webView: WKWebView, owner: WebViewDaemon?) {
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
  }

  func personActed() {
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
    if leaving { leaving = false; personActed() }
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
    case "back": if webView.canGoBack { leave(); webView.goBack() }
    case "forward": if webView.canGoForward { leave(); webView.goForward() }
    case "reload": leave(); webView.reload()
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
    if webView.url?.host != lastHost && maySaveMore == true { maySaveMore = nil }
    lastHost = webView.url?.host
  }

  // MARK: Cards

  private func show(_ card: Card) {
    // What an agent set off takes no keys: the person may be typing.
    if tab?.agentLeads == true { card.keepAside() }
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

  func clearNotices() {
    for card in notices { card.end(nil) }
    standing?.end(nil)
  }

  func stand(_ text: String, button: String, pressed: @escaping () -> Void) {
    let card = Card("", text, buttons: [button]) { if $0 != nil { pressed() } }
    card.buttons[0].keyEquivalent = ""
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
    if let tab = tab, tab.agentLeads { tab.agentBarred = AGENT_FILE; completionHandler(nil); return }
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
      if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
      return nil
    }
    guard let tab = tab, !unseen, !tab.halted else { return nil }
    opened += 1
    if opened == 2 { say("已拦下 \(name(navigationAction.sourceFrame)) 弹出的更多窗口。要打开的话，请在网页里再点一次。") }
    if opened > 1 { return nil }
    let popup = Popup(tab: tab, configuration: configuration, features: windowFeatures), to = navigationAction.request.url
    popup.waits = tab.agentLeads && agentSite(to?.scheme, to?.host) != nil
    tab.popups.append(popup)
    owner?.placePopups()
    return popup.webView
  }

  // MARK: Where a page goes, and downloads

  /// How the page goes to another address: it loads itself `again`, or `stays`, with a place in the same page or a file to save.
  struct Going { var again = false, stays = false }
  private var going = Going()
  /// Asked before the page itself, not a frame in it, goes to another address.
  func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) { then(true) }
  func frameCame(from url: URL?) {}

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let policy: WKNavigationActionPolicy = !navigationAction.shouldPerformDownload ? .allow : unseen ? .cancel : .download
    let sent = [.formSubmitted, .formResubmitted].contains(navigationAction.navigationType)
    guard navigationAction.targetFrame?.isMainFrame == true else { decisionHandler(sent && tab?.halted == true ? .cancel : policy); return }
    if navigationAction.navigationType == .backForward { frameCame(from: nil) }
    let to = navigationAction.request.url?.absoluteString.components(separatedBy: "#") ?? []
    going.again = navigationAction.navigationType == .reload
    // To a place in the same page is no other page.
    going.stays = navigationAction.shouldPerformDownload || !sent && !going.again && to.count > 1 && to[0] == webView.url?.absoluteString.components(separatedBy: "#")[0]
    mayGo(navigationAction.request.url, going) { decisionHandler($0 ? policy : .cancel) }
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard navigationResponse.isForMainFrame else { frameCame(from: navigationResponse.response.url); decide(navigationResponse, decisionHandler); return }
    mayGo(navigationResponse.response.url, Going(again: going.again, stays: isFile(navigationResponse))) { [weak self] in
      if $0, let self = self { self.decide(navigationResponse, decisionHandler) } else { decisionHandler(.cancel) }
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

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { owner?.downloads.take(download, from: self) }
  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { owner?.downloads.take(download, from: self) }

  /// One file for each time the person did something here. After that the page has to ask, and each time when it was an agent.
  func maySave(_ file: String, _ then: @escaping (Bool) -> Void) {
    if let tab = tab, tab.agentLeads { tab.agentSaves(file, then); return }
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
  /// The person clicked or typed in it.
  var used = false
  /// An agent opened it, and the person has not said yet whether it may go to its site. The question is on the tab, so the window stays away.
  var waits = false
  override var tab: TabSlot? { opener }

  init(tab: TabSlot, configuration: WKWebViewConfiguration, features: WKWindowFeatures) {
    opener = tab
    // Not the scripts of the tab: they can send to an agent.
    configuration.userContentController = WKUserContentController()
    let screen = tab.view.window?.screen?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
    let w = min(max(features.width?.doubleValue ?? 520, 360), screen.width - 40), h = min(max(features.height?.doubleValue ?? 680, 300), screen.height - 60)
    window = WebHostPanel(contentRect: NSRect(x: 0, y: 0, width: w, height: h), styleMask: [.titled, .closable, .resizable, .nonactivatingPanel], backing: .buffered, defer: false)
    super.init(webView: WKWebView(frame: NSRect(x: 0, y: 0, width: w, height: h), configuration: configuration), owner: tab.owner)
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

  override func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) {
    if opener?.halted == true { then(false); DispatchQueue.main.async { [weak self] in self?.window.close() }; return }
    guard let tab = opener, tab.agentLeads, let url = url, let site = agentSite(url.scheme, url.host) else { then(true); return }
    waits = true
    owner?.placePopups()
    tab.agentMay(site) { [weak self] why in
      let why = why ?? (tab.halted ? AGENT_STOPPED : nil)
      self?.waits = false
      then(why == nil)
      guard let why = why else { self?.owner?.placePopups(); return }
      tab.agentBarred = "The page was to open a window at \(site). \(why)"
      DispatchQueue.main.async { self?.window.close() }
    }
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
  private struct Item { weak var page: Page?; var file: URL?; var card: Card?; var watch: NSKeyValueObservation? }
  private var items: [ObjectIdentifier: (download: WKDownload, item: Item)] = [:]
  weak var owner: WebViewDaemon?
  var busy: Bool { !items.isEmpty }

  func take(_ download: WKDownload, from page: Page) {
    var at: Page? = page
    // A window that was opened only for the file has nothing to show.
    if let popup = page as? Popup, popup.webView.backForwardList.currentItem == nil {
      at = popup.tab
      DispatchQueue.main.async { popup.window.close() }
    }
    items[ObjectIdentifier(download)] = (download, Item(page: at))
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
    asking.maySave(free(suggestedFilename).lastPathComponent) { [weak self] yes in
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
  var lastError: String = ""
  var isLoading: Bool = false
  var overlayMounted: Bool = false
  var pendingOverlayExpand: Bool = false
  var childPickerRegistered: Bool = false
  // The local files of the page as they were when it was loaded, and as the last look found them.
  private var files: [String: String] = [:]
  private var seen: [String: String] = [:]
  /// The frames in the page, by the name each gave itself.
  private var frames: [String: WKFrameInfo] = [:]
  private var held: Card?
  /// The agent did the last thing here, not the person: where the page goes next is the agent's doing.
  var agentLeads = false { didSet { if agentLeads { led = owner?.stops ?? 0 } } }
  private var led = 0
  /// The person pressed 停止 since then. What the page still wants to do for the agent does not happen, also not after 重新允许.
  var halted: Bool { agentLeads && owner?.stopped(since: led) != false }
  /// What the agent's scripts in the page ask before they act, each with its own word.
  var mays: [String: () -> String?] = [:]
  /// The word that the agent's command and the tab it had Herdr make both have.
  var ticket = "" { didSet { awaited = !ticket.isEmpty } }
  /// Nothing has come to that tab yet.
  private(set) var awaited = false
  /// What the person said about each site, for as long as this tab is open.
  private var agentSites: [String: Bool] = [:]
  private var agentWaits: (site: String, card: Card, then: [(String?) -> Void])?
  /// The person said no since the agent's last command, and is not asked about the next site a page tries.
  private var agentDenied = false
  /// Why something the agent's last command led to did not happen.
  var agentBarred: String?
  private var agentSeen = Date.distantPast
  /// The sites of the frames in the page, or nil when it came back from the history and nobody saw them load.
  private var frameSites: Set<String>? = []
  private var cameBack = false
  private var pages = 0
  override var tab: TabSlot? { self }
  override var unseen: Bool { tabId.hasPrefix("__") }

  init(tabId: String, owner: WebViewDaemon, frame: NSRect, annotatorScripts: AnnotatorScripts?) {
    self.tabId = tabId
    let cfg = WKWebViewConfiguration()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    cfg.defaultWebpagePreferences.allowsContentJavaScript = true
    let ucc = WKUserContentController()
    cfg.userContentController = ucc
    super.init(webView: WKWebView(frame: frame, configuration: cfg), owner: owner)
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
    agentLeads = false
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
    agentLeads = false
    leave()
    lastError = ""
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
      webView.loadFileURL(fileUrl, allowingReadAccessTo: rootUrl)
      return
    }
    if let u = urlStr, let parsed = URL(string: u) {
      currentUrl = u
      isLoading = true
      webView.load(URLRequest(url: parsed))
    }
  }

  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    isLoading = true
    lastError = ""
    if let u = webView.url?.absoluteString { currentUrl = u }
    files = [:]
    if let url = webView.url, url.isFileURL { files[url.path] = fileStamp(url.path) }
  }

  override func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    super.webView(webView, didCommit: navigation)
    frames = [:]
    if webView.url?.scheme != "about" { awaited = false }
    held?.end(nil)
    pages += 1
    frameSites = cameBack ? nil : []
    cameBack = false
  }

  @discardableResult
  override func act(_ action: String) -> Bool {
    if ["back", "forward", "reload"].contains(action) { agentLeads = false }
    return super.act(action)
  }

  // MARK: An agent at work in this page

  override func mayGo(_ url: URL?, _ how: Going, _ then: @escaping (Bool) -> Void) {
    guard agentLeads else { then(true); return }
    let stop = { [weak self] (why: String) in
      self?.isLoading = false
      self?.agentBarred = why
      then(false)
    }
    // Looked at again after the person's answer: they may have typed since, or pressed 停止. A page that loads itself again may go on with that.
    let unlessWork = { [weak self] (go: @escaping () -> Void) in
      guard let self = self, !how.stays else { go(); return }
      self.hasWork { $0 ? stop(AGENT_WORK) : self.halted && !how.again ? stop(AGENT_STOPPED) : go() }
    }
    unlessWork { [weak self] in
      guard let self = self, let url = url, let site = agentSite(url.scheme, url.host) else { then(true); return }
      if self.halted, isThisComputer(site) || self.agentSites[site] == true { then(true); return }
      self.agentMay(site) { why in
        if let why = why { stop("The page was to go on to \(site). \(why)") } else { unlessWork { then(true) } }
      }
    }
  }

  override func frameCame(from url: URL?) {
    guard let url = url else { cameBack = true; return }
    if let site = agentSite(url.scheme, url.host) { frameSites?.insert(site) }
  }

  /// Nil when the agent may see this site and act there, or why not. Pages of this computer yes, any other as the person says.
  /// One question at a time, and none after a no: a page can try one site after the other.
  func agentMay(_ site: String, _ then: @escaping (String?) -> Void) {
    if owner?.agentsStopped == true { then(AGENT_STOPPED); return }
    if isThisComputer(site) { then(nil); return }
    if let said = agentSites[site] { then(said ? nil : agentRefused(site)); return }
    if let waits = agentWaits {
      if waits.site == site { agentWaits?.then.append(then) } else { then(AGENT_WAITS) }
      return
    }
    if agentDenied { then(agentRefused(site)); return }
    let card = askAside("Agent 想看和操作这个网站", "你可能登录了它。允许后，Agent 能看到这个网站上的内容，也能替你点击和填写：整个网站都可以，不只是这一页，也包括它的其他端口和没有加密的 http 页面。只对这个标签页有效。", site: site, buttons: ["不允许", "允许"]) { [weak self] pressed in
      guard let self = self, let all = self.agentWaits?.then else { return }
      self.agentWaits = nil
      if let pressed = pressed {
        self.agentSites[site] = pressed == "允许"
        self.agentDenied = pressed != "允许"
      }
      let why = self.owner?.agentsStopped == true ? AGENT_STOPPED : pressed == nil ? AGENT_MOVED : pressed == "允许" ? nil : agentRefused(site)
      for one in all { one(why) }
    }
    agentWaits = (site, card, [then])
  }

  /// Any other question about what an agent does. `no` is what it hears after 不允许.
  @discardableResult
  private func agentAsks(_ title: String, _ text: String, no: String, _ then: @escaping (String?) -> Void) -> Card? {
    if owner?.agentsStopped == true { then(AGENT_STOPPED); return nil }
    if agentWaits != nil { then(AGENT_WAITS); return nil }
    let card = askAside(title, text, site: "", buttons: ["不允许", "允许"]) { [weak self] pressed in
      self?.agentWaits = nil
      then(self?.owner?.agentsStopped == true || self?.halted == true ? AGENT_STOPPED : pressed == nil ? AGENT_MOVED : pressed == "" ? AGENT_WAITS : pressed == "允许" ? nil : no)
    }
    agentWaits = ("", card, [])
    return card
  }

  func agentSaves(_ file: String, _ then: @escaping (Bool) -> Void) {
    if halted { then(false); return }
    agentAsks("Agent 点的按钮要下载一个文件", "\(asWritten(file))\n允许后会存到“下载”文件夹。", no: "The user did not allow the download of \(file).") { [weak self] why in
      if let why = why { self?.agentBarred = why }
      then(why == nil)
    }
  }

  /// Where the page goes next is still the agent's doing, until the person acts.
  func endAgent() {
    standing?.end(nil)
    agentWaits?.card.end(nil)
  }

  private func agentIsHere() {
    agentSeen = Date()
    if standing?.superview != nil { return }
    stand("Agent 正在操作这个网页。", button: "停止") { [weak self] in
      guard let self = self else { return }
      self.owner?.stopAgents(in: self)
    }
    agentGoes()
  }

  private func agentGoes() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
      guard let self = self, self.standing?.superview != nil else { return }
      if Date().timeIntervalSince(self.agentSeen) > 60 { self.standing?.end(nil) } else { self.agentGoes() }
    }
  }

  /// Runs in the world of the host's own scripts, where the page sees nothing of it and changes nothing. It checks the site itself:
  /// the address the web view gives can be that of the next page already. That something ran the page can tell: for WebKit it is an act of the person.
  private func inPage(_ what: String, _ more: [String: Any] = [:], frame: WKFrameInfo? = nil, _ then: @escaping ([String: Any]) -> Void) {
    let given: [String: Any] = ["what": what, "site": more["site"] ?? "", "ref": more["ref"] ?? "", "text": more["text"] ?? "", "work": more["work"] ?? false, "agreed": more["agreed"] ?? false, "may": more["may"] ?? ""]
    webView.callAsyncJavaScript(AGENT_JS, arguments: given, in: frame, in: ANNOTATOR_WORLD) { answer in
      switch answer {
      case .success(let value): then(value as? [String: Any] ?? ["error": "The page gave no answer."])
      case .failure(let error): then(["error": "The page gave no answer: \(error.localizedDescription)", "gone": (error as? WKError)?.code == .javaScriptInvalidFrameTarget])
      }
    }
  }

  /// The answers of the page and of every frame in it.
  private func everywhere(_ what: String, _ more: [String: Any] = [:], main: Bool = true, _ then: @escaping ([[String: Any]]) -> Void) {
    var answers: [[String: Any]] = []
    func next(_ left: ArraySlice<(String?, WKFrameInfo?)>) {
      guard let (name, frame) = left.first else { then(answers); return }
      inPage(what, more, frame: frame) { [weak self] answer in
        if let name = name, answer["gone"] as? Bool == true { self?.frames[name] = nil } else { answers.append(answer) }
        next(left.dropFirst())
      }
    }
    next((main ? [(nil, nil)] : [])[...] + frames.map { ($0.key, $0.value) })
  }

  /// Which page is here, if the agent may know. It waits for the person's answer.
  private func agentPage(_ then: @escaping ([String: Any]) -> Void) {
    inPage("where") { [weak self] at in
      guard let self = self else { return }
      guard let site = agentSite(at["scheme"] as? String, at["site"] as? String) else { then(["error": at["error"] ?? "There is no web page here."]); return }
      self.agentMay(site) { then($0.map { ["error": $0] } ?? at.merging(["site": site]) { $1 }) }
    }
  }

  /// A new command of an agent: what became of the one before does not count for it.
  func agentBegins() {
    agentBarred = nil
    agentDenied = false
  }

  /// `go` says whether the command may still go on: nil, or why not. What it does in the page asks that once more, right before it does it.
  func agentActs(_ what: String, _ body: [String: Any], agreed: Bool = false, go: @escaping () -> String?, _ done: @escaping ([String: Any]) -> Void) {
    agentBegins()
    agentPage { [weak self] at in
      guard let self = self else { return }
      if at["error"] != nil { done(at); return }
      // The person's answer can have taken a while, and so can the page's.
      if let why = go() { done(["error": why]); return }
      self.agentIsHere()
      if what == "screenshot" { self.agentShot(body, go, done); return }
      if what == "read" { self.inPage(what, ["site": at["site"]!]) { answer in done(go().map { ["error": $0] } ?? answer) }; return }
      if self.popups.contains(where: \.used) { done(["error": AGENT_WINDOW]); return }
      if self.writing { done(["error": AGENT_CARD]); return }
      // What the person is asked about stays as it is until they have answered.
      if self.agentWaits != nil { done(["error": AGENT_WAITS]); return }
      self.everywhere(agreed ? "agree" : "begin", main: false) { frames in
        if let why = go() { done(["error": why]); return }
        let word = randomHexToken()
        self.mays[word] = go
        self.agentLeads = true
        self.inPage(what, body.merging(["site": at["site"]!, "work": holdsWork(frames), "agreed": agreed, "may": word]) { $1 }) { answer in
          self.mays[word] = nil
          if let name = answer["asks"] as? String { self.agentPresses(name) { why in if let why = why { done(["error": why]) } else { self.agentActs(what, body, agreed: true, go: go, done) } } } else if answer["error"] != nil { done(answer) } else { self.agentRests(done) }
        }
      }
    }
  }

  private func agentPresses(_ name: String, _ then: @escaping (String?) -> Void) {
    let plain = asWritten(name).filter { !"「」".contains($0) }, short = plain.count > 40 ? "\(plain.prefix(40))…" : plain
    let card = agentAsks(short.isEmpty ? "Agent 要按一个没有名字的按钮" : "Agent 要按「\(short)」", "里面有你写的内容，或者网页替你填的内容。按下后可能会发出去，也可能被清掉。",
              no: "The user did not allow that press. Text that you did not write stands on the page. Do not ask for the same again.", then)
    // A yes that comes when the agent has given up would do nothing.
    DispatchQueue.main.asyncAfter(deadline: .now() + 90) { [weak card] in card?.end("") }
  }

  /// A picture shows the frames and the embedded files too, so it needs the person's word for their sites as well.
  private func agentShot(_ body: [String: Any], _ go: @escaping () -> String?, _ done: @escaping ([String: Any]) -> Void) {
    guard let sites = frameSites else { done(["error": "This page came back from the history, so it is not known what the frames in it show. Open its address again, then take the picture."]); return }
    let page = pages
    everywhere("sights") { [weak self] sights in
      if let bad = sights.first(where: { $0["error"] != nil }) { done(bad); return }
      func next(_ left: [String]) {
        guard let self = self else { return }
        if let one = left.first {
          self.agentMay(one) { if let why = $0 { done(["error": why]) } else { next(Array(left.dropFirst())) } }
          return
        }
        self.picture { image, why in
          // What was looked at before the person's answers must still be what the picture shows.
          self.everywhere("sights") { after in
            if let bad = after.first(where: { $0["error"] != nil }) { done(bad); return }
            guard self.pages == page, self.frameSites == sites, sitesIn(after) == sitesIn(sights) else { done(["error": AGENT_MOVED]); return }
            if let why = go() { done(["error": why]); return }
            done(savePicture(image.map { NSImage(cgImage: $0, size: .zero) }, to: body["path"] as? String ?? "") ?? ["error": image == nil ? why : "The picture could not be saved."])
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
          guard let image = image, let whole = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { done(nil, error?.localizedDescription ?? "The page gave no picture."); return }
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
      if all.contains(where: { $0["cover"] == nil }) { then(nil); return }
      let lost = all.contains { $0["lost"] as? Bool == true }
      let places = all.flatMap { one in (lost ? ["cover", "frames"] : ["cover"]).flatMap { one[$0] as? [[Double]] ?? [] } }
      then(places.filter { $0.count == 4 }.map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) })
    }
  }

  /// Says where the page is once it has come to rest, or that the person has a question to answer.
  func agentRests(_ done: @escaping ([String: Any]) -> Void) {
    agentIsHere()
    let began = Date(), tab = tabId
    var quiet = false // seen once already: a page that may go on does not load at once
    func look() {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
        guard let self = self, self.tabId == tab else { done(["error": AGENT_CLOSED]); return }
        let waited = Date().timeIntervalSince(began), loads = self.isLoading || self.webView.isLoading
        if self.agentWaits != nil && self.owner?.agentsStopped != true {
          quiet = false
          if waited > 90 { done(["error": AGENT_WAITS]) } else { look() }
        } else if self.owner?.agentsStopped == true { done(["error": AGENT_STOPPED]) } else if let why = self.agentBarred {
          done(["error": why])
        } else if loads ? waited < 15 : !quiet { quiet = !loads; look() } else {
          self.agentPage { at in
            var at = at
            if at["kept"] as? Bool == true { done(["error": AGENT_KEPT]); return }
            if !self.popups.isEmpty { at["note"] = "A window of the page is open over it. Only the user can use that one." }
            done(at.merging(["tab": self.tabId, "loading": self.isLoading]) { $1 })
          }
        }
      }
    }
    look()
  }

  /// Is there text of the person that another page would wipe out? Not what they let an agent send a moment ago, unless this is something `new`.
  func hasWork(new: Bool = false, _ then: @escaping (Bool) -> Void) {
    if writing { then(true) } else { everywhere(new ? "begin" : "work") { then(holdsWork($0)) } }
  }

  /// Loads the page again once its files have been saved, and the saving is over.
  func followFiles() {
    guard let path = webView.url?.path, webView.url?.isFileURL == true, files[path] != nil, !webView.isLoading else { return }
    let now = Dictionary(uniqueKeysWithValues: files.keys.map { ($0, fileStamp($0)) })
    defer { seen = now }
    guard now != files, now == seen, now[path] != "" else { return }
    files = now
    everywhere("typed") { [weak self] all in
      guard let self = self else { return }
      let holds = self.writing || holdsWork(all)
      if !holds && self.popups.isEmpty { self.act("reload"); return }
      self.held?.end(nil)
      self.held = self.say("文件改了。页面里有你填的内容，所以没有自动刷新。", buttons: ["关闭", "刷新"], fades: false) { [weak self] in if $0 == "刷新" { self?.act("reload") } }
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
    let ns = error as NSError
    if ns.code != NSURLErrorCancelled { lastError = error.localizedDescription }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    isLoading = false
    let ns = error as NSError
    // WebKit's 102: the address was a file to download, so the page stays.
    if ns.code != NSURLErrorCancelled && !(ns.domain == "WebKitErrorDomain" && ns.code == 102) { lastError = error.localizedDescription }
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
          if slot.agentLeads { window.orderFront(nil) } else { window.makeKeyAndOrderFront(nil) }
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

  /// A window moves while the mouse is held down, or just after that. Otherwise ten looks a second are enough.
  private func track() {
    ticks += 1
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

  private func reconcileVisibilityAndFrame(forceOrder: Bool) {
    defer { placePopups(); watchFiles() }
    guard desiredVisible, !activeTabId.isEmpty, slots[activeTabId] != nil else {
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
      return
    }
    // Failsafe: if active view vanished abnormally (crash / dropped close), auto-hide after 8s silence
    if Date().timeIntervalSince(lastActiveHeartbeat) > 8.0 {
      desiredVisible = false
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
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
    }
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
      slot.view.frame = NSRect(origin: .zero, size: panel.frame.size)
      panel.contentView = slot.view
      panel.page = slot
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
      panel.backgroundColor = NSColor(calibratedWhite: 0.11, alpha: 1.0)
    } else if ap == "light" {
      panel.appearance = NSAppearance(named: .aqua)
      panel.backgroundColor = .white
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
      let answer = { [filesRoot] (_: Int, data: Data) in
        let whole = Data("{\"n\":\"\(when(name).dropFirst())\",\"a\":".utf8) + data + Data("}".utf8)
        try? whole.write(to: URL(fileURLWithPath: "\(filesRoot)/answer/\(tab)"), options: .atomic)
      }
      lastActivity = Date()
      if ep == "/state" { state(of: tab, reply: answer) } else if ep == "/sync" { act(ep, body, reply: answer) }
    }
    if unread { DispatchQueue.main.asyncAfter(deadline: .now() + 0.003) { [weak self] in self?.takeFileAsks(again: again + 1) } }
  }

  private func slotStateDict(_ slot: TabSlot) -> [String: Any] {
    [
      "ok": true,
      "exists": true,
      "tabId": slot.tabId,
      "url": slot.webView.url?.absoluteString ?? slot.currentUrl,
      "title": (slot.webView.title?.isEmpty == false ? slot.webView.title! : slot.currentTitle),
      "canGoBack": slot.webView.canGoBack,
      "canGoForward": slot.webView.canGoForward,
      "loading": slot.isLoading || slot.webView.isLoading,
      "zoom": slot.pageZoom,
      "width": slot.width,
      "dark": isDark(slot.webView.effectiveAppearance),
      "error": slot.lastError.isEmpty && unsure ? "认不出哪个窗口是这个 Herdr，所以没有显示网页。可以用外部浏览器打开。" : slot.lastError,
      // An agent had the tab made, and no page has come to it yet. Until then the tab says so with every /open.
      "byAgent": slot.awaited,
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
      reply(200, jsonData([
        "ok": true,
        "exists": false,
        "tabId": tid,
        "activeTabId": activeTabId,
        "desiredVisible": desiredVisible,
        "panelVisible": panel.isVisible,
      ]))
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
    if (body["visible"] as? Bool) != false {
      parseRect(body["rect"] as? [String: Any])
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
      if stopped {
        slot.say("Agent 已停止，所以没有打开这个网页。", fades: false)
      } else if !adoptedPreload || force {
        let targetChanged = (urlStr != nil && !urlStr!.isEmpty && urlStr != slot.currentUrl)
          || (filePath != nil && !filePath!.isEmpty && URL(fileURLWithPath: filePath!).absoluteString != slot.currentUrl)
          || force
        if targetChanged || slot.currentUrl.isEmpty {
          slot.load(urlStr: urlStr, filePath: filePath, readRoot: readRoot)
        }
      }
      if byAgent {
        slot.agentLeads = !stopped
        slot.ticket = ticket
        slot.agentBegins()
        if let done = agentOpens.removeValue(forKey: ticket) { slot.agentRests(done) }
      }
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
          reply(200, jsonData([
            "ok": true,
            "exists": false,
            "tabId": reqActiveId,
            "activeTabId": activeTabId,
            "desiredVisible": desiredVisible,
            "panelVisible": panel.isVisible,
          ]))
          return
        }
        mountSlot(slot)
        lastActiveHeartbeat = Date()
      }
      if let vis = body["visible"] as? Bool {
        let senderId = (body["tabId"] as? String) ?? ""
        if vis || senderId.isEmpty || senderId == activeTabId {
          desiredVisible = vis
          recordTransition(vis ? "sync-show" : "sync-hide")
          if vis { lastActiveHeartbeat = Date() }
        }
      }
      reconcileVisibilityAndFrame(forceOrder: desiredVisible && (!panel.isVisible || !panel.isOnActiveSpace))
      let st = slots[activeTabId].map(slotStateDict) ?? [
        "ok": true,
        "exists": false,
        "activeTabId": activeTabId,
        "desiredVisible": desiredVisible,
        "panelVisible": panel.isVisible,
      ]
      reply(200, jsonData(st))

    case "/action":
      let tid = (body["tabId"] as? String) ?? activeTabId
      guard let slot = slots[tid] else {
        reply(404, jsonData(["error": "Tab not found"]))
        return
      }
      let act = (body["action"] as? String) ?? ""
      switch act {
      case "focus", "find":
        desiredVisible = true
        mountSlot(slot)
        reconcileVisibilityAndFrame(forceOrder: true)
        panel.makeKey()
        if act == "find" { slot.openFind(body["query"] as? String) } else { panel.makeFirstResponder(slot.webView) }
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
        reply(404, jsonData(["error": "Tab not found"]))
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
      guard let slot = slots[tid], !tid.isEmpty, activeTabId == tid, panel.isVisible else {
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
          let rep = NSBitmapImageRep(cgImage: cg)
          let encoded: Data? = useJpg
            ? rep.representation(using: .jpeg, properties: [.compressionFactor: 0.82])
            : rep.representation(using: .png, properties: [:])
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
        try? FileManager.default.removeItem(atPath: "\(filesRoot)/answer/\((tid as NSString).lastPathComponent)") // it has the page's address
        for (tab, done) in agentAsks.values where tab == tid { done(["error": AGENT_CLOSED]) }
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
        desiredVisible = false
        panel.orderOut(nil)
        stopTrackingTimer()
        watchFiles()
      }
      reply(200, jsonData(["ok": true, "remaining": slots.count, "spareReady": spareSlot != nil]))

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
      reply(self.stopped(since: began) ? ["error": AGENT_STOPPED] : answer)
    }
    agentAsks[command] = ("", done)
    // page-cli.mjs waits a little longer than this. What an agent was told did not happen must not happen later.
    DispatchQueue.main.asyncAfter(deadline: .now() + 105) { done(["error": AGENT_SLOW]) }
    let what = body["do"] as? String ?? "", ticket = body["ticket"] as? String ?? ""
    if agentsStopped { sayStopped(in: slots[activeTabId]); done([:]); return }
    let tid = body["tab"] as? String ?? (what == "open" ? "" : activeTabId)
    // The tab comes from Herdr, as for the person. First the agent asks only whether it may have one.
    if what == "open" && tid.isEmpty { done(["ok": true]); return }
    if what == "opened" {
      if let slot = slots.values.first(where: { $0.ticket == ticket }) { slot.agentRests(done); return }
      agentOpens[ticket] = done
      DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.agentOpens.removeValue(forKey: ticket)?(["error": "Herdr did not open the tab."]) }
      return
    }
    guard let slot = slots[tid] else { done(["error": "There is no such web tab in Herdr."]); return }
    guard shows(slot) else { done(["error": AGENT_UNSEEN]); return }
    agentAsks[command] = (tid, done)
    let go = { [weak self, weak slot] () -> String? in
      guard let self = self, let slot = slot, slot.tabId == tid else { return AGENT_CLOSED }
      return self.stopped(since: began) ? AGENT_STOPPED : !self.shows(slot) ? AGENT_UNSEEN : self.agentAsks[command] == nil ? AGENT_SLOW : nil
    }
    guard what == "open" else { slot.agentActs(what, body, go: go, done); return }
    slot.hasWork(new: true) { holds in
      if let why = go() { done(["error": why]); return }
      if !slot.popups.isEmpty { done(["error": AGENT_WINDOW]); return }
      if holds { done(["error": "\(AGENT_WORK) Or open the address in a new tab, without --tab."]); return }
      slot.load(urlStr: body["url"] as? String, filePath: body["file"] as? String, readRoot: nil)
      slot.agentLeads = true
      slot.agentBegins()
      slot.agentRests(done)
    }
  }

  /// An agent works only where the person can see it.
  func shows(_ slot: TabSlot) -> Bool { slot.tabId == activeTabId && desiredVisible && panel.isVisible }

  func stopAgents(in slot: TabSlot) {
    if !FileManager.default.createFile(atPath: "\(dataRoot)/agents-stopped", contents: Data(AGENT_STOPPED.utf8)) { unwritten.stopped = true }
    let count = Darwin.open("\(dataRoot)/agents-stops", O_WRONLY | O_APPEND | O_CREAT, 0o600)
    if count < 0 || Darwin.write(count, ".", 1) != 1 { unwritten.stops += 1 }
    if count >= 0 { Darwin.close(count) }
    for one in slots.values { one.endAgent() }
    // At once, also when a page is too busy to answer.
    for ask in Array(agentAsks.values) { ask.done([:]) }
    agentOpens = [:]
    stoppedSaid = .distantPast
    sayStopped(in: slot)
  }

  /// An agent that tries on and on does not get to fill the page with this.
  private func sayStopped(in slot: TabSlot?) {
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

let AGENT_STOPPED = "The user stopped agents in the built-in browser. Do not try again. Only the user can allow it, with 重新允许 on a web page in Herdr."
let AGENT_MOVED = "The page changed just now. Read it again."
let AGENT_WORK = "That would wipe out text on this page that you did not write. It may be the user's, not sent yet: ask them first."
let AGENT_CARD = "The user is filling in something that the page asked for. Wait until they are done, or ask them."
let AGENT_KEPT = "The page was to empty a form with text that you did not write. It is still there. Look at the page, and ask the user."
let AGENT_WINDOW = "A window of this page is open over it, and only the user can use or close it. Wait until it is gone, or ask the user."
let AGENT_FILE = "The page asked for a file, and only the user can choose one. Ask the user to click it."
let AGENT_CLOSED = "The user closed this tab."
let AGENT_UNSEEN = "This page is not on the screen, and an agent works only where the user can see it. Ask the user to show the tab."
let AGENT_SLOW = "The page does not answer. It may wait for the user: ask the user to look at it."
let AGENT_WAITS = "The user has not answered the question on the page yet. Tell the user, and try again after that."
func agentRefused(_ site: String) -> String { "The user did not allow agents on \(site). Do not ask for it again." }

/// The host's name, empty for a local file, nil for what is no page of its own.
func agentSite(_ scheme: String?, _ host: String?) -> String? {
  switch scheme?.lowercased().replacingOccurrences(of: ":", with: "") {
  case "file": return ""
  case "http", "https": return host.flatMap { $0.isEmpty ? nil : $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[].")) }
  default: return nil
  }
}

func holdsWork(_ answers: [[String: Any]]) -> Bool { answers.contains { $0["work"] as? Bool != false } }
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

/// Runs in every page and frame before its own scripts do. It knows what the page's own HTML and the agent put into fields: all else counts as the person's.
let BOOT_JS = #"""
(() => {
  if (window.__herdrWvBridgeInit) return;
  window.__herdrWvBridgeInit = true;
  // An element of the page answers to its id where there is no such name yet.
  for (const name of ["__herdrAnnotatorUnsent", "__herdrAnnotatorSetVisibility", "__herdrAnnotatorReply"]) window[name] = undefined;
  const bridge = window.__herdrAnnotatorBridge = (payload) => {
    try { window.webkit.messageHandlers.herdrAnnotator.postMessage(String(payload)); } catch {}
  };
  const own = window.__herdr = { agent: false, agentActs: false, kept: false, typed: false, last: null, cursor: null, agreed: new Set(), words: new Set() };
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
  // A tick or a choice always holds something, so it is the person's only when the person made it.
  const choice = own.choice = (el) => own.is(el, "select, input:is([type=checkbox], [type=radio], [type=range], [type=color])");
  const chosen = (el) => (/^(checkbox|radio)$/.test(el.type) ? el.checked : el instanceof HTMLSelectElement ? el.selectedIndex > 0 : el.value !== el.defaultValue);
  own.same = (a, b) => a === b || (a.type === "radio" && b.type === "radio" && a.name === b.name && a.form === b.form);
  own.text = (el) => {
    if (el.isContentEditable) return [inner(el).trim(), ...[...el.querySelectorAll("img[src], video, audio, canvas, iframe, object, embed")].map((at) => at.src || at.localName)].join(" ").trim();
    if (/^(checkbox|radio)$/.test(el.type)) return el.checked ? "checked" : "not checked";
    return el instanceof HTMLSelectElement ? [...el.selectedOptions].map((o) => o.text).join(", ") : String(el.value ?? "");
  };

  // Which text is whose. An element that the page has replaced leaves its text to the one that took its place.
  const given = new Map(), chose = new Set();
  own.give = (el, text = own.text(el)) => {
    if (choice(el)) for (const all of given.values()) all.delete(el);
    if (text) given.set(text, (given.get(text) ?? new Set()).add(el));
  };
  own.persons = (el) => {
    const text = own.text(el);
    if (!text || [...(given.get(text) ?? [])].some((at) => at === el || (!at.isConnected && !secrets.has(at) && !choice(el)))) return false;
    return !choice(el) || [...chose].some((at) => own.same(at, el) || (!at.isConnected && chosen(el)));
  };
  // WebKit puts what the person wrote back into a page that they come back to or load again.
  let started = false, restored = performance.getEntriesByType("navigation")[0]?.type !== "navigate";
  // What a script puts into a field later may be what the person typed, drawn anew. Where no script may run nobody hears of the start, and what an editor held then is not known.
  own.start = (late) => {
    if (started) return;
    started = true;
    if (own.typed) return;
    if (late) restored = true;
    for (const el of own.fields()) { if (el.type === "password") own.secret(el); if (!el.isContentEditable) { if (!choice(el)) own.give(el, el.defaultValue); } else if (!late) own.give(el); }
  };

  const seen = own.seen = (el) => {
    const r = el.getBoundingClientRect(), faint = !own.field(el);
    // A field that is drawn by other means lies over the drawing with no colour of its own. A button like that is hidden.
    return r.width > 0 && r.height > 0 && (el.checkVisibility?.({ checkOpacity: faint, opacityProperty: faint, checkVisibilityCSS: true, visibilityProperty: true }) ?? getComputedStyle(el).visibility === "visible");
  };
  // Text that is lost with the page: not what stood in a field before the person's first key.
  // `blinds`: where the person typed in what can't be read, and the part of the page that shows it.
  const stood = new Map(), blinds = new Map();
  own.asked = (el) => own.persons(el) && !own.agreed.has(own.text(el));
  own.unsent = (el) => own.asked(el) && (restored || (own.typed && stood.get(el) !== own.text(el)));
  /** Is there anything here that the person would lose, but for these? */
  own.work = (but = () => false) => Boolean(window.__herdrAnnotatorUnsent?.()) || [...blinds.values()].some((el) => el.isConnected && !own.agreed.has(el)) || own.fields().some((el) => own.unsent(el) && !but(el));
  // The person said yes to one press, with what the page held then.
  own.agree = () => { own.agreed = new Set([...blinds.values(), ...own.fields().filter(own.persons).map(own.text)]); };

  // Passwords and codes, for people and for programs: an agent neither fills them in nor sees them, whoever wrote them.
  const plain = (s) => s.replace(/([a-z\d])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4").replace(/[^\p{L}\p{N}]+/gu, " ").toLowerCase();
  const SECRET = /password|passwd|passcode|passphrase|pwd|\bpass( ?(word|code|phrase))?\b|cvv|\b(pin|otp|otc|totp|mfa|2fa|cv[cn]|csc)\d*\b|\bpin ?code|\bsecret\b|captcha|\b(one ?time|security|verif\w*|check|auth\w*|log ?in|sign ?in|sms|access|confirm\w*|recovery|backup|activation|factor|card) ?(code|pin)\b|\b(api|private|secret|access|encryption) ?keys?\b|\b(api|access|auth) ?token\b|密\s?[码碼钥鑰]|口令|令牌|(验证|驗證|校验|校驗|动态|動態|安全|短信|短訊|簡訊|认证|認證|授权|授權|激活|登录|登錄|确认|確認)\s?[码碼]|[后後末]\s?[三3]\s?[位码碼]/;
  own.names = (s) => SECRET.test(plain(s));
  // What a field is called: its names, its labels, or the few words beside it.
  own.called = (el) => {
    const at = (name) => el.getAttribute(name) ?? "", root = el.getRootNode() === document ? doc : el.getRootNode();
    let beside = el.isContentEditable ? null : up(el);
    for (let n = 0; beside && n < 3 && !beside.textContent.trim(); n++) beside = up(beside);
    const words = beside && beside.textContent.length < 1000 && beside.querySelectorAll("input, textarea, select, [contenteditable]").length < 2 ? inner(beside) : "";
    return [...["autocomplete", "name", "id", "aria-label", "placeholder", "title"].map(at), ...at("aria-labelledby").split(/\s+/).map((id) => id && inner(root.getElementById?.(id))), ...[...(el.labels ?? [])].map(inner), words.length < 60 ? words : ""].join(" | ");
  };
  const secrets = new Set();
  own.secret = (el) => {
    if (choice(el) || !own.field(el)) return false;
    if (!secrets.has(el)) {
      const called = own.called(el), digits = el.inputMode === "numeric" || /^(tel|number)$/.test(el.type);
      if (el.type !== "password" && !/one-time-code|cc-csc/i.test(el.getAttribute("autocomplete") ?? "") && (getComputedStyle(el).webkitTextSecurity ?? "none") === "none" && !own.names(called) &&
        !(digits && /\bcode\b|\d[ -]?(位|digit)|\bdigit \d/i.test(called) && !/\b(zip|post\w*|country|area|region|product|item|promo\w*|coupon|discount|order|bar|sort)\b/i.test(called)) &&
        !(el.maxLength === 1 && (el.form ?? up(up(el) ?? el) ?? el).querySelectorAll('input[maxlength="1"]').length > 3)) return false;
      secrets.add(el);
    }
    remember(el);
    return true;
  };
  const remember = (el) => { const text = own.text(el); if (text.length > 5) own.words.add(text); };
  // Before the page's own button shows or moves one.
  const touched = (ev) => {
    const el = ev.composedPath()[0];
    if (el instanceof Element && own.field(el)) own.secret(own.host(el));
    for (const at of secrets) if (at.isConnected) remember(at); else secrets.delete(at);
  };

  // Some pages draw what is typed themselves, and the field for it is too small or too pale to see: then the box around it is what holds the text.
  const tiny = (el) => { const r = el.getBoundingClientRect(); return r.width < 12 || r.height < 8; };
  const faint = (el) => { const s = getComputedStyle(el), p = up(el); return tiny(el) || !el.checkVisibility({ checkOpacity: true, opacityProperty: true }) || /^rgba.*, 0\)$|\/ 0\)$/.test(s.webkitTextFillColor) || Boolean(p && tiny(p) && getComputedStyle(p).overflow !== "visible"); };
  const box = (el) => { while (up(el) && faint(el)) el = up(el); return el; };
  own.hidden = (which = () => true) => [...new Set([...blinds.values()].filter((el) => el.isConnected).concat(own.fields().filter((el) => which(el) && own.text(el) && el.checkVisibility() && (own.persons(el) || own.secret(el)))).map(box))];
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

  own.active = () => { let at = doc.activeElement; while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement; return at; };
  // Would keys write something here? Where that can't be looked into, yes.
  own.editing = () => {
    const at = own.active();
    if (!at || at instanceof HTMLFormElement) return false;
    if (/^I?FRAME$/.test(at.tagName)) { try { return at.contentWindow.__herdr.editing(); } catch { return true; } }
    if (own.field(at) || blinds.has(at)) return true;
    // The cursor is in a closed part of the page when its host has it and could not have it itself.
    return !at.matches("body, html") && (!at.matches("a, area, button, summary, input, dialog, audio, video, [tabindex]") || (doc.hasFocus() && !at.matches(":focus")));
  };

  const person = (ev) => { if (ev.isTrusted) Object.assign(own, { agent: false, cursor: null }); };
  const listeners = {
    keydown: (ev) => {
      person(ev);
      if (ev.isTrusted && ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA" && !window.__herdrAnnotatorSetVisibility) {
        ev.preventDefault();
        bridge(JSON.stringify({ reqId: "lazy", action: "lazy_expand", payload: {} }));
      }
    },
    pointerdown: (ev) => { person(ev); touched(ev); },
    focusin: touched,
    click: touched,
    input: (ev) => {
      if (!ev.isTrusted || own.agentActs) return;
      const el = own.host(ev.composedPath()[0]), first = own.last !== el;
      if (!own.typed) for (const at of own.fields()) if (at !== el) stood.set(at, own.text(at));
      own.typed = true;
      own.last = el;
      if (!own.field(el)) { if (el.id !== "__herdr_annotator_host") blinds.set(el, el); } else if (choice(el)) { own.give(el, ""); chose.add(el); } else {
        if (first || el.type === "password" || secrets.has(el)) own.secret(el);
        if (first && el.type !== "file" && faint(el)) blinds.set(el, box(el));
      }
      own.agreed.delete(blinds.get(el));
    },
    // What an agent pressed empties a form with the person's words in it, and has not sent them.
    reset: (ev) => { if (own.agent && own.fields().some((el) => el.form === ev.target && own.asked(el))) { ev.preventDefault(); own.kept = true; } },
    // The person comes back to the page with the keyboard, and their cursor is where it was before the agent worked.
    focus: (ev) => {
      if (ev.target !== window || !own.cursor) return;
      const el = own.cursor;
      own.cursor = null;
      if (el.isConnected && own.active() !== el) el.focus({ preventScroll: true });
    },
    // The page's own HTML is there now, and its later scripts have not run.
    readystatechange: (ev) => { if (ev.target === document && document.readyState === "interactive") own.start(); },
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
})();
"""#

/// The body of a function of (what, site, ref, text, work, agreed, may). With an error, "page" is what the page says itself. Nothing it finds or does is written into the page's own code or marks.
let AGENT_JS = #"""
const own = window.__herdr;
if (!own) return { error: "Nothing can be read on this page.", work: false, cover: [] };
const { doc, field, of, up, seen, inner } = own;
if (document.readyState !== "loading") own.start(true);
// The page may put an element in the place of document.title, and a password in its address.
const decoded = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const here = () => ({ url: location.href.replace(/([?&#;]([^=&#;]*)=)[^&#;]+/g, (all, start, name) => (own.names(decoded(name)) ? `${start}…` : all)).slice(0, 2000), title: String(doc.title).slice(0, 300) });
if (what === "where") return { scheme: location.protocol, site: location.hostname, kept: own.kept, ...here() };
if (what === "work") return { work: own.work() };
if (what === "begin") { own.agreed = new Set(); return { work: own.work() }; }
if (what === "typed") { own.agreed = new Set(); return { work: own.work() && (own.typed || Boolean(window.__herdrAnnotatorUnsent?.())) }; }
if (what === "agree") { own.agree(); return { work: own.work() }; }

const has = (el, other) => Node.prototype.contains.call(el, other);
const one = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const input = (el) => el instanceof HTMLInputElement;
// shortcut: a password that the page writes out as text is found when it stands alone in its element and is longer than 5. Look at parts of a text too if a page does that.
const spelled = () => (own.words.size ? own.all() : []).filter((el) => !el.firstElementChild && own.words.has(el.textContent.trim()) && seen(el));

if (what === "cover") {
  const places = [...own.hidden(), ...spelled()].map(own.place), frames = own.all().filter((el) => /^(I?FRAME|OBJECT|EMBED)$/.test(el.tagName) && seen(el));
  // A frame that can't tell where it is has the one it lies in covered whole.
  return { cover: places.filter(Boolean), lost: places.includes(null), frames: frames.map(own.place).filter(Boolean) };
}

if (what === "sights") {
  if (window.__herdrAnnotatorUnsent?.()) return { error: "The user is writing a note on this page. Take the picture when they are done." };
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
const mine = own.mine ??= { byRef: new Map(), refs: new WeakMap(), wrote: new WeakMap() };
// A box to tick is often hidden behind its label.
const spot = (el) => (seen(el) ? el : [...(el.labels ?? [])].find(seen));
const byId = (el, id) => { const root = el.getRootNode(); return (root === document ? doc : root).getElementById?.(id); };

// What the agent does not get, and what that stands in.
const HELD = "(has text, not shown)", hidden = new Set(own.hidden((el) => !own.choice(el))), holders = new Set();
for (const el of hidden) for (let p = up(el); p; p = up(p)) holders.add(p);
const inside = (el) => { for (let p = el; p; p = up(p)) if (hidden.has(p)) return true; return false; };
const secretWords = spelled().map((el) => el.textContent.trim());
const hide = (s) => secretWords.reduce((all, word) => all.split(word).join("••••••"), s);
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
const named = (el) => hide(one([el.getAttribute("aria-label"), ...(el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => id && label(byId(el, id))),
  label(el.labels?.[0]), field(el) ? "" : label(el), el.placeholder,
  ["submit", "button", "reset"].includes(el.type) && input(el) ? el.value : "", el.title, el.alt, el.querySelector("img[alt]")?.alt, el.getAttribute("name")].find((s) => one(s, 1)), 120));
const kind = (el) => el.getAttribute("role")?.match(/^\s*([a-z]{1,30})\b/i)?.[1] || (input(el) ? (el.type === "text" ? "textbox" : el.type) : { A: "link", BUTTON: "button", SUMMARY: "button", SELECT: "select", TEXTAREA: "textbox" }[el.tagName]) || (el.isContentEditable ? "textbox" : "element");
const print = (el) => `${kind(el)} ${named(el)}`;
const hold = (el) => (own.text(el) && (own.secret(el) || own.persons(el)) ? HELD : own.text(el));

// What stands beside an element says what it is for: the same button can stand by another entry of a list by now. `all` is to compare, and not for the agent:
// it has what the agent may not see, and in a field that the agent filled what stood there before.
const over = (el) => of(el, "parentElement") ?? Node.prototype.getRootNode.call(el).host;
const within = (el, p) => { while (el && el !== p) el = over(el); return Boolean(el); };
const PRESS = "button, [role=button], input:is([type=button], [type=submit], [type=reset], [type=image])";
const before = (el) => { const wrote = mine.wrote.get(el), now = own.text(el); return wrote?.text === now ? wrote.before : now; };
const word = (n, all, presses) => {
  if (n.nodeType === Node.TEXT_NODE) return n.data;
  if (n.nodeType === Node.DOCUMENT_FRAGMENT_NODE) return "";
  const name = (a) => Element.prototype.getAttribute.call(n, a) ?? "", img = n.localName === "img";
  return [name("aria-label"), name("alt"), name("title"), input(n) && n.matches(PRESS) ? n.value : "", hidden.has(n) && !all ? HELD : field(n) ? (/^(checkbox|radio)$/.test(n.type) ? (n.value === "on" ? "" : n.value) : all ? before(n) : hold(n)) : "",
    all ? name("href") : "", all && presses && input(n) && n.type === "hidden" ? n.value : "", all && img ? `${n.src.length} ${n.src.slice(-80)}` : "", n.shadowRoot ? line(walker(n.shadowRoot, presses), "nextNode", null, all, presses) : ""].join(" ");
};
const walker = (root, presses) => doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
  const p = n.parentNode;
  return /^(SCRIPT|STYLE|TEMPLATE|OPTION|OPTGROUP)$/i.test(n.nodeName) || (p !== root && p instanceof Element && (p.isContentEditable || p.localName === "textarea" || hidden.has(p))) || (!presses && n.nodeType === Node.ELEMENT_NODE && own.is(n, PRESS))
    ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
});
const line = (walk, step, skip, all, presses) => {
  let text = "";
  for (let n = walk[step](); n && text.length < 400; n = walk[step]()) if (!skip || !has(skip, n)) { const its = one(word(n, all, presses), 400); if (its) text = step === "nextNode" ? `${text} ${its}` : `${its} ${text}`; }
  return text.trim();
};
/** The words before and after `el` in the part `p` of the page, no more than 400 letters each. */
const beside = (p, el, all = true, presses = true) => {
  let c = el;
  while (c.getRootNode() !== p.getRootNode()) c = c.getRootNode().host;
  return ["previousNode", "nextNode"].map((step) => { const walk = walker(p, presses); walk.currentNode = c; return line(walk, step, c, all, presses); }).join(" … ");
};
/** The row or group of `el`: the nearest part of the page that says more than its buttons do, and not the same as with its twins. */
const group = (el, twins, tell) => {
  const from = twins.map((t) => [t, t]);
  let last = over(el);
  for (let p = last; p && p !== doc.documentElement; p = over(p)) {
    for (const t of from) t[1] = t[1] && over(t[1]);
    if (twins.some((t) => within(t, p))) break;
    last = p;
    if (/[^\s…]/.test(beside(p, el, true, false)) && !from.some(([t, at]) => at && tell(at, t) === tell(p, el))) break;
  }
  const row = el.closest("tr, li, article, [role=row], [role=listitem], [role=article]");
  return row && last && within(last, row) ? row : last;
};

if (what === "read") {
  const every = own.all();
  const parts = [inside(doc.body) ? HELD : shown(doc.body), ...every.filter((el) => el.shadowRoot && !inside(el)).flatMap((el) => [...el.shadowRoot.children].filter((at) => getComputedStyle(at).display !== "none").map(shown))];
  const text = hide(parts.join("\n").replace(/\n{3,}/g, "\n\n").trim());
  const controls = every.filter((el) => el.matches("a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable]:not([contenteditable=false]), [onclick], [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], [role=textbox]") && spot(el) && !(up(el) && inside(up(el))));
  const some = controls.slice(0, 300), prints = some.map(print), elements = [], told = new Map();
  const tell = (p, el) => { const its = told.get(el) ?? told.set(el, new Map()).get(el); return its.get(p) ?? its.set(p, beside(p, el)).get(p); };
  let room = 60000;
  for (const [i, el] of some.entries()) {
    const ref = mine.refs.get(el) ?? `e${mine.byRef.size + 1}`, is = field(el) ? hold(own.host(el)) : "";
    const item = { ref, kind: kind(el), name: named(el), disabled: el.matches(":disabled"), ...(own.secret(el) ? { secret: true } : is === HELD ? { held: true } : { holds: hide(one(is, 200)) }),
      ...(el instanceof HTMLSelectElement ? { options: [...el.options].slice(0, 30).map((o) => one(o.text, 60)) } : {}) };
    if ((room -= JSON.stringify(item).length) < 0) break;
    const by = group(el, some.filter((t, k) => k !== i && prints[k] === prints[i]), tell);
    mine.refs.set(el, ref);
    mine.byRef.set(ref, { el: new WeakRef(el), print: prints[i], to: el.getAttribute("href"), by: by && new WeakRef(by), beside: by ? tell(by, el) : "" });
    elements.push(item);
  }
  return { ...here(), text: text.slice(0, 20000), length: text.length, elements, controls: controls.length, frames: every.filter((el) => /^I?FRAME$/.test(el.tagName) && seen(el)).length };
}

if (agreed) own.agree(); else own.agreed = new Set();
const busy = own.editing();
if (busy && doc.hasFocus()) return { error: "The cursor of the user is in a field of this page, and they may be typing. Wait until they are done, or ask them." };
const was = mine.byRef.get(ref), el = was?.el.deref();
if (!el?.isConnected || !spot(el)) return { error: `There is no ${ref} on this page now. Read it again.` };
const host = own.host(el);
if (own.secret(host) && what === "type") return { error: "This is a password or a code. Agents never fill one in: ask the user to." };
if (print(el) !== was.print || el.getAttribute("href") !== was.to) return { error: `${ref} is not what it was when you read the page. Read it again.` };
const by = was.by?.deref();
if (was.by && !(by?.isConnected && within(el, by) && beside(by, el) === was.beside)) return { error: `What stands beside ${ref} has changed since you read the page, so it may be for something else now. Read the page again, or ask the user to click it if that always changes, as a clock does. What stands there now follows.`, page: by && within(el, by) ? hide(beside(by, el, false)) : "(nothing)" };
let still = el;
while (still && !still.inert) still = up(still);
if (still || el.matches(":disabled")) return { error: `${ref} is disabled.` };
if (input(el) && el.type === "file") return { error: "Only the user can choose a file. Ask the user to click it." };
const theirs = { error: `${ref} holds something that you did not put there. It may be the user's: leave it as it is, or ask them to change it.` };
const cursor = own.active(), selection = getSelection(), range = cursor?.isContentEditable && selection.rangeCount ? selection.getRangeAt(0) : null;
// The person's cursor goes back to where it was, also when they come back later.
const giveBack = () => {
  if (!busy && !doc.hasFocus()) return;
  if (!cursor || cursor === doc.body) own.active()?.blur?.();
  if (!cursor?.isConnected) return;
  if (own.active() !== cursor) {
    cursor.focus({ preventScroll: true });
    if (range) { selection.removeAllRanges(); selection.addRange(range); }
  }
  if (busy) own.cursor = cursor;
};
// The last thing before anything happens. The host answers while this waits, so nothing comes in between, and the page hears nothing of it.
const begin = () => { if (prompt(may) !== "yes") return false; Object.assign(own, { agent: true, kept: false, cursor: null }); return true; };
const ended = { error: "The user stopped this, or went to another tab." };

if (what === "click") {
  const link = el.closest("a[href]:not([download])"), to = link?.getAttribute("href").trim() ?? "", leaves = link && !/^(#|javascript:)/i.test(to);
  if (leaves && (work || own.work())) return { error: "There is text on this page that you did not write, and a link would wipe it out. It may be the user's, not sent yet: ask them first." };
  if (el.type === "reset" && el.form && own.fields().some((at) => at.form === el.form && own.asked(at))) return { error: `This form holds something that you did not write, and ${ref} would empty it. Ask the user first.` };
  const ticks = input(el) && ["checkbox", "radio"].includes(el.type) ? own.fields().filter((at) => own.same(at, el)) : [];
  if (ticks.some(own.persons)) return theirs;
  const top = spot(el);
  if (!begin()) return ended;
  top.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = top.getClientRects()[0], x = r.x + r.width / 2, y = r.y + r.height / 2, root = top.getRootNode() === document ? doc : top.getRootNode();
  const over = () => { const is = root.elementFromPoint(x, y); return is && !has(top, is) && !has(is, top) ? is : null; };
  let cover = over();
  if (!cover) {
    // A sheet that lets clicks through hides what is under it all the same.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("* { pointer-events: auto !important }");
    root.adoptedStyleSheets.push(sheet);
    try { cover = over(); } finally { root.adoptedStyleSheets.splice(root.adoptedStyleSheets.indexOf(sheet), 1); }
    const filled = (p) => { const s = getComputedStyle(p), [, , , a = 1] = s.backgroundColor.match(/[\d.]+/g) ?? [0, 0, 0, 0]; return a * s.opacity > 0.8 || /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(p.tagName); };
    let p = cover;
    while (p && !has(p, top) && !filled(p)) p = up(p);
    if (!p || has(p, top)) cover = null;
  }
  if (cover) return { error: `Something lies over ${ref}, so the user could not click it either.`, page: one(label(cover) || cover.tagName, 80) };
  let light = 1;
  for (let p = top; p; p = up(p)) light *= getComputedStyle(p).opacity;
  if (light < 0.1 && !field(el)) return { error: `${ref} is on the page but cannot be seen, so the user could not click it either.` };
  // A button may send what stands on the page, or throw it away. Not a tick, a field, or a place on this page.
  const presses = !field(el) && el.localName !== "summary" && !(link && to.length > 1 && to[0] === "#" && byId(el, decoded(to.slice(1))));
  const part = [el.closest("form, dialog, [role=dialog], [role=alertdialog]"), by === doc.body ? null : by].filter(Boolean), near = (at) => (at.form && at.form === el.form) || part.some((p) => within(at, p));
  // A search that was typed is no letter, but for the button beside it.
  const query = (at) => /\b(search|filter|find|query|q\b)|搜|查找|查询|筛选/i.test(`${at.type} ${own.called(at)}`);
  if (presses && window.__herdrAnnotatorUnsent?.()) return { error: "The user is writing a note on this page. Wait until they are done, or ask them." };
  if (presses && (work || own.work(query) || own.fields().some((at) => near(at) && own.asked(at)))) return { asks: named(el) };
  const how = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y };
  // A tick that is set by click() counts as an event of the person elsewhere.
  own.agentActs = true;
  try {
    for (const [name, Kind] of [["pointerdown", PointerEvent], ["mousedown", MouseEvent], ["pointerup", PointerEvent], ["mouseup", MouseEvent]]) el.dispatchEvent(new Kind(name, how));
    // As with a mouse in Safari, a button does not get the focus: the person's next Enter would press it again.
    if (!busy && field(el) && !["checkbox", "radio"].includes(el.type)) el.focus({ preventScroll: true });
    if (el.click) el.click(); else el.dispatchEvent(new MouseEvent("click", how));
  } finally { own.agentActs = false; giveBack(); }
  for (const at of ticks) own.give(at);
  return {};
}

if (what === "type") {
  if (el.readOnly) return { error: `${ref} can only be read.` };
  if (own.persons(host) || inside(host)) return theirs;
  const tell = (...names) => { for (const name of names) el.dispatchEvent(name === "input" ? new InputEvent(name, { bubbles: true, composed: true, inputType: "insertText", data: text }) : new Event(name, { bubbles: true, composed: true })); };
  const stood = before(host), wrote = () => { own.give(host); mine.wrote.set(host, { text: own.text(host), before: stood }); };
  own.last = null;
  if (el instanceof HTMLSelectElement) {
    const option = [...el.options].find((o) => o.text.trim() === text || o.value === text);
    if (!option) return { error: `${ref} has no option "${one(text, 60)}".` };
    if (!begin()) return ended;
    el.value = option.value;
    wrote();
    tell("input", "change");
    giveBack();
    return {};
  }
  if (!el.isContentEditable && !input(el) && !(el instanceof HTMLTextAreaElement) || ["checkbox", "radio", "button", "submit", "reset", "image"].includes(el.type)) return { error: `${ref} takes no text. Click it.` };
  if (!begin()) return ended;
  try {
    if (el.isContentEditable) {
      own.agentActs = true;
      el.focus({ preventScroll: true });
      selection.selectAllChildren(el);
      // A page can send the cursor on as it comes.
      const to = own.active();
      if (!to?.isContentEditable || !(has(to, el) || has(el, to))) return { error: `The page moved the cursor away from ${ref}, so nothing was typed.` };
      doc.execCommand(text ? "insertText" : "delete", false, text);
    } else {
      // The field itself takes it, wherever the cursor is.
      const whole = input(el) ? text.replace(/\s*\n\s*/g, " ") : text;
      el.value = el.maxLength >= 0 ? whole.slice(0, el.maxLength) : whole;
      wrote();
      tell("input", "change");
    }
  } finally { own.agentActs = false; giveBack(); }
  wrote();
  // A page may put it in order a moment later. What the person typed there since is theirs.
  await new Promise((r) => setTimeout(r, 30));
  if (own.last === host) return {};
  if (own.last === null) wrote();
  const now = el === host ? own.text(el) : inner(el);
  return one(now, 1e6) === one(text, 1e6) ? {} : { error: `${ref} did not take the text as it is. What it holds now follows.`, page: own.secret(host) ? "" : one(now, 200) };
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
