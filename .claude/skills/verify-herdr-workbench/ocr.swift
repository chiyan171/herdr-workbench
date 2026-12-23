// Finds text in a PNG with Apple's on-device recognizer.
// ocr <file.png> [text] prints one JSON line per match, positions in image pixels: {"h","t","w","x","y"}, x/y = centre.
import AppKit
import Vision

let args = CommandLine.arguments
guard args.count >= 2,
      let src = NSImage(contentsOfFile: args[1])?.cgImage(forProposedRect: nil, context: nil, hints: nil)
else { FileHandle.standardError.write(Data("usage: ocr <file.png> [text]\n".utf8)); exit(2) }
let query = args.count > 2 ? args[2] : nil

// 11px UI text at 1x is too small for the recognizer; at 3x it reads.
let k = 3, w = src.width, h = src.height
let ctx = CGContext(data: nil, width: w * k, height: h * k, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
ctx.interpolationQuality = .high
ctx.draw(src, in: CGRect(x: 0, y: 0, width: w * k, height: h * k))

let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
req.recognitionLanguages = ["zh-Hans", "en-US"]
try VNImageRequestHandler(cgImage: ctx.makeImage()!).perform([req])

for o in req.results ?? [] {
  guard let c = o.topCandidates(1).first else { continue }
  var box = o.boundingBox
  if let q = query {
    // Neighbouring labels often come back as one line, so take the box of the matched words only.
    guard let r = c.string.range(of: q, options: [.caseInsensitive, .widthInsensitive]) else { continue }
    if let b = try? c.boundingBox(for: r)?.boundingBox { box = b }
  }
  let row: [String: Any] = ["t": c.string, "x": Int(box.midX * Double(w)), "y": Int((1 - box.midY) * Double(h)),
                            "w": Int(box.width * Double(w)), "h": Int(box.height * Double(h))]
  print(String(data: try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]), encoding: .utf8)!)
}
