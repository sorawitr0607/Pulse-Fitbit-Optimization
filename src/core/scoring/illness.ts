// Ports IllnessSignalEngine.kt (multi-signal heads-up with corroboration and confounder suppression) and
// the illness half of V5HealthSignals.kt (trailing-window z-scores and the per-signal trust gate).
// Not ported: IllnessDistance, the cycle and body-clock engines. Wellness only, never a diagnosis.

import { foldHistory, isUsable, readinessHRVLnCfg, respCfg, restingHRCfg, sigma, skinTempCfg } from "./baselines";

export const raiseThreshold = 50.0;
export const mildThreshold = 25.0;
export const minCorroboratingSignals = 2;
export const signalZThreshold = 2.0;
export const kZToScore = 22.0;
export const perSignalCap = 40.0;
export const confounderDampen = 0.45;
export const disclaimerTail = "On-device estimate - not a diagnosis.";

/** V5HealthSignals: trailing nights for the rolling z baseline, and the minimum before a z is trusted. */
export const illnessBaselineWindow = 30;
export const illnessMinBaselineNights = 14;

export type IllnessSignalKey = "restingHR" | "skinTemp" | "hrv" | "respiration";

/** z oriented so positive is more illness-like (HRV passes its negated z). `present: false` skips it. */
export interface SignalReading {
  zIllnessward: number;
  present?: boolean;
}

export type IllnessInputs = Partial<Record<IllnessSignalKey, SignalReading | null>>;

/** Same-day confounders. `baselineTrusted: false` keeps the engine silent. */
export interface IllnessContext {
  alcohol?: boolean;
  stress?: boolean;
  sauna?: boolean;
  hardOrLateWorkout?: boolean;
  travelPhaseJump?: boolean;
  alreadyUnwell?: boolean;
  baselineTrusted?: boolean;
}

export type IllnessLevel = "quiet" | "mild" | "raised" | "suppressed" | "alreadyUnwell";

export interface IllnessResult {
  score: number;
  level: IllnessLevel;
  /** Labels (from firedLabels) of the signals that cleared signalZThreshold, in fixed key order. */
  firedSignals: string[];
  suppressedBy: string[];
  signalCount: number;
  copy: string;
}

const order: IllnessSignalKey[] = ["restingHR", "skinTemp", "hrv", "respiration"];

export function evaluate(
  inputs: IllnessInputs,
  context: IllnessContext = {},
  firedLabels: Partial<Record<IllnessSignalKey, string>> = {},
): IllnessResult {
  let rawScore = 0.0;
  const firedKeys: IllnessSignalKey[] = [];
  for (const key of order) {
    const r = inputs[key];
    if (!r || r.present === false) continue;
    const over = r.zIllnessward - signalZThreshold;
    if (over <= 0) continue;
    firedKeys.push(key);
    rawScore += Math.min(perSignalCap, kZToScore * over);
  }
  const score = Math.min(100.0, rawScore);
  const signalCount = firedKeys.length;
  const firedSignals = firedKeys.map((k) => firedLabels[k]).filter((l): l is string => l != null);
  const result = (s: number, level: IllnessLevel, copy: string, suppressedBy: string[] = []): IllnessResult => ({
    score: s,
    level,
    firedSignals,
    suppressedBy,
    signalCount,
    copy,
  });

  if (!(context.baselineTrusted ?? true)) return result(score, "quiet", "Still learning your baseline - keeping an eye out.");

  if (context.alreadyUnwell) {
    const agreeing = score >= mildThreshold && signalCount >= 1;
    const copy = agreeing
      ? `Rest up - you logged feeling unwell, and your numbers agree. ${disclaimerTail}`
      : `Rest up - you logged feeling unwell. Take it easy today. ${disclaimerTail}`;
    return result(score, "alreadyUnwell", copy);
  }

  if (signalCount < minCorroboratingSignals || score < mildThreshold) {
    return result(score, "quiet", "Nothing notable - your signals look like your normal range.");
  }

  const suppressedBy: string[] = [];
  if (context.alcohol) suppressedBy.push("alcohol");
  if (context.stress) suppressedBy.push("stress");
  // Sauna HRV recovers within ~30 min (Laukkanen 2019), so overnight illness signal is not suppressed by sauna.
  if (context.hardOrLateWorkout) suppressedBy.push("a hard or late workout");
  if (context.travelPhaseJump) suppressedBy.push("travel");

  const signalsPhrase = firedSignals.length === 0 ? "Some signals are up" : firedSignals.join(", ");

  if (suppressedBy.length > 0) {
    const copy =
      `Some signals are up (${signalsPhrase}), but you logged ${joinReasons(suppressedBy)} - likely that, ` +
      `not illness. ${disclaimerTail}`;
    return result(score * confounderDampen, "suppressed", copy, suppressedBy);
  }

  if (score < raiseThreshold) {
    return result(score, "mild", `A few signals are mildly up (${signalsPhrase}). Nothing alarming - worth a calmer day. ${disclaimerTail}`);
  }
  return result(
    score,
    "raised",
    `Heads-up - your body looks strained. ${signalsPhrase}. With no alcohol or travel logged, consider taking it easy. ${disclaimerTail}`,
  );
}

