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
import type { DayData, FetchLike, PlaybackStart } from "./api.ts";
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
const CLIP_LENGTHS = [30, 60, 120, 180];
const DAY = 86_400_000;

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

function ClipCard({ api, day, win, initial, channels, onDone }: { api: PlaybackApi; day: DayData; win: Span; initial: number; channels: number[]; onDone?(): void }) {
  const [time, setTime] = useState(() => toTimeInput(initial));
  const [seconds, setSeconds] = useState(30);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => setTime(toTimeInput(initial)), [initial]);
  const start = fromTimeInput(time, win);
  const lengths = CLIP_LENGTHS.filter((s) => s <= day.clipMaxSeconds);
  const send = async () => {
    if (!day.camera || start == null) return;
    setBusy(true);
    setNote(null);
    try {
      await api.requestClip(day.camera, start, seconds, channels);
      setNote({ ok: true, text: `Requested ${formatLength(seconds * 1000)} from ${formatClock(start, true)}. It appears under Requests in the VisionTrack Dashboard in a few minutes${day.camera.powered ? "" : ", once the camera is powered again"}.` });
      onDone?.();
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
      {note ? (
        <p className={`vtp-small ${note.ok ? "vtp-ok" : "vtp-warn"}`} role="status">{note.text}</p>
      ) : (
        <p className="vtp-small vtp-muted">
          {day.channels.filter((c) => channels.includes(c.channel)).map((c) => c.label).join(" and ") || "No camera selected"}. The camera uploads the clip; it appears under Requests in the VisionTrack Dashboard in a few minutes.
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
  const [clipOpen, setClipOpen] = useState(false);
  const [play, setPlay] = useState<PlayState | null>(null);
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!visible || !deviceId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError("");
    setDay(null);
    setIgnition(null);
    setTrack([]);
    setClipOpen(false);
    void api.deviceName(deviceId).then((n) => seq === loadSeq.current && setName(n));
    // MyGeotab data must not wait for the camera, nor fail with it.
    void api.ignition(deviceId, win).then((ev) => seq === loadSeq.current && setIgnition(ev), () => seq === loadSeq.current && setIgnition(null));
    void api.track(deviceId, win).then((t) => seq === loadSeq.current && setTrack(t), () => undefined);
    api.day(deviceId, win).then(
      (d) => {
        if (seq !== loadSeq.current) return;
        setDay(d);
        const withFootage = [...new Set(d.footage.map((f) => f.channel))].sort((a, b) => a - b);
        const pick = (withFootage.length ? withFootage : d.channels.map((c) => c.channel)).slice(0, 2);
        setSelected(pick);
        const jump = clicked && clicked.at >= win.from && clicked.at < win.to ? clicked.at : 0;
        setMoment(jump || defaultMoment(win, d.footage.filter((f) => pick.includes(f.channel)), Date.now()));
        setLoading(false);
      },
      (e) => {
        if (seq !== loadSeq.current) return;
        setError(friendlyError(e));
        setLoading(false);
      }
    );
    // `clicked` is read, not watched: a click on another trip of the same unit only moves the playhead (below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, visible, deviceId, win.from, win.to, reload]);

  // A trip clicked on the map: move the playhead there (or to that trip's day).
  useEffect(() => {
    if (!clicked?.at || clicked.deviceId !== deviceId) return;
    if (clicked.at >= win.from && clicked.at < win.to) setMoment(clicked.at);
    else setDayShift((s) => s + Math.floor((clicked.at - win.from) / DAY));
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
  const view = useMemo(() => viewSpan(win, zoom, moment || win.from), [win, zoom, moment]);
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
      <Button type="tertiary" disabled={loading} onClick={() => setReload((n) => n + 1)}>Refresh</Button>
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
        {p.phase === "error" ? (
          <Banner type="warning" header="The footage did not start" multiline>{p.message}</Banner>
        ) : (
          <div className="vtp-tiles">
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
              <Button type="secondary" onClick={() => backToTimeline(at)}>Stop</Button>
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
        <Timeline view={win} rows={miniRows} gaps={[]} moment={at} compact />
        <p className="vtp-small vtp-muted">
          Each play is {formatLength(p.seconds * 1000)} of footage, sent from the camera over the machine's cellular plan, and it stops by itself.
        </p>
        <ClipCard api={api} day={day} win={win} initial={p.from} channels={selected} />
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
                onClick={() => setSelected((prev) => (on ? prev.filter((x) => x !== c.channel) : [...prev, c.channel].slice(-2).sort((a, b) => a - b)))}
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
              <button key={z} type="button" className={zoom === z ? "vtp-zoom--on" : ""} aria-pressed={zoom === z} onClick={() => setZoom(z)}>
                {z === "day" ? "Day" : z === "hour" ? "Hour" : "10 min"}
              </button>
            ))}
          </div>
        </div>
        <Timeline view={view} rows={rows} gaps={gaps} moment={moment} onPick={setMoment} />
        <div className="vtp-legend">
          <span><i className="vtp-key vtp-key--footage" /> Footage</span>
          <span><i className="vtp-key vtp-key--none" /> No footage</span>
          <span><i className="vtp-key vtp-key--ignition" /> Ignition on (GO)</span>
        </div>
        {empty && <p className="vtp-small vtp-warn">{why}</p>}
        {gaps.slice(0, 2).map((g) => (
          <button key={g.from} type="button" className="vtp-gapnote" onClick={() => setMoment(g.from + 1000)}>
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
        <div>
          <strong>{formatClock(moment, true)}</strong>
          <span className="vtp-muted">Click or drag on the timeline to change it.</span>
        </div>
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
          <strong>Play</strong> sends {formatLength(day.playSeconds * 1000)} of footage from the camera over the machine's cellular plan, then stops by itself. <strong>Request clip</strong> has the camera upload a clip you can keep; it arrives in a few minutes.
        </p>
      )}
      {clipOpen && <ClipCard api={api} day={day} win={win} initial={moment} channels={selected} />}
    </div>
  );
}
