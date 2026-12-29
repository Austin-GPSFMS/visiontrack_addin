/**
 * Camera Playback — a side-panel tab on MyGeotab's Trips History page.
 *
 * It works from the whole day, not from a selected trip: yard machines log
 * dozens of tiny trips, so the panel shows when the camera has footage, next
 * to when the GO says the ignition was on, and lets the user pick any moment.
 * "Play from here" plays a short slice of footage from the camera; "Request
 * clip" has the camera upload a clip to keep.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner, Button } from "@geotab/zenith";
import { PlaybackApi, friendlyError } from "./api.ts";
import type { CameraFacts, DayData, FetchLike, PlaybackStart } from "./api.ts";
import {
  defaultMoment, formatClock, formatDay, formatLength, fromTimeInput, ignitionSpans, mergeSpans, positionAt, readDevice, readWindow,
  recordingWithoutIgnition, shiftWindow, spanAt, toTimeInput, viewSpan,
} from "./logic.ts";
import type { IgnitionEvent, Span, TrackPoint, Zoom } from "./logic.ts";
import { PlaybackPlayer } from "./Player";
import { Timeline } from "./Timeline";
import type { TimelineRow } from "./Timeline";
import type { ICanvasElement, ICanvasMarkerAttributes, IMapAddInService } from "./service";

export interface PlaybackOptions {
  proxyBase?: string;
  fetchImpl?: FetchLike;
}

/** A stretch this long with footage but no GO ignition is worth pointing out (shorter ones are the camera's shutdown delay). */
const MISMATCH_MIN_MS = 5 * 60_000;
const CLIP_LENGTHS = [30, 60, 120, 240, 360, 480, 600];
const DAY = 86_400_000;

/**
 * What was last loaded for a vehicle and day, kept for a few minutes outside
 * the component. The footage list is answered by the camera itself over the
 * machine's cellular link, so it is asked for once: not again because the
 * panel was hidden for a moment, re-rendered by MyGeotab, or its tab reopened.
 * "Refresh" asks again.
 */
interface Loaded {
  day: DayData;
  ignition: IgnitionEvent[] | null;
  track: TrackPoint[];
  name: string;
  at: number;
}
const loadedCache = new Map<string, Loaded>();
const LOADED_TTL_MS = 10 * 60_000;
/** Where the user was on a vehicle and day, so coming back does not lose their place. */
const remembered = new Map<string, { moment: number; zoom: Zoom; anchor: number; selected: number[] }>();
const keyOf = (deviceId: string, win: Span) => `${deviceId}|${win.from}|${win.to}`;

function CamIcon({ off }: { off?: boolean }) {
  return (
    <svg width="18" height="14" viewBox="0 0 18 14" aria-hidden="true">
      <rect x="1" y="2.2" width="10.4" height="9.6" rx="1.8" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M11.4 5.6 L16.4 3 V11 L11.4 8.4 Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      {off && <path d="M1.6 0.8 L15.6 13.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
    </svg>
  );
}

/** true while the panel is actually on screen. MyGeotab runs every Map Add-In when the page opens, tab clicked or not. */
function useVisible(elt: HTMLElement): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const check = () => setVisible(elt.isConnected && elt.getClientRects().length > 0 && !document.hidden);
    check();
    const id = setInterval(check, 700);
    return () => clearInterval(id);
  }, [elt]);
  return visible;
}

let markerHref = "";
function positionMarkerHref(): string {
  if (!markerHref) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 26 26"><circle cx="13" cy="13" r="9" fill="#ffffff" stroke="#1c2b39" stroke-width="3.2"/><circle cx="13" cy="13" r="3" fill="#1c2b39"/></svg>`;
    markerHref = `data:image/svg+xml;base64,${btoa(svg)}`;
  }
  return markerHref;
}

interface PlayState {
  phase: "starting" | "playing" | "done" | "error";
  /** Start of the slice of footage, ms. */
  from: number;
  seconds: number;
  start: PlaybackStart | null;
  message: string;
}

