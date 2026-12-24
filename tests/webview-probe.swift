// Built into a copy of herdr-webview.swift by webview-asks.property.test.mjs: it looks at the host's windows and presses its buttons, as a person would.
import AppKit
import WebKit

private var server: LoopbackHttpServer?
private var chosen: [URL] = []
/// The windows the host finds on the screen. None of the person's: the host would put its pages over a Herdr there.
private var herdrs: [[String: Any]] = []
/// As if the docked window had the keyboard. In a test it never takes it: a person may be at this Mac.
private var hasKeys = false

private func all(_ view: NSView?) -> [NSView] { view.map { [$0] + $0.subviews.flatMap(all) } ?? [] }
private func web(_ window: NSWindow) -> WKWebView? { all(window.contentView).compactMap { $0 as? WKWebView }.first }

private func told(_ card: Card) -> [String: Any] {
  let texts = all(card).compactMap { $0 as? NSTextField }.filter { !$0.isEditable && !$0.isHidden }, buttons = all(card).compactMap { $0 as? CardButton }
  let cut = texts.filter { field in
    let whole = field.cell!.cellSize(forBounds: NSRect(x: 0, y: 0, width: field.frame.width, height: 9999)).height
    return field.maximumNumberOfLines == 0 && whole > field.frame.height + 1
  }
  var told: [String: Any] = ["text": texts.map(\.stringValue).joined(separator: "\n"), "buttons": buttons.map(\.title), "lines": Int((card.label.frame.height / 16).rounded())]
  told["cut"] = !cut.isEmpty
  told["bold"] = texts.compactMap(boldIn).first ?? ""
  told["ready"] = buttons.allSatisfy(\.isEnabled)
  told["keys"] = buttons.filter { !$0.keyEquivalent.isEmpty }.count
  return told
}

private func shown(_ window: NSWindow) -> [String: Any] {
  window.contentView?.layoutSubtreeIfNeeded()
  let cards = all(window.contentView).compactMap { $0 as? Card }
  return [
    "title": window.title, "subtitle": window.subtitle, "visible": window.isVisible, "level": window.level.rawValue, "child": window.parent != nil,
    "size": [Int(window.frame.width), Int(window.contentLayoutRect.height)], "url": web(window)?.url?.absoluteString ?? "", "docked": !window.styleMask.contains(.titled),
    "number": window.windowNumber, "focus": window.firstResponder.map { "\(type(of: $0))" } ?? "",
    "cards": cards.map(told),
  ]
}

private func boldIn(_ field: NSTextField) -> String? {
  var found: String?
  field.attributedStringValue.enumerateAttribute(.font, in: NSRange(location: 0, length: field.attributedStringValue.length)) { font, range, _ in
    if range.length < field.attributedStringValue.length, let font = font as? NSFont, font.fontDescriptor.symbolicTraits.contains(.bold) { found = (field.stringValue as NSString).substring(with: range) }
  }
  return found
}

