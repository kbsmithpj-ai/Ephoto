// Ephoto.app: a window around the Ephoto server that lives in this bundle (Contents/Resources/program).
// It starts the server through start.sh, shows its messages while it gets ready, then shows the page it serves.
// The server watches our end of a pipe and stops when we do, even after a crash.
import Cocoa
import WebKit

final class Ephoto: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuItemValidation, WKNavigationDelegate, WKUIDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1500, height: 950),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    private let status = NSTextField(wrappingLabelWithString: "Starting Ephoto…")
    private let spinner = NSProgressIndicator()
    private var web: WKWebView?
    private let server = Process(), input = Pipe(), output = Pipe()
    private var unread = Data(), said: [String] = [], quitting = false
    private var busy: NSObjectProtocol?
    private let log = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/Ephoto.log")

    func applicationDidFinishLaunching(_: Notification) {
        NSApp.mainMenu = menu()
        // exports keep their speed while another app is in front
        busy = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Editing photos")
        showWindow()
        startServer()
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: window
    private func showWindow() {
        window.title = "Ephoto"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 900, height: 600)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(white: 0.105, alpha: 1)
        window.titlebarAppearsTransparent = true
        window.collectionBehavior = .fullScreenPrimary
        window.center()
        window.setFrameAutosaveName("main")
        spinner.style = .spinning
        spinner.startAnimation(nil)
        status.alignment = .center
        status.textColor = .secondaryLabelColor
        status.preferredMaxLayoutWidth = 520
        let stack = NSStackView(views: [spinner, status])
        stack.orientation = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: window.contentView!.centerXAnchor),
                                     stack.centerYAnchor.constraint(equalTo: window.contentView!.centerYAnchor)])
        window.makeKeyAndOrderFront(nil)
    }

    private func showPage(_ url: URL) {
        let c = WKWebViewConfiguration()
        c.preferences.isElementFullscreenEnabled = true
        if #available(macOS 14.0, *) { c.preferences.inactiveSchedulingPolicy = .none }
        let w = WKWebView(frame: window.contentView!.bounds, configuration: c)
        w.autoresizingMask = [.width, .height]
        w.navigationDelegate = self
        w.uiDelegate = self
        w.underPageBackgroundColor = window.backgroundColor
        w.pageZoom = shownSize
        w.alphaValue = 0 // until the page is there: an empty one is white
        window.contentView!.addSubview(w)
        w.load(URLRequest(url: url))
        web = w
    }

    // MARK: size of text and tools
    private let sizes: [CGFloat] = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
    private var size: CGFloat {
        get { let s = UserDefaults.standard.double(forKey: "size"); return s >= sizes.first! && s <= sizes.last! ? s : 1 }
        set { UserDefaults.standard.set(Double(newValue), forKey: "size"); showSize() }
    }
    /// the tools need 480 x 250: in a smaller window everything is shown a little smaller than asked, until there is room again
    private var largest: CGFloat { let v = window.contentView!.bounds; return max(1, min(v.width / 480, v.height / 250)) }
    private var shownSize: CGFloat { min(size, largest) }
    private func showSize() { web?.pageZoom = shownSize; tellPixels() }
    func windowDidResize(_: Notification) { if let web, abs(web.pageZoom - shownSize) > 0.001 { showSize() } }
    private var bigger: CGFloat? { sizes.first { $0 > shownSize + 0.01 && $0 <= largest } }
    private var smaller: CGFloat? { sizes.last { $0 < shownSize - 0.01 } }
    @objc private func makeBigger(_: Any?) { if let bigger { size = bigger } }
    @objc private func makeSmaller(_: Any?) { if let smaller { size = smaller } }
    @objc private func makeNormal(_: Any?) { size = 1 }
    func validateMenuItem(_ i: NSMenuItem) -> Bool {
        switch i.action {
        case #selector(makeBigger): return web != nil && bigger != nil
        case #selector(makeSmaller): return web != nil && smaller != nil
        case #selector(makeNormal): return web != nil && size != 1
        default: return true
        }
    }
    /// WebKit doesn't count pageZoom in devicePixelRatio, and the page needs the real figure to draw photos sharp (web/src/ui/pixels.ts)
    private func tellPixels() {
        web?.evaluateJavaScript("window.ephotoPixels = \(Double(window.backingScaleFactor * shownSize)); window.dispatchEvent(new Event('resize'))")
    }
    func windowDidChangeBackingProperties(_: Notification) { tellPixels() } // moved to another screen

    // MARK: server
    private func startServer() {
        let files = FileManager.default
        let support = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Ephoto")
        let caches = files.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Ephoto")
        try? files.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
        files.createFile(atPath: log.path, contents: nil)
        let logFile = try? FileHandle(forWritingTo: log)
        server.executableURL = URL(fileURLWithPath: "/bin/bash")
        server.arguments = [Bundle.main.resourceURL!.appendingPathComponent("program/start.sh").path, "--no-browser", "--stop-with-stdin"]
        server.environment = ProcessInfo.processInfo.environment.merging(
            ["EPHOTO_PARTS": support.path, "PYTHONPYCACHEPREFIX": caches.appendingPathComponent("pycache").path, "PYTHONUTF8": "1"]) { $1 }
        server.standardInput = input
        server.standardOutput = output
        server.standardError = output
        output.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            if d.isEmpty { h.readabilityHandler = nil; return }
            logFile?.write(d)
            DispatchQueue.main.async { self.heard(d) }
        }
        server.terminationHandler = { _ in DispatchQueue.main.async { self.serverStopped() } }
        do { try server.run() } catch { fail("Ephoto couldn’t start.", error.localizedDescription) }
    }

    private func heard(_ d: Data) {
        unread.append(d)
        while let end = unread.firstIndex(of: 10) {
            let line = String(decoding: unread[unread.startIndex..<end], as: UTF8.self).trimmingCharacters(in: .whitespaces)
            unread.removeSubrange(unread.startIndex...end)
            if line.isEmpty { continue }
            said.append(line)
            if web != nil { continue }
            if let r = line.range(of: #"http://127\.0\.0\.1:\d+/"#, options: .regularExpression) { showPage(URL(string: String(line[r]))!) }
            else { status.stringValue = line }
        }
    }

    private func serverStopped() {
        if quitting { return NSApp.reply(toApplicationShouldTerminate: true) }
        if web != nil && server.terminationStatus == 0 { return } // another Ephoto was already serving this library
        fail(web == nil ? "Ephoto couldn’t start." : "Ephoto’s engine stopped. Your saved edits are safe.", said.suffix(4).joined(separator: "\n"))
    }

    private func fail(_ what: String, _ why: String) {
        let a = NSAlert()
        a.messageText = what
        a.informativeText = "\(why)\n\nDetails: \(log.path)"
        a.addButton(withTitle: "Try Again")
        a.addButton(withTitle: "Quit")
        if a.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: { $0.createsNewApplicationInstance = true; return $0 }(NSWorkspace.OpenConfiguration())) { _, _ in
                DispatchQueue.main.async { exit(0) }
            }
        } else { exit(0) }
    }

    // MARK: quitting: let the page save, then the server finish
    func windowShouldClose(_: NSWindow) -> Bool { NSApp.terminate(nil); return false }

    func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
        if quitting { return .terminateLater }
        quitting = true
        var stopped = false
        let stop = {
            if stopped { return }
            stopped = true
            if !self.server.isRunning { return NSApp.reply(toApplicationShouldTerminate: true) }
            try? self.input.fileHandleForWriting.close()
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { self.server.terminate(); NSApp.reply(toApplicationShouldTerminate: true) }
        }
        guard let web else { stop(); return .terminateLater }
        web.callAsyncJavaScript("await window.ephotoSave?.(); return true", in: nil, in: .page) { _ in stop() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: stop)
        return .terminateLater
    }

    func webView(_ w: WKWebView, didFinish _: WKNavigation!) {
        tellPixels()
        w.alphaValue = 1
        window.makeFirstResponder(w)
    }

    // MARK: what a page may ask of its browser
    func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, url.scheme?.hasPrefix("http") == true, url.host != "127.0.0.1" else { return decisionHandler(.allow) }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }
    func webView(_: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame _: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = p.allowsMultipleSelection
        panel.canChooseDirectories = p.allowsDirectories
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) { w.reload() }

    // MARK: menu bar
    private func menu() -> NSMenu {
        let bar = NSMenu()
        func add(_ title: String, _ items: [(String, Selector, String)?]) {
            let m = NSMenu(title: title), holder = NSMenuItem()
            for i in items { m.addItem(i.map { NSMenuItem(title: $0.0, action: $0.1, keyEquivalent: $0.2) } ?? .separator()) }
            holder.submenu = m
            bar.addItem(holder)
            if title == "Window" { NSApp.windowsMenu = m }
        }
        add("Ephoto", [("About Ephoto", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""), nil,
                       ("Hide Ephoto", #selector(NSApplication.hide(_:)), "h"), nil, ("Quit Ephoto", #selector(NSApplication.terminate(_:)), "q")])
        add("Edit", [("Undo", Selector(("undo:")), "z"), ("Redo", Selector(("redo:")), "Z"), nil, ("Cut", #selector(NSText.cut(_:)), "x"),
                     ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])
        add("View", [("Bigger Text and Tools", #selector(makeBigger), "+"), ("Bigger Text and Tools", #selector(makeBigger), "="),
                     ("Smaller Text and Tools", #selector(makeSmaller), "-"), ("Normal Size", #selector(makeNormal), "0"), nil]) // macOS adds Enter Full Screen here
        // + needs Shift on many keyboards; the same key without it works too, unseen
        let plain = bar.items.last!.submenu!.items[1]
        plain.isHidden = true
        plain.allowsKeyEquivalentWhenHidden = true
        add("Window", [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), ("Zoom", #selector(NSWindow.performZoom(_:)), ""),
                       ("Close", #selector(NSWindow.performClose(_:)), "w")])
        return bar
    }
}

let app = NSApplication.shared
let ephoto = Ephoto()
app.delegate = ephoto
app.setActivationPolicy(.regular)
app.run()
