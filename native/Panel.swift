import AppKit
import WebKit

// This host keeps a warm palette window with an idle timeout. Chrome owns all browser data.
typealias Packet = [String: Any]
func readBytes(_ count: Int) -> Data? {
    var data = Data()
    while data.count < count {
        guard let part = try? FileHandle.standardInput.read(upToCount: count - data.count),
              !part.isEmpty else { return nil }
        data.append(part)
    }
    return data
}
func receive() -> Packet? {
    guard let prefix = readBytes(4) else { return nil }
    let length = prefix.withUnsafeBytes { Int(UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self))) }
    guard length > 0, length <= 64 * 1024 * 1024, let data = readBytes(length) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? Packet
}
func send(_ message: Packet) {
    guard let data = try? JSONSerialization.data(withJSONObject: message), data.count < 1_000_000 else { exit(1) }
    var size = UInt32(data.count).littleEndian
    var packet = Data(bytes: &size, count: 4)
    packet.append(data)
    do { try FileHandle.standardOutput.write(contentsOf: packet) } catch { exit(0) }
}
final class SearchPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    // Accessory apps have no Edit menu to dispatch the standard text commands.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           let key = event.charactersIgnoringModifiers,
           let action = ["a":"selectAll:", "c":"copy:", "v":"paste:", "x":"cut:", "z":"undo:"][key],
           NSApp.sendAction(NSSelectorFromString(action), to: nil, from: self) { return true }
        return super.performKeyEquivalent(with: event)
    }
}

let resources = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Resources/Panel")
let origin = "yexu://panel"
let files = ["/popup.html":"text/html", "/popup.css":"text/css", "/popup.js":"text/javascript",
             "/result-labels.mjs":"text/javascript", "/icons/ui.svg":"image/svg+xml"]
