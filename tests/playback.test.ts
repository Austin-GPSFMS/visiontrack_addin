import { test } from "node:test";
import assert from "node:assert/strict";
import {
  axisTicks, clipSpans, defaultMoment, fractionOf, fromTimeInput, ignitionSpans, mergeSpans, positionAt, readDevice, readWindow, recordingWithoutIgnition,
  shiftWindow, spanAt, subtractSpans, timeAtFraction, toTimeInput, viewSpan, formatLength,
} from "../src/playback/logic.ts";

// All data here is made up. Times are built in the machine's own zone so the test passes anywhere.
const D = new Date(2030, 2, 4, 0, 0, 0, 0).getTime();
const H = 3_600_000;
const M = 60_000;
const win = { from: D, to: D + 24 * H };
const sp = (a: number, b: number) => ({ from: D + a * H, to: D + b * H });

test("spans merge, clip and subtract", () => {
  assert.deepEqual(mergeSpans([sp(3, 4), sp(1, 2), sp(2, 2.5), sp(5, 5)]), [sp(1, 2.5), sp(3, 4)]);
  assert.deepEqual(mergeSpans([{ from: 0, to: 10 }, { from: 11, to: 20 }], 2), [{ from: 0, to: 20 }]);
  assert.deepEqual(clipSpans([sp(-2, 1), sp(23, 30), sp(40, 41)], win), [sp(0, 1), sp(23, 24)]);
  assert.deepEqual(subtractSpans([sp(5, 16)], [sp(4, 11), sp(12, 13), sp(14, 20)]), [sp(11, 12), sp(13, 14)]);
  assert.deepEqual(subtractSpans([sp(1, 2)], []), [sp(1, 2)]);
  assert.equal(spanAt([sp(1, 2)], D + 1.5 * H)?.from, D + H);
  assert.equal(spanAt([sp(1, 2)], D + 2 * H), null);
});

test("ignition periods from the GO's on/off records", () => {
  const ev = (h: number, on: boolean) => ({ t: D + h * H, on });
  assert.deepEqual(ignitionSpans([ev(5, true), ev(11, false), ev(12, true), ev(13, false)], win, D + 30 * H), [sp(5, 11), sp(12, 13)]);
  // first record is "off": it was on from the start of the day
  assert.deepEqual(ignitionSpans([ev(2, false), ev(6, true), ev(7, false)], win, D + 30 * H), [sp(0, 2), sp(6, 7)]);
  // still on: runs to now, never into the future
  assert.deepEqual(ignitionSpans([ev(9, true)], win, D + 10 * H), [sp(9, 10)]);
  assert.deepEqual(ignitionSpans([ev(9, true), ev(9.5, true)], win, D + 30 * H), [sp(9, 24)]);
  assert.deepEqual(ignitionSpans([], win, D + 30 * H), []);
});

test("camera recording while the GO reports no ignition", () => {
  const footage = [sp(5, 11.02), sp(12, 16.3)];
  const ign = [sp(5, 11), sp(12, 13.1), sp(14, 16.3)];
  // 11:00–11:01 is the shutdown delay (under five minutes); 13:06–14:00 is the real one
  assert.deepEqual(recordingWithoutIgnition(footage, ign, 5 * M), [sp(13.1, 14)]);
  // no ignition data at all: nothing can be said
  assert.deepEqual(recordingWithoutIgnition(footage, [], 5 * M), []);
});

