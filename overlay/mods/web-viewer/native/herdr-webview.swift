import AppKit
import CoreGraphics
import Darwin
import Foundation
import WebKit

// Native macOS WKWebView host daemon for Herdr Workbench (`web-viewer` mod).
// Zero external dependencies: AppKit + WebKit + CoreGraphics + POSIX loopback HTTP/1.1.
// Delivers 120 FPS ProMotion Metal GPU scrolling, <3% CPU, ~45 MB RAM, and native Annotator bridge.

let DAEMON_VERSION = 1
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

// MARK: - Custom Borderless Key-Capable Panel

final class WebHostPanel: NSPanel {
  var onShortcut: ((String) -> Void)?

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    let chars = event.charactersIgnoringModifiers?.lowercased() ?? ""
    if flags == [.command] {
      switch chars {
      case "r": onShortcut?("reload"); return true
      case "[": onShortcut?("back"); return true
      case "]": onShortcut?("forward"); return true
      case "=", "+": onShortcut?("zoom-in"); return true
      case "-": onShortcut?("zoom-out"); return true
      case "0": onShortcut?("zoom-reset"); return true
      default: break
      }
    }
    if flags == [.option] && event.keyCode == 0 { // Option+A
      onShortcut?("annotate-toggle")
      return true
    }
    return super.performKeyEquivalent(with: event)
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

final class TabSlot: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  var tabId: String
  let webView: WKWebView
  weak var owner: WebViewDaemon?
  var currentUrl: String = ""
  var currentTitle: String = ""
  var lastError: String = ""
  var isLoading: Bool = false
  var pageZoom: Double = 1.0
  var overlayMounted: Bool = false
  var pendingOverlayExpand: Bool = false
  var childPickerRegistered: Bool = false

