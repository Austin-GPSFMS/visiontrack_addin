/**
 * One camera's RECORDED footage, as HLS straight from the camera platform's
 * storage. The camera uploads the slice that was asked for and the playlist
 * grows as it arrives, so playback starts at the beginning (not at the "live"
 * end) and the tile says what it is waiting for.
 */
import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";

type Note = { text: string; tone: "info" | "warn" | "bad" };

const FIRST_FRAME_WAIT_MS = 25_000;
const PLAYLIST_RETRIES = 8;
const PLAYLIST_RETRY_MS = 2_500;

export function PlaybackPlayer({ url, label, clock, onVideo }: { url: string; label: string; clock: string; onVideo(el: HTMLVideoElement | null): void }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [note, setNote] = useState<Note | null>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    onVideo(video);
    let hls: Hls | null = null;
    let cancelled = false;
    let retries = 0;
    let mediaRecoveries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setNote({ text: "Asking the camera for this footage…", tone: "info" });

    const onPlaying = () => setNote(null);
    video.addEventListener("playing", onPlaying);
    const waitTimer = setTimeout(() => {
      setNote((n) => (n && n.tone === "info" ? { text: "No video yet. The camera accepted the request but has not sent the footage: it may have lost signal or powered off.", tone: "warn" } : n));
    }, FIRST_FRAME_WAIT_MS);
    const onNativeError = () => setNote({ text: `The browser could not play this footage${video.error?.code ? ` (media error ${video.error.code})` : ""}.`, tone: "bad" });

    if (Hls.isSupported()) {
      // startPosition 0: play the slice from its first second. No worker: the add-in frame is sandboxed.
      const h = new Hls({ startPosition: 0, lowLatencyMode: false, maxBufferLength: 40, enableWorker: false });
      hls = h;
      h.on(Hls.Events.ERROR, (_e, data) => {
        const code = data?.response?.code;
        const what = (data?.details ?? data?.type ?? "error") + (code ? ` (HTTP ${code})` : "");
        // The label only: the stream address is signed and never logged.
        console.warn(`[CameraPlayback] ${label}: ${what}${data?.fatal ? " (fatal)" : ""}`);
        if (!data?.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (code === 401 || code === 403) return setNote({ text: `The video server refused the footage (HTTP ${code}).`, tone: "bad" });
          if (retries < PLAYLIST_RETRIES) {
            retries += 1;
            setNote({ text: "Waiting for the camera to send the footage…", tone: "info" });
            retryTimer = setTimeout(() => {
              if (cancelled) return;
              h.loadSource(url);
              h.startLoad(0);
            }, PLAYLIST_RETRY_MS);
          } else setNote({ text: `No footage arrived: ${what}.`, tone: "bad" });
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoveries < 2) {
            mediaRecoveries += 1;
            h.recoverMediaError();
          } else setNote({ text: `This browser cannot decode the camera's video (${what}).`, tone: "bad" });
        } else setNote({ text: `Playback error: ${what}.`, tone: "bad" });
      });
      h.on(Hls.Events.MANIFEST_PARSED, () => void video.play().catch(() => undefined));
      h.loadSource(url);
      h.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.addEventListener("error", onNativeError);
      video.src = url;
      void video.play().catch(() => undefined);
    } else setNote({ text: "This browser cannot play this footage.", tone: "bad" });

    return () => {
      cancelled = true;
      onVideo(null);
      clearTimeout(waitTimer);
      if (retryTimer) clearTimeout(retryTimer);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("error", onNativeError);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, label]);

  return (
    <div className="vtp-tile">
      <video ref={ref} className="vtp-video" autoPlay playsInline muted />
      <span className="vtp-tile-badge">PLAYBACK</span>
      <span className="vtp-tile-label">{label}</span>
      {!note && <span className="vtp-tile-clock">{clock}</span>}
      {note && (
        <div className={`vtp-tile-note vtp-tile-note--${note.tone}`} role="status">
          {note.text}
        </div>
      )}
    </div>
  );
}