/** "a", "a and b", "a, b and c". */
export function joinReasons(reasons: string[]): string {
  if (reasons.length === 0) return "something";
  if (reasons.length === 1) return reasons[0];
  return `${reasons.slice(0, -1).join(", ")} and ${reasons[reasons.length - 1]}`;
}

// ── V5HealthSignals adapter ────────────────────────────────────────────────

/** One nightly row. `skinTempDev` is °C from the personal baseline. */
export interface IllnessDay {
  day: string;
  rhr?: number | null;
  hrv?: number | null;
  skinTempDev?: number | null;
  resp?: number | null;
}

// Research-calibrated illness baseline configs (recovery-readiness.md): RHR σ>=1.5 bpm, resp σ>=0.4 rpm,
// skinTempDev σ>=0.20°C (matching Google tempSdC ≈ 0.21°C), ln(RMSSD) σ>=0.08 (~8% CV).
const illnessRhrCfg = { ...restingHRCfg, floorSpread: 1.5 / 1.253 };
const illnessRespCfg = { ...respCfg, floorSpread: 0.4 / 1.253 };
const illnessHrvLnCfg = { ...readinessHRVLnCfg, floorSpread: 0.08 / 1.253 };
const skinDevCfg = { ...skinTempCfg, minVal: -5.0, maxVal: 5.0, floorSpread: 0.2 / 1.253 };

/** Robust floored EWMA z-score, or null when missing or < 14 valid prior nights. */
function robustZ(
  value: number | null | undefined,
  window: (number | null | undefined)[],
  cfg: typeof restingHRCfg,
  opts: { logDomain?: boolean; zeroCenter?: boolean } = {},
): number | null {
  if (value == null) return null;
  const xs = window.filter((v): v is number => v != null);
  if (xs.length < illnessMinBaselineNights) return null;
  const tv = opts.logDomain ? Math.log(Math.max(value, 1.0)) : value;
  const tb = opts.logDomain ? xs.map((x) => Math.log(Math.max(x, 1.0))) : xs;
  const st = foldHistory(tb, cfg, true);
  if (!isUsable(st)) return null;
  const center = opts.zeroCenter ? 0.0 : st.baseline;
  return (tv - center) / sigma(st);
}

const hasAnyVital = (d: IllnessDay) => d.rhr != null || d.hrv != null || d.skinTempDev != null || d.resp != null;

