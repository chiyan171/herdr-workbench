// Persistent zero-dependency macOS native document renderer for Herdr DocView.
// Frameworks: AppKit, CoreGraphics, ImageIO, UniformTypeIdentifiers, QuickLookThumbnailing.
// Protocol: NDJSON over stdin/stdout (1 request line -> 1 response line; exits cleanly on EOF).
// Operations:
//   - ping        -> { ok: true, pid }
//   - pdf_page    -> renders a single PDF page via cached CGPDFDocument to JPEG/PNG (~10ms)
//   - pdf_thumbs  -> renders up to N PDF thumbnails concurrently via DispatchQueue.concurrentPerform (~15ms)
//   - ql_preview  -> renders macOS QuickLook visual preview for Office/PDF/iWork (~3-150ms)
//   - img_convert -> decodes HEIC/HEIF/AVIF/TIFF/ICO/ICNS/BMP/WebP/PNG/JPG via CGImageSource (~5ms)

import CoreGraphics
import Foundation
import ImageIO
import QuickLookThumbnailing
import UniformTypeIdentifiers

// MARK: - LRU CGPDFDocument Cache (instant multi-page flipping)

final class PdfCache {
  private let lock = NSLock()
  private var order: [String] = []
  private var entries: [String: (doc: CGPDFDocument, mtime: Double, size: Int64)] = [:]
  private let maxEntries = 16

  func open(_ path: String) -> CGPDFDocument? {
    let url = URL(fileURLWithPath: path)
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: path),
          let size = (attrs[.size] as? NSNumber)?.int64Value,
          let modDate = attrs[.modificationDate] as? Date else {
      return nil
    }
    let mtime = modDate.timeIntervalSince1970

    lock.lock()
    defer { lock.unlock() }
    if let hit = entries[path], hit.size == size, abs(hit.mtime - mtime) < 1e-6 {
      if let idx = order.firstIndex(of: path) {
        order.remove(at: idx)
        order.append(path)
      }
      return hit.doc
    }
    guard let doc = CGPDFDocument(url as CFURL), doc.numberOfPages > 0 else {
      entries.removeValue(forKey: path)
      return nil
    }
    entries[path] = (doc, mtime, size)
    if let idx = order.firstIndex(of: path) { order.remove(at: idx) }
    order.append(path)
    while order.count > maxEntries {
      let evict = order.removeFirst()
      entries.removeValue(forKey: evict)
    }
    return doc
  }
}

let pdfCache = PdfCache()

// MARK: - Atomic Image Encoding

