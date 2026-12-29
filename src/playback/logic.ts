/**
 * Pure rules for the Camera Playback panel — no DOM, no network, so it runs
 * under `node --test`. All times are ms since epoch.
 */

export interface Span {
  from: number;
  to: number;
}

export interface FootageSpan extends Span {
  channel: number;
}

export interface DayWindow extends Span {
  /** true when the window came from the Trips History page's own date range. */
  fromPage: boolean;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Sort and join spans that touch or overlap (within `gapMs`). */
export function mergeSpans(spans: Span[], gapMs = 0): Span[] {
  const rows = spans.filter((s) => s.to > s.from).sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const s of rows) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to + gapMs) last.to = Math.max(last.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}

export function clipSpans(spans: Span[], win: Span): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const from = Math.max(s.from, win.from);
    const to = Math.min(s.to, win.to);
    if (to > from) out.push({ from, to });
  }
  return out;
}

/** Parts of `a` not covered by `b` (both merged and sorted). */
export function subtractSpans(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of a) {
    let cur = s.from;
    for (const c of b) {
      if (c.to <= cur) continue;
      if (c.from >= s.to) break;
      if (c.from > cur) out.push({ from: cur, to: c.from });
      cur = Math.max(cur, c.to);
      if (cur >= s.to) break;
    }
    if (cur < s.to) out.push({ from: cur, to: s.to });
  }
  return out;
}

export function spanAt(spans: Span[], t: number): Span | null {
  for (const s of spans) if (t >= s.from && t < s.to) return s;
  return null;
}

export interface IgnitionEvent {
  t: number;
  on: boolean;
}

/**
 * Ignition-on periods inside the window from the GO's ignition records. The
 * state before the first record is taken from that record (first is "off" =
 * it was on until then). `end` closes a period still open (now, or the
 * window's end if that is earlier). No records = nothing known = no periods.
 */
export function ignitionSpans(events: IgnitionEvent[], win: Span, now: number): Span[] {
  const rows = [...events].sort((a, b) => a.t - b.t);
  if (!rows.length) return [];
  const end = Math.min(win.to, now);
  const out: Span[] = [];
  let openAt: number | null = rows[0].on ? null : win.from;
  for (const e of rows) {
    if (e.on) {
      if (openAt === null) openAt = e.t;
    } else if (openAt !== null) {
      out.push({ from: openAt, to: e.t });
      openAt = null;
    }
  }
  if (openAt !== null && end > openAt) out.push({ from: openAt, to: end });
  return clipSpans(mergeSpans(out), win);
}

/**
 * Stretches where the camera was recording while the GO reported no ignition,
 * at least `minMs` long. With cameras wired to ignition that should not
 * happen: the GO lost power or signal while the machine ran. Only meaningful
 * when ignition data exists for the window.
 */
export function recordingWithoutIgnition(footage: Span[], ignition: Span[], minMs: number): Span[] {
  if (!ignition.length) return [];
  return subtractSpans(mergeSpans(footage), mergeSpans(ignition)).filter((s) => s.to - s.from >= minMs);
}

export type Zoom = "day" | "hour" | "10min";

/** The stretch of time the timeline shows: the whole window, or an hour / ten minutes around the playhead. */
export function viewSpan(win: Span, zoom: Zoom, moment: number): Span {
  if (zoom === "day") return { from: win.from, to: win.to };
  const width = zoom === "hour" ? HOUR : HOUR / 6;
  const full = win.to - win.from;
  if (width >= full) return { from: win.from, to: win.to };
  let from = moment - width / 2;
  from = Math.max(win.from, Math.min(win.to - width, from));
  return { from, to: from + width };
}

export function fractionOf(t: number, view: Span): number {
  return (t - view.from) / (view.to - view.from);
}

export function timeAtFraction(f: number, view: Span): number {
  const c = Math.min(1, Math.max(0, f));
  return Math.round(view.from + c * (view.to - view.from));
}

/** About five evenly spaced, round tick times for the axis. */
export function axisTicks(view: Span): number[] {
  const width = view.to - view.from;
  const steps = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR];
  const step = steps.find((s) => width / s <= 6) ?? 6 * HOUR;
  // Round against local midnight so ticks land on round local times.
  const base = new Date(view.from);
  base.setHours(0, 0, 0, 0);
  const out: number[] = [];
  for (let t = base.getTime() + Math.ceil((view.from - base.getTime()) / step) * step; t <= view.to; t += step) out.push(t);
  return out;
}

