// Drops a folder on the real page the way Finder does, in this Mac's own WebKit, and adds it.
//   drop-check http://127.0.0.1:8720/ <folder with one new photo>
import Cocoa
import WebKit

/** what AppKit hands a view while files from Finder are over it */
final class FinderDrag: NSObject, NSDraggingInfo {
    let window: NSWindow, point: NSPoint, files = NSPasteboard(name: .drag)
    init(_ url: URL, over window: NSWindow, at point: NSPoint) {
        self.window = window
        self.point = point
        super.init()
        files.clearContents()
        files.writeObjects([url as NSURL])
    }
    var draggingDestinationWindow: NSWindow? { window }
    var draggingSourceOperationMask: NSDragOperation { [.copy, .generic, .link] }
    var draggingLocation: NSPoint { point }
    var draggedImageLocation: NSPoint { point }
    var draggedImage: NSImage? { nil }
    var draggingPasteboard: NSPasteboard { files }
    var draggingSource: Any? { nil }
    var draggingSequenceNumber: Int { 1 }
    var draggingFormation = NSDraggingFormation.default
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1
    var springLoadingHighlight: NSSpringLoadingHighlight { .none }
    func slideDraggedImage(to _: NSPoint) {}
    override func namesOfPromisedFilesDropped(atDestination _: URL) -> [String]? { nil }
    func resetSpringLoading() {}
    func enumerateDraggingItems(options _: NSDraggingItemEnumerationOptions, for _: NSView?, classes _: [AnyClass], searchOptions _: [NSPasteboard.ReadingOptionKey: Any],
                                using _: @escaping (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
}

final class Check: NSObject {
    let window = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 1200, height: 760), styleMask: [.titled], backing: .buffered, defer: false)
    let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 760))
    let page = URL(string: CommandLine.arguments[1])!, folder = URL(fileURLWithPath: CommandLine.arguments[2])
    var drag: FinderDrag?

    func start() {
        window.contentView!.addSubview(web)
        window.makeKeyAndOrderFront(nil)
        web.load(URLRequest(url: page))
        until("the Library to show where to drop photos", "!!document.querySelector('.panel.left .drop-here')") { self.hover() }
    }
    func hover() {
        let d = FinderDrag(folder, over: window, at: NSPoint(x: 600, y: 380)), view: NSDraggingDestination = web
        drag = d
        _ = view.draggingEntered?(d)
        after(0.5) { _ = view.draggingUpdated?(d) }
        until("the page to notice the files over it", "!!document.querySelector('.dropzone')") {
            _ = view.draggingUpdated?(d)
            self.after(0.5) {
                let taken = view.draggingUpdated?(d) ?? [], ready = view.prepareForDragOperation?(d) ?? true, done = view.performDragOperation?(d) ?? false
                print("drop: operation \(taken.rawValue), prepared \(ready), performed \(done), types \(d.files.types?.map(\.rawValue) ?? [])")
                view.concludeDragOperation?(d)
                self.until("the page to ask for a folder name, with the dropped folder's filled in",
                           "document.querySelector('.drop-form input')?.value === '\(self.folder.lastPathComponent)' && document.querySelector('dialog[open] h2').innerText === 'Add 1 photo'") { self.add() }
            }
        }
    }
    func add() {
        web.evaluateJavaScript("document.querySelector('dialog[open] footer .btn-primary').click()")
        until("the photo to be added", "/1 photo added/.test(document.querySelector('.toasts')?.innerText) && !!document.querySelector('.cell.picked')") {
            print("::notice::a folder dropped the way Finder does it was added")
            exit(0)
        }
    }
    func after(_ s: Double, _ then: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + s, execute: then) }
    func until(_ what: String, _ js: String, tries: Int = 80, _ then: @escaping () -> Void) {
        web.evaluateJavaScript("(() => { try { return \(js) } catch { return false } })()") { yes, _ in
            if yes as? Bool == true { return then() }
            if tries > 0 { return self.after(0.25) { self.until(what, js, tries: tries - 1, then) } }
            self.web.evaluateJavaScript("document.body.innerText.slice(0, 600)") { text, error in
                print("::error::Gave up waiting: \(what). The page says: \((text as? String ?? String(describing: error)).replacingOccurrences(of: "\n", with: " / "))")
                exit(1)
            }
        }
    }
}
let app = NSApplication.shared, check = Check()
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
check.start()
app.run()
