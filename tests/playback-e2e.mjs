/**
 * Headless check of the Camera Playback harness (made-up vehicle). Run after
 * `npm run build:playback-harness`:
 *   node tests/playback-e2e.mjs            (CHROMIUM=/path/to/chrome to pick a browser)
 * Optional first argument: folder holding dist-playback-harness/ (default: repo root).
 */
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const dir = path.join(root, "dist-playback-harness");
const types = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const p = path.join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/$/, "/index.html"));
  if (!p.startsWith(dir) || !existsSync(p)) { res.statusCode = 404; return res.end(); }
  res.setHeader("Content-Type", types[path.extname(p)] || "application/octet-stream");
  res.end(readFileSync(p));
}).listen(0);
const base = `http://localhost:${server.address().port}/`;

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : " — " + detail}`); };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ["--no-sandbox"] });
async function open(query, wait = /Selected moment|Pick one vehicle|No camera|No cameras/) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: Number(process.env.SCALE) || 1 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/woff|otf|Failed to load resource|ERR_/.test(m.text())) errors.push(m.text()); });
  await page.route(/stream\.invalid/, (r) => r.abort());
  await page.goto(base + query);
  await page.waitForFunction((re) => new RegExp(re).test(document.querySelector("#addin").innerText), wait.source);
  await page.waitForTimeout(250);
  return { page, errors };
}
const H = (page, fn, ...a) => page.evaluate(fn, ...a);
const text = (page) => page.locator("#addin").innerText();
const momentOf = (page) => page.locator(".vtp-moment-time").inputValue();
const dayCalls = (page) => H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").length);
const shot = async (page, name) => { if (process.env.SHOT) await page.screenshot({ path: path.join(process.env.SHOT, name) }); };

// A — the day's footage (board 5)
{
  const { page, errors } = await open("");
  const t = await text(page);
  check("A names the vehicle and the day from Trips History", /Dozer 07 · /.test(t) && /Camera online/.test(t) && new RegExp(new Date(Date.now() - 86400000).toLocaleDateString("en-US", { weekday: "long" })).test(t), t.slice(0, 200));
  check("A rows: GO ignition and the first two cameras", (await page.locator(".vtp-tl-label").allInnerTexts()).join("|") === "GO ignition|Forward|In-cab");
  check("A ignition and footage bars drawn", (await page.locator(".vtp-bar--ignition").count()) === 3 && (await page.locator(".vtp-bar--footage").count()) === 4);
  check("A recording without GO ignition is pointed out, the shutdown delay is not", /1:10 PM to 2:05 PM:\s*the camera was recording while the GO reported no ignition/.test(t) && (await page.locator(".vtp-gapnote").count()) === 1, t);
  check("A starts a minute before the end of the last footage", (await momentOf(page)) === "16:20:00", await momentOf(page));
  check("A Play is offered there", await page.getByRole("button", { name: /Play from here/ }).isEnabled());
  const day = await H(page, () => window.__harness.proxyCalls.find((c) => c.path === "/api/playback/day").body);
  check("A the proxy is asked for that vehicle and a 24-hour day with the user's session", day.deviceId === "b1" && Date.parse(day.to) - Date.parse(day.from) === 86400000 && day.session.database === "demo" && day.session.server === "my.geotab.com", JSON.stringify({ ...day, session: "…" }));
  check("A a position marker sits where the GO was", (await H(page, () => window.__harness.markers.filter((m) => !m.removed).length)) === 1);
  await shot(page, "A-timeline.png");

  // pick a moment by clicking the timeline (10:42 is 44.58 % of the day)
  const box = await page.locator(".vtp-tl-tracks").boundingBox();
  await page.mouse.click(box.x + box.width * (10.7 / 24), box.y + 5);
  await page.waitForTimeout(150);
  check("A clicking the timeline moves the selected moment", /^10:4[12]:\d\d$/.test(await momentOf(page)), await momentOf(page));

  // exact time: typed, then stepped
  await page.locator(".vtp-moment-time").fill("09:15:42");
  await page.waitForTimeout(150);
  check("A an exact time can be typed", (await momentOf(page)) === "09:15:42" && /9:15 AM/.test(await page.locator(".vtp-head-time").innerText()), await momentOf(page));
  await page.getByRole("button", { name: "+10 s" }).click();
  await page.getByRole("button", { name: "−1 s", exact: true }).click();
  await page.getByRole("button", { name: "+1 min" }).click();
  check("A and stepped by seconds and minutes", (await momentOf(page)) === "09:16:51", await momentOf(page));

  // zoomed in, the timeline holds still while a moment is picked on it
  await page.getByRole("button", { name: "10 min", exact: true }).click();
  await page.waitForTimeout(150);
  const axis = () => page.locator(".vtp-axis span").allInnerTexts().then((a) => a.join("|"));
  const before = await axis();
  const zb = await page.locator(".vtp-tl-tracks").boundingBox();
  await page.mouse.click(zb.x + zb.width * 0.9, zb.y + 5);
  await page.waitForTimeout(150);
  check("A 10 min zoom: picking near the edge does not slide the timeline", (await axis()) === before && /^09:2[01]:\d\d$/.test(await momentOf(page)), `${before} -> ${await axis()} @ ${await momentOf(page)}`);
  await page.getByRole("button", { name: /Later/ }).click();
  await page.waitForTimeout(150);
  check("A Later moves the zoomed view on", (await axis()) !== before && /to/.test(await page.locator(".vtp-pan").innerText()), await axis());
  await page.locator(".vtp-moment-time").fill("15:00:00");
  await page.waitForTimeout(150);
  check("A a typed time outside the zoomed view brings the view to it", /3 PM|3:0\d PM/.test(await axis()), await axis());
  await page.getByRole("button", { name: "Day", exact: true }).click();
  await page.waitForTimeout(150);
  await page.mouse.click(box.x + box.width * (11.75 / 24), box.y + 5);
  await page.waitForTimeout(150);
  check("A a moment with no footage cannot be played and says why", (await page.getByRole("button", { name: /Play from here/ }).isDisabled()) && /There is no footage at this moment/.test(await text(page)));
  await page.getByRole("button", { name: "Hour", exact: true }).click();
  await page.waitForTimeout(150);
  check("A Hour zoom shows one hour around the moment", (await page.locator(".vtp-axis span").allInnerTexts()).some((x) => /11:\d0 AM|12:\d0 PM|12 PM/.test(x)) && (await page.locator(".vtp-axis span").count()) >= 5, (await page.locator(".vtp-axis span").allInnerTexts()).join("|"));
  await page.getByRole("button", { name: "Day", exact: true }).click();

  // a camera toggle
  await page.getByRole("button", { name: "Rear" }).click();
  await page.waitForTimeout(150);
  check("A a third camera can be added", (await page.locator(".vtp-toggle--on").count()) === 3 && (await page.locator(".vtp-tl-label").allInnerTexts()).join("|") === "GO ignition|Forward|In-cab|Rear");
  await page.getByRole("button", { name: /In-cab/ }).click();
  await page.waitForTimeout(150);

  // request a clip from the timeline
  await page.mouse.click(box.x + box.width * (10.7 / 24), box.y + 5);
  await page.getByRole("button", { name: "Request clip" }).click();
  await page.waitForTimeout(150);
  check("A Request clip opens the form at the selected moment", /Keep this moment/.test(await text(page)) && /^10:4[12]:\d\d$/.test(await page.locator(".vtp-clip input[type=time]").inputValue()));
  await page.locator(".vtp-clip select").selectOption("60");
  check("A a short clip carries no data warning", !/This is a lot of data/.test(await text(page)));
  await page.locator(".vtp-clip").getByRole("button", { name: "Request clip" }).click();
  await page.waitForFunction(() => /Requested 1 min from/.test(document.querySelector("#addin").innerText));
  await page.locator(".vtp-clip select").selectOption("600");
  await page.waitForTimeout(100);
  check("A a 10-minute clip warns about data and says how it is sent", /This is a lot of data/.test(await text(page)) && /10 min is sent as 5 separate uploads of 2 min, from 2 cameras/.test(await text(page)), await text(page));
  await page.locator(".vtp-clip").getByRole("button", { name: "Request clip" }).click();
  await page.waitForFunction(() => /as 5 parts/.test(document.querySelector("#addin").innerText));
  const long = await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/request-video").at(-1).body);
  check("A the long clip goes to the proxy as ONE request of 600 s (the proxy splits it)", long.duration === 600 && (await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/request-video").length)) === 2 && /download the whole clip as one video/.test(await text(page)));
  const rq = await H(page, () => window.__harness.proxyCalls.find((c) => c.path === "/api/request-video").body);
  check("A the clip is asked for by camera serial, start, length and the selected cameras", rq.hardwareId === "CAM-0001" && rq.duration === 60 && rq.channels.join() === "0,2" && Math.abs(Date.parse(rq.startDateTime) - (await H(page, () => window.__harness.T(10, 42)))) < 120000, JSON.stringify({ ...rq, session: "…" }));
  // the camera is asked once: not again for a hidden panel, a re-render, or coming back to the day
  const n0 = await dayCalls(page);
  await H(page, () => { document.getElementById("addin").style.display = "none"; });
  await page.waitForTimeout(1800);
  await H(page, () => { document.getElementById("addin").style.display = ""; });
  await page.waitForTimeout(1800);
  check("A hiding and showing the panel does not ask the camera again", (await dayCalls(page)) === n0, `${n0} -> ${await dayCalls(page)}`);
  await H(page, () => window.__harness.remount());
  await page.waitForTimeout(900);
  check("A MyGeotab calling the add-in again does not ask the camera again or lose the place", (await dayCalls(page)) === n0 && /^10:4[12]:\d\d$/.test(await momentOf(page)) && errors.length === 0, `${await dayCalls(page)} @ ${await momentOf(page)}`);
  await page.getByRole("button", { name: "Previous day" }).click();
  await page.waitForFunction((n) => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").length > n, n0);
  await page.getByRole("button", { name: "Next day" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".vtp-bar--footage").length > 0);
  await page.waitForTimeout(200);
  check("A coming back to a day uses what was already loaded", (await dayCalls(page)) === n0 + 1 && /^10:4[12]:\d\d$/.test(await momentOf(page)), `${await dayCalls(page)} @ ${await momentOf(page)}`);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForFunction((n) => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").length > n, n0 + 1);
  check("A Refresh asks the camera again", (await dayCalls(page)) === n0 + 2);
  check("A no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

// B — playing a slice (board 6)
{
  const { page, errors } = await open("?secs=4&wall=3");
  const box = await page.locator(".vtp-tl-tracks").boundingBox();
  await page.mouse.click(box.x + box.width * (10.7 / 24), box.y + 5);
  await page.getByRole("button", { name: /Play from here/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".vtp-tile-badge").length === 2);
  await page.waitForTimeout(150);
  const st = await H(page, () => window.__harness.proxyCalls.find((c) => c.path === "/api/playback/start").body);
  check("B playback is asked for from the selected moment, for the proxy's slice, on the selected cameras", st.hardwareId === "CAM-0001" && st.seconds === 4 && st.channels.join() === "0,1" && Math.abs(Date.parse(st.from) - (await H(page, () => window.__harness.T(10, 42)))) < 120000, JSON.stringify({ ...st, session: "…" }));
  check("B two tiles, forward above in-cab, marked as playback", (await page.locator(".vtp-tile-label").allInnerTexts()).join("|") === "Forward|In-cab" && (await page.locator(".vtp-tile-badge").first().innerText()) === "PLAYBACK");
  check("B a Full screen button is offered", (await page.getByRole("button", { name: /Full screen/ }).count()) === 1);
  check("B transport: pause, back and forward 10 s, stop", (await page.getByRole("button", { name: /Pause/ }).count()) === 1 && (await page.getByRole("button", { name: "−10 s" }).count()) === 1 && (await page.getByRole("button", { name: "+10 s" }).count()) === 1 && (await page.getByRole("button", { name: "Stop" }).count()) === 1);
  check("B Keep this moment is offered beside the video", /Keep this moment/.test(await text(page)));
  await shot(page, "B-playing.png");
  await page.waitForFunction(() => /Played 4 s from/.test(document.querySelector("#addin").innerText), null, { timeout: 8000 }).catch(() => {});
  check("B the play ends by itself and the camera is released", /Played 4 s from 10:4[12]:\d\d AM/.test(await text(page)) && (await H(page, () => window.__harness.streams.size)) === 0, await text(page));
  check("B it offers the next slice and the way back", (await page.getByRole("button", { name: "Play next 4 s" }).count()) === 1 && (await page.getByRole("button", { name: "Back to the timeline" }).count()) === 1);
  await page.getByRole("button", { name: "Play next 4 s" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".vtp-tile-badge").length === 2);
  const starts = await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/start").map((c) => Date.parse(c.body.from)));
  check("B the next slice starts where the last one ended", starts.length === 2 && starts[1] - starts[0] === 4000, JSON.stringify(starts));
  await page.getByRole("button", { name: "Stop" }).click();
  await page.waitForTimeout(300);
  check("B Stop releases the camera and returns to the timeline", (await H(page, () => window.__harness.streams.size)) === 0 && /Selected moment/.test(await text(page)));
  // three cameras at once: a grid, and all three asked for
  await page.getByRole("button", { name: "Rear" }).click();
  const tb = await page.locator(".vtp-tl-tracks").boundingBox();
  await page.mouse.click(tb.x + tb.width * (10.7 / 24), tb.y + 5);
  await page.getByRole("button", { name: /Play from here/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".vtp-tile-badge").length === 3);
  const st3 = await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/start").at(-1).body);
  check("B three cameras play at once, in a grid", st3.channels.join() === "0,1,2" && (await page.locator(".vtp-tiles--grid").count()) === 1 && (await page.locator(".vtp-tile-label").allInnerTexts()).join("|") === "Forward|In-cab|Rear" && /from each of 3 cameras/.test(await text(page)));
  await shot(page, "B-three-cameras.png");
  check("B no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

// C — the camera is off: no footage list, a clip can still be requested
{
  const { page, errors } = await open("?offline=1");
  const t = await text(page);
  check("C says the camera is offline and why there is no footage list", /Camera offline/.test(t) && /The camera is off, so the footage on it cannot be listed/.test(t), t);
  check("C the GO ignition band is still drawn", (await page.locator(".vtp-bar--ignition").count()) === 3 && (await page.locator(".vtp-bar--footage").count()) === 0);
  check("C Play is off, Request clip is on", (await page.getByRole("button", { name: /Play from here/ }).isDisabled()) && (await page.getByRole("button", { name: "Request clip" }).isEnabled()));
  await shot(page, "C-offline.png");
  check("C no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

// D — nothing to show, said plainly
{
  for (const [q, re] of [["?nocam=1", /No camera on this vehicle/], ["?unpaired=1", /No cameras in this database/], ["?nodevice=1", /Pick one vehicle/]]) {
    const { page, errors } = await open(q);
    check(`D ${q}: ${re.source}`, re.test(await text(page)) && (await page.getByRole("button", { name: /Play from here/ }).count()) === 0);
    if (q === "?nodevice=1") check("D no vehicle: neither MyGeotab nor the camera service is asked anything", (await H(page, () => window.__harness.calls.length + window.__harness.proxyCalls.length)) === 0);
    check(`D ${q}: no page errors`, errors.length === 0, errors.join(" | "));
    await page.close();
  }
  const nl = await open("?nolive=1");
  check("D no live-video clearance: timeline yes, play no, clip yes", (await nl.page.locator(".vtp-bar--footage").count()) === 4 && (await nl.page.getByRole("button", { name: /Play from here/ }).isDisabled()) && /needs the "GPSFMS - View Live Camera Video" clearance/.test(await text(nl.page)));
  await nl.page.close();
  const bad = await open("?fail=1");
  await bad.page.getByRole("button", { name: /Play from here/ }).click();
  await bad.page.waitForFunction(() => /The footage did not start/.test(document.querySelector("#addin").innerText));
  check("D a refused playback says why and offers Try again", /busy with another stream/.test(await text(bad.page)) && (await bad.page.getByRole("button", { name: "Try again" }).count()) === 1);
  await bad.page.close();
}

// E — following Trips History: a trip clicked on the map, another day
{
  const { page, errors } = await open("");
  await H(page, () => window.__harness.clickTrip("b1", window.__harness.T(7, 5, 30)));
  await page.waitForTimeout(200);
  check("E a trip clicked on the map moves the playhead to that trip", (await momentOf(page)) === "07:05:30", await momentOf(page));
  const before = await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").length);
  await page.getByRole("button", { name: "Previous day" }).click();
  await page.waitForFunction((n) => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").length > n, before);
  await page.waitForTimeout(300);
  const calls = await H(page, () => window.__harness.proxyCalls.filter((c) => c.path === "/api/playback/day").map((c) => Date.parse(c.body.from)));
  check("E Previous day asks for the day before", calls.at(-1) - calls.at(-2) === -86400000 && /The camera has no footage for this day/.test(await text(page)), await text(page));
  check("E no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
server.close();
process.exit(fail ? 1 : 0);