function ClipCard({ api, day, camera, win, initial, channels }: { api: PlaybackApi; day: DayData; camera: CameraFacts; win: Span; initial: number; channels: number[] }) {
  const [time, setTime] = useState(() => toTimeInput(initial));
  const [seconds, setSeconds] = useState(30);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => setTime(toTimeInput(initial)), [initial]);
  const start = fromTimeInput(time, win);
  const lengths = CLIP_LENGTHS.filter((s) => s <= day.clipMaxSeconds);
  // Longer than one request allows: the proxy sends it as several parts.
  const parts = seconds > day.singleClipMaxSeconds ? Math.ceil(seconds / day.clipPartSeconds) : 1;
  const cams = day.channels.filter((c) => channels.includes(c.channel)).map((c) => c.label);
  const send = async () => {
    if (start == null) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api.requestClip(camera, start, seconds, channels);
      const later = camera.powered ? "" : " once the camera is powered again";
      if (r.partCount <= 1) {
        setNote({ ok: true, text: `Requested ${formatLength(seconds * 1000)} from ${formatClock(start, true)}. It appears under Requests in the VisionTrack Dashboard in a few minutes${later}.` });
      } else if (r.partsSent < r.partCount) {
        setNote({ ok: false, text: `Only ${r.partsSent} of ${r.partCount} parts were accepted${r.partError ? ` (${r.partError})` : ""}. The parts that were sent appear under Requests in the VisionTrack Dashboard.` });
      } else {
        setNote({ ok: true, text: `Requested ${formatLength(seconds * 1000)} from ${formatClock(start, true)} as ${r.partCount} parts. They arrive one after another under Requests in the VisionTrack Dashboard${later}; open any part there to download the whole clip as one video.` });
      }
    } catch (e) {
      setNote({ ok: false, text: friendlyError(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="vtp-card vtp-clip">
      <h4>Keep this moment</h4>
      <div className="vtp-clip-row">
        <label className="vtp-field">
          <span>Start</span>
          <input type="time" step={1} value={time} onChange={(e) => { setNote(null); setTime(e.target.value); }} />
        </label>
        <label className="vtp-field vtp-field--len">
          <span>Length</span>
          <select value={seconds} onChange={(e) => { setNote(null); setSeconds(Number(e.target.value)); }}>
            {lengths.map((s) => (
              <option key={s} value={s}>
                {s < 60 ? `${s} seconds` : `${s / 60} minute${s === 60 ? "" : "s"}`}
              </option>
            ))}
          </select>
        </label>
        <Button type="primary" disabled={busy || start == null || channels.length === 0} onClick={() => void send()}>
          {busy ? "Requesting…" : "Request clip"}
        </Button>
      </div>
      {start == null && <p className="vtp-small vtp-warn">That time is not on the day shown.</p>}
      {parts > 1 && !note && (
        <p className="vtp-small vtp-warn" role="note">
          <strong>⚠ This is a lot of data.</strong> {formatLength(seconds * 1000)} is sent as {parts} separate uploads of {formatLength(day.clipPartSeconds * 1000)}, from {cams.length} camera{cams.length === 1 ? "" : "s"}, over the machine's cellular plan. Use Play to find the moment first and ask only for what you need.
        </p>
      )}
      {note ? (
        <p className={`vtp-small ${note.ok ? "vtp-ok" : "vtp-warn"}`} role="status">{note.text}</p>
      ) : (
        <p className="vtp-small vtp-muted">
          {cams.join(", ") || "No camera selected"}. The camera uploads the clip; it appears under Requests in the VisionTrack Dashboard in a few minutes{parts > 1 ? ", where the parts download as one video" : ""}.
        </p>
      )}
    </div>
  );
}

export default function App({ service, elt, opts }: { service: IMapAddInService; elt: HTMLElement; opts?: PlaybackOptions }) {
  const api = useMemo(() => new PlaybackApi(service, opts?.proxyBase, opts?.fetchImpl), [service, opts?.proxyBase, opts?.fetchImpl]);
  const visible = useVisible(elt);

  // ---- which unit and which day: the Trips History page decides ----
  const [pageState, setPageState] = useState<unknown>(null);
  const [clicked, setClicked] = useState<{ deviceId: string; at: number } | null>(null);
  const [dayShift, setDayShift] = useState(0);
  const readPage = useCallback(async () => {
    try {
      const st = (await service.page.get?.()) ?? null;
      setPageState((prev: unknown) => (JSON.stringify(prev) === JSON.stringify(st) ? prev : st));
    } catch {
      /* keep what we had */
    }
  }, [service]);
  useEffect(() => {
    if (!visible) return;
    void readPage();
    const id = setInterval(() => void readPage(), 3000);
    return () => clearInterval(id);
  }, [visible, readPage]);
  useEffect(() => {
    const onState = () => void readPage();
    // A trip or asset clicked on the map: follow it, and jump to the trip's time.
    const onClick = (e: any) => {
      const ent = e?.entity ?? {};
      const deviceId = e?.type === "device" ? ent.id : typeof ent.device === "string" ? ent.device : ent.device?.id;
      const at = typeof ent.dateTime === "string" ? Date.parse(ent.dateTime) : NaN;
      if (typeof deviceId === "string" && deviceId) setClicked({ deviceId, at: Number.isFinite(at) ? at : 0 });
    };
    for (const name of ["stateChange", "focus"]) {
      try {
        service.page.attach(name, onState);
      } catch {
        /* polled anyway */
      }
    }
    try {
      service.events.attach("click", onClick);
    } catch {
      /* no map clicks on this MyGeotab */
    }
    return () => {
      try {
        service.page.detach("stateChange", onState);
        service.page.detach("focus", onState);
        service.events.detach("click", onClick);
      } catch {
        /* ignore */
      }
    };
  }, [service, readPage]);

  const pageDevice = useMemo(() => readDevice(pageState), [pageState]);
  const deviceId = pageDevice || clicked?.deviceId || "";
  const pageWin = useMemo(() => readWindow(pageState, Date.now()), [pageState]);
  useEffect(() => setDayShift(0), [pageWin.from, pageWin.to, deviceId]);
  const win = useMemo<Span>(() => shiftWindow(pageWin, dayShift), [pageWin, dayShift]);

  // ---- data for that unit and day ----
  const [name, setName] = useState("");
  const [day, setDay] = useState<DayData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [ignition, setIgnition] = useState<IgnitionEvent[] | null>(null);
  const [track, setTrack] = useState<TrackPoint[]>([]);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<number[]>([]);
  const [zoom, setZoom] = useState<Zoom>("day");
  const [moment, setMoment] = useState(0);
  /** Centre of the zoomed view. It only moves when asked to, so the timeline holds still while a moment is picked on it. */
  const [anchor, setAnchor] = useState(0);
  const [clipOpen, setClipOpen] = useState(false);
  const [play, setPlay] = useState<PlayState | null>(null);
  const loadSeq = useRef(0);
  // Once the panel has been on screen it stays "armed": a brief hide must not start a new load.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (visible) setArmed(true);
  }, [visible]);
  const stage = useRef<HTMLDivElement | null>(null);
  const [fullNote, setFullNote] = useState("");

  useEffect(() => {
    if (!armed || !deviceId) return;
    const seq = ++loadSeq.current;
    const key = keyOf(deviceId, win);
    const apply = (L: Loaded) => {
      setDay(L.day);
      setIgnition(L.ignition);
      setTrack(L.track);
      setName(L.name);
      const mem = remembered.get(key);
      const withFootage = [...new Set(L.day.footage.map((f) => f.channel))].sort((a, b) => a - b);
      const pick = mem?.selected ?? (withFootage.length ? withFootage : L.day.channels.map((c) => c.channel)).slice(0, 2);
      setSelected(pick);
      const jump = clicked && clicked.deviceId === deviceId && clicked.at >= win.from && clicked.at < win.to ? clicked.at : 0;
      const m = jump || mem?.moment || defaultMoment(win, L.day.footage.filter((f) => pick.includes(f.channel)), Date.now());
      setMoment(m);
      setZoom(mem?.zoom ?? "day");
      setAnchor(jump || mem?.anchor || m);
      setError("");
      setLoading(false);
    };
    const hit = loadedCache.get(key);
    if (hit && Date.now() - hit.at < LOADED_TTL_MS) {
      apply(hit);
      return;
    }
    setLoading(true);
    setError("");
    setDay(null);
    setIgnition(null);
    setTrack([]);
    setClipOpen(false);
    Promise.all([
      api.day(deviceId, win),
      // MyGeotab data must not fail the panel when it cannot be read.
      api.ignition(deviceId, win).catch(() => null),
      api.track(deviceId, win).catch(() => [] as TrackPoint[]),
      api.deviceName(deviceId),
    ]).then(
      ([d, ign, tr, nm]) => {
        const L: Loaded = { day: d, ignition: ign, track: tr, name: nm, at: Date.now() };
        // Cached even if the user has moved on, so coming back does not ask the camera again.
        loadedCache.set(key, L);
        if (seq === loadSeq.current) apply(L);
      },
      (e) => {
        if (seq !== loadSeq.current) return;
        setError(friendlyError(e));
        setLoading(false);
      }
    );
    // `clicked` is read, not watched: a click on another trip of the same unit only moves the playhead (below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, armed, deviceId, win.from, win.to, reload]);

  // Remember where the user is on this vehicle and day.
  useEffect(() => {
    if (day && deviceId && moment) remembered.set(keyOf(deviceId, win), { moment, zoom, anchor, selected });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day, deviceId, win.from, win.to, moment, zoom, anchor, selected]);

  // A trip clicked on the map: move the playhead there (or to that trip's day).
  useEffect(() => {
    if (!clicked?.at || clicked.deviceId !== deviceId) return;
    if (clicked.at >= win.from && clicked.at < win.to) {
      setMoment(clicked.at);
      setAnchor(clicked.at);
    } else setDayShift((s) => s + Math.floor((clicked.at - win.from) / DAY));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clicked]);

  // ---- playback of a slice ----
  const videos = useRef(new Map<number, HTMLVideoElement>());
  const [clockMs, setClockMs] = useState(0);
  const [paused, setPaused] = useState(false);
  const playSeq = useRef(0);
  const liveHw = useRef("");
  const endPlayback = useCallback(
    async (keepalive = false) => {
      ++playSeq.current;
      const hw = liveHw.current;
      liveHw.current = "";
      if (hw) await api.stop(hw, keepalive);
    },
    [api]
  );
  const startPlayback = async (from: number) => {
    if (!day?.camera) return;
    const seq = ++playSeq.current;
    const seconds = day.playSeconds;
    setPaused(false);
    setClockMs(from);
    setPlay({ phase: "starting", from, seconds, start: null, message: "" });
    const prev = liveHw.current;
    liveHw.current = "";
    if (prev) await api.stop(prev);
    try {
      const start = await api.start(day.camera, from, seconds, selected);
      if (seq !== playSeq.current) return void api.stop(day.camera.hardwareId);
      liveHw.current = day.camera.hardwareId;
      setPlay({ phase: "playing", from: start.from, seconds: start.seconds, start, message: "" });
    } catch (e) {
      if (seq !== playSeq.current) return;
      setPlay({ phase: "error", from, seconds, start: null, message: friendlyError(e) });
    }
  };
  const finish = useCallback(() => {
    setPlay((p) => (p && p.phase === "playing" ? { ...p, phase: "done", start: null } : p));
    void endPlayback();
  }, [endPlayback]);
  const backToTimeline = (at?: number) => {
    void endPlayback();
    if (at) setMoment(at);
    setPlay(null);
  };

  // Follow the first camera's clock; end at the end of the slice, or when the proxy's own limit is up.
  useEffect(() => {
    if (play?.phase !== "playing" || !play.start) return;
    const { from, seconds } = play;
    const wall = setTimeout(finish, play.start.maxSeconds * 1000);
    const id = setInterval(() => {
      const v = [...videos.current.values()][0];
      if (!v) return;
      setClockMs(from + Math.round(v.currentTime * 1000));
      if (v.ended || v.currentTime >= seconds - 0.4) finish();
    }, 250);
    return () => {
      clearTimeout(wall);
      clearInterval(id);
    };
  }, [play, finish]);

  // Leaving the unit, the day or the page ends a running playback.
  useEffect(() => () => void endPlayback(true), [endPlayback, deviceId, win.from]);
  useEffect(() => setPlay(null), [deviceId, win.from]);
  useEffect(() => {
    const onHide = () => void endPlayback(true);
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [endPlayback]);

  const eachVideo = (fn: (v: HTMLVideoElement) => void) => videos.current.forEach(fn);
  const seekBy = (delta: number) =>
    eachVideo((v) => {
      const end = Number.isFinite(v.duration) ? v.duration : (v.seekable.length ? v.seekable.end(v.seekable.length - 1) : v.currentTime);
      v.currentTime = Math.max(0, Math.min(end, v.currentTime + delta));
    });
  const togglePause = () => {
    const next = !paused;
    setPaused(next);
    eachVideo((v) => (next ? v.pause() : void v.play().catch(() => undefined)));
  };

  // ---- derived ----
  const now = Date.now();
  const ignSpans = useMemo(() => (ignition ? ignitionSpans(ignition, win, Date.now()) : []), [ignition, win]);
  const channels = day?.channels ?? [];
  const footageOf = useCallback((ch: number) => mergeSpans((day?.footage ?? []).filter((f) => f.channel === ch)), [day]);
  const selectedFootage = useMemo(() => mergeSpans((day?.footage ?? []).filter((f) => selected.includes(f.channel))), [day, selected]);
  const gaps = useMemo(() => recordingWithoutIgnition(selectedFootage, ignSpans, MISMATCH_MIN_MS), [selectedFootage, ignSpans]);
  const view = useMemo(() => viewSpan(win, zoom, anchor || moment || win.from), [win, zoom, anchor, moment]);
  /** Go to a moment that was typed, nudged or linked to: the zoomed view follows only if it would leave the picture. */
  const moveTo = (t: number) => {
    const c = Math.max(win.from, Math.min(win.to - 1000, t));
    setMoment(c);
    if (c < view.from || c >= view.to) setAnchor(c);
  };
  const changeZoom = (z: Zoom) => {
    setZoom(z);
    setAnchor(moment);
  };
  const pan = (dir: number) => {
    const w = view.to - view.from;
    setAnchor(Math.max(win.from + w / 2, Math.min(win.to - w / 2, (view.from + view.to) / 2 + dir * w * 0.6)));
  };
  const maxCams = Math.max(1, day?.playMaxChannels ?? 2);
  const toggleFull = async () => {
    const el = stage.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
      setFullNote("");
    } catch {
      setFullNote("MyGeotab did not allow this panel to go full screen.");
    }
  };
  const rows: TimelineRow[] = [
    { key: "ign", label: "GO ignition", kind: "ignition", spans: ignSpans, unknown: ignition === null ? "Ignition data could not be read" : ignition.length === 0 ? "The GO reported no ignition changes on this day" : undefined },
    ...channels.filter((c) => selected.includes(c.channel)).map((c): TimelineRow => ({ key: `ch${c.channel}`, label: c.label, kind: "footage", spans: footageOf(c.channel) })),
  ];
  const cam = day?.camera ?? null;
  const footageHere = !!spanAt(selectedFootage, moment);

  // ---- where the GO was at the moment shown ----
  const marker = useRef<ICanvasElement<ICanvasMarkerAttributes> | null>(null);
  const shownAt = play && play.phase !== "error" ? clockMs || play.from : moment;
  const pos = useMemo(() => (visible && shownAt ? positionAt(track, shownAt) : null), [visible, track, shownAt]);
  useEffect(() => {
    try {
      if (!pos) {
        marker.current?.remove();
        marker.current = null;
        return;
      }
      const coords = { lat: pos.lat, lng: pos.lng };
      if (marker.current && !marker.current.isRemoved()) marker.current.change({ coords });
      else {
        marker.current = service.canvas.marker(coords, 26, 26, positionMarkerHref(), 40);
        marker.current.change({ dx: -13, dy: -13 });
      }
    } catch (e) {
      console.warn("[CameraPlayback] could not draw the position marker:", e);
    }
  }, [service, pos]);
  useEffect(() => () => { try { marker.current?.remove(); } catch { /* gone */ } }, []);

  // ---- render ----
  const header = (sub: string) => (
    <div className="vtp-header">
      <div>
        <h2>Camera Playback</h2>
        <p>{sub}</p>
      </div>
      {cam && (
        <span className={`vtp-pill ${cam.online ? "vtp-pill--on" : cam.powered ? "vtp-pill--delay" : "vtp-pill--off"}`}>
          <CamIcon off={!cam.powered} /> {cam.online ? "Camera online" : cam.powered ? "Camera shutting down" : "Camera offline"}
        </span>
      )}
    </div>
  );

  if (!deviceId) {
    let raw = "";
    try {
      raw = JSON.stringify(pageState ?? null).slice(0, 400);
    } catch {
      /* not printable */
    }
    return (
      <div className="vtp-panel">
        {header("Recorded camera footage for the vehicle shown in Trips History.")}
        <Banner type="info" header="Pick one vehicle" multiline>
          Choose a single vehicle in Trips History (or click one of its trips on the map) to see its camera footage for that day.
        </Banner>
        <details className="vtp-small vtp-muted">
          <summary>Nothing appears after picking a vehicle?</summary>
          <p>Send this line to GPSFMS support (support@gpsfms.com):</p>
          <code className="vtp-code">{raw || "(no page state)"}</code>
        </details>
      </div>
    );
  }

  const title = `${name || cam?.name || "…"} · follows the vehicle and day picked in Trips History`;
  const dayNav = (
    <div className="vtp-daynav">
      <Button type="tertiary" onClick={() => setDayShift((s) => s - 1)} ariaLabel="Previous day">◀</Button>
      <span>{formatDay(win.from)}</span>
      <Button type="tertiary" disabled={win.to > now} onClick={() => setDayShift((s) => s + 1)} ariaLabel="Next day">▶</Button>
      <Button type="tertiary" disabled={loading} onClick={() => { loadedCache.delete(keyOf(deviceId, win)); setReload((n) => n + 1); }}>Refresh</Button>
    </div>
  );

  if (loading || (!day && !error)) {
    return (
      <div className="vtp-panel">
        {header(title)}
        {dayNav}
        <p className="vtp-muted">Asking the camera what it has recorded…</p>
      </div>
    );
  }
  if (error || !day) {
    return (
      <div className="vtp-panel">
        {header(title)}
        {dayNav}
        <Banner type="error" header="The camera service could not be reached" multiline>{error}</Banner>
      </div>
    );
  }
  if (!day.paired || !cam) {
    return (
      <div className="vtp-panel">
        {header(title)}
        {dayNav}
        <Banner type="info" header={day.paired ? "No camera on this vehicle" : "No cameras in this database"} multiline>
          {day.paired ? "This vehicle has no camera paired with it, so there is no footage to show." : "This MyGeotab database has no cameras connected to the GPSFMS camera service."}
        </Banner>
      </div>
    );
  }

  // ---- board 6: playing a slice ----
  if (play) {
    const p = play;
    const at = clockMs || p.from;
    const miniRows: TimelineRow[] = [{ key: "all", label: "", kind: "footage", spans: selectedFootage }];
    return (
      <div className="vtp-panel">
        {header(`${name || cam.name} · ${formatDay(win.from)} · recorded footage`)}
        <div className="vtp-stage" ref={stage}>
        {p.phase === "error" ? (
          <Banner type="warning" header="The footage did not start" multiline>{p.message}</Banner>
        ) : (
          <div className={`vtp-tiles${p.start && p.start.channels.length > 2 ? " vtp-tiles--grid" : ""}`}>
            {p.phase === "playing" && p.start ? (
              p.start.channels.map((c) => (
                <PlaybackPlayer key={c.channel} url={c.url} label={c.label} clock={formatClock(at, true)} onVideo={(el) => (el ? videos.current.set(c.channel, el) : videos.current.delete(c.channel))} />
              ))
            ) : (
              <div className="vtp-tile vtp-tile--wait">
                <div className="vtp-tile-note vtp-tile-note--info" role="status">
                  {p.phase === "starting" ? "Asking the camera for this footage…" : `Played ${formatLength(p.seconds * 1000)} from ${formatClock(p.from, true)}.`}
                </div>
              </div>
            )}
          </div>
        )}
        <div className="vtp-transport">
          {p.phase === "playing" ? (
            <>
              <Button type="secondary" onClick={togglePause}>{paused ? "▶ Play" : "❚❚ Pause"}</Button>
              <Button type="secondary" onClick={() => seekBy(-10)}>−10 s</Button>
              <Button type="secondary" onClick={() => seekBy(10)}>+10 s</Button>
              <strong className="vtp-clock">{formatClock(at, true)}</strong>
              <Button type="secondary" onClick={() => void toggleFull()}>⛶ Full screen</Button>
              <Button type="secondary" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); backToTimeline(at); }}>Stop</Button>
            </>
          ) : p.phase === "starting" ? (
            <>
              <span className="vtp-muted vtp-grow">Starting…</span>
              <Button type="secondary" onClick={() => backToTimeline()}>Stop</Button>
            </>
          ) : (
            <>
              {p.phase === "done" ? (
                <Button type="primary" disabled={p.from + p.seconds * 1000 >= now} onClick={() => void startPlayback(p.from + p.seconds * 1000)}>
                  Play next {formatLength(p.seconds * 1000)}
                </Button>
              ) : (
                <Button type="primary" onClick={() => void startPlayback(p.from)}>Try again</Button>
              )}
              <span className="vtp-grow" />
              <Button type="secondary" onClick={() => backToTimeline(p.phase === "done" ? p.from + p.seconds * 1000 : p.from)}>Back to the timeline</Button>
            </>
          )}
        </div>
        </div>
        {fullNote && <p className="vtp-small vtp-warn" role="status">{fullNote}</p>}
        <Timeline view={win} rows={miniRows} gaps={[]} moment={at} compact />
        <p className="vtp-small vtp-muted">
          Each play is {formatLength(p.seconds * 1000)} of footage{selected.length > 1 ? ` from each of ${selected.length} cameras` : ""}, sent over the machine's cellular plan, and it stops by itself.
        </p>
        <ClipCard api={api} day={day} camera={cam} win={win} initial={p.from} channels={selected} />
      </div>
    );
  }

  // ---- board 5: the day's footage ----
  const empty = day.footageStatus !== "ok";
  const why =
    !cam.powered ? "The camera is off, so the footage on it cannot be listed right now. It can be browsed while the machine is running. A clip can still be requested: the camera uploads it the next time it powers on."
    : day.footageStatus === "busy" ? "The camera is busy with another stream. Press Refresh in a moment."
    : day.footageStatus === "error" ? day.footageNote || "The camera did not answer. Press Refresh to ask again."
    : day.footageStatus === "offline" ? "The camera dropped its connection before it answered. Press Refresh to ask again."
    : "The camera has no footage for this day.";
  const canPlay = day.canLive && cam.powered && footageHere;
  return (
    <div className="vtp-panel">
      {header(title)}
      {dayNav}
      {channels.length > 0 && (
        <div className="vtp-cams">
          <span className="vtp-muted">Cameras</span>
          {channels.map((c) => {
            const on = selected.includes(c.channel);
            return (
              <button
                key={c.channel}
                type="button"
                className={`vtp-toggle${on ? " vtp-toggle--on" : ""}`}
                aria-pressed={on}
                onClick={() => setSelected((prev) => (on ? prev.filter((x) => x !== c.channel) : [...prev, c.channel].slice(-maxCams).sort((a, b) => a - b)))}
              >
                {on ? "✓ " : ""}
                {c.label}
              </button>
            );
          })}
        </div>
      )}
      <div className="vtp-card">
        <div className="vtp-card-head">
          <h4>Footage on the camera</h4>
          <div className="vtp-zoom" role="group" aria-label="Zoom">
            {(["day", "hour", "10min"] as Zoom[]).map((z) => (
              <button key={z} type="button" className={zoom === z ? "vtp-zoom--on" : ""} aria-pressed={zoom === z} onClick={() => changeZoom(z)}>
                {z === "day" ? "Day" : z === "hour" ? "Hour" : "10 min"}
              </button>
            ))}
          </div>
        </div>
        <Timeline view={view} rows={rows} gaps={gaps} moment={moment} onPick={setMoment} />
        {zoom !== "day" && (
          <div className="vtp-pan">
            <button type="button" disabled={view.from <= win.from} onClick={() => pan(-1)}>◀ Earlier</button>
            <span className="vtp-muted">
              {formatClock(view.from)} to {formatClock(view.to)}
            </span>
            <button type="button" disabled={view.to >= win.to} onClick={() => pan(1)}>Later ▶</button>
          </div>
        )}
        <div className="vtp-legend">
          <span><i className="vtp-key vtp-key--footage" /> Footage</span>
          <span><i className="vtp-key vtp-key--none" /> No footage</span>
          <span><i className="vtp-key vtp-key--ignition" /> Ignition on (GO)</span>
        </div>
        {empty && <p className="vtp-small vtp-warn">{why}</p>}
        {gaps.slice(0, 2).map((g) => (
          <button key={g.from} type="button" className="vtp-gapnote" onClick={() => moveTo(g.from + 1000)}>
            <strong>
              ⚠ {formatClock(g.from)} to {formatClock(g.to)}:
            </strong>{" "}
            the camera was recording while the GO reported no ignition.
          </button>
        ))}
        {gaps.length > 2 && <p className="vtp-small vtp-muted">+{gaps.length - 2} more like this on the timeline.</p>}
      </div>

      <div className="vtp-moment">
        <span className="vtp-muted">Selected moment</span>
        <div className="vtp-moment-row">
          <input
            className="vtp-moment-time"
            type="time"
            step={1}
            aria-label="Selected moment"
            value={toTimeInput(moment)}
            onChange={(e) => {
              const t = fromTimeInput(e.target.value, win);
              if (t != null) moveTo(t);
            }}
          />
          <div className="vtp-nudge" role="group" aria-label="Move the selected moment">
            {([[-60, "−1 min"], [-10, "−10 s"], [-1, "−1 s"], [1, "+1 s"], [10, "+10 s"], [60, "+1 min"]] as Array<[number, string]>).map(([d, label]) => (
              <button key={d} type="button" onClick={() => moveTo(moment + d * 1000)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <span className="vtp-small vtp-muted">Type the exact time, step it with the buttons, or click the timeline. Hour and 10 min zoom in.</span>
      </div>
      <div className="vtp-actions">
        <Button type="primary" disabled={!canPlay} onClick={() => void startPlayback(moment)}>▶ Play from here</Button>
        <Button type="secondary" disabled={selected.length === 0} onClick={() => setClipOpen((o) => !o)}>Request clip</Button>
      </div>
      {!day.canLive ? (
        <p className="vtp-small vtp-muted">Playing footage needs the "GPSFMS - View Live Camera Video" clearance. A clip can still be requested.</p>
      ) : cam.powered && !footageHere && !empty ? (
        <p className="vtp-small vtp-warn">There is no footage at this moment. Pick a green stretch of the timeline.</p>
      ) : (
        <p className="vtp-small vtp-muted">
          <strong>Play</strong> sends {formatLength(day.playSeconds * 1000)} of footage{selected.length > 1 ? ` from each of the ${selected.length} selected cameras` : ""} over the machine's cellular plan, then stops by itself. <strong>Request clip</strong> has the camera upload a clip you can keep; it arrives in a few minutes.
        </p>
      )}
      {clipOpen && <ClipCard api={api} day={day} camera={cam} win={win} initial={moment} channels={selected} />}
    </div>
  );
}
