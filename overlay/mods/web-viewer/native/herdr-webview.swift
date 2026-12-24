import AppKit
import CoreGraphics
import Darwin
import Foundation
import WebKit

// Native macOS WKWebView host daemon for Herdr Workbench (`web-viewer` mod).
// Zero external dependencies: AppKit + WebKit + CoreGraphics + POSIX loopback HTTP/1.1.
// Delivers 120 FPS ProMotion Metal GPU scrolling, <3% CPU, ~45 MB RAM, and native Annotator bridge.

// The mods look for this number: a host of an earlier version is replaced. Raise it with every change of what the host does.
let DAEMON_VERSION = 6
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
       at.isDescendant(of: page.webView) { page.personActed(); page.tab?.agentLeads = false }
    super.sendEvent(event)
  }
}

// MARK: - Cards: what the host shows over a page

final class CardButton: NSButton {
  var press: () -> Void = {}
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
}

/// A question, a notice or the find bar. It lies over its own page, so no other tab shows it.
final class Card: NSView {
  let label = NSTextField(wrappingLabelWithString: "")
  private(set) var buttons: [CardButton] = []
  private var answer: ((String?) -> Void)?

  /// `answer` gets the button that was pressed, or nil when the card goes without one. The last button is for Enter, the one before it for Esc.
  init(_ title: String, _ text: String, fields: [NSView] = [], buttons: [String], answer: @escaping (String?) -> Void) {
    self.answer = answer
    super.init(frame: .zero)
    wantsLayer = true
    let head = NSTextField(labelWithString: title)
    head.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
    head.lineBreakMode = .byTruncatingTail
    label.stringValue = text
    label.maximumNumberOfLines = 12
    label.cell?.truncatesLastVisibleLine = true
    label.preferredMaxLayoutWidth = 352
    label.isSelectable = false
    self.buttons = buttons.enumerated().map { i, title in
      CardButton(title, key: i == buttons.count - 1 ? "\r" : i == buttons.count - 2 ? "\u{1b}" : "") { [weak self] in self?.end(title) }
    }
    let row = NSStackView()
    row.setViews(self.buttons, in: .trailing)
    let column = NSStackView(views: [head, label] + fields + [row])
    head.isHidden = title.isEmpty
    column.orientation = .vertical
    column.alignment = .leading
    column.spacing = 8
    column.translatesAutoresizingMaskIntoConstraints = false
    addSubview(column)
    let width = widthAnchor.constraint(equalToConstant: 380)
    width.priority = .defaultHigh
    NSLayoutConstraint.activate([
      width,
      column.topAnchor.constraint(equalTo: topAnchor, constant: 12), column.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -12),
      column.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14), column.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
      label.widthAnchor.constraint(equalTo: column.widthAnchor), head.widthAnchor.constraint(lessThanOrEqualTo: column.widthAnchor),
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
  override func mouseDown(with event: NSEvent) {} // not to the page below
  override func keyDown(with event: NSEvent) { if !performKeyEquivalent(with: event) { super.keyDown(with: event) } }

  func end(_ pressed: String?) {
    guard let said = answer else { return }
    answer = nil
    removeFromSuperview()
    said(pressed)
  }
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
  private let cards = NSStackView()
  private var notices: [Card] = []
  /// Stays on top of the others, whatever the page does.
  private(set) var standing: Card?
  private var finder: Card?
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
    view.addSubview(cards)
    NSLayoutConstraint.activate([
      cards.topAnchor.constraint(equalTo: view.topAnchor, constant: 8), cards.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      cards.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 8),
    ])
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

  func show(_ card: Card) {
    cards.addArrangedSubview(card)
    // The keyboard goes to it only from this page. It may be in a terminal.
    if let window = view.window, window.isKeyWindow { window.makeFirstResponder(card) }
  }

