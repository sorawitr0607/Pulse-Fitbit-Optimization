// Ports SleepStager.sessionRestingHR (SleepStager.kt L3242): the lowest gated 5-minute mean HR inside a
// sleep. Recovery's RHR term and its 2 bpm floor were tuned on this construct.
import { percentile } from "./strain";
import type { HrSample } from "./types";

/** A bin must hold at least this many samples to win the floor. */
export const rhrMinBinSamples = 5;
/** A bin mean below this is a dropout artefact and cannot win. */
export const rhrMinPlausibleBpm = 25.0;
/** pulse addition, not noop: minutes with at least one HR sample needed before the night has a resting HR. */
export const minHrMinutes = 30;

/**
 * Resting HR (bpm, integer) for a sleep window [start, end], or null.
 * Uses the 10th percentile of gated 5-minute bin means with a relative dropout gate (>= 70% of night median)
 * so optical dropouts and longer-night min bias do not distort Recovery (Dial 2025).
 */
export function sessionRestingHR(start: number, end: number, hr: HrSample[], minMinutes = minHrMinutes): number | null {
  const seg = hr.filter((s) => s.ts >= start && s.ts <= end && s.bpm >= rhrMinPlausibleBpm);
  if (seg.length === 0) return null;
  if (new Set(seg.map((s) => Math.floor(s.ts / 60))).size < minMinutes) return null;

  const sortedBpms = seg.map((s) => s.bpm).sort((a, b) => a - b);
  const nightMedian = percentile(sortedBpms, 50);
  const floorBpm = Math.max(rhrMinPlausibleBpm, 0.7 * nightMedian);

  const windowS = 5 * 60;
  const gatedMeans: number[] = [];
  const plausibleMeans: number[] = [];
  let t = start;
  do {
    const isFinal = t + windowS >= end;
    const win = seg.filter((s) => s.ts >= t && (isFinal || s.ts < t + windowS));
    if (win.length > 0) {
      const mean = win.reduce((a, s) => a + s.bpm, 0) / win.length;
      if (mean >= floorBpm) {
        plausibleMeans.push(mean);
        if (win.length >= rhrMinBinSamples) gatedMeans.push(mean);
      }
    }
    t += windowS;
  } while (t < end);

  const pool = gatedMeans.length > 0 ? gatedMeans : plausibleMeans;
  if (pool.length > 0) return Math.round(percentile([...pool].sort((a, b) => a - b), 10));
  return Math.round(nightMedian);
}
