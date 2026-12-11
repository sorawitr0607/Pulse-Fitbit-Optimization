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
/** Distinguishes isolated 1-night observations from qualifying alerts (2-of-3 persistent or SpO2 < 90% floor). */
export type VitalAlertState = "none" | "isolated" | "persistent" | "absolute_floor";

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
  /** True when a personal range (Google's or Pulse's usable baseline) was available for this vital. */
  baselineAvailable: boolean;
  /** no_data when the value or a usable baseline is missing (except SpO2 < 90%, which is low regardless). */
  status: VitalStatus;
  /** Qualifying alert state: isolated 1-night shifts do not flag; persistent 2-of-3 shifts and SpO2 < 90% do. */
  alertState: VitalAlertState;
  /** True iff this vital counts toward `flagged` / `flaggedKeys`. */
  flagged: boolean;
}

export interface HealthMonitorResult {
  vitals: VitalReading[];
  /** "N of 5 in range". */
  inRange: number;
  /** Vitals with a clinically concerning directional deviation (persisting >=2 of last 3 nights, or SpO2 < 90%). */
  flagged: number;
  /** Keys of the vitals that qualified as flagged, shared by Home, Health Hub, Health Monitor and Coach. */
  flaggedKeys: VitalKey[];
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
  const lookback = days.slice(-3);
  const readings = vitals.map((spec): VitalReading => {
    const value = latest ? (spec.pick(latest) ?? null) : null;
    const r = computeRange(spec, prior, ranges[spec.key]);
    const baselineAvailable = r !== null;
    // Evaluate the absolute <90% daily-average SpO2 wellness floor independently of personal baseline availability.
    const spo2BelowFloor = spec.key === "spo2" && value != null && value < healthMonitorConfig.spo2FloorPct;
    const status: VitalStatus = spo2BelowFloor ? "low" : !r ? "no_data" : statusOf(value, r.range);

    let alertState: VitalAlertState = "none";
    if (spo2BelowFloor) {
      alertState = "absolute_floor";
    } else if (r && status === spec.alertDir) {
      const hits = lookback.filter((d) => statusOf(spec.pick(d) ?? null, r.range) === spec.alertDir).length;
      alertState = hits >= 2 ? "persistent" : "isolated";
    }
    const flagged = alertState === "persistent" || alertState === "absolute_floor";

    return {
      key: spec.key,
      value,
      range: r ? r.range : null,
      ...(r && { rangeSource: r.source }),
      baselineAvailable,
      status,
      alertState,
      flagged,
    };
  });

  const flaggedKeys = readings.filter((r) => r.flagged).map((r) => r.key);

  return {
    vitals: readings,
    inRange: readings.filter((r) => r.status === "in_range").length,
    flagged: flaggedKeys.length,
    flaggedKeys,
    illness: illnessFromDays(days, journal),
  };
}
