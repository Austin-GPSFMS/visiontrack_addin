/** The footage timeline: a GO ignition band, one band per camera, a playhead that follows the pointer. */
import { useRef } from "react";
import { axisTicks, clipSpans, formatClock, formatTick, fractionOf, timeAtFraction } from "./logic.ts";
import type { Span } from "./logic.ts";

export interface TimelineRow {
  key: string;
  label: string;
  spans: Span[];
  kind: "ignition" | "footage";
  /** No data for this row (shown hatched, with the reason as a tooltip). */
  unknown?: string;
}

function Bars({ spans, view, kind }: { spans: Span[]; view: Span; kind: string }) {
  return (
    <>
      {clipSpans(spans, view).map((s) => {
        const left = fractionOf(s.from, view) * 100;
        const width = Math.max(0.35, (fractionOf(s.to, view) - fractionOf(s.from, view)) * 100);
        return <span key={`${s.from}-${s.to}`} className={`vtp-bar vtp-bar--${kind}`} style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }} />;
      })}
    </>
  );
}

export function Timeline({ view, rows, gaps, moment, onPick, compact }: { view: Span; rows: TimelineRow[]; gaps: Span[]; moment: number; onPick?(t: number): void; compact?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);
  const pick = (clientX: number) => {
    const el = ref.current;
    if (!el || !onPick) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0) onPick(timeAtFraction((clientX - r.left) / r.width, view));
  };
  const f = fractionOf(moment, view);
  const inView = f >= 0 && f <= 1;
  const ticks = axisTicks(view);
  return (
    <div className={`vtp-tl${compact ? " vtp-tl--compact" : ""}`}>
      <div className="vtp-tl-labels" aria-hidden={compact}>
        {!compact && rows.map((r) => <div key={r.key} className={`vtp-tl-label vtp-tl-label--${r.kind}`}>{r.label}</div>)}
      </div>
      <div className="vtp-tl-main">
        <div
          ref={ref}
          className={`vtp-tl-tracks${onPick ? " vtp-tl-tracks--pick" : ""}`}
          role={onPick ? "slider" : undefined}
          aria-label={onPick ? "Moment in the day" : undefined}
          aria-valuetext={onPick ? formatClock(moment, true) : undefined}
          tabIndex={onPick ? 0 : undefined}
          onPointerDown={(e) => {
            if (!onPick) return;
            dragging.current = true;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            pick(e.clientX);
          }}
          onPointerMove={(e) => dragging.current && pick(e.clientX)}
          onPointerUp={() => (dragging.current = false)}
          onPointerCancel={() => (dragging.current = false)}
          onKeyDown={(e) => {
            if (!onPick) return;
            const step = (view.to - view.from) / 100;
            if (e.key === "ArrowLeft") onPick(Math.max(view.from, moment - step));
            if (e.key === "ArrowRight") onPick(Math.min(view.to - 1000, moment + step));
          }}
        >
          {rows.map((r) => (
            <div key={r.key} className={`vtp-track vtp-track--${r.kind}${r.unknown ? " vtp-track--unknown" : ""}`} title={r.unknown}>
              <Bars spans={r.spans} view={view} kind={r.kind} />
            </div>
          ))}
          {clipSpans(gaps, view).map((g) => (
            <span key={`gap-${g.from}`} className="vtp-gap" style={{ left: `${fractionOf(g.from, view) * 100}%`, width: `${(fractionOf(g.to, view) - fractionOf(g.from, view)) * 100}%` }} />
          ))}
          {inView && (
            <span className="vtp-head" style={{ left: `${f * 100}%` }}>
              {!compact && <span className="vtp-head-time">{formatClock(moment)}</span>}
            </span>
          )}
        </div>
        <div className="vtp-axis">
          {ticks.map((t) => {
            const at = fractionOf(t, view);
            // The first and last labels stay inside the track instead of hanging off its ends.
            return (
              <span key={t} className={at < 0.04 ? "vtp-axis--first" : at > 0.96 ? "vtp-axis--last" : undefined} style={{ left: `${at * 100}%` }}>
                {formatTick(t)}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}