func writeImageAtomically(_ cgImage: CGImage, to outPath: String, format: String, quality: Double = 0.88) -> Bool {
  let outURL = URL(fileURLWithPath: outPath)
  let dir = outURL.deletingLastPathComponent()
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  let tmpPath = "\(outPath).tmp.\(ProcessInfo.processInfo.processIdentifier).\(UInt32.random(in: 0..<UInt32.max))"
  let tmpURL = URL(fileURLWithPath: tmpPath)
  let uti = (format == "png" ? UTType.png.identifier : UTType.jpeg.identifier) as CFString
  guard let dest = CGImageDestinationCreateWithURL(tmpURL as CFURL, uti, 1, nil) else {
    return false
  }
  let opts: CFDictionary = format == "png"
    ? ([:] as CFDictionary)
    : ([kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
  CGImageDestinationAddImage(dest, cgImage, opts)
  guard CGImageDestinationFinalize(dest) else {
    try? FileManager.default.removeItem(atPath: tmpPath)
    return false
  }
  if Darwin.rename(tmpPath, outPath) != 0 {
    try? FileManager.default.removeItem(atPath: tmpPath)
    return false
  }
  return true
}

// MARK: - CoreGraphics PDF Rendering

func renderPdfPage(doc: CGPDFDocument, pageNum: Int, maxSide: CGFloat, outPath: String, format: String, quality: Double) -> (width: Int, height: Int)? {
  guard let page = doc.page(at: pageNum) else { return nil }
  var boxType: CGPDFBox = .cropBox
  var box = page.getBoxRect(.cropBox)
  if box.width <= 0 || box.height <= 0 {
    boxType = .mediaBox
    box = page.getBoxRect(.mediaBox)
  }
  guard box.width > 0 && box.height > 0 else { return nil }
  let rot = ((page.rotationAngle % 360) + 360) % 360
  let rw = (rot == 90 || rot == 270) ? box.height : box.width
  let rh = (rot == 90 || rot == 270) ? box.width : box.height
  let longest = max(rw, rh)
  guard longest > 0 else { return nil }
  let scale = maxSide / longest
  let pw = max(1, min(8192, Int((rw * scale).rounded())))
  let ph = max(1, min(8192, Int((rh * scale).rounded())))

  let cs = CGColorSpaceCreateDeviceRGB()
  let bitmapInfo = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
  guard let ctx = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: bitmapInfo) else {
    return nil
  }
  ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: pw, height: ph))
  ctx.interpolationQuality = .high
  ctx.setAllowsAntialiasing(true)
  ctx.setShouldAntialias(true)
  // NOTE: Apple's CGPDFPage.getDrawingTransform() clamps scale <= 1.0 and NEVER upscales when
  // rect > page box (shrinking 72-DPI PDFs/slides into the center of a 2160px canvas).
  // Pre-scaling the CGContext by (pw/rw, ph/rh) and passing the exact 1:1 rotated box rect
  // preserves Apple's exact rotation & CropBox-origin handling while scaling cleanly up AND down.
  ctx.saveGState()
  ctx.scaleBy(x: CGFloat(pw) / rw, y: CGFloat(ph) / rh)
  ctx.clip(to: CGRect(x: 0, y: 0, width: rw, height: rh))
  let xform = page.getDrawingTransform(boxType, rect: CGRect(x: 0, y: 0, width: rw, height: rh), rotate: 0, preserveAspectRatio: true)
  ctx.concatenate(xform)
  ctx.drawPDFPage(page)
  ctx.restoreGState()
  guard let img = ctx.makeImage() else { return nil }
  guard writeImageAtomically(img, to: outPath, format: format, quality: quality) else { return nil }
  return (pw, ph)
}

// MARK: - Operations

func handlePdfPage(_ req: [String: Any]) -> [String: Any] {
  guard let pdf = req["pdf"] as? String, !pdf.isEmpty,
        let out = req["out"] as? String, !out.isEmpty else {
    return ["ok": false, "error": "Missing pdf or out"]
  }
  guard let doc = pdfCache.open(pdf) else {
    return ["ok": false, "error": "Cannot open PDF"]
  }
  let total = doc.numberOfPages
  let reqPage = (req["page"] as? NSNumber)?.intValue ?? 1
  let target = max(1, min(reqPage, total))
  let side = CGFloat((req["side"] as? NSNumber)?.doubleValue ?? 2160.0)
  let format = (req["format"] as? String) == "png" ? "png" : "jpg"
  let quality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.90

  guard let sz = renderPdfPage(doc: doc, pageNum: target, maxSide: max(32, side), outPath: out, format: format == "png" ? "png" : "jpeg", quality: quality) else {
    return ["ok": false, "error": "Failed to render PDF page"]
  }
  return [
    "ok": true,
    "pages": total,
    "page": target,
    "path": out,
    "ext": format,
    "width": sz.width,
    "height": sz.height,
  ]
}

func handlePdfThumbs(_ req: [String: Any]) -> [String: Any] {
  guard let pdf = req["pdf"] as? String, !pdf.isEmpty,
        let dir = req["dir"] as? String, !dir.isEmpty else {
    return ["ok": false, "error": "Missing pdf or dir"]
  }
  // Open an independent CGPDFDocument so background thumbnails NEVER contend with interactive pdf_page
  guard let doc = CGPDFDocument(URL(fileURLWithPath: pdf) as CFURL), doc.numberOfPages > 0 else {
    return ["ok": false, "error": "Cannot open PDF"]
  }
  let total = doc.numberOfPages
  let maxPages = max(1, min(total, (req["max"] as? NSNumber)?.intValue ?? 200))
  let side = CGFloat((req["side"] as? NSNumber)?.doubleValue ?? 200.0)
  let format = (req["format"] as? String) == "png" ? "png" : "jpg"
  let quality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.80
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)

  var results = Array<[String: Any]?>(repeating: nil, count: maxPages)
  let resLock = NSLock()
  DispatchQueue.concurrentPerform(iterations: maxPages) { i in
    autoreleasepool {
      let pageNum = i + 1
      let outPath = "\(dir)/p\(pageNum).\(format)"
      if let sz = renderPdfPage(doc: doc, pageNum: pageNum, maxSide: max(32, side), outPath: outPath, format: format == "png" ? "png" : "jpeg", quality: quality) {
        let entry: [String: Any] = ["page": pageNum, "file": "p\(pageNum).\(format)", "width": sz.width, "height": sz.height]
        resLock.lock()
        results[i] = entry
        resLock.unlock()
      }
    }
  }
  let list = results.compactMap { $0 }
  return ["ok": true, "pages": total, "count": list.count, "ext": format, "thumbs": list]
}

