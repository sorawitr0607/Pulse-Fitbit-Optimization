// Ports ReadinessEngine.kt (HRV / RHR / resp z-signals, ACWR, Foster monotony → a level) and the
// evaluateWithTrainingLoad wrapper from ReadinessTrainingLoad.kt. Not ported: the memo cache and copy ids.
import { foldHistory, isoEpochDay, isUsable, readinessHRVLnCfg, respCfg, restingHRCfg, sigma } from "./baselines";
import { readiness as readinessConfidence } from "./confidence";
import { evaluate as evaluateTrainingLoad, standardConfig, type TrainingLoadConfig, type TrainingLoadResult } from "./trainingLoad";
import type { MetricCfg, ScoreConfidence } from "./types";

/** One DailyMetric row's readiness fields. `trimp` is linear load (preferred); `effort` is daily Effort 0–100. */
export interface ReadinessDay {
  day: string;
  hrv?: number | null;
  rhr?: number | null;
  resp?: number | null;
  effort?: number | null;
  trimp?: number | null;
}

export type ReadinessLevel = "primed" | "balanced" | "strained" | "rundown" | "insufficient";
export type ReadinessFlag = "good" | "neutral" | "watch" | "bad";
export type ReadinessSignalKey = "hrv" | "rhr" | "respRate" | "acwr" | "monotony";
export type ReadinessDetail =
  | "HRV_GOOD" | "HRV_WATCH" | "HRV_BAD"
  | "RHR_GOOD" | "RHR_WATCH" | "RHR_BAD"
  | "RESP_WATCH" | "RESP_BAD"
  | "NORMAL_RANGE"
  | AcwrBand
  | "MONOTONY_WATCH";

export type ReadinessEvidence =
  | { kind: "metricVsBaseline"; value: number; baseline: number; decimals: number; unit: "ms" | "bpm" | "rpm" }
  | { kind: "monotony"; value: number }
  | { kind: "trainingLoad"; acute: number; chronic: number };

export interface ReadinessSignal {
  key: ReadinessSignalKey;
  flag: ReadinessFlag;
  detail: ReadinessDetail;
  evidence: ReadinessEvidence | null;
}

export interface Readiness {
  level: ReadinessLevel;
  signals: ReadinessSignal[];
  /** Acute:chronic workload ratio, or null without enough Effort history. */
  acwr: number | null;
  /** Foster monotony over the last week, or null. */
  monotony: number | null;
  confidence: ScoreConfidence;
}

export const baselineWindow = 30;
export const minBaseline = 7;
export const acuteWindow = 7;
export const chronicWindow = 28;
export const minChronic = 14;
export const respZWatch = 1.5;
export const respZBad = 2.0;
/** SleepStager.respPlausibleRangeBpm, inclusive. */
export const respPlausibleRange = { min: 8.0, max: 25.0 };
export const monotonyWatch = 2.0;

const inResp = (v: number) => v >= respPlausibleRange.min && v <= respPlausibleRange.max;

export const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);

/** Sample SD (n − 1); null for fewer than 2 points. */
export function sampleSD(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs) as number;
  return Math.sqrt(xs.reduce((acc, x) => acc + (x - m) * (x - m), 0) / (xs.length - 1));
}

const pick = (rows: ReadinessDay[], f: (d: ReadinessDay) => number | null | undefined): number[] =>
  rows.map(f).filter((v): v is number => v != null);

