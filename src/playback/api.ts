/**
 * Data for the Camera Playback panel.
 *
 * Camera facts, recorded footage and clip requests go through the GPSFMS
 * camera proxy with the signed-in user's own MyGeotab session (the proxy
 * checks it and only answers for assets that user can see). Ignition and
 * positions come straight from MyGeotab through the Map Add-In `service`.
 */
import type { IMapAddInService } from "./service";
import type { FootageSpan, IgnitionEvent, Span, TrackPoint } from "./logic.ts";

export const PROXY_BASE = "https://visiontrack-proxy.gpsfms.com";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CameraFacts {
  hardwareId: string;
  vehicleId: string;
  name: string;
  /** Reporting now. */
  online: boolean;
  /** Online, or still powered in its shutdown delay: footage can be browsed. */
  powered: boolean;
  lastReported: number;
}

export interface DayData {
  /** false = this database has no cameras paired. */
  paired: boolean;
  canLive: boolean;
  /** null = this unit has no camera. */
  camera: CameraFacts | null;
  channels: Array<{ channel: number; label: string }>;
  footage: FootageSpan[];
  /** ok · empty (camera answered, nothing recorded) · offline · busy · error · none */
  footageStatus: string;
  footageNote: string;
  playSeconds: number;
  /** Longest clip that can be asked for (sent as several parts when long). */
  clipMaxSeconds: number;
  /** A clip longer than this is split into parts of `clipPartSeconds`. */
  singleClipMaxSeconds: number;
  clipPartSeconds: number;
  /** Cameras one playback may show at once. */
  playMaxChannels: number;
}

export interface ClipResult {
  /** How many requests the clip was sent as, and how many of them went out. */
  partCount: number;
  partsSent: number;
  partError: string;
}

export interface PlaybackStart {
  channels: Array<{ channel: number; url: string; label: string }>;
  from: number;
  seconds: number;
  /** Wall-clock seconds before the proxy ends the session. */
  maxSeconds: number;
}

function pickServer(...candidates: unknown[]): string {
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const host = c.trim().replace(/^https?:\/\//i, "").replace(/[/:?#].*$/, "").toLowerCase();
    if (/^([a-z0-9-]+\.)*geotab\.com$/.test(host)) return host;
  }
  return "my.geotab.com";
}

const ms = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};

export class PlaybackApi {
  private service: IMapAddInService;
  private base: string;
  private fetchImpl: FetchLike;

