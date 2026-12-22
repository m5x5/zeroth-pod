// Run while `pnpm vite preview` serves the app:
//   swiftc -swift-version 5 -o /tmp/zeroth-wktest e2e/wkwebview.swift && /tmp/zeroth-wktest write && /tmp/zeroth-wktest read
import AppKit
import WebKit
// Real WKWebView, hidden. Phase "write": store data and test the lock with a second view.
// Phase "read" (a new process): the data must still be there.
let phase = CommandLine.arguments[1]
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
func view() -> WKWebView {
  let c = WKWebViewConfiguration(); c.websiteDataStore = .default()
  let v = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 750), configuration: c)
  v.load(URLRequest(url: URL(string: "http://localhost:5199/")!)); return v
}
let wait = """
for (let i = 0; i < 100; i++) { const p = window.zeroth?.phase?.name; if (p === 'ready' || p === 'failed' || document.querySelector('nav')) break; await new Promise(r => setTimeout(r, 100)); }
"""
func js(_ v: WKWebView, _ s: String) async -> String {
  do { return "\(try await v.callAsyncJavaScript(s, arguments: [:], in: nil, contentWorld: .page) ?? "nil")" } catch { return "ERROR \(error)" }
}
var keep: [WKWebView] = []
Task { @MainActor in
  let a = view(); keep.append(a)
  try? await Task.sleep(for: .seconds(2))
  print(phase, "first view:", await js(a, wait + "return JSON.stringify([zeroth.phase, zeroth.pod?.storage, zeroth.pod?.load, typeof showDirectoryPicker])"))
  if phase == "write" {
    print("put:", await js(a, "const r = await fetch('/pod/wk/a.ttl', {method:'PUT', headers:{'content-type':'text/turtle'}, body:'<#a> <http://ex/p> \"kept\" .'}); return r.status"))
    print("file in OPFS:", await js(a, "const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('zeroth-pod')).getDirectoryHandle('wk'); return await (await (await d.getFileHandle('a.ttl')).getFile()).text()"))
    let b = view(); keep.append(b)
    try? await Task.sleep(for: .seconds(3))
    print("second view:", await js(b, wait + "return JSON.stringify(zeroth.phase)"))
    print("first closes:", await js(a, "await zeroth.pod.close(); return 'ok'"))
    b.reload(); try? await Task.sleep(for: .seconds(2))
    print("second after reload:", await js(b, wait + "return JSON.stringify(zeroth.phase)"))
  } else {
    print("get:", await js(a, "const r = await fetch('/pod/wk/a.ttl'); return r.status + ' ' + await r.text()"))
    print("delete:", await js(a, "return (await fetch('/pod/wk/a.ttl', {method:'DELETE'})).status"))
  }
  exit(0)
}
app.run()