  @discardableResult
  private func ask(_ title: String, _ text: String, fields: [NSView] = [], buttons: [String], answer: @escaping (String?) -> Void) -> Card {
    let card = Card(title, String(text.prefix(1000)), fields: fields, buttons: buttons) { [weak self] pressed in
      answer(pressed)
      guard let self = self, let window = self.view.window, window.isKeyWindow, !self.leaving else { return }
      window.makeFirstResponder(self.cards.arrangedSubviews.last ?? self.webView)
    }
    show(card)
    if let field = fields.first, let window = view.window, window.isKeyWindow { window.makeFirstResponder(field) }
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

  /// A question the person does not expect: no key answers it, nor a click that was on its way when it came.
  func askAside(_ title: String, _ text: String, buttons: [String], answer: @escaping (String?) -> Void) -> Card {
    let card = Card(title, text, buttons: buttons, answer: answer)
    for button in card.buttons { button.keyEquivalent = ""; button.isEnabled = false }
    cards.addArrangedSubview(card)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { for button in card.buttons { button.isEnabled = true } }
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
    guard let tab = tab, !unseen else { return nil }
    opened += 1
    if opened == 2 { say("已拦下 \(name(navigationAction.sourceFrame)) 弹出的更多窗口。要打开的话，请在网页里再点一次。") }
    if opened > 1 { return nil }
    let popup = Popup(tab: tab, configuration: configuration, features: windowFeatures)
    tab.popups.append(popup)
    owner?.placePopups()
    return popup.webView
  }

  // MARK: Where a page goes, and downloads

  /// Asked before the page itself, not a frame in it, goes to another address.
  func mayGo(_ url: URL?, _ then: @escaping (Bool) -> Void) { then(true) }
  func frameCame(from url: URL?) {}

  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let policy: WKNavigationActionPolicy = !navigationAction.shouldPerformDownload ? .allow : unseen ? .cancel : .download
    guard navigationAction.targetFrame?.isMainFrame == true else { decisionHandler(policy); return }
    if navigationAction.navigationType == .backForward { frameCame(from: nil) }
    mayGo(navigationAction.request.url) { decisionHandler($0 ? policy : .cancel) }
  }

  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    guard navigationResponse.isForMainFrame else { frameCame(from: navigationResponse.response.url); decide(navigationResponse, decisionHandler); return }
    mayGo(navigationResponse.response.url) { [weak self] in
      if $0, let self = self { self.decide(navigationResponse, decisionHandler) } else { decisionHandler(.cancel) }
    }
  }

  private func decide(_ navigationResponse: WKNavigationResponse, _ decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    let kept = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") ?? false
    if navigationResponse.canShowMIMEType && !kept { decisionHandler(.allow); return }
    if unseen {
      decisionHandler(.cancel)
      owner?.forgetPreload(self)
    } else { decisionHandler(.download) }
  }

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { owner?.downloads.take(download, from: self) }
  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { owner?.downloads.take(download, from: self) }

  /// One file for each time the person did something here. After that the page has to ask.
  func maySave(_ file: String, _ then: @escaping (Bool) -> Void) {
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
  private var typedIn: [WKFrameInfo] = []
  private var held: Card?
  /// The agent did the last thing here, not the person: where the page goes next is the agent's doing.
  var agentLeads = false
  /// What the person said about each site, for as long as this tab is open.
  private var agentSites: [String: Bool] = [:]
  private var agentWaits: [String: (card: Card, then: [(Bool) -> Void])] = [:]
  private var agentBarred: String?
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
    // Tiny lazy-mount bridge + Option+A trigger (0 Shadow DOM, 0 wheel listeners during browse)
    let bootJs = """
    (() => {
      if (window.__herdrWvBridgeInit) return;
      window.__herdrWvBridgeInit = true;
      window.__herdrAnnotatorBridge = (payload) => {
        try { window.webkit.messageHandlers.herdrAnnotator.postMessage(String(payload)); } catch {}
      };
      document.addEventListener("keydown", (ev) => {
        if (ev.isTrusted && ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA" && !window.__herdrAnnotatorSetVisibility) {
          ev.preventDefault();
          window.__herdrAnnotatorBridge(JSON.stringify({ reqId: "lazy", action: "lazy_expand", payload: {} }));
        }
      }, true);
      const typed = new Set();
      document.addEventListener("input", (ev) => {
        if (!ev.isTrusted || window.__herdrAgentTypes) return;
        if (!typed.size) window.__herdrAnnotatorBridge(JSON.stringify({ action: "typed" }));
        typed.add(ev.composedPath()[0]);
      }, true);
      window.__herdrTyped = typed;
      // A page can show a password as plain text. It stays one.
      const secrets = window.__herdrSecrets = new WeakSet();
      new MutationObserver((all) => { for (const m of all) if (/^password$/i.test(m.oldValue ?? "")) secrets.add(m.target); })
        .observe(document, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
      window.__herdrHoldsWork = () => Boolean(window.__herdrAnnotatorUnsent?.()) || [...typed].some((el) => el.isConnected && el.value !== "" && el.id !== "__herdr_annotator_host");
    })();
    """
    ucc.addUserScript(WKUserScript(source: bootJs, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: ANNOTATOR_WORLD))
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
    typedIn = []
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

  override func mayGo(_ url: URL?, _ then: @escaping (Bool) -> Void) {
    guard agentLeads, let url = url, let site = agentSite(url.scheme, url.host) else { then(true); return }
    agentMay(site) { [weak self] yes in
      if !yes { self?.isLoading = false; self?.agentBarred = site }
      then(yes)
    }
  }

  override func frameCame(from url: URL?) {
    guard let url = url else { cameBack = true; return }
    if let site = agentSite(url.scheme, url.host) { frameSites?.insert(site) }
  }

  /// May the agent see this site and act there? Pages of this computer yes, any other as the person says.
  func agentMay(_ site: String, _ then: @escaping (Bool) -> Void) {
    if site.isEmpty || ["localhost", "127.0.0.1", "::1"].contains(site) || site.hasSuffix(".localhost") { then(true); return }
    if let said = agentSites[site] { then(said); return }
    if agentWaits[site] != nil { agentWaits[site]!.then.append(then); return }
    let card = askAside("Agent 想看和操作 \(site)", "你可能登录了这个网站。允许后，Agent 能看到页面上的内容，也能替你点击和填写。只对这个标签页有效。", buttons: ["不允许", "允许"]) { [weak self] pressed in
      guard let self = self, let all = self.agentWaits.removeValue(forKey: site)?.then else { return }
      if let pressed = pressed { self.agentSites[site] = pressed == "允许" }
      for one in all { one(pressed == "允许") }
    }
    agentWaits[site] = (card, [then])
  }

  func endAgent() {
    agentLeads = false
    standing?.end(nil)
    for (_, wait) in agentWaits { wait.card.end(nil) }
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

  /// Runs in the world of the host's own scripts, where the page sees and changes nothing. It checks the site itself:
  /// the address the web view gives can be that of the next page already.
  private func inPage(_ what: String, _ more: [String: Any] = [:], _ then: @escaping ([String: Any]) -> Void) {
    let given: [String: Any] = ["what": what, "site": more["site"] ?? "", "ref": more["ref"] ?? "", "text": more["text"] ?? ""]
    webView.callAsyncJavaScript(AGENT_JS, arguments: given, in: nil, in: ANNOTATOR_WORLD) { answer in
      switch answer {
      case .success(let value): then(value as? [String: Any] ?? ["error": "The page gave no answer."])
      case .failure(let error): then(["error": "The page gave no answer: \(error.localizedDescription)"])
      }
    }
  }

  /// Which page is here, if the agent may know. It waits for the person's answer.
  private func agentPage(_ then: @escaping ([String: Any]) -> Void) {
    inPage("where") { [weak self] at in
      guard let self = self else { return }
      guard let site = agentSite(at["scheme"] as? String, at["site"] as? String) else { then(["error": at["error"] ?? "There is no web page here."]); return }
      self.agentMay(site) { yes in
        if self.owner?.agentsStopped == true { then(["error": AGENT_STOPPED]) } else if yes { then(at.merging(["site": site]) { $1 }) } else { then(["error": agentRefused(site)]) }
      }
    }
  }

  func agentActs(_ what: String, _ body: [String: Any], _ done: @escaping ([String: Any]) -> Void) {
    agentPage { [weak self] at in
      guard let self = self else { return }
      if at["error"] != nil { done(at); return }
      self.agentIsHere()
      if what == "screenshot" { self.agentShot(at["site"] as! String, body, done); return }
      if what != "read" { self.agentLeads = true }
      self.inPage(what, body.merging(["site": at["site"]!]) { $1 }) { answer in
        if what == "read" || answer["error"] != nil { done(answer) } else { self.agentRests(done) }
      }
    }
  }

  /// A picture shows the frames too, so it needs the person's word for their sites as well.
  private func agentShot(_ site: String, _ body: [String: Any], _ done: @escaping ([String: Any]) -> Void) {
    guard let sites = frameSites else { done(["error": "This page came back from the history, so it is not known what the frames in it show. Open its address again, then take the picture."]); return }
    let page = pages
    func next(_ left: [String]) {
      if let one = left.first {
        agentMay(one) { [weak self] yes in
          if yes { next(Array(left.dropFirst())) } else { done(["error": self?.owner?.agentsStopped == true ? AGENT_STOPPED : agentRefused(one)]) }
        }
        return
      }
      inPage("hidden", ["site": site]) { [weak self] answer in
        guard let self = self else { return }
        if answer["error"] != nil { done(answer); return }
        self.webView.takeSnapshot(with: nil) { image, error in
          // Another page or frame may have come while the picture was taken.
          guard self.pages == page, self.frameSites == sites else { done(["error": AGENT_MOVED]); return }
          done(savePicture(image, to: body["path"] as? String ?? "") ?? ["error": error?.localizedDescription ?? "The picture could not be saved."])
        }
      }
    }
    next(sites.sorted())
  }

  /// Says where the page is once it has come to rest, or that the person has a question to answer.
  func agentRests(_ done: @escaping ([String: Any]) -> Void) {
    agentIsHere()
    agentBarred = nil
    let began = Date()
    var quiet = false // seen once already: a page that may go on does not load at once
    func look() {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
        guard let self = self else { return }
        let waited = Date().timeIntervalSince(began), loads = self.isLoading || self.webView.isLoading
        if !self.agentWaits.isEmpty {
          quiet = false
          if waited > 90 { done(["error": AGENT_WAITS]) } else { look() }
        } else if self.owner?.agentsStopped == true { done(["error": AGENT_STOPPED]) } else if let site = self.agentBarred {
          done(["error": "The page was to go on to \(site). \(agentRefused(site))"])
        } else if loads ? waited < 15 : !quiet { quiet = !loads; look() } else {
          self.agentPage { at in
            var at = at
            if !self.popups.isEmpty { at["note"] = "A window of the page is open over it. Only the user can use that one." }
            done(at.merging(["tab": self.tabId, "loading": self.isLoading]) { $1 })
          }
        }
      }
    }
    look()
  }

  /// Is there text of the person that another page would wipe out?
  func hasWork(_ then: @escaping (Bool) -> Void) { holdsWork([nil] + typedIn, then) }

  /// Loads the page again once its files have been saved, and the saving is over.
  func followFiles() {
    guard let path = webView.url?.path, webView.url?.isFileURL == true, files[path] != nil, !webView.isLoading else { return }
    let now = Dictionary(uniqueKeysWithValues: files.keys.map { ($0, fileStamp($0)) })
    defer { seen = now }
    guard now != files, now == seen, now[path] != "" else { return }
    files = now
    holdsWork([nil] + typedIn) { [weak self] holds in
      guard let self = self else { return }
      if !holds && self.popups.isEmpty { self.act("reload"); return }
      self.held?.end(nil)
      self.held = self.say("文件改了。页面里有你填的内容，所以没有自动刷新。", buttons: ["关闭", "刷新"], fades: false) { [weak self] in if $0 == "刷新" { self?.act("reload") } }
    }
  }

  /// Is there something in one of these frames that the person typed, or a note not sent yet?
  private func holdsWork(_ frames: [WKFrameInfo?], _ then: @escaping (Bool) -> Void) {
    guard let frame = frames.first else { then(false); return }
    webView.evaluateJavaScript("window.__herdrHoldsWork()", in: frame, in: ANNOTATOR_WORLD) { [weak self] answer in
      if (try? answer.get()) as? Bool == true { then(true) } else { self?.holdsWork(Array(frames.dropFirst()), then) }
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
    if action == "typed" {
      if !message.frameInfo.isMainFrame { typedIn.append(message.frameInfo) }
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
  let herdrAppHome: String
  let overlayScriptPath: String
  let annotatorDaemonScriptPath: String
  let token = randomHexToken(24)
  let downloads = Downloads()
  /// The person pressed 停止. Only the person takes it back.
  private(set) var agentsStopped = false
  private var stoppedCard: Card?
  private var stoppedSaid = Date.distantPast
  private var agentOpens: (key: String, done: ([String: Any]) -> Void)?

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
  private var idleTimer: Timer?
  private var fileTimer: Timer?
  private var lastActivity = Date()
  private var lastActiveHeartbeat = Date()
  private var cachedAnnotatorScripts: (mtime: Date, scripts: AnnotatorScripts)? = nil
  private let annotatorLock = NSLock()
  private var backdropFiles: [String: String] = [:]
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
    if let old = backdropFiles.removeValue(forKey: tabId) {
      try? FileManager.default.removeItem(atPath: old)
    }
  }

  private func ensureSecureDataRoot() {
    try? FileManager.default.createDirectory(at: URL(fileURLWithPath: dataRoot), withIntermediateDirectories: true)
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dataRoot)
  }

  private func purgeOrphanedBackdrops() {
    ensureSecureDataRoot()
    guard let items = try? FileManager.default.contentsOfDirectory(atPath: dataRoot) else { return }
    for name in items where name.hasPrefix("backdrop-") && (name.hasSuffix(".jpg") || name.hasSuffix(".png") || name.contains(".tmp.")) {
      try? FileManager.default.removeItem(atPath: "\(dataRoot)/\(name)")
    }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    purgeOrphanedBackdrops()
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
        let shown = panel.isVisible && slot.tabId == activeTabId, window = popup.window
        if shown && window.parent == nil {
          panel.addChildWindow(window, ordered: .above)
          window.makeKeyAndOrderFront(nil)
          window.makeFirstResponder(popup.webView)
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
      self?.reconcileVisibilityAndFrame(forceOrder: false)
    }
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
    guard let hw = findHerdrWindow(),
          NSRunningApplication(processIdentifier: hw.pid)?.isHidden != true else {
      if panel.isVisible { panel.orderOut(nil) }
      stopTrackingTimer()
      return
    }
    herdrPid = hw.pid
    herdrWinId = hw.num
    guard let nextFrame = computePanelFrame(herdrBounds: hw.bounds) else {
      if panel.isVisible { panel.orderOut(nil) }
      return
    }
    let boundsChanged = !panel.frame.equalTo(nextFrame) || !lastHerdrBounds.equalTo(hw.bounds)
    lastHerdrBounds = hw.bounds
    if boundsChanged {
      panel.setFrame(nextFrame, display: true, animate: false)
    }
    applyDockedWindowPolicy(
      hostActive: isHostAppActive(),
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
      "overlayMounted": slot.overlayMounted,
      "childPickerRegistered": slot.childPickerRegistered,
      "activeTabId": activeTabId,
      "desiredVisible": desiredVisible,
      "panelVisible": panel.isVisible,
    ]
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
      let tid = req.query["tabId"] ?? activeTabId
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

    applyAppearance(body["appearance"] as? String)
    if (body["visible"] as? Bool) != false {
      parseRect(body["rect"] as? [String: Any])
    }

    switch req.path {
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
      if !adoptedPreload || force {
        let targetChanged = (urlStr != nil && !urlStr!.isEmpty && urlStr != slot.currentUrl)
          || (filePath != nil && !filePath!.isEmpty && URL(fileURLWithPath: filePath!).absoluteString != slot.currentUrl)
          || force
        if targetChanged || slot.currentUrl.isEmpty {
          slot.load(urlStr: urlStr, filePath: filePath, readRoot: readRoot)
        }
      }
      if let opens = agentOpens, opens.key == tKey {
        agentOpens = nil
        slot.agentLeads = true
        slot.agentRests(opens.done)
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
      let outPath = "\(dataRoot)/backdrop-\(safeId)-\(seq).\(ext)"
      let cfg = WKSnapshotConfiguration()
      slot.webView.takeSnapshot(with: cfg) { [weak self] img, err in
        guard let self = self else {
          reply(500, jsonData(["error": "Daemon stopped"]))
          return
        }
        guard let img = img else {
          let msg = err?.localizedDescription ?? "Backdrop snapshot failed"
          self.lastErrorText = msg
          reply(500, jsonData(["error": msg]))
          return
        }
        var proposed = NSRect(origin: .zero, size: img.size)
        guard let cg = img.cgImage(forProposedRect: &proposed, context: nil, hints: nil) else {
          self.lastErrorText = "Backdrop cgImage unavailable"
          reply(500, jsonData(["error": "Backdrop cgImage unavailable"]))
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
              guard let self = self else { return }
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
  private func agent(_ body: [String: Any], _ done: @escaping ([String: Any]) -> Void) {
    lastActivity = Date()
    let what = body["do"] as? String ?? ""
    if agentsStopped { sayStopped(in: slots[activeTabId]); done(["error": AGENT_STOPPED]); return }
    let tid = body["tab"] as? String ?? (what == "open" ? "" : activeTabId)
    guard what != "open" || !tid.isEmpty else {
      // Made before this host ran, for want of one.
      if body["made"] as? Bool == true, let slot = slots[activeTabId] { slot.agentLeads = true; slot.agentRests(done); return }
      let key = targetKey(urlStr: body["url"] as? String, filePath: body["file"] as? String)
      agentOpens?.done(["error": "Another page is being opened."])
      agentOpens = (key, done)
      // The tab itself comes from Herdr, as for the person.
      DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
        guard let self = self, let late = self.agentOpens, late.key == key else { return }
        self.agentOpens = nil
        late.done(["error": "Herdr did not open the tab."])
      }
      return
    }
    guard let slot = slots[tid] else { done(["error": "There is no such web tab in Herdr."]); return }
    guard tid == activeTabId, desiredVisible, panel.isVisible else {
      done(["error": "This page is not on the screen, and an agent works only where the user can see it. Ask the user to show the tab."])
      return
    }
    guard what == "open" else { slot.agentActs(what, body, done); return }
    slot.hasWork { holds in
      if holds { done(["error": "The user typed something on this page that is not sent yet. Open the address in a new tab, without --tab."]); return }
      slot.load(urlStr: body["url"] as? String, filePath: body["file"] as? String, readRoot: nil)
      slot.agentLeads = true
      slot.agentRests(done)
    }
  }

  func stopAgents(in slot: TabSlot) {
    agentsStopped = true
    for one in slots.values { one.endAgent() }
    agentOpens?.done(["error": AGENT_STOPPED])
    agentOpens = nil
    stoppedSaid = .distantPast
    sayStopped(in: slot)
  }

  /// An agent that tries on and on does not get to fill the page with this.
  private func sayStopped(in slot: TabSlot?) {
    guard let slot = slot, stoppedCard?.superview == nil, Date().timeIntervalSince(stoppedSaid) > 60 else { return }
    stoppedSaid = Date()
    stoppedCard = slot.say("已停止。Agent 不能再看或操作网页。", buttons: ["关闭", "重新允许"], fades: false) { [weak self] in
      if $0 == "重新允许" { self?.agentsStopped = false }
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

func savePicture(_ image: NSImage?, to path: String) -> [String: Any]? {
  guard !path.isEmpty, let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return nil }
  let tmp = "\(path).tmp.\(ProcessInfo.processInfo.processIdentifier)"
  try? FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(), withIntermediateDirectories: true)
  guard (try? png.write(to: URL(fileURLWithPath: tmp))) != nil, Darwin.rename(tmp, path) == 0 else { return nil }
  return ["ok": true, "path": path, "bytes": png.count]
}

/// The body of a function of (what, site, ref, text). With an error, "page" is what the page says itself. Nothing it finds or does is written into the page's own code or marks.
let AGENT_JS = #"""
// The page may put an element in the place of document.title.
const here = () => ({ url: location.href.slice(0, 2000), title: String(document.title).slice(0, 300) });
if (what === "where") return { scheme: location.protocol, site: location.hostname, ...here() };
if (location.hostname.toLowerCase().replace(/^\[|[\].]$/g, "") !== site) return { error: "The page changed just now. Read it again." };

const mine = window.__herdrAgent ??= { byRef: new Map(), refs: new WeakMap() };
const one = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const all = (root) => [...root.querySelectorAll("*")].flatMap((el) => (el.shadowRoot ? [el, ...all(el.shadowRoot)] : [el]));
const input = (el) => el instanceof HTMLInputElement;
const secret = (el) => {
  if (input(el) && (el.type === "password" || /password/i.test(el.autocomplete))) window.__herdrSecrets.add(el);
  return window.__herdrSecrets.has(el);
};
const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === "visible"; };
// A box to tick is often hidden behind its label.
const spot = (el) => (seen(el) ? el : [...(el.labels ?? [])].find(seen));
const named = (el) => one([el.getAttribute("aria-label"), ...(el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => id && el.getRootNode().getElementById?.(id)?.innerText),
  el.labels?.[0]?.innerText, input(el) || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? "" : el.innerText, el.placeholder,
  ["submit", "button", "reset"].includes(el.type) && input(el) ? el.value : "", el.title, el.alt, el.querySelector("img[alt]")?.alt, el.getAttribute("name")].find((s) => one(s, 1)), 120);
const kind = (el) => el.getAttribute("role") || (input(el) ? (el.type === "text" ? "textbox" : el.type) : { A: "link", BUTTON: "button", SUMMARY: "button", SELECT: "select", TEXTAREA: "textbox" }[el.tagName]) || (el.isContentEditable ? "textbox" : "element");
const holds = (el) => (input(el) && ["checkbox", "radio"].includes(el.type) ? (el.checked ? "checked" : "not checked") : el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text : el.value) ?? "";

if (what === "hidden") return all(document).some((el) => secret(el) && el.type !== "password" && el.value && seen(el)) ? { error: "The page shows a password as plain text. Take the picture when it is hidden again." } : {};

if (what === "read") {
  const every = all(document);
  const parts = [document.body?.innerText ?? "", ...every.filter((el) => el.shadowRoot).flatMap((el) => [...el.shadowRoot.children].map((c) => c.innerText ?? ""))];
  const text = parts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const controls = every.filter((el) => el.matches("a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable]:not([contenteditable=false]), [onclick], [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], [role=textbox]") && spot(el));
  const elements = controls.slice(0, 300).map((el) => {
    let at = mine.refs.get(el);
    if (!at) { at = `e${mine.byRef.size + 1}`; mine.refs.set(el, at); mine.byRef.set(at, new WeakRef(el)); }
    return { ref: at, kind: kind(el), name: named(el), disabled: Boolean(el.disabled), ...(secret(el) ? { secret: true } : { holds: one(holds(el), 200) }),
      ...(el instanceof HTMLSelectElement ? { options: [...el.options].slice(0, 30).map((o) => one(o.text, 60)) } : {}) };
  });
  return { ...here(), text: text.slice(0, 20000), length: text.length, elements, controls: controls.length, frames: every.filter((el) => /^I?FRAME$/.test(el.tagName) && seen(el)).length };
}

const el = mine.byRef.get(ref)?.deref();
if (!el?.isConnected || !spot(el)) return { error: `There is no ${ref} on this page now. Read it again.` };
if (el.disabled) return { error: `${ref} is disabled.` };
if (input(el) && el.type === "file") return { error: "Only the user can choose a file. Ask the user to click it." };

if (what === "click") {
  if (el.closest('a[href]:not([href^="#"])') && window.__herdrHoldsWork()) return { error: "The user typed something on this page that is not sent yet, and a link would wipe it out. Ask the user first." };
  const at = spot(el);
  at.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = at.getClientRects()[0], x = r.x + r.width / 2, y = r.y + r.height / 2;
  const top = at.getRootNode().elementFromPoint(x, y);
  if (top && !at.contains(top) && !top.contains(at)) return { error: `Something lies over ${ref}, so the user could not click it either.`, page: one(top.innerText || top.tagName, 80) };
  const how = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y };
  for (const [name, Kind] of [["pointerdown", PointerEvent], ["mousedown", MouseEvent], ["pointerup", PointerEvent], ["mouseup", MouseEvent]]) el.dispatchEvent(new Kind(name, how));
  el.focus?.();
  if (el.click) el.click(); else el.dispatchEvent(new MouseEvent("click", how));
  return {};
}

if (what === "type") {
  if (secret(el)) return { error: "This is a password. Agents never fill one in: ask the user to." };
  if (el.readOnly) return { error: `${ref} can only be read.` };
  if (window.__herdrTyped.has(el) && el.value) return { error: `The user typed in ${ref}. Leave it as it is, or ask the user.` };
  const tell = (...names) => { for (const name of names) el.dispatchEvent(new Event(name, { bubbles: true, composed: true })); };
  if (el instanceof HTMLSelectElement) {
    const option = [...el.options].find((o) => o.text.trim() === text || o.value === text);
    if (!option) return { error: `${ref} has no option "${one(text, 60)}".` };
    el.value = option.value;
    tell("input", "change");
    return {};
  }
  if (!el.isContentEditable && !("value" in el && (input(el) || el instanceof HTMLTextAreaElement)) || ["checkbox", "radio", "button", "submit", "reset", "image"].includes(el.type)) return { error: `${ref} takes no text. Click it.` };
  el.focus();
  if (el.isContentEditable) getSelection().selectAllChildren(el); else el.select();
  window.__herdrAgentTypes = true;
  try {
    // For a date, a colour or a slider there is no text to type.
    if (input(el) && /^(date|time|month|week|datetime-local|color|range)$/.test(el.type)) { el.value = text; tell("input", "change"); }
    else document.execCommand(text ? "insertText" : "delete", false, text);
  } finally { window.__herdrAgentTypes = false; }
  const now = el.isContentEditable ? el.innerText : el.value;
  return now.replace(/\s+/g, " ").trim() === text.replace(/\s+/g, " ").trim() ? {} : { error: `${ref} did not take the text as it is. What it holds now follows.`, page: one(now, 200) };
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