func imagePixelSize(_ path: String) -> (width: Int, height: Int)? {
  let url = URL(fileURLWithPath: path)
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
        let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
        let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
        w > 0 && h > 0 else {
    return nil
  }
  return (w, h)
}

func handlePdfPagesBatch(_ req: [String: Any]) -> [String: Any] {
  guard let pdf = req["pdf"] as? String, !pdf.isEmpty,
        let dir = req["dir"] as? String, !dir.isEmpty,
        let prefix = req["prefix"] as? String, !prefix.isEmpty,
        let rawPages = req["pages"] as? [Any], !rawPages.isEmpty else {
    return ["ok": false, "error": "Missing pdf, dir, prefix or pages"]
  }
  // Independent CGPDFDocument so multi-core background prefetch has ZERO lock contention with interactive pdf_page
  guard let doc = CGPDFDocument(URL(fileURLWithPath: pdf) as CFURL), doc.numberOfPages > 0 else {
    return ["ok": false, "error": "Cannot open PDF"]
  }
  let total = doc.numberOfPages
  let side = CGFloat((req["side"] as? NSNumber)?.doubleValue ?? 2160.0)
  let format = (req["format"] as? String) == "png" ? "png" : "jpg"
  let quality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.90
  var seen = Set<Int>()
  var targets: [Int] = []
  for item in rawPages {
    let n = (item as? NSNumber)?.intValue ?? 0
    if n >= 1 && n <= total && !seen.contains(n) {
      seen.insert(n)
      targets.append(n)
      if targets.count >= 24 { break }
    }
  }
  if targets.isEmpty { return ["ok": true, "pages": total, "rendered": []] }
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)

  var results = Array<[String: Any]?>(repeating: nil, count: targets.count)
  let resLock = NSLock()
  DispatchQueue.concurrentPerform(iterations: targets.count) { i in
    autoreleasepool {
      let pageNum = targets[i]
      let outPath = "\(dir)/\(prefix)\(pageNum).\(format)"
      let sz: (width: Int, height: Int)?
      if FileManager.default.fileExists(atPath: outPath), let existing = imagePixelSize(outPath) {
        sz = existing
      } else {
        sz = renderPdfPage(doc: doc, pageNum: pageNum, maxSide: max(32, side), outPath: outPath, format: format == "png" ? "png" : "jpeg", quality: quality)
      }
      if let sz = sz {
        let entry: [String: Any] = ["page": pageNum, "path": outPath, "ext": format, "width": sz.width, "height": sz.height]
        resLock.lock()
        results[i] = entry
        resLock.unlock()
      }
    }
  }
  let rendered = results.compactMap { $0 }
  return ["ok": true, "pages": total, "rendered": rendered]
}

func handleQlPreview(_ req: [String: Any]) -> [String: Any] {
  guard let file = req["file"] as? String, !file.isEmpty,
        let out = req["out"] as? String, !out.isEmpty else {
    return ["ok": false, "error": "Missing file or out"]
  }
  guard FileManager.default.fileExists(atPath: file) else {
    return ["ok": false, "error": "File not found"]
  }
  let side = CGFloat((req["side"] as? NSNumber)?.doubleValue ?? 1600.0)
  let format = (req["format"] as? String) == "png" ? "png" : "jpg"
  let quality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.90
  let timeoutSec = max(0.5, min(15.0, (req["timeoutSec"] as? NSNumber)?.doubleValue ?? 4.0))

  let url = URL(fileURLWithPath: file)
  let qlReq = QLThumbnailGenerator.Request(
    fileAt: url,
    size: CGSize(width: side, height: side),
    scale: 1.0,
    representationTypes: .thumbnail
  )
  let sem = DispatchSemaphore(value: 0)
  var cgOut: CGImage?
  var errMsg: String?
  QLThumbnailGenerator.shared.generateBestRepresentation(for: qlReq) { rep, err in
    cgOut = rep?.cgImage
    if let err = err { errMsg = err.localizedDescription }
    sem.signal()
  }
  if sem.wait(timeout: .now() + timeoutSec) == .timedOut {
    QLThumbnailGenerator.shared.cancel(qlReq)
    return ["ok": false, "error": "QuickLook preview timed out"]
  }
  guard let img = cgOut else {
    return ["ok": false, "error": errMsg ?? "QuickLook produced no image"]
  }
  guard writeImageAtomically(img, to: out, format: format == "png" ? "png" : "jpeg", quality: quality) else {
    return ["ok": false, "error": "Failed to write QuickLook image"]
  }
  return ["ok": true, "path": out, "ext": format, "width": img.width, "height": img.height]
}