function zSignal(
  value: number | null | undefined,
  baseline: number[],
  key: "hrv" | "rhr",
  unit: "ms" | "bpm",
  higherIsBetter: boolean,
  cfg: MetricCfg,
  logDomain: boolean,
): ReadinessSignal | null {
  if (value == null || baseline.length < minBaseline) return null;
  // HRV is z-scored on lnRMSSD; the trailing window re-folds with hard-outlier rejection off.
  const tv = logDomain ? Math.log(Math.max(value, 1.0)) : value;
  const tb = logDomain ? baseline.map((b) => Math.log(Math.max(b, 1.0))) : baseline;
  const state = foldHistory(tb, cfg, false);
  if (!isUsable(state)) return null;
  const sigma = Math.max(1.253 * state.spread, 1e-9);
  if (sigma <= 0) return null;
  const m = state.baseline;
  const z = (higherIsBetter ? tv - m : m - tv) / sigma;
  const prefix = key === "hrv" ? "HRV" : "RHR";
  let flag: ReadinessFlag;
  let detail: ReadinessDetail;
  if (z >= 0.5) [flag, detail] = ["good", `${prefix}_GOOD`];
  else if (z >= -0.5) [flag, detail] = ["neutral", "NORMAL_RANGE"];
  else if (z >= -1.0) [flag, detail] = ["watch", `${prefix}_WATCH`];
  else [flag, detail] = ["bad", `${prefix}_BAD`];
  const evidence: ReadinessEvidence = { kind: "metricVsBaseline", value, baseline: logDomain ? Math.exp(m) : m, decimals: 0, unit };
  return { key, flag, detail, evidence };
}

export type AcwrBand = "LOAD_RAMPING_DOWN" | "LOAD_SWEET_SPOT" | "LOAD_BUILDING_FAST" | "LOAD_SPIKING";

/**
 * The one ACWR banding (noop's): < 0.8 ramping down, [0.8, 1.3) sweet spot, [1.3, 1.5) building fast, ≥ 1.5 spiking.
 * Readiness, Reports and Fitness all band through this, so 1.30 and 1.50 read the same everywhere.
 */
export function acwrBand(ratio: number): AcwrBand {
  if (ratio < 0.8) return "LOAD_RAMPING_DOWN";
  if (ratio < 1.3) return "LOAD_SWEET_SPOT";
  if (ratio < 1.5) return "LOAD_BUILDING_FAST";
  return "LOAD_SPIKING";
}

const ACWR_FLAG: Record<AcwrBand, ReadinessFlag> = { LOAD_RAMPING_DOWN: "neutral", LOAD_SWEET_SPOT: "good", LOAD_BUILDING_FAST: "watch", LOAD_SPIKING: "bad" };

export function acwrSignal(ratio: number, acute: number, chronic: number): ReadinessSignal {
  const detail = acwrBand(ratio);
  return { key: "acwr", flag: ACWR_FLAG[detail], detail, evidence: { kind: "trainingLoad", acute, chronic } };
}

/** Synthesize readiness from physiological recovery signals only; load (ACWR/monotony) is shown alongside as info (Lolli 2019; Impellizzeri 2020). */
function synthesize(signals: ReadinessSignal[], hasHistory: boolean): ReadinessLevel {
  const phys = signals.filter((s) => s.key === "hrv" || s.key === "rhr" || s.key === "respRate");
  if (!hasHistory || phys.length === 0) return "insufficient";
  const bad = phys.filter((s) => s.flag === "bad").length;
  const watch = phys.filter((s) => s.flag === "watch").length;
  const good = phys.filter((s) => s.flag === "good").length;
  if (bad >= 2) return "rundown";
  if (bad >= 1) return "strained";
  if (good >= 2 && watch === 0) return "primed";
  return "balanced";
}

/** Uncoupled EWMA ACWR (τ_acute=7, τ_chronic=28, chronic excludes today) over linear load (Murray 2017; Williams 2017). */
function uncoupledEwmaAcwr(loads: number[]): { acwr: number; acute: number; chronic: number } | null {
  if (loads.length < minChronic) return null;
  const aAcute = 2 / (acuteWindow + 1);
  const aChronic = 2 / (chronicWindow + 1);
  let acute = loads[0];
  let chronic = loads[0];
  let chronicPrior = loads[0];
  for (let i = 1; i < loads.length; i++) {
    chronicPrior = chronic;
    acute = loads[i] * aAcute + acute * (1 - aAcute);
    chronic = loads[i] * aChronic + chronic * (1 - aChronic);
  }
  if (chronicPrior <= 0) return null;
  return { acwr: acute / chronicPrior, acute, chronic: chronicPrior };
}

/**
 * Readiness from daily rows in any order. Strictly causal: never reads days after `today`.
 */