function scoreSingleNight(days: IllnessDay[], idx: number, journal: Omit<IllnessContext, "baselineTrusted">) {
  // Lag baseline by 2 nights when enough history exists so incubating illness doesn't poison its own baseline (Alavi 2022).
  const priorEnd = Math.max(0, idx - (idx > illnessMinBaselineNights + 2 ? 2 : 0));
  const prior = days.slice(0, priorEnd).slice(-illnessBaselineWindow);
  const withVitals = prior.filter(hasAnyVital);
  const baselineTrusted =
    withVitals.filter((d) => d.rhr != null).length >= illnessMinBaselineNights ||
    withVitals.filter((d) => d.hrv != null).length >= illnessMinBaselineNights;

  const target = days[idx];
  const rhrZ = target ? robustZ(target.rhr, prior.map((d) => d.rhr), illnessRhrCfg) : null;
  const tempZ = target ? robustZ(target.skinTempDev, prior.map((d) => d.skinTempDev), skinDevCfg, { zeroCenter: true }) : null;
  const hrvZ = target ? robustZ(target.hrv, prior.map((d) => d.hrv), illnessHrvLnCfg, { logDomain: true }) : null;
  const respZ = target ? robustZ(target.resp, prior.map((d) => d.resp), illnessRespCfg) : null;

  const labels: Partial<Record<IllnessSignalKey, string>> = {};
  if (rhrZ != null && rhrZ >= signalZThreshold) labels.restingHR = "RHR up";
  if (tempZ != null && tempZ >= signalZThreshold) labels.skinTemp = "skin temp up";
  if (hrvZ != null && -hrvZ >= signalZThreshold) labels.hrv = "HRV down";
  if (respZ != null && respZ >= signalZThreshold) labels.respiration = "respiration up";

  const reading = (v: number | null) => (v == null ? null : { zIllnessward: v });
  const result = evaluate(
    { restingHR: reading(rhrZ), skinTemp: reading(tempZ), hrv: reading(hrvZ == null ? null : -hrvZ), respiration: reading(respZ) },
    { ...journal, baselineTrusted },
    labels,
  );
  // Check Alavi 2022 strong single-signal RHR rise (>= +4 bpm over baseline).
  const priorRhr = prior.map((d) => d.rhr).filter((v): v is number => v != null);
  const rhrBaseline = priorRhr.length >= illnessMinBaselineNights ? foldHistory(priorRhr, restingHRCfg, true).baseline : null;
  const strongRhr = target?.rhr != null && rhrBaseline != null && target.rhr - rhrBaseline >= 4.0;
  return { result, baselineTrusted, strongRhr };
}

/**
 * Multi-night illness read for the newest of `days` (oldest first), using floored EWMA + ln(RMSSD) baselines
 * and requiring 2 of the last 3 nights elevated (Mishra 2020; Alavi 2022) to curb single-night false alarms.
 */
export function illnessFromDays(days: IllnessDay[], journal: Omit<IllnessContext, "baselineTrusted"> = {}): IllnessResult & { baselineTrusted: boolean } {
  if (days.length === 0) return { ...evaluate({}, { ...journal, baselineTrusted: false }), baselineTrusted: false };
  const idx = days.length - 1;
  const cur = scoreSingleNight(days, idx, journal);
  if (!cur.baselineTrusted || cur.result.level === "alreadyUnwell" || cur.result.level === "suppressed") {
    return { ...cur.result, baselineTrusted: cur.baselineTrusted };
  }

  // Check persistence across the last 3 nights (including tonight): require >=2 elevated nights.
  const recent = [idx - 2, idx - 1, idx].filter((i) => i >= 0).map((i) => (i === idx ? cur : scoreSingleNight(days, i, {})));
  const elevatedCount = recent.filter((r) => r.result.score >= mildThreshold && r.result.signalCount >= minCorroboratingSignals).length;
  const consecutiveStrongRhr =
    recent.length >= 2 && recent[recent.length - 1].strongRhr && recent[recent.length - 2].strongRhr;

  if (cur.result.level === "mild" || cur.result.level === "raised") {
    if (elevatedCount >= 2) return { ...cur.result, baselineTrusted: cur.baselineTrusted };
    return {
      ...cur.result,
      level: "quiet",
      copy: "One elevated night — watching for a second night before flagging.",
      baselineTrusted: cur.baselineTrusted,
    };
  }

  if (consecutiveStrongRhr) {
    return {
      score: Math.max(cur.result.score, mildThreshold),
      level: "mild",
      firedSignals: cur.result.firedSignals.length ? cur.result.firedSignals : ["RHR up 2 nights"],
      suppressedBy: [],
      signalCount: Math.max(cur.result.signalCount, 1),
      copy: `Resting HR has been ≥4 bpm above baseline for two nights — worth a calmer day. ${disclaimerTail}`,
      baselineTrusted: cur.baselineTrusted,
    };
  }

  return { ...cur.result, baselineTrusted: cur.baselineTrusted };
}