  constructor(service: IMapAddInService, base: string = PROXY_BASE, fetchImpl?: FetchLike) {
    this.service = service;
    this.base = base.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async post(path: string, body: Record<string, unknown>, keepalive = false): Promise<any> {
    const s = await this.service.api.getSession();
    if (!s?.database || !s?.userName || !s?.sessionId) throw new Error("MyGeotab did not give this add-in a session.");
    const session = { server: pickServer(s.domain, typeof location !== "undefined" ? location.hostname : ""), database: s.database, userName: s.userName, sessionId: s.sessionId };
    const resp = await this.fetchImpl(`${this.base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, ...body }),
      keepalive,
    });
    let data: any = null;
    try {
      data = await resp.json();
    } catch {
      /* no body */
    }
    if (!resp.ok) throw new Error((data && typeof data.error === "string" && data.error) || `The camera service answered ${resp.status}.`);
    return data;
  }

  async day(deviceId: string, win: Span): Promise<DayData> {
    const d = await this.post("/api/playback/day", { deviceId, from: new Date(win.from).toISOString(), to: new Date(win.to).toISOString() });
    const cam = d?.camera && typeof d.camera.hardwareId === "string" ? d.camera : null;
    const footage: FootageSpan[] = [];
    for (const f of Array.isArray(d?.footage) ? d.footage : []) {
      const from = ms(f?.from);
      const to = ms(f?.to);
      if (typeof f?.channel === "number" && to > from) footage.push({ channel: f.channel, from, to });
    }
    return {
      paired: d?.paired === true,
      canLive: d?.canLiveView === true,
      camera: cam
        ? { hardwareId: cam.hardwareId, vehicleId: typeof cam.vehicleId === "string" ? cam.vehicleId : "", name: typeof cam.name === "string" ? cam.name : "", online: cam.online === true, powered: cam.powered === true, lastReported: ms(cam.lastReported) }
        : null,
      channels: (Array.isArray(d?.channels) ? d.channels : []).filter((c: any) => typeof c?.channel === "number").map((c: any) => ({ channel: c.channel, label: typeof c.label === "string" && c.label.trim() ? c.label.trim() : `Camera ${c.channel + 1}` })),
      footage,
      footageStatus: typeof d?.footageStatus === "string" ? d.footageStatus : "none",
      footageNote: typeof d?.footageNote === "string" ? d.footageNote : "",
      playSeconds: typeof d?.liveMaxSeconds === "number" && d.liveMaxSeconds > 0 ? d.liveMaxSeconds : 30,
      clipMaxSeconds: typeof d?.clipMaxSeconds === "number" && d.clipMaxSeconds > 0 ? d.clipMaxSeconds : 180,
      singleClipMaxSeconds: typeof d?.singleClipMaxSeconds === "number" && d.singleClipMaxSeconds > 0 ? d.singleClipMaxSeconds : 180,
      clipPartSeconds: typeof d?.clipPartSeconds === "number" && d.clipPartSeconds > 0 ? d.clipPartSeconds : 120,
      playMaxChannels: typeof d?.playMaxChannels === "number" && d.playMaxChannels > 0 ? d.playMaxChannels : 2,
    };
  }

  async start(camera: CameraFacts, from: number, seconds: number, channels: number[]): Promise<PlaybackStart> {
    const d = await this.post("/api/playback/start", { hardwareId: camera.hardwareId, vehicleId: camera.vehicleId || undefined, from: new Date(from).toISOString(), seconds, channels });
    const out: PlaybackStart["channels"] = [];
    for (const c of Array.isArray(d?.channels) ? d.channels : []) {
      if (typeof c?.url === "string" && c.url) out.push({ channel: typeof c.channel === "number" ? c.channel : out.length, url: c.url, label: typeof c.label === "string" && c.label ? c.label : `Camera ${out.length + 1}` });
    }
    if (!out.length) throw new Error("The camera did not start playback.");
    out.sort((a, b) => a.channel - b.channel);
    return { channels: out, from: ms(d?.from) || from, seconds: typeof d?.seconds === "number" ? d.seconds : seconds, maxSeconds: typeof d?.maxSeconds === "number" ? d.maxSeconds : seconds + 45 };
  }

  /** Never throws: the proxy ends the session itself at its limit. */
  async stop(hardwareId: string, keepalive = false): Promise<void> {
    try {
      await this.post("/api/live/stop", { hardwareId }, keepalive);
    } catch {
      /* covered by the proxy's own limit */
    }
  }

  /**
   * Ask the camera to upload a clip to keep. It shows up under Requests in the
   * VisionTrack Dashboard. A long clip is sent by the proxy as several parts,
   * which the Dashboard joins back into one video.
   */
  async requestClip(camera: CameraFacts, start: number, seconds: number, channels: number[]): Promise<ClipResult> {
    const d = await this.post("/api/request-video", { hardwareId: camera.hardwareId, vehicleId: camera.vehicleId || undefined, startDateTime: new Date(start).toISOString(), duration: seconds, channels });
    const partCount = typeof d?.partCount === "number" ? d.partCount : 1;
    return { partCount, partsSent: typeof d?.partsSent === "number" ? d.partsSent : partCount, partError: typeof d?.partError === "string" ? d.partError : "" };
  }

  // ---- MyGeotab, as the signed-in user ----

  async deviceName(deviceId: string): Promise<string> {
    try {
      const rows = await this.service.api.call("Get", { typeName: "Device", search: { id: deviceId }, propertySelector: { fields: ["id", "name"], isIncluded: true } });
      const name = Array.isArray(rows) ? rows[0]?.name : "";
      return typeof name === "string" && name.trim() ? name.trim() : deviceId;
    } catch {
      return deviceId;
    }
  }

  /** The GO's ignition records for the window (value 1 = on). */
  async ignition(deviceId: string, win: Span): Promise<IgnitionEvent[]> {
    const rows = await this.service.api.call("Get", {
      typeName: "StatusData",
      search: { deviceSearch: { id: deviceId }, diagnosticSearch: { id: "DiagnosticIgnitionId" }, fromDate: new Date(win.from).toISOString(), toDate: new Date(win.to).toISOString() },
      resultsLimit: 50000,
    });
    const out: IgnitionEvent[] = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      const t = ms(r?.dateTime);
      if (t && typeof r?.data === "number") out.push({ t, on: r.data >= 0.5 });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /** The GO's positions for the window, oldest first. */
  async track(deviceId: string, win: Span): Promise<TrackPoint[]> {
    const rows = await this.service.api.call("Get", {
      typeName: "LogRecord",
      search: { deviceSearch: { id: deviceId }, fromDate: new Date(win.from).toISOString(), toDate: new Date(win.to).toISOString() },
      resultsLimit: 50000,
    });
    const out: TrackPoint[] = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      const t = ms(r?.dateTime);
      if (t && typeof r?.latitude === "number" && typeof r?.longitude === "number" && (Math.abs(r.latitude) > 0.0001 || Math.abs(r.longitude) > 0.0001)) out.push({ t, lat: r.latitude, lng: r.longitude });
    }
    return out.sort((a, b) => a.t - b.t);
  }
}

export function friendlyError(err: unknown): string {
  if (err == null) return "Unknown error.";
  if (typeof err === "string") return err;
  const o = err as { message?: unknown };
  if (typeof o.message === "string" && o.message) return o.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