final class Surface: NSObject, WKURLSchemeHandler, WKScriptMessageHandlerWithReply, WKNavigationDelegate, NSWindowDelegate {
    var web: WKWebView!
    var window: SearchPanel!
    var callbacks: [Int: (Any?, String?) -> Void] = [:]
    var assetCache: [String: Data] = [:]
    var idleWork: DispatchWorkItem?
    var blurWork: DispatchWorkItem?
    var serial = 0
    var presented = false

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "panel", let mime = files[url.path] else {
            task.didFailWithError(URLError(.resourceUnavailable)); return
        }
        let data: Data
        if let cached = assetCache[url.path] {
            data = cached
        } else if let loaded = try? Data(contentsOf: resources.appendingPathComponent(String(url.path.dropFirst()))) {
            assetCache[url.path] = loaded
            data = loaded
        } else {
            task.didFailWithError(URLError(.resourceUnavailable)); return
        }
        task.didReceive(URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        decisionHandler(action.targetFrame?.isMainFrame == true && url?.scheme == "yexu" &&
                        url?.host == "panel" && url?.path == "/popup.html" ? .allow : .cancel)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { exit(1) }
    func cancelIdle() {
        idleWork?.cancel()
        idleWork = nil
    }
    func scheduleIdle() {
        cancelIdle()
        let work = DispatchWorkItem { [weak self] in
            if self?.presented != true { exit(0) }
        }
        idleWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 300, execute: work)
    }
    func drainCallbacks() {
        let pending = callbacks
        callbacks.removeAll()
        for (_, callback) in pending {
            callback(nil, "面板已关闭")
        }
    }
    func hidePanel(notify: Bool = true) {
        blurWork?.cancel()
        blurWork = nil
        presented = false
        drainCallbacks()
        window.orderOut(nil)
        if notify {
            send(["op": "hidden"])
        }
        scheduleIdle()
    }
    @objc func applicationLostFocus(_ notification: Notification) {
        // Input-method candidate windows and native menus may briefly own key status.
        guard presented else { return }
        blurWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.presented, !NSApp.isActive else { return }
            self.hidePanel(notify: true)
        }
        blurWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.18, execute: work)
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.host == "panel",
              let body = message.body as? Packet, let op = body["method"] as? String else {
            replyHandler(nil, "无效的面板请求"); return
        }
        if op == "ready" {
            present()
            send(["op": "ready", "reusable": true])
            replyHandler(true, nil)
        } else if op == "dismiss" {
            replyHandler(true, nil)
            hidePanel(notify: true)
        } else {
            serial += 1
            callbacks[serial] = replyHandler
            send(["op": "request", "id": serial, "request": body])
        }
    }
    func present() {
        cancelIdle()
        blurWork?.cancel()
        blurWork = nil
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        presented = true
        web.evaluateJavaScript("document.getElementById('query').focus()")
    }
    func panelRect(from packet: Packet) -> NSRect? {
        guard let xNum = packet["left"] as? NSNumber,
              let yNum = packet["top"] as? NSNumber,
              let wNum = packet["width"] as? NSNumber,
              let hNum = packet["height"] as? NSNumber else { return nil }
        let x = CGFloat(xNum.doubleValue), y = CGFloat(yNum.doubleValue)
        let w = CGFloat(wNum.doubleValue), h = CGFloat(hNum.doubleValue)
        let width = min(w, 768), height = min(h, 504)
        let maxY = NSScreen.screens.first?.frame.maxY ?? 0
        return NSRect(x: x + (w - width) / 2, y: maxY - y - (h + height) / 2, width: width, height: height)
    }
    func handle(_ msg: Packet) {
        switch msg["op"] as? String {
        case "reply":
            if let id = (msg["id"] as? NSNumber)?.intValue, let callback = callbacks.removeValue(forKey: id) {
                callback(msg["value"], msg["error"] as? String)
            }
        case "show":
            cancelIdle()
            blurWork?.cancel()
            blurWork = nil
            presented = false
            drainCallbacks()
            window.orderOut(nil)
            if let rect = panelRect(from: msg) {
                window.setFrame(rect, display: true)
            }
            web.load(URLRequest(url: URL(string: origin + "/popup.html?mode=native")!))
        case "hide":
            hidePanel(notify: false)
        case "focus":
            present()
        case "changed":
            if presented {
                web.evaluateJavaScript("window.dispatchEvent(new Event('yexu-changed'))")
            }
        default: break
        }
    }
    func setup(_ start: Packet) throws {
        guard let rect = panelRect(from: start) else { exit(1) }
        window = SearchPanel(contentRect:rect, styleMask:.borderless, backing:.buffered, defer:false)
        window.delegate = self
        NotificationCenter.default.addObserver(self, selector: #selector(applicationLostFocus(_:)),
                                               name: NSApplication.didResignActiveNotification, object: NSApp)
        window.level = .floating
        window.collectionBehavior = [.moveToActiveSpace,.fullScreenAuxiliary]
        window.backgroundColor = .clear
        window.isOpaque = false
        window.hasShadow = true
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(self, forURLScheme:"yexu")
        config.userContentController.addScriptMessageHandler(self, contentWorld:.page, name:"page")
        let bridge = try String(contentsOf:resources.appendingPathComponent("panel-bridge.js"), encoding:.utf8)
        config.userContentController.addUserScript(WKUserScript(source:bridge,injectionTime:.atDocumentStart,forMainFrameOnly:true))
        web = WKWebView(frame:NSRect(origin:.zero,size:rect.size), configuration:config)
        web.navigationDelegate = self
        web.wantsLayer = true
        web.layer?.cornerRadius = 16
        web.layer?.borderWidth = 1
        web.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.45).cgColor
        web.layer?.masksToBounds = true
        window.contentView = web
        web.load(URLRequest(url:URL(string:origin+"/popup.html?mode=native")!))
    }
}

guard CommandLine.arguments.count > 1, CommandLine.arguments[1].hasPrefix("chrome-extension://"),
      let start = receive(), start["op"] as? String == "show", (start["version"] as? NSNumber)?.intValue == 1 else { exit(1) }
signal(SIGPIPE,SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let surface = Surface()
try surface.setup(start)
DispatchQueue.global(qos:.userInitiated).async {
    while let msg = receive() { DispatchQueue.main.async { surface.handle(msg) } }
    DispatchQueue.main.async { exit(0) }
}
app.run()
