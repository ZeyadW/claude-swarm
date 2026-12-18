import AppKit
import Foundation

// macOS can receive an iPhone image as only a public.file-url pointing into
// Universal Clipboard's staging area. Turn that URL into image data so apps
// such as Claude Swarm and Codex can paste it normally.
let remoteType = NSPasteboard.PasteboardType("com.apple.is-remote-clipboard")
let pasteboard = NSPasteboard.general
var lastChange = pasteboard.changeCount

func log(_ message: String) {
    let timestamp = ISO8601DateFormatter().string(from: Date())
    FileHandle.standardError.write("[\(timestamp)] \(message)\n".data(using: .utf8)!)
}

func repairPasteboardIfNeeded() {
    guard pasteboard.types?.contains(remoteType) == true else { return }
    guard (pasteboard.readObjects(forClasses: [NSImage.self], options: nil)?.isEmpty ?? true) else { return }
    guard let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: nil) as? [URL],
          let url = urls.first else { return }
    guard FileManager.default.fileExists(atPath: url.path) else {
        log("staged file missing: \(url.path)")
        return
    }
    guard let data = try? Data(contentsOf: url), let image = NSImage(data: data) else {
        log("staged file is unreadable or not an image: \(url.path)")
        return
    }

    var pngData: Data? = url.pathExtension.lowercased() == "png" ? data : nil
    if pngData == nil, let tiff = image.tiffRepresentation,
       let bitmap = NSBitmapImageRep(data: tiff) {
        pngData = bitmap.representation(using: .png, properties: [:])
    }
    guard let pngData else {
        log("could not encode PNG: \(url.path)")
        return
    }

    let item = NSPasteboardItem()
    item.setData(pngData, forType: .png)
    if let tiff = image.tiffRepresentation { item.setData(tiff, forType: .tiff) }
    pasteboard.clearContents()
    pasteboard.writeObjects([item])
    lastChange = pasteboard.changeCount
    log("converted \(url.lastPathComponent) (\(pngData.count) bytes)")
}

log("uclipfix started")
Timer.scheduledTimer(withTimeInterval: 0.03, repeats: true) { _ in
    let change = pasteboard.changeCount
    guard change != lastChange else { return }
    lastChange = change
    repairPasteboardIfNeeded()
}
RunLoop.main.run()
