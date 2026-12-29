/**
 * Dev harness for the Camera Playback panel: fakes the Trips History Map
 * Add-In `service` and the camera service with a made-up vehicle, so the
 * panel runs in a plain browser tab and in headless checks. Nothing here is
 * real customer data.
 *
 *   ?nodevice=1   Trips History has no single vehicle picked
 *   ?offline=1    the camera is off (no footage list)
 *   ?nocam=1      the vehicle has no camera
 *   ?unpaired=1   the database has no cameras
 *   ?nolive=1     no live-video clearance (timeline yes, play no)
 *   ?fail=1       the camera refuses playback
 *   ?secs=4       seconds of footage per play (default 30)
 */
import { gpsfmsCameraPlaybackMount } from "../src/playback/main";
import type { ICanvasElement, ICanvasMarkerAttributes, IMapAddInService } from "../src/playback/service";

const qs = new URLSearchParams(location.search);
type Handler = (data: any) => void;
const registry = new Map<string, Set<Handler>>();
const on = (ns: string, name: string, h: Handler) => {
  const k = `${ns}:${name}`;
  if (!registry.has(k)) registry.set(k, new Set());
  registry.get(k)!.add(h);
};
const emit = (ns: string, name: string, data: any) => registry.get(`${ns}:${name}`)?.forEach((h) => h(data));

// Yesterday, local time: a whole day that is over, so the picture never depends on the clock.
const day0 = new Date();
day0.setHours(0, 0, 0, 0);
day0.setDate(day0.getDate() - 1);
const T = (h: number, m = 0, s = 0) => day0.getTime() + ((h * 60 + m) * 60 + s) * 1000;
const iso = (t: number) => new Date(t).toISOString();
const pageState: Record<string, any> = qs.get("nodevice")
  ? { dateRange: { startDate: iso(T(0)), endDate: iso(T(24) - 1) }, devices: [] }
  : { dateRange: { startDate: iso(T(0)), endDate: iso(T(24) - 1) }, devices: ["b1"] };

// GO ignition: on 5:10–11:30, 12:05–13:10, 14:05–16:20. The camera kept recording 13:10–14:05.
const ignition = [[T(5, 10), 1], [T(11, 30), 0], [T(12, 5), 1], [T(13, 10), 0], [T(14, 5), 1], [T(16, 20), 0]];
const footage = [
  { channel: 0, from: iso(T(5, 12)), to: iso(T(11, 31)) },
  { channel: 0, from: iso(T(12, 6)), to: iso(T(16, 21)) },
  { channel: 1, from: iso(T(5, 12)), to: iso(T(11, 31)) },
  { channel: 1, from: iso(T(12, 6)), to: iso(T(16, 21)) },
];
const track = Array.from({ length: 600 }, (_, i) => ({ dateTime: iso(T(5, 10) + i * 60_000), latitude: 28.5 + 0.002 * Math.sin(i / 9), longitude: -81.6 + 0.003 * Math.cos(i / 13) }));

const calls: Array<{ method: string; typeName: string }> = [];
const proxyCalls: Array<{ path: string; body: any }> = [];
const streams = new Set<string>();
const markers: Array<{ lat: number; lng: number; removed: boolean }> = [];
const secs = Number(qs.get("secs")) || 30;
const fakeProxy = async (url: string, init?: RequestInit): Promise<Response> => {
  const path = new URL(url).pathname;
  const body = JSON.parse(String(init?.body ?? "{}"));
  proxyCalls.push({ path, body });
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  if (path === "/api/playback/day") {
    if (qs.get("unpaired")) return json(200, { paired: false, canLiveView: false, camera: null, channels: [], footage: [] });
    const base = { paired: true, canLiveView: !qs.get("nolive"), liveMaxSeconds: secs, clipMaxSeconds: 600, singleClipMaxSeconds: 180, clipPartSeconds: 120, playMaxChannels: 4 };
    if (qs.get("nocam")) return json(200, { ...base, camera: null, channels: [], footage: [], footageStatus: "none" });
    const off = !!qs.get("offline");
    const camera = { hardwareId: "CAM-0001", vehicleId: "veh-b1", name: "Dozer 07", status: off ? 3 : 1, online: !off, powered: !off, lastReported: iso(Date.now() - (off ? 7_200_000 : 20_000)) };
    const channels = [{ channel: 0, label: "Forward" }, { channel: 1, label: "In-cab" }, { channel: 2, label: "Rear" }];
    const inWin = (f: { from: string; to: string }) => Date.parse(f.to) > Date.parse(body.from) && Date.parse(f.from) < Date.parse(body.to);
    return json(200, off ? { ...base, camera, channels, footage: [], footageStatus: "offline" } : { ...base, camera, channels, footage: footage.filter(inWin), footageStatus: footage.some(inWin) ? "ok" : "empty" });
  }
  if (path === "/api/playback/start") {
    if (qs.get("fail")) return json(409, { error: "The camera is busy with another stream. Try again in a moment." });
    streams.add(body.hardwareId);
    const chans: number[] = body.channels?.length ? body.channels : [0, 1];
    return json(200, {
      channels: chans.map((c) => ({ channel: c, url: `https://stream.invalid/c${c}/list.m3u8`, label: ["Forward", "In-cab", "Rear"][c] })),
      from: body.from,
      to: iso(Date.parse(body.from) + secs * 1000),
      seconds: secs,
      maxSeconds: Number(qs.get("wall")) || secs + 45,
    });
  }
  if (path === "/api/live/stop") {
    streams.delete(body.hardwareId);
    return json(200, { ok: true });
  }
  if (path === "/api/request-video") {
    const parts = body.duration > 180 ? Math.ceil(body.duration / 120) : 1;
    return json(200, { request: { id: "r1" }, partCount: parts, partsSent: parts, groupId: parts > 1 ? "g1" : undefined });
  }
  return json(404, { error: "harness: not faked" });
};