func handleImgConvert(_ req: [String: Any]) -> [String: Any] {
  guard let file = req["file"] as? String, !file.isEmpty,
        let out = req["out"] as? String, !out.isEmpty else {
    return ["ok": false, "error": "Missing file or out"]
  }
  let url = URL(fileURLWithPath: file)
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
    return ["ok": false, "error": "Cannot decode image"]
  }
  let maxSide = (req["maxSide"] as? NSNumber)?.intValue ?? 0
  let format = (req["format"] as? String) == "jpg" ? "jpg" : "png"
  let cgImg: CGImage?
  if maxSide > 0 {
    let opts: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxSide,
    ]
    cgImg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary)
  } else {
    let opts: [CFString: Any] = [kCGImageSourceShouldCacheImmediately: true]
    cgImg = CGImageSourceCreateImageAtIndex(src, 0, opts as CFDictionary)
  }
  guard let img = cgImg else {
    return ["ok": false, "error": "Failed to extract image frame"]
  }
  guard writeImageAtomically(img, to: out, format: format == "png" ? "png" : "jpeg", quality: 0.90) else {
    return ["ok": false, "error": "Failed to encode image"]
  }
  return ["ok": true, "path": out, "ext": format, "width": img.width, "height": img.height]
}

// MARK: - Concurrent Dual-Queue NDJSON Loop (Zero Head-of-Line Blocking)

let stdout = FileHandle.standardOutput
let emitLock = NSLock()
let interactiveQueue = DispatchQueue(label: "herdr.docrender.interactive", qos: .userInteractive, attributes: .concurrent)
let backgroundQueue = DispatchQueue(label: "herdr.docrender.background", qos: .utility, attributes: .concurrent)
let activeGroup = DispatchGroup()

func emit(_ obj: [String: Any]) {
  if var data = try? JSONSerialization.data(withJSONObject: obj) {
    data.append(0x0A)
    emitLock.lock()
    stdout.write(data)
    emitLock.unlock()
  }
}

while let line = readLine(strippingNewline: true) {
  let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { continue }
  guard let data = trimmed.data(using: .utf8),
        let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
    emit(["ok": false, "error": "Invalid JSON"])
    continue
  }
  let id = req["id"]
  let op = (req["op"] as? String) ?? ""
  if op == "quit" {
    var res: [String: Any] = ["ok": true]
    if let id = id { res["id"] = id }
    emit(res)
    exit(0)
  }
  if op == "ping" {
    var res: [String: Any] = ["ok": true, "pid": Int(ProcessInfo.processInfo.processIdentifier)]
    if let id = id { res["id"] = id }
    emit(res)
    continue
  }
  let q = (op == "pdf_thumbs" || op == "pdf_pages_batch" || op == "ql_preview") ? backgroundQueue : interactiveQueue
  activeGroup.enter()
  q.async {
    defer { activeGroup.leave() }
    autoreleasepool {
      var res: [String: Any]
      switch op {
      case "pdf_page":
        res = handlePdfPage(req)
      case "pdf_thumbs":
        res = handlePdfThumbs(req)
      case "pdf_pages_batch":
        res = handlePdfPagesBatch(req)
      case "ql_preview":
        res = handleQlPreview(req)
      case "img_convert":
        res = handleImgConvert(req)
      default:
        res = ["ok": false, "error": "Unknown op: \(op)"]
      }
      if let id = id { res["id"] = id }
      emit(res)
    }
  }
}
activeGroup.wait()