private func run(_ ask: [String: Any], _ reply: @escaping (Any) -> Void) {
  if let list = ask["herdrs"] as? [[String: Any]] {
    herdrs = list.map { [kCGWindowNumber as String: $0["number"]!, kCGWindowLayer as String: 0, kCGWindowOwnerName as String: "Herdr", kCGWindowOwnerPID as String: Int32(truncating: $0["pid"] as! NSNumber), kCGWindowBounds as String: $0["bounds"]!] }
    reply(["ok": true])
    return
  }
  if let pid = ask["home"] as? NSNumber { reply(["home": appHome(of: pid.int32Value) ?? ""]); return }
  let windows = NSApp.windows.filter { $0 is WebHostPanel }
  // "window" is part of the address of a page a site opened, none is the docked panel.
  guard let window = windows.first(where: { w in (ask["window"] as? String).map { (web(w)?.url?.absoluteString ?? "").contains($0) } ?? !w.styleMask.contains(.titled) }) else { reply(["error": "no window"]); return }
  let views = all(window.contentView)
  switch ask["do"] as? String {
  case "look": reply(windows.map(shown))
  case "press":
    // The newest card first.
    guard let button = views.compactMap({ $0 as? CardButton }).last(where: { $0.title == ask["title"] as? String }) else { reply(["error": "no button"]); return }
    button.performClick(nil)
    reply(["ok": true])
  case "fill":
    let fields = views.compactMap { $0 as? NSTextField }.filter(\.isEditable)
    for (field, text) in zip(fields, ask["texts"] as? [String] ?? []) {
      field.stringValue = text
      field.delegate?.controlTextDidChange?(Notification(name: NSControl.textDidChangeNotification, object: field))
    }
    reply(["fields": fields.count, "secure": fields.filter { $0 is NSSecureTextField }.count])
  case "key":
    let code = (ask["code"] as? NSNumber)?.uint16Value ?? 0, text = ask["text"] as? String ?? ""
    let flags = NSEvent.ModifierFlags(rawValue: (ask["flags"] as? NSNumber)?.uintValue ?? 0)
    let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code)!
    if !window.performKeyEquivalent(with: event) { window.sendEvent(event) }
    reply(["ok": true])
  case "click":
    let at = NSPoint(x: (ask["x"] as? NSNumber)?.doubleValue ?? 5, y: (ask["y"] as? NSNumber)?.doubleValue ?? 5)
    for kind in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      window.sendEvent(NSEvent.mouseEvent(with: kind, location: at, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
    }
    reply(["ok": true])
  case "keyboard":
    hasKeys = ask["on"] as? Bool ?? true
    window.makeFirstResponder(web(window))
    NotificationCenter.default.post(name: hasKeys ? NSWindow.didBecomeKeyNotification : NSWindow.didResignKeyNotification, object: window)
    reply(["ok": true])
  case "choose": chosen = (ask["files"] as? [String] ?? []).map { URL(fileURLWithPath: $0) }; reply(["ok": true])
  case "geometry":
    window.contentView?.layoutSubtreeIfNeeded()
    guard let card = views.compactMap({ $0 as? Card }).last, let root = window.contentView else { reply(["error": "no card"]); return }
    let at = { (v: NSView) -> [Int] in let r = root.convert(v.bounds, from: v); return [r.minX, r.minY, r.width, r.height].map { Int($0.rounded()) } }
    if ask["scroll"] as? Bool == true { card.buttons.last?.scrollToVisible(card.buttons.last!.bounds.insetBy(dx: 0, dy: -12)) }
    reply(["root": at(root), "card": at(card), "buttons": card.buttons.map(at), "seen": card.buttons.allSatisfy { root.bounds.contains(root.convert($0.bounds, from: $0)) }])
  case "colors":
    // How many colours a part of a picture has, in the pixels of the page: over a field that is covered it is one.
    guard let rep = (try? Data(contentsOf: URL(fileURLWithPath: ask["file"] as? String ?? ""))).flatMap(NSBitmapImageRep.init(data:)), let at = ask["at"] as? [Double], let page = web(window) else { reply(["error": "no picture"]); return }
    let scale = Double(rep.pixelsWide) / page.bounds.width
    var found: [String] = []
    for x in Int(at[0] * scale)..<Int((at[0] + at[2]) * scale) {
      for y in Int(at[1] * scale)..<Int((at[1] + at[3]) * scale) {
        let color = rep.colorAt(x: x, y: y).map { "\($0.redComponent) \($0.greenComponent) \($0.blueComponent)" } ?? "none"
        if !found.contains(color) { found.append(color) }
      }
    }
    reply(["colors": found.count, "first": found.first ?? ""])
  case "shut": window.performClose(nil); reply(["ok": true])
  case "js":
    // For WebKit a script of the app is an act of the person.
    web(window)?.callAsyncJavaScript(ask["code"] as? String ?? "", in: nil, in: .page) { result in
      switch result {
      case .success(let value): reply(["value": value is NSNull ? NSNull() : value])
      case .failure(let error): reply(["error": "\(error)"])
      }
    }
  default: reply(["error": "what?"])
  }
}

/// The real chooser would open on the person's screen, and nobody would answer it.
private func answerChooser() {
  let begin: @convention(block) (NSOpenPanel, @escaping (NSApplication.ModalResponse) -> Void) -> Void = { panel, done in DispatchQueue.main.async { done(chosen.isEmpty ? .cancel : .OK) } }
  let urls: @convention(block) (NSOpenPanel) -> [URL] = { panel in panel.allowsMultipleSelection ? chosen : Array(chosen.prefix(1)) }
  let still: @convention(block) (NSApplication, Bool) -> Void = { _, _ in }
  func put(_ type: AnyClass, _ name: String, _ block: Any) {
    let old = class_getInstanceMethod(type, NSSelectorFromString(name))!
    class_replaceMethod(type, NSSelectorFromString(name), imp_implementationWithBlock(block), method_getTypeEncoding(old))
  }
  put(NSOpenPanel.self, "beginWithCompletionHandler:", begin)
  put(NSOpenPanel.self, "URLs", urls)
  let key: @convention(block) (NSWindow) -> Bool = { $0 is WebHostPanel && hasKeys && !$0.styleMask.contains(.titled) }
  put(NSWindow.self, "isKeyWindow", key)
  put(WebHostPanel.self, "canBecomeKeyWindow", { _ in false } as @convention(block) (NSWindow) -> Bool)
  put(NSApplication.self, "activateIgnoringOtherApps:", still)
}

func startProbe(_ folder: String) {
  windowList = { herdrs }
  answerChooser()
  server = LoopbackHttpServer { req, reply in
    DispatchQueue.main.async {
      let ask = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any] ?? [:]
      run(ask) { reply(200, jsonData(["r": $0])) }
    }
  }
  try? "\(try! server!.start())".write(toFile: "\(folder)/probe.port", atomically: true, encoding: .utf8)
}
