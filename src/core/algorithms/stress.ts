// Own algorithm (docs/algorithms/stress.md): the Stress Monitor. Each still, awake minute's mean HR is
// z-scored against a personal daytime resting baseline folded as noop's DaytimeBaselines does
// (foldDaytimeBaseline), then mapped onto 0–3 with our own logistic, so a still minute at baseline reads
// near 0 as in the reference app. Minutes with steps nearby, workouts and sleep are excluded rather than guessed.
import { isUsable, sigma } from "../scoring/baselines";
import { daytimeHRAggregatePercentile, quantile } from "../scoring/stressBase";
import type { BaselineState, HrSample } from "../scoring/types";

export const stressConfig = {
  /** Logistic slope (*tunable*). */
  k: 1.5,
  /** z at the curve's midpoint, 1.5 (*tunable*). z = 0 → 0.29, z = 3 → 2.71. */
  z0: 1.5,
  /** A minute is still when it and the minutes this far either side have 0 steps (Hnatkova 2019: ±5 min). */
  stillWindowMin: 5,
  /** Post-workout EPOC exclusion in minutes (Børsheim & Bahr 2003). */
  postWorkoutEpocMin: 60,
  /** Low is below this (spec). */
  mediumFrom: 1,
  /** High is at or above this (spec). */
  highFrom: 2,
  /** An awake hour joins the day's aggregate with at least this many still minutes with HR (*tunable*). */
  minHourStillMinutes: 15,
  /** Population within-day still-minute σ prior (bpm) used during cold-start & as a minimum floor so standing/meals don't read as High Stress. */
  fallbackSigmaBpm: 6.0,
  minWithinDaySigmaBpm: 5.0,
};

/** [start, end) in unix seconds. */
export interface Interval {
  start: number;
  end: number;
}

/** Mean HR of each minute [start + 60m, start + 60m + 60), or null without a sample. */
export function minuteMeanHr(hr: HrSample[], start: number, end: number): (number | null)[] {
  const n = Math.max(0, Math.round((end - start) / 60));
  const sum = new Float64Array(n);
  const count = new Uint32Array(n);
  for (const s of hr) {
    const m = Math.floor((s.ts - start) / 60);
    if (m < 0 || m >= n) continue;
    sum[m] += s.bpm;
    count[m]++;
  }
  return Array.from(sum, (v, m) => (count[m] ? v / count[m] : null));
}

/** 3 / (1 + e^(−k(z − z0))): on (0, 3). */
export const stressLevel = (z: number): number => 3 / (1 + Math.exp(-stressConfig.k * (z - stressConfig.z0)));

export interface StressInput {
  /** Local midnight that starts the day, unix seconds. Minute m starts at start + 60m. */
  start: number;
  /** Next local midnight, so DST days have 1,380 or 1,500 minutes. */
  end: number;
  hr: HrSample[];
  /** Steps per minute, indexed like the minute grid. Missing entries count as 0. */
  steps: ArrayLike<number | undefined>;
  /** Workouts and every sleep session (main and naps) touching the day. */
  excluded: Interval[];
  /** foldDaytimeBaseline over the prior days' `dayAggregate` values, oldest first, today excluded. */
  baseline: BaselineState;
}

export interface StressResult {
  /** 0–3 per minute of the grid, or null when not scored (no HR, moving, workout or sleep). */
  minutes: (number | null)[];
  /** Mean of the scored minutes in each hour since `start`, or null. */
  hourly: (number | null)[];
  lowMin: number;
  mediumMin: number;
  highMin: number;
  /** Mean over scored minutes, or null with none. */
  average: number | null;
  /** True while the personal baseline is not usable and σ is the fixed fallback. */
  provisional: boolean;
  referenceHr: number | null;
  sigmaBpm: number;
  /**
   * Today's resting daytime HR: P10 of the waking hours' (06–22 local) still-minute mean HR, or null.
   * Fold it into later days' baselines.
   */
  dayAggregate: number | null;
}

export function stress(input: StressInput): StressResult {
  const { start, end, hr, steps, excluded, baseline } = input;
  const c = stressConfig;
  const means = minuteMeanHr(hr, start, end);
  const n = means.length;
  const provisional = !isUsable(baseline);
  const blocked = new Uint8Array(n);
  for (const { start: s, end: e } of excluded) {
    // Minute m overlaps [s, e) when start + 60m < e and start + 60m + 60 > s.
    for (let m = Math.max(0, Math.floor((s - start) / 60)); m < Math.min(n, Math.ceil((e - start) / 60)); m++) blocked[m] = 1;
  }
  for (let m = 0; m < n; m++) {
    if (!steps[m]) continue;
    for (let j = Math.max(0, m - c.stillWindowMin); j <= Math.min(n - 1, m + c.stillWindowMin); j++) blocked[j] = 1;
  }

  const still = means.map((bpm, m) => (bpm == null || blocked[m] ? null : bpm));

  // Waking hours are defined by non-sleep exclusions rather than a fixed 06–22 clock window.
  const hourMeans: number[] = [];
  for (let h = 0; h * 60 < n; h++) {
    const xs = still.slice(h * 60, h * 60 + 60).filter((v): v is number => v != null);
    if (xs.length >= c.minHourStillMinutes) hourMeans.push(meanOf(xs)!);
  }
  const dayAggregate = hourMeans.length ? quantile(hourMeans.sort((a, b) => a - b), daytimeHRAggregatePercentile) : null;
  // Within-day MAD of still minutes provides a physiological scale that avoids the between-day P10 cliff on Day 4.
  const stillVals = still.filter((v): v is number => v != null).sort((a, b) => a - b);
  const withinDayMadSigma =
    stillVals.length >= 30
      ? (() => {
          const med = quantile(stillVals, 0.5);
          const absDevs = stillVals.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
          return 1.4826 * quantile(absDevs, 0.5);
        })()
      : null;
  const shrunkWithinDay =
    withinDayMadSigma != null ? 0.5 * withinDayMadSigma + 0.5 * c.fallbackSigmaBpm : c.fallbackSigmaBpm;
  const effectiveSigmaBpm = provisional
    ? Math.max(c.minWithinDaySigmaBpm, shrunkWithinDay)
    : Math.max(c.minWithinDaySigmaBpm, sigma(baseline), shrunkWithinDay);
  // A baseline with no accepted day holds a placeholder centre; use today's own aggregate instead.
  const referenceHr = baseline.nValid > 0 ? baseline.baseline : dayAggregate;

  const minutes = still.map((bpm) => (bpm == null || referenceHr == null ? null : stressLevel((bpm - referenceHr) / effectiveSigmaBpm)));
  const hourly: (number | null)[] = [];
  for (let h = 0; h * 60 < n; h++) hourly.push(meanOf(minutes.slice(h * 60, h * 60 + 60)));
  const scored = minutes.filter((v): v is number => v != null);
  return {
    minutes,
    hourly,
    lowMin: scored.filter((v) => v < c.mediumFrom).length,
    mediumMin: scored.filter((v) => v >= c.mediumFrom && v < c.highFrom).length,
    highMin: scored.filter((v) => v >= c.highFrom).length,
    average: meanOf(scored),
    provisional,
    referenceHr,
    sigmaBpm: effectiveSigmaBpm,
    dayAggregate,
  };
}

function meanOf(xs: (number | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (x == null) continue;
    sum += x;
    count++;
  }
  return count ? sum / count : null;
}
