import { describe, expect, it } from "vitest";
import { EFFECTS } from "../../server/sources/seed/scenario";
import { healthMonitor, type HealthMonitorDay } from "./healthMonitor";

const iso = (i: number) => new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10);
/** Deterministic ±1 wobble. */
const wobble = (i: number) => Math.sin(i * 2.399);
/** 40 ordinary nights; `last` overrides the newest. */
const history = (last: Partial<HealthMonitorDay> = {}, n = 40): HealthMonitorDay[] =>
  Array.from({ length: n }, (_, i) => ({
    day: iso(i),
    rhr: 55 + wobble(i),
    hrv: 60 + 3 * wobble(i + 1),
    resp: 14.5 + 0.2 * wobble(i + 2),
    spo2: 97 + 0.4 * wobble(i + 3),
    skinTempDev: 0.1 * wobble(i + 4),
    ...(i === n - 1 ? last : {}),
  }));
const status = (days: HealthMonitorDay[]) => Object.fromEntries(healthMonitor(days).vitals.map((v) => [v.key, v.status]));

describe("healthMonitor", () => {
  it("an ordinary night is 5 of 5 in range with a quiet illness signal", () => {
    const r = healthMonitor(history());
    expect(r.inRange).toBe(5);
    expect(r.flagged).toBe(0);
    expect(r.illness.level).toBe("quiet");
    for (const v of r.vitals) expect(v.range!.low).toBeLessThan(v.range!.high);
  });

  it("flags a vital outside mean ± 2σ once it persists 2 of 3 nights, while reporting single-night status", () => {
    expect(status(history({ rhr: 64 }))).toMatchObject({ restingHr: "high", hrv: "in_range" });
    expect(status(history({ hrv: 35 }))).toMatchObject({ hrv: "low" });
    expect(status(history({ resp: 16.5 }))).toMatchObject({ resp: "high" });
    expect(status(history({ skinTempDev: -1.2 }))).toMatchObject({ skinTempDev: "low" });
    const single = healthMonitor(history({ rhr: 64 }));
    expect(single.inRange).toBe(4);
    expect(single.flagged).toBe(0); // single night doesn't trigger persistent flag
    const base = history({}, 40);
    const persisted = healthMonitor([...base.slice(0, -2), { ...base[38], rhr: 64 }, { ...base[39], rhr: 64 }]);
    expect(persisted.flagged).toBe(1);
  });

  it("the range is the baseline mean ± 2σ", () => {
    const rhr = healthMonitor(history()).vitals.find((v) => v.key === "restingHr")!;
    // RHR's floor spread is 2 bpm, so σ ≥ 2.506 and the range is at least ±5.01 around ~55.
    expect(rhr.range!.high - rhr.range!.low).toBeGreaterThanOrEqual(4 * 1.253 * 2 - 1e-9);
    expect((rhr.range!.high + rhr.range!.low) / 2).toBeCloseTo(55, 0);
  });

  it("SpO2 89 is flagged below the 90% nocturnal floor even inside a wide range, and SpO2 is never high", () => {
    const wide = history({}, 40).map((d, i) => ({ ...d, spo2: i % 2 ? 89 : 95 }));
    const r = healthMonitor([...wide, { ...wide[0], day: iso(40), spo2: 89 }]);
    const spo2 = r.vitals.find((v) => v.key === "spo2")!;
    expect(spo2.status).toBe("low");
    expect(spo2.range).toEqual({ low: 90, high: 100 });
    expect(r.flagged).toBeGreaterThanOrEqual(1);
    expect(status(history({ spo2: 100 })).spo2).toBe("in_range");
  });

  it("a range from Google replaces the baseline's, even before the baseline is usable", () => {
    const r = healthMonitor(history({ rhr: 59 }, 3), {}, { restingHr: { low: 50, high: 58 } });
    const rhr = r.vitals.find((v) => v.key === "restingHr")!;
    expect(rhr).toMatchObject({ range: { low: 50, high: 58 }, rangeSource: "google", status: "high" });
    expect(r.vitals.find((v) => v.key === "hrv")).toMatchObject({ range: null, status: "no_data" });
    expect(healthMonitor(history()).vitals.every((v) => v.rangeSource === "pulse")).toBe(true);
  });

  it("missing values and unusable baselines are no_data, not in range", () => {
    expect(status(history({ spo2: null })).spo2).toBe("no_data");
    const short = history({}, 3);
    expect(healthMonitor(short).vitals.every((v) => v.status === "no_data" && v.range == null)).toBe(true);
    expect(healthMonitor([]).inRange).toBe(0);
  });

  it("a two-night seeded illness peak flags at least 3 of 5 and raises the illness signal", () => {
    const ill = EFFECTS.illness;
    const base = history();
    const illNight = (row: HealthMonitorDay): HealthMonitorDay => ({
      ...row,
      rhr: 55 + ill.rhr,
      hrv: 60 * (1 + ill.hrv),
      resp: 14.5 + ill.resp,
      spo2: 97 + ill.spo2,
      skinTempDev: ill.tempC,
    });
    const r = healthMonitor([...base.slice(0, -2), illNight(base[38]), illNight(base[39])]);
    expect(r.flagged).toBeGreaterThanOrEqual(3);
    expect(r.inRange).toBeLessThanOrEqual(2);
    expect(r.illness.level).toBe("raised");
    expect(r.illness.baselineTrusted).toBe(true);
  });

  it("flags an 89% SpO2 reading even with no calibrated personal baseline, while keeping 96% no_data", () => {
    const low = healthMonitor([{ day: iso(0), spo2: 89 }]);
    const spo2Low = low.vitals.find((v) => v.key === "spo2")!;
    expect(spo2Low).toMatchObject({ status: "low", range: null, baselineAvailable: false, alertState: "absolute_floor", flagged: true });
    expect(low.flagged).toBe(1);
    expect(low.flaggedKeys).toEqual(["spo2"]);

    const normal = healthMonitor([{ day: iso(0), spo2: 96 }]);
    const spo2Ok = normal.vitals.find((v) => v.key === "spo2")!;
    expect(spo2Ok).toMatchObject({ status: "no_data", range: null, baselineAvailable: false, alertState: "none", flagged: false });
    expect(normal.flagged).toBe(0);
    expect(normal.flaggedKeys).toEqual([]);
  });

  it("distinguishes isolated single-night shifts and benign deviations from persistent 2-of-3 alerts", () => {
    // Even on day 1 with a Google range, a single out-of-range night is isolated, not flagged.
    const day1Google = healthMonitor([{ day: iso(0), rhr: 60 }], {}, { restingHr: { low: 50, high: 58 } });
    expect(day1Google.vitals.find((v) => v.key === "restingHr")).toMatchObject({ status: "high", alertState: "isolated", flagged: false });
    expect(day1Google.flagged).toBe(0);
    expect(day1Google.flaggedKeys).toEqual([]);

    // Benign direction (high HRV / low RHR) never flags.
    const benign = healthMonitor(history({ rhr: 46, hrv: 95 }));
    expect(benign.vitals.find((v) => v.key === "restingHr")).toMatchObject({ status: "low", alertState: "none", flagged: false });
    expect(benign.vitals.find((v) => v.key === "hrv")).toMatchObject({ status: "high", alertState: "none", flagged: false });
    expect(benign.flagged).toBe(0);

    // 1 night concerning RHR is isolated; 2 nights persistent.
    const isolated = healthMonitor(history({ rhr: 64 }));
    expect(isolated.vitals.find((v) => v.key === "restingHr")).toMatchObject({ status: "high", alertState: "isolated", flagged: false });
    expect(isolated.flaggedKeys).toEqual([]);

    const base = history({}, 40);
    const persistent = healthMonitor([...base.slice(0, -2), { ...base[38], rhr: 64 }, { ...base[39], rhr: 64 }]);
    expect(persistent.vitals.find((v) => v.key === "restingHr")).toMatchObject({ status: "high", alertState: "persistent", flagged: true });
    expect(persistent.flaggedKeys).toEqual(["restingHr"]);
  });
});
