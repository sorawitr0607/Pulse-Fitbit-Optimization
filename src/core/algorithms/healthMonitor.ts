// Own algorithm (docs/algorithms/health-monitor.md): last night's five vitals against personal ranges
// (Google's where the caller has them, else baseline mean ± 2σ from Winsorized EWMA baselines; HRV in
// ln(RMSSD) space, skinTempDev centered at 0°C, SpO2 floored at 90%), with 2-of-3-night clinical flagging
// and multi-night illness detection.
import { foldHistory, isUsable, readinessHRVLnCfg, respCfg, restingHRCfg, sigma, skinTempCfg } from "../scoring/baselines";
import { illnessFromDays, type IllnessContext, type IllnessDay, type IllnessResult } from "../scoring/illness";
import type { MetricCfg } from "../scoring/types";

export const healthMonitorConfig = {
  /** Range half-width in σ (spec). */
  rangeSigmas: 2,
  /** SpO2 below this is low whatever the personal range (Apple Heart & Movement Study; Google Help: >90%). */
  spo2FloorPct: 90,
  /** SpO2 baseline (*tunable*): plausible 70–100 %, floor spread 0.5 points. */
  spo2Cfg: { minVal: 70, maxVal: 100, floorSpread: 0.5, halfLifeB: 14, halfLifeS: 21 } as MetricCfg,
  /** Skin-temperature deviation baseline, °C (*tunable*): ±5 °C plausible, skin_temp's floor spread. */
  skinTempDevCfg: { ...skinTempCfg, minVal: -5, maxVal: 5 } as MetricCfg,
};

export type VitalKey = "restingHr" | "hrv" | "resp" | "spo2" | "skinTempDev";
export type VitalStatus = "in_range" | "high" | "low" | "no_data";

/** One night, oldest first; the last row is the night being shown. */
export interface HealthMonitorDay extends IllnessDay {
  /** Nightly SpO2, %. */
  spo2?: number | null;
}

export interface VitalReading {
  key: VitalKey;
  value: number | null;
  /** null while the baseline is not usable and no range was given. */
  range: { low: number; high: number } | null;
  /** Where the range came from: Google's own, or Pulse's baseline. */
  rangeSource?: "google" | "pulse";
  /** no_data when the value or a usable baseline is missing. */
  status: VitalStatus;
}

export interface HealthMonitorResult {
  vitals: VitalReading[];
  /** "N of 5 in range". */
  inRange: number;
  /** Vitals with a clinically concerning directional deviation (persisting >=2 of last 3 nights when history allows). */
  flagged: number;
  illness: IllnessResult & { baselineTrusted: boolean };
}

type VitalSpec = {
  key: VitalKey;
  pick: (d: HealthMonitorDay) => number | null | undefined;
  cfg: MetricCfg;
  /** Direction that is clinically concerning for flagging. */
  alertDir: "high" | "low";
  logDomain?: boolean;
  zeroCenter?: boolean;
};

const vitals: VitalSpec[] = [
  { key: "restingHr", pick: (d) => d.rhr, cfg: restingHRCfg, alertDir: "high" },
  { key: "hrv", pick: (d) => d.hrv, cfg: readinessHRVLnCfg, alertDir: "low", logDomain: true },
  { key: "resp", pick: (d) => d.resp, cfg: respCfg, alertDir: "high" },
  { key: "spo2", pick: (d) => d.spo2, cfg: healthMonitorConfig.spo2Cfg, alertDir: "low" },
  { key: "skinTempDev", pick: (d) => d.skinTempDev, cfg: healthMonitorConfig.skinTempDevCfg, alertDir: "high", zeroCenter: true },
];

function computeRange(spec: VitalSpec, prior: HealthMonitorDay[], given?: { low: number; high: number }): { range: { low: number; high: number }; source: "google" | "pulse" } | null {
  const c = healthMonitorConfig;
  if (given) {
    const range = spec.key === "spo2" ? { low: Math.max(given.low, c.spo2FloorPct), high: 100 } : given;
    return { range, source: "google" };
  }
  const vals = prior.map((d) => {
    const v = spec.pick(d);
    if (v == null) return null;
    return spec.logDomain ? Math.log(Math.max(v, 1.0)) : v;
  });
  const state = foldHistory(vals, spec.cfg);
  if (!isUsable(state)) return null;
  const center = spec.zeroCenter ? 0.0 : state.baseline;
  let low = center - c.rangeSigmas * sigma(state);
  let high = center + c.rangeSigmas * sigma(state);
  if (spec.logDomain) {
    low = Math.exp(low);
    high = Math.exp(high);
  }
  if (spec.key === "spo2") [low, high] = [Math.max(low, c.spo2FloorPct), 100];
  return { range: { low, high }, source: "pulse" };
}

function statusOf(value: number | null, range: { low: number; high: number }): VitalStatus {
  if (value == null) return "no_data";
  if (value < range.low) return "low";
  if (value > range.high) return "high";
  return "in_range";
}

/**
 * @param days nightly rows oldest first; the newest is shown, the rest are its history.
 * @param journal same-day confounders for the illness signal.
 * @param ranges the latest night's ranges from Google; a vital given one uses it instead of its baseline.
 */
export function healthMonitor(
  days: HealthMonitorDay[],
  journal: Omit<IllnessContext, "baselineTrusted"> = {},
  ranges: Partial<Record<VitalKey, { low: number; high: number }>> = {},
): HealthMonitorResult {
  const latest = days.at(-1);
  const prior = days.slice(0, -1);
  const readings = vitals.map((spec): VitalReading => {
    const value = latest ? (spec.pick(latest) ?? null) : null;
    const r = computeRange(spec, prior, ranges[spec.key]);
    if (!r) return { key: spec.key, value, range: null, status: "no_data" };
    return { key: spec.key, value, range: r.range, rangeSource: r.source, status: statusOf(value, r.range) };
  });

  // Count a vital as flagged only when it deviates in the clinically concerning direction AND persists
  // (>=2 of last 3 nights when at least 2 prior nights exist, or SpO2 < 90% immediately; Alavi 2022).
  let flagged = 0;
  for (let idx = 0; idx < vitals.length; idx++) {
    const spec = vitals[idx];
    const r = readings[idx];
    if (r.status !== spec.alertDir || !r.range) continue;
    if (spec.key === "spo2" && r.value != null && r.value < healthMonitorConfig.spo2FloorPct) {
      flagged++;
      continue;
    }
    const lookback = days.slice(-3);
    if (lookback.length < 2) {
      flagged++;
      continue;
    }
    const hits = lookback.filter((d) => statusOf(spec.pick(d) ?? null, r.range!) === spec.alertDir).length;
    if (hits >= 2) flagged++;
  }

  return {
    vitals: readings,
    inRange: readings.filter((r) => r.status === "in_range").length,
    flagged,
    illness: illnessFromDays(days, journal),
  };
}
