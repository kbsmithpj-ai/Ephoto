// What Ephoto relies on when everything is made bigger, asked of this Mac's own WebKit: layout and clicks follow pageZoom, a resize event says so.
import Cocoa
import WebKit

final class Check: NSObject, WKNavigationDelegate {
    let window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 1000, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
    let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1000, height: 600))

    func start() {
        web.navigationDelegate = self
        window.contentView!.addSubview(web)
        window.makeKeyAndOrderFront(nil)
        web.loadHTMLString("""
        <style>#a { position: fixed; inset: 0 0 0 300px }</style><div id="a"></div>
        <script>let resizes = 0, x = 0; onresize = () => resizes++; onpointerdown = (e) => { x = Math.round(e.clientX) }</script>
        """, baseURL: nil)
    }
    func webView(_: WKWebView, didFinish _: WKNavigation!) {
        web.pageZoom = 2
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { // 800 of 1000 points across
                self.window.sendEvent(NSEvent.mouseEvent(with: type, location: NSPoint(x: 800, y: 300), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                         windowNumber: self.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.finish() }
        }
    }
    func finish() {
        web.evaluateJavaScript("""
        (() => { const r = a.getBoundingClientRect(); return `inner ${innerWidth}, left ${r.left}, width ${r.width}, narrow ${matchMedia('(max-width: 699px)').matches}, resized ${resizes > 0}, click ${x} | devicePixelRatio ${devicePixelRatio}` })()
        """) { said, error in
            let s = said as? String ?? "\(String(describing: error))", ok = s.hasPrefix("inner 500, left 300, width 200, narrow true, resized true, click 400 ")
            print("::\(ok ? "notice" : "error")::WebKit at twice the size, screen scale \(self.window.backingScaleFactor): \(s)")
            exit(ok ? 0 : 1)
        }
    }
}
let app = NSApplication.shared, check = Check()
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
check.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { print("::error::WebKit didn’t answer"); exit(1) }
app.run()