/** A sensible moment to start on: now if the window holds it, else the end of the last footage, else the middle. */
export function defaultMoment(win: Span, footage: Span[], now: number): number {
  const merged = mergeSpans(footage);
  if (merged.length) {
    const last = merged[merged.length - 1];
    // A little before the end, so "Play from here" has something to play.
    return Math.max(last.from, Math.min(last.to, now) - 60_000);
  }
  if (now >= win.from && now < win.to) return now;
  return Math.round((win.from + win.to) / 2);
}

function refId(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") return (v as { id: string }).id;
  return "";
}

/** The asset shown in Trips History, from the page's own state (`devices` in its URL). "" when none or several. */
export function readDevice(pageState: unknown): string {
  const o = (pageState && typeof pageState === "object" ? pageState : {}) as Record<string, unknown>;
  for (const key of ["devices", "device", "deviceId", "id"]) {
    const v = o[key];
    if (Array.isArray(v)) {
      const ids = v.map(refId).filter(Boolean);
      if (ids.length === 1) return ids[0];
      if (ids.length > 1) return "";
    } else {
      const id = refId(v);
      if (id && id !== "all") return id;
    }
  }
  return "";
}

/**
 * The day to show: the page's date range when it can be read (its first 24
 * hours if it is longer), else today in the browser's time zone.
 */
export function readWindow(pageState: unknown, now: number): DayWindow {
  const o = (pageState && typeof pageState === "object" ? pageState : {}) as Record<string, unknown>;
  const range = (o.dateRange && typeof o.dateRange === "object" ? o.dateRange : o) as Record<string, unknown>;
  const parse = (v: unknown) => (typeof v === "string" ? Date.parse(v) : v instanceof Date ? v.getTime() : NaN);
  const from = parse(range.startDate ?? range.fromDate ?? range.from);
  const to = parse(range.endDate ?? range.toDate ?? range.to);
  if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
    // 23:59:59.999 ends are rounded up to the next whole second so a day is 24 h, not 24 h minus 1 ms.
    const end = Math.min(from + DAY, Math.ceil(to / 1000) * 1000);
    return { from, to: end, fromPage: true };
  }
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return { from: d.getTime(), to: d.getTime() + DAY, fromPage: false };
}

export function shiftWindow(win: Span, days: number): Span {
  return { from: win.from + days * DAY, to: win.to + days * DAY };
}

export function formatClock(t: number, withSeconds = false): string {
  return new Date(t).toLocaleTimeString([], withSeconds ? { hour: "numeric", minute: "2-digit", second: "2-digit" } : { hour: "numeric", minute: "2-digit" });
}

/** Axis label: "4 AM" on the hour, "10:30 AM" otherwise. */
export function formatTick(t: number): string {
  const d = new Date(t);
  return d.toLocaleTimeString([], d.getMinutes() === 0 ? { hour: "numeric" } : { hour: "numeric", minute: "2-digit" });
}

export function formatDay(t: number): string {
  return new Date(t).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric", year: "numeric" });
}

/** "45 s", "5 min", "1 h 05 min" */
export function formatLength(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/** hh:mm[:ss] for a <input type="time">, in the browser's zone. */
export function toTimeInput(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** The time typed into a <input type="time">, on the window's own day; null when it is not inside the window. */
export function fromTimeInput(value: string, win: Span): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  const d = new Date(win.from);
  d.setHours(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), 0);
  let t = d.getTime();
  if (t < win.from) t += DAY; // the window may run past midnight
  return t >= win.from && t < win.to ? t : null;
}

export interface TrackPoint {
  t: number;
  lat: number;
  lng: number;
}

/** The GO's last known position at or before `t` (within 10 minutes), else the first one just after. */
export function positionAt(track: TrackPoint[], t: number): TrackPoint | null {
  if (!track.length) return null;
  let lo = 0;
  let hi = track.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid].t <= t) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best >= 0 && t - track[best].t <= 600_000) return track[best];
  const next = track[best + 1];
  if (next && next.t - t <= 600_000) return next;
  return best >= 0 ? track[best] : null;
}