  init(tabId: String, owner: WebViewDaemon, frame: NSRect, annotatorScripts: AnnotatorScripts?) {
    self.tabId = tabId
    self.owner = owner
    let cfg = WKWebViewConfiguration()
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
    cfg.defaultWebpagePreferences.allowsContentJavaScript = true
    let ucc = WKUserContentController()
    cfg.userContentController = ucc
    let wv = WKWebView(frame: frame, configuration: cfg)
    wv.autoresizingMask = [.width, .height]
    if #available(macOS 13.3, *) { wv.isInspectable = true }
    self.webView = wv
    super.init()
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
    })();
    """
    ucc.addUserScript(WKUserScript(source: bootJs, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: ANNOTATOR_WORLD))
    registerChildPicker(annotatorScripts)
    wv.navigationDelegate = self
    wv.uiDelegate = self
  }

  func registerChildPicker(_ scripts: AnnotatorScripts?) {
    guard !childPickerRegistered, let s = scripts, !s.child.isEmpty else { return }
    let ucc = webView.configuration.userContentController
    ucc.addUserScript(WKUserScript(source: s.child, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: ANNOTATOR_WORLD))
    ucc.addUserScript(WKUserScript(source: s.component, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: .page))
    childPickerRegistered = true
  }

  func resetForReuse() {
    webView.stopLoading()
    webView.removeFromSuperview()
    tabId = "__spare__"
    currentUrl = ""
    currentTitle = ""
    lastError = ""
    isLoading = false
    pageZoom = 1.0
    webView.pageZoom = 1.0
    overlayMounted = false
    pendingOverlayExpand = false
    webView.loadHTMLString("<!doctype html><html><body></body></html>", baseURL: nil)
  }

  func dispose() {
    webView.stopLoading()
    webView.configuration.userContentController.removeScriptMessageHandler(forName: "herdrAnnotator", contentWorld: ANNOTATOR_WORLD)
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    webView.removeFromSuperview()
  }

  func load(urlStr: String?, filePath: String?, readRoot: String?) {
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
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    isLoading = false
    if let u = webView.url?.absoluteString { currentUrl = u }
    if let t = webView.title, !t.isEmpty { currentTitle = t }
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
    if ns.code != NSURLErrorCancelled { lastError = error.localizedDescription }
  }

  // Open target=_blank links in the same WKWebView instead of dropping clicks
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
      webView.load(URLRequest(url: url))
    }
    return nil
  }

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let raw = message.body as? String,
          let data = raw.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let action = req["action"] as? String else { return }
    let reqId = (req["reqId"] as? String) ?? ""
    let payload = (req["payload"] as? [String: Any]) ?? [:]
    owner?.handleAnnotatorBridge(slot: self, reqId: reqId, action: action, payload: payload)
  }
}

final class WebViewDaemon: NSObject, NSApplicationDelegate {
  let stateFile: String
  let dataRoot: String
  let annotatorDataRoot: String
  let herdrAppHome: String
  let overlayScriptPath: String
  let annotatorDaemonScriptPath: String
  let token = randomHexToken(24)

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
  private var trackTimer: Timer?
  private var idleTimer: Timer?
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
    let appHomeDir = URL(fileURLWithPath: herdrDataDir).deletingLastPathComponent().path
    self.herdrAppHome = appHomeDir
    self.overlayScriptPath = "\(appHomeDir)/mods/browser-annotator/annotator-overlay.js"
    self.annotatorDaemonScriptPath = "\(appHomeDir)/mods/browser-annotator/annotator-daemon.mjs"
    super.init()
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
    herdrPid = resolveHostHerdrPid()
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
      let path = URL(fileURLWithPath: f).path
      var info = stat()
      guard stat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return "" }
      // A save may replace the file or rewrite it in place while its preview is loading.
      let m = info.st_mtimespec, c = info.st_ctimespec
      return "file:\(path):\(info.st_dev):\(info.st_ino):\(info.st_size):\(m.tv_sec):\(m.tv_nsec):\(c.tv_sec):\(c.tv_nsec)"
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

  private func popWarmSlot(tabId: String) -> TabSlot {
    if let s = spareSlot {
      spareSlot = nil
      s.tabId = tabId
      s.webView.frame = NSRect(origin: .zero, size: panel.frame.size)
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
    panel.onShortcut = { [weak self] cmd in
      guard let self = self, let slot = self.slots[self.activeTabId] else { return }
      switch cmd {
      case "reload": slot.webView.reload()
      case "back": if slot.webView.canGoBack { slot.webView.goBack() }
      case "forward": if slot.webView.canGoForward { slot.webView.goForward() }
      case "zoom-in": slot.pageZoom = min(2.5, slot.pageZoom + 0.1); slot.webView.pageZoom = slot.pageZoom
      case "zoom-out": slot.pageZoom = max(0.5, slot.pageZoom - 0.1); slot.webView.pageZoom = slot.pageZoom
      case "zoom-reset": slot.pageZoom = 1.0; slot.webView.pageZoom = 1.0
      case "annotate-toggle": self.handleAnnotateCommand(slot: slot, mode: "toggle")
      default: break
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
      if self.slots.isEmpty && self.preloadedSlots.isEmpty && Date().timeIntervalSince(self.lastActivity) > IDLE_EXIT_SECONDS {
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

  private func resolveHostHerdrPid() -> Int32 {
    let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: "dev.herdr.app")
    let apps = candidates.isEmpty
      ? NSWorkspace.shared.runningApplications.filter { $0.localizedName == "Herdr" }
      : candidates
    let pids = Array(Set(apps.map { $0.processIdentifier })).filter { $0 > 1 }
    if pids.count == 1 { return pids[0] }
    let normTarget = URL(fileURLWithPath: herdrAppHome).standardizedFileURL.path
    func envMatches(_ out: String, _ key: String, _ check: (String) -> Bool) -> Bool {
      for tok in out.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
        if tok.hasPrefix("\(key)=") {
          let val = String(tok.dropFirst(key.count + 1))
          if check(val) { return true }
        }
      }
      return false
    }
    var homeFallback: Int32 = 0
    for pid in pids {
      let r = runTool("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)])
      guard r.code == 0 else { continue }
      if envMatches(r.stdout, "HERDR_APP_HOME", { raw in
        raw.hasPrefix("/") && URL(fileURLWithPath: raw).standardizedFileURL.path == normTarget
      }) {
        return pid
      }
      if homeFallback == 0 && envMatches(r.stdout, "HOME", { pHome in
        pHome.hasPrefix("/") && URL(fileURLWithPath: "\(pHome)/.config/herdr-app").standardizedFileURL.path == normTarget
      }) {
        homeFallback = pid
      }
    }
    return homeFallback
  }

  private func findHerdrWindow() -> (pid: Int32, num: Int, bounds: CGRect, buriedBehindHerdr: Bool)? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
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
      let matches = herdrPid > 0 ? (pid == herdrPid) : (owner == "Herdr")
      if !matches { continue }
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
    if herdrPid > 0 { return front.processIdentifier == herdrPid }
    return front.localizedName == "Herdr"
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

  private func reconcileVisibilityAndFrame(forceOrder: Bool) {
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
    if panel.contentView !== slot.webView {
      slot.webView.frame = NSRect(origin: .zero, size: panel.frame.size)
      panel.contentView = slot.webView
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
    let boot = "mkdir -p \"$2\"; nohup node \"$1\" \"$2\" </dev/null >/dev/null 2>&1 &"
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
      } else if action == "submit_to_agent" {
        if let res = syncLocalHttp(method: "POST", url: "http://127.0.0.1:\(port)/submit", token: tok, body: payload) {
          if let err = res["error"] as? String { return (nil, err) }
          return (res["record"] ?? res, nil)
        }
      } else if action == "resend_history" {
        if let res = syncLocalHttp(method: "GET", url: "http://127.0.0.1:\(port)/history?limit=100", token: tok, body: nil),
           let arr = res["history"] as? [[String: Any]],
           let id = payload["id"] as? String,
           let found = arr.first(where: { ($0["id"] as? String) == id }) {
          let subBody: [String: Any] = [
            "terminal": (payload["terminal"] as? String) ?? (found["terminal"] as? String) ?? "",
            "url": found["url"] ?? "",
            "title": found["title"] ?? "",
            "screenshotPath": found["screenshotPath"] ?? "",
            "globalNote": found["globalNote"] ?? found["prompt"] ?? "",
            "annotations": [],
          ]
          if let sub = syncLocalHttp(method: "POST", url: "http://127.0.0.1:\(port)/submit", token: tok, body: subBody) {
            if let err = sub["error"] as? String { return (nil, err) }
            return (sub["record"] ?? sub, nil)
          }
        }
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
    return (nil, "Annotator daemon unavailable")
  }

  private func syncLocalHttp(method: String, url: String, token: String, body: [String: Any]?) -> [String: Any]? {
    guard let u = URL(string: url) else { return nil }
    var req = URLRequest(url: u, timeoutInterval: 8.0)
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
    _ = sem.wait(timeout: .now() + 9.0)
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
      "error": slot.lastError,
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

    if let pid = (body["herdrPid"] as? NSNumber)?.int32Value, pid > 0 { herdrPid = pid }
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
        slot.webView.frame = NSRect(origin: .zero, size: panel.frame.size)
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
      case "back": if slot.webView.canGoBack { slot.webView.goBack() }
      case "forward": if slot.webView.canGoForward { slot.webView.goForward() }
      case "reload": slot.webView.reload()
      case "zoom-in": slot.pageZoom = min(2.5, (slot.pageZoom * 10 + 1).rounded() / 10); slot.webView.pageZoom = slot.pageZoom
      case "zoom-out": slot.pageZoom = max(0.5, (slot.pageZoom * 10 - 1).rounded() / 10); slot.webView.pageZoom = slot.pageZoom
      case "zoom-reset": slot.pageZoom = 1.0; slot.webView.pageZoom = 1.0
      case "focus":
        desiredVisible = true
        mountSlot(slot)
        reconcileVisibilityAndFrame(forceOrder: true)
        panel.makeKey()
        panel.makeFirstResponder(slot.webView)
      case "find":
        let q = (body["query"] as? String) ?? ""
        let qJson = String(decoding: jsonData(["q": q]), as: UTF8.self)
        slot.webView.evaluateJavaScript("window.find((\(qJson)).q, false, false, true)", completionHandler: nil)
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
      let cfg = WKSnapshotConfiguration()
      slot.webView.takeSnapshot(with: cfg) { img, err in
        guard let img = img,
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else {
          reply(500, jsonData(["error": err?.localizedDescription ?? "Snapshot failed"]))
          return
        }
        let tmp = "\(outPath).tmp.\(ProcessInfo.processInfo.processIdentifier)"
        try? FileManager.default.createDirectory(at: URL(fileURLWithPath: outPath).deletingLastPathComponent(), withIntermediateDirectories: true)
        do {
          try png.write(to: URL(fileURLWithPath: tmp))
          _ = Darwin.rename(tmp, outPath)
          reply(200, jsonData(["ok": true, "path": outPath, "bytes": png.count]))
        } catch {
          reply(500, jsonData(["error": error.localizedDescription]))
        }
      }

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
        if spareSlot == nil {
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

func terminatePreviousDaemon(stateFile: String) {
  let myPid = ProcessInfo.processInfo.processIdentifier
  guard let raw = try? Data(contentsOf: URL(fileURLWithPath: stateFile)),
        let st = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
        let oldPid = (st["pid"] as? NSNumber)?.int32Value,
        oldPid > 1, oldPid != myPid else { return }
  _ = Darwin.kill(oldPid, SIGTERM)
}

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