export function evaluate(days: ReadinessDay[], today: string | null = null): Readiness {
  const sorted = [...days].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const latest = today != null ? sorted.find((d) => d.day === today) : sorted.at(-1);
  if (!latest) return { level: "insufficient", signals: [], acwr: null, monotony: null, confidence: "calibrating" };
  const causal = sorted.filter((d) => d.day <= latest.day);
  const history = causal.filter((d) => d.day < latest.day);
  const recent = history.slice(-baselineWindow);
  const signals: ReadinessSignal[] = [];

  // HRV: 7-day rolling ln(RMSSD) when >=3 nights exist in last 7 calendar days (Vesterinen 2016; Plews 2014).
  const latestOrd = isoEpochDay(latest.day);
  const hrvLast7 =
    latestOrd != null
      ? causal
          .filter((d) => {
            const ord = isoEpochDay(d.day);
            return ord != null && latestOrd - ord >= 0 && latestOrd - ord < 7 && d.hrv != null;
          })
          .map((d) => d.hrv!)
      : [];
  const hrvEvalValue =
    hrvLast7.length >= 3
      ? Math.exp(hrvLast7.reduce((s, v) => s + Math.log(Math.max(v, 1.0)), 0) / hrvLast7.length)
      : latest.hrv;
  const hrv = zSignal(hrvEvalValue, pick(recent, (d) => d.hrv), "hrv", "ms", true, readinessHRVLnCfg, true);
  if (hrv) signals.push(hrv);
  const rhr = zSignal(latest.rhr, pick(recent, (d) => d.rhr), "rhr", "bpm", false, restingHRCfg, false);
  if (rhr) signals.push(rhr);

  const rr = latest.resp;
  if (rr != null && inResp(rr)) {
    const base = pick(recent, (d) => d.resp).filter(inResp);
    if (base.length >= minBaseline) {
      const st = foldHistory(base, respCfg, false);
      if (isUsable(st)) {
        const z = (rr - st.baseline) / sigma(st);
        const evidence: ReadinessEvidence = { kind: "metricVsBaseline", value: rr, baseline: st.baseline, decimals: 1, unit: "rpm" };
        if (z >= respZBad) signals.push({ key: "respRate", flag: "bad", detail: "RESP_BAD", evidence });
        else if (z >= respZWatch) signals.push({ key: "respRate", flag: "watch", detail: "RESP_WATCH", evidence });
      }
    }
  }

  // Prefer linear TRIMP when present so ACWR and Foster monotony are not corrupted by log compression.
  const loadSeries = pick(causal, (d) => d.trimp ?? d.effort);
  let acwr: number | null = null;
  let monotony: number | null = null;
  const ewma = uncoupledEwmaAcwr(loadSeries);
  if (ewma) {
    acwr = ewma.acwr;
    signals.push(acwrSignal(acwr, ewma.acute, ewma.chronic));
  }
  // Calendar 7-day Foster monotony over linear load.
  const week =
    latestOrd != null
      ? causal
          .filter((d) => {
            const ord = isoEpochDay(d.day);
            return ord != null && latestOrd - ord >= 0 && latestOrd - ord < acuteWindow;
          })
          .map((d) => d.trimp ?? d.effort)
          .filter((v): v is number => v != null)
      : loadSeries.slice(-acuteWindow);
  const sd = sampleSD(week);
  const m = mean(week);
  if (week.length >= 4 && sd != null && sd > 0 && m != null) {
    monotony = m / sd;
    if (monotony >= monotonyWatch) {
      signals.push({ key: "monotony", flag: "watch", detail: "MONOTONY_WATCH", evidence: { kind: "monotony", value: monotony } });
    }
  }

  const level = synthesize(signals, history.length > 0);
  const confidence = readinessConfidence(level !== "insufficient", pick(recent, (d) => d.hrv).length, baselineWindow);
  return { level, signals, acwr, monotony, confidence };
}

/** Readiness plus CTL/ATL/TSB over linear load (TRIMP when present, else Effort). */
export function evaluateWithTrainingLoad(
  days: ReadinessDay[],
  today: string | null = null,
  config: TrainingLoadConfig = standardConfig,
): { readiness: Readiness; trainingLoad: TrainingLoadResult } {
  return {
    readiness: evaluate(days, today),
    trainingLoad: evaluateTrainingLoad(
      days.map((d) => ({ day: d.day, load: d.trimp ?? d.effort ?? null })),
      today,
      config,
    ),
  };
}
