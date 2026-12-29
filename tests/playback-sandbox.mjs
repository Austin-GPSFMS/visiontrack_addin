/**
 * Loads the PRODUCTION bundle (dist/camera-playback.js) the way MyGeotab's map
 * add-in iframe does: `geotab` frozen, `geotab.addin` a set-trapped Proxy, the
 * entry called at load with a stub `service` and a panel element that is NOT
 * on screen. Nothing may be asked of MyGeotab or the camera service until the
 * panel is shown. Run after `npm run build`:  node tests/playback-sandbox.mjs
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const js = readFileSync(path.join(root, "dist/camera-playback.js"));
const css = readFileSync(path.join(root, "dist/camera-playback.css"));
const inner = `<!doctype html><html><head><link rel="stylesheet" href="/a.css"><script>
  window.__r = { errors: [], calls: [], fetches: [], pageGets: 0 };
  window.onerror = (m) => window.__r.errors.push(String(m));
  window.addEventListener("unhandledrejection", (e) => window.__r.errors.push(String(e.reason && e.reason.stack || e.reason)));
  window.fetch = (u) => { window.__r.fetches.push(String(u)); return Promise.resolve(new Response(JSON.stringify({ paired: false, canLiveView: false, camera: null, channels: [], footage: [] }), { status: 200, headers: { "Content-Type": "application/json" } })); };
  const store = {};
  window.geotab = Object.freeze({ addin: new Proxy({}, { set: (t, k, v) => { t[k] = v; store[k] = v; return true; } }) });
  window.__store = store;
</script><script src="/a.js"></script></head><body><div id="host" style="display:none"><div id="elt"></div></div><script>
  const r = window.__r, noop = () => {}, p = (v) => Promise.resolve(v);
  r.keys = Object.keys(window.__store);
  try { window.geotab.addin = {}; r.assignThrew = false; } catch (e) { r.assignThrew = true; }
  const el = () => { const e = { change: () => e, remove: noop, isRemoved: () => false, attach: () => e, detach: () => e }; return e; };
  const service = {
    api: { call: (m, q) => { r.calls.push(m + " " + q.typeName); return p([]); }, multiCall: () => p([]), getSession: () => p({ database: "demo", userName: "u@example.com", sessionId: "s", domain: "x" }) },
    canvas: { marker: () => el(), clear: noop },
    events: { attach: noop, detach: noop },
    map: { setBounds: () => p(true), getBounds: () => p({ sw: { lat: 0, lng: 0 }, ne: { lat: 1, lng: 1 } }), attach: noop, detach: noop },
    tooltip: { showAt: noop, hide: noop },
    localStorage: { set: () => p(true), get: () => p(""), remove: () => p(true) },
    page: { get: () => { r.pageGets++; return p({ devices: ["b1"], dateRange: { startDate: new Date(Date.now() - 86400000).toISOString(), endDate: new Date().toISOString() } }); }, attach: noop, detach: noop, active: false },
  };
  try { window.__store[r.keys[0]](document.getElementById("elt"), service, Object.freeze({})); r.called = true; } catch (e) { r.callError = String(e.stack || e); }
  setTimeout(() => { r.hidden = { calls: r.calls.length, fetches: r.fetches.length, pageGets: r.pageGets }; document.getElementById("host").style.display = "block"; }, 1600);
  setTimeout(() => { r.panel = document.getElementById("elt").innerText; r.done = true; }, 3600);
</script></body></html>`;
const server = http.createServer((req, res) => {
  if (req.url === "/a.js") { res.setHeader("Content-Type", "application/javascript"); res.end(js); }
  else if (req.url === "/a.css") { res.setHeader("Content-Type", "text/css"); res.end(css); }
  else if (req.url === "/inner.html") { res.setHeader("Content-Type", "text/html"); res.end(inner); }
  else { res.setHeader("Content-Type", "text/html"); res.end(`<!doctype html><body><iframe id="f" sandbox="allow-scripts allow-popups allow-same-origin allow-forms allow-downloads" src="/inner.html" style="width:460px;height:700px"></iframe></body>`); }
}).listen(0);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ["--no-sandbox"] });
const page = await browser.newPage();
await page.goto(`http://localhost:${server.address().port}/`);
const frame = page.frame({ url: /inner\.html/ });
await frame.waitForFunction(() => window.__r && window.__r.done, null, { timeout: 15000 });
const r = await frame.evaluate(() => window.__r);
await browser.close();
server.close();

let fail = 0;
const check = (name, ok, detail = "") => { if (!ok) fail++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : " — " + detail}`); };
check("bundle registers exactly its own key", r.keys.length === 1 && r.keys[0] === "gpsfmsCameraPlayback", JSON.stringify(r.keys));
check("frozen geotab / read-only addin did not break loading", r.errors.length === 0, r.errors.join(" | "));
check("entry runs at load", r.called === true, r.callError);
check("while the panel is not shown, nothing is asked of MyGeotab or the camera service", r.hidden.calls === 0 && r.hidden.fetches === 0 && r.hidden.pageGets === 0, JSON.stringify(r.hidden));
check("once shown, it reads the page, MyGeotab and the camera service (over https)", r.pageGets > 0 && r.calls.some((c) => c.includes("StatusData")) && r.fetches.length === 1 && /^https:\/\/[a-z0-9.-]+\/api\/playback\/day$/.test(r.fetches[0]), JSON.stringify({ calls: r.calls, fetches: r.fetches }));
check("a database with no cameras is told so", /No cameras in this database/.test(r.panel || ""), (r.panel || "").slice(0, 160));
console.log(fail ? `\n${fail} failed` : "\nall passed");
process.exit(fail ? 1 : 0);