const mapEl = document.getElementById("map")!;
const service: IMapAddInService = {
  api: {
    async call(method, params: any) {
      calls.push({ method, typeName: params?.typeName });
      const t = params?.typeName;
      if (t === "Device") return [{ id: "b1", name: "Dozer 07" }];
      if (t === "StatusData") return ignition.map(([time, v]) => ({ dateTime: iso(time), data: v })).filter((r) => r.dateTime >= params.search.fromDate && r.dateTime < params.search.toDate);
      if (t === "LogRecord") return track.filter((r) => r.dateTime >= params.search.fromDate && r.dateTime < params.search.toDate);
      throw new Error(`harness: ${method} ${t} not faked`);
    },
    async multiCall(list) {
      return Promise.all(list.map(([m, p]) => service.api.call(m, p)));
    },
    async getSession() {
      return { database: "demo", userName: "tester@example.com", sessionId: "x", domain: "localhost" };
    },
  },
  canvas: {
    marker(coords: any) {
      const rec = { lat: coords.lat, lng: coords.lng, removed: false };
      markers.push(rec);
      const dot = document.createElement("div");
      dot.className = "dot";
      dot.innerHTML = `<svg width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="9" fill="#fff" stroke="#1c2b39" stroke-width="3.2"/><circle cx="13" cy="13" r="3" fill="#1c2b39"/></svg>`;
      const place = (c: any) => {
        dot.style.left = `${50 + (c.lng + 81.6) * 9000}%`;
        dot.style.top = `${50 - (c.lat - 28.5) * 9000}%`;
      };
      place(coords);
      mapEl.appendChild(dot);
      const el: ICanvasElement<ICanvasMarkerAttributes> = {
        change(a) {
          if (a.coords && "lat" in a.coords) {
            rec.lat = a.coords.lat;
            rec.lng = a.coords.lng;
            place(a.coords);
          }
          return el;
        },
        remove() {
          rec.removed = true;
          dot.remove();
        },
        isRemoved: () => rec.removed,
        attach: () => el,
        detach: () => el,
      };
      return el;
    },
    clear() {
      /* nothing else is drawn */
    },
  },
  events: { attach: (n, h) => on("events", n, h), detach: () => undefined },
  map: { setBounds: async () => true, getBounds: async () => ({ sw: { lat: 0, lng: 0 }, ne: { lat: 1, lng: 1 } }), attach: () => undefined, detach: () => undefined },
  tooltip: { showAt: () => undefined, hide: () => undefined },
  localStorage: { set: async () => true, get: async () => "", remove: async () => true },
  page: {
    getFilterState: async () => [],
    get: async () => JSON.parse(JSON.stringify(pageState)),
    go: async () => true,
    attach: (n, h) => on("page", n, h),
    detach: () => undefined,
    active: true,
  },
};

const mountOpts = { proxyBase: "https://camera-proxy.invalid", fetchImpl: fakeProxy };
gpsfmsCameraPlaybackMount(document.getElementById("addin")!, service, mountOpts);

(window as any).__harness = {
  calls,
  proxyCalls,
  streams,
  markers,
  T,
  /** MyGeotab calls the add-in's entry again for the same panel, with a new `service` object. */
  remount() {
    gpsfmsCameraPlaybackMount(document.getElementById("addin")!, { ...service }, mountOpts);
  },
  /** Trips History shows another vehicle / day. */
  setPage(patch: Record<string, any>) {
    Object.assign(pageState, patch);
    emit("page", "stateChange", { ...pageState });
  },
  /** A trip is clicked on the map. */
  clickTrip(deviceId: string, at: number) {
    emit("events", "click", { type: "trip", entity: { id: "t1", device: { id: deviceId }, dateTime: iso(at) } });
  },
};