test("zoom keeps the playhead in view and inside the day", () => {
  assert.deepEqual(viewSpan(win, "day", D + 10 * H), win);
  assert.deepEqual(viewSpan(win, "hour", D + 10 * H), sp(9.5, 10.5));
  assert.deepEqual(viewSpan(win, "hour", D + 0.1 * H), sp(0, 1));
  assert.deepEqual(viewSpan(win, "10min", D + 24 * H), { from: D + 24 * H - 10 * M, to: D + 24 * H });
  const v = sp(10, 11);
  assert.equal(fractionOf(D + 10.25 * H, v), 0.25);
  assert.equal(timeAtFraction(0.5, v), D + 10.5 * H);
  assert.equal(timeAtFraction(-3, v), D + 10 * H);
  assert.equal(timeAtFraction(9, v), D + 11 * H);
  assert.deepEqual(axisTicks(win).map((t) => (t - D) / H), [0, 4, 8, 12, 16, 20, 24]);
  assert.deepEqual(axisTicks(sp(10, 11)).map((t) => (t - D) / M), [600, 610, 620, 630, 640, 650, 660]);
});

test("the starting moment: near the end of the last footage, else now, else midday", () => {
  assert.equal(defaultMoment(win, [sp(5, 11), sp(12, 16)], D + 40 * H), D + 16 * H - M);
  assert.equal(defaultMoment(win, [sp(5, 20)], D + 9 * H), D + 9 * H - M);
  assert.equal(defaultMoment(win, [], D + 9 * H), D + 9 * H);
  assert.equal(defaultMoment(win, [], D + 40 * H), D + 12 * H);
});

test("the vehicle and day come from the Trips History page state", () => {
  assert.equal(readDevice({ devices: ["b12"] }), "b12");
  assert.equal(readDevice({ devices: [{ id: "b12" }] }), "b12");
  assert.equal(readDevice({ devices: ["b1", "b2"] }), "");
  assert.equal(readDevice({ devices: [] }), "");
  assert.equal(readDevice({ device: { id: "b7" } }), "b7");
  assert.equal(readDevice(null), "");
  const w = readWindow({ dateRange: { startDate: new Date(D).toISOString(), endDate: new Date(D + 24 * H - 1).toISOString() } }, D + 99 * H);
  assert.deepEqual([w.from, w.to, w.fromPage], [D, D + 24 * H, true]);
  // a week picked in Trips History: the first day of it
  const week = readWindow({ dateRange: { startDate: new Date(D).toISOString(), endDate: new Date(D + 7 * 24 * H - 1).toISOString() } }, D);
  assert.deepEqual([week.from, week.to], [D, D + 24 * H]);
  // unreadable: today, local
  const today = readWindow({ somethingElse: 1 }, D + 15 * H);
  assert.deepEqual([today.from, today.to, today.fromPage], [D, D + 24 * H, false]);
  assert.deepEqual(shiftWindow(win, -1), { from: D - 24 * H, to: D });
});

test("clip start typed as a time lands on the day shown", () => {
  assert.equal(toTimeInput(D + 10 * H + 42 * M + 15_000), "10:42:15");
  assert.equal(fromTimeInput("10:42:15", win), D + 10 * H + 42 * M + 15_000);
  assert.equal(fromTimeInput("10:42", win), D + 10 * H + 42 * M);
  assert.equal(fromTimeInput("nonsense", win), null);
  // a window that starts at 6 am and runs past midnight
  const late = { from: D + 6 * H, to: D + 30 * H };
  assert.equal(fromTimeInput("01:00:00", late), D + 25 * H);
  assert.equal(formatLength(30_000), "30 s");
  assert.equal(formatLength(180_000), "3 min");
  assert.equal(formatLength(65 * M), "1 h 05 min");
});

test("where the GO was at a moment", () => {
  const track = [0, 1, 2, 30].map((m) => ({ t: D + m * M, lat: m, lng: -m }));
  assert.equal(positionAt(track, D + 1.5 * M)?.lat, 1);
  assert.equal(positionAt(track, D + 2 * M)?.lat, 2);
  assert.equal(positionAt(track, D + 25 * M)?.lat, 30); // 23 min after the last fix, 5 before the next
  assert.equal(positionAt(track, D - 3 * M)?.lat, 0);
  assert.equal(positionAt(track, D + 90 * M)?.lat, 30);
  assert.equal(positionAt([], D), null);
});
