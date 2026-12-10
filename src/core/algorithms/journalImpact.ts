// Own algorithm (docs/algorithms/journal-impact.md): for each journal behaviour, the detrended difference
// in next-day recovery, HRV z-score and sleep performance between "yes" and "no" days over the last 90 days,
// Δ = mean(yes) − mean(no), with autocorrelation-adjusted Welch t-intervals and Benjamini–Hochberg FDR control.
import { mean } from "../scoring/forecast";

export const journalImpactConfig = {
  /** Behaviour days looked at, ending the day before `asOf` (*tunable*). */
  windowDays: 90,
  /** Minimum "yes" days and minimum "no" days to analyse. */
  minDays: 5,
  resamples: 1000,
  /** Two-sided CI level. */
  ciLevel: 0.9,
  /** Benjamini–Hochberg false discovery rate threshold (Benjamini & Hochberg 1995). */
  fdrQ: 0.1,
};

/** One day's check-in. A tag missing from `tags` was not answered that day. Numbers > 0 count as yes. */
export interface JournalDay {
  day: string;
  tags: Record<string, boolean | number>;
}

/** Scores of the day after a behaviour; null when not available. */
export interface OutcomeDay {
  day: string;
  /** 0–100 */
  recovery: number | null;
  /** HRV z-score against its baseline. */
  hrvZ: number | null;
  /** 0–100 */
  sleepPerf: number | null;
}

export const IMPACT_METRICS = ["recovery", "hrvZ", "sleepPerf"] as const;
export type ImpactMetric = (typeof IMPACT_METRICS)[number];
/** Every metric is higher-is-better, so "positive" is good. */
export type ImpactLabel = "positive" | "negative" | "no_clear_effect" | "not_enough_data";

export interface Effect {
  nYes: number;
  nNo: number;
  delta: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  label: ImpactLabel;
}

export interface TagImpact {
  tag: string;
  status: "ok" | "not_enough_data";
  /** Answered days in the window, by answer. */
  nYes: number;
  nNo: number;
  effects: Record<ImpactMetric, Effect>;
}

/** Seeded PRNG (mulberry32); also drives the demo seed in server/sources/seed/generate.ts. */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** FNV-1a. */
export function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Standard normal CDF via Abramowitz–Stegun 7.1.26 erf approximation (max error 1.5e-7). */
function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return 0.5 * (1 + sign * (1 - poly * Math.exp(-z * z)));
}

/** Two-sided critical t approximation for 90% CI (Cornish–Fisher expansion, accurate for df >= 2). */
function tCrit90(df: number): number {
  const z = 1.6448536;
  const d = Math.max(df, 2);
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/** Sample variance (n - 1); 0 when n < 2. */
function sampleVar(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1);
}

/** Lag-1 autocorrelation ρ clamped to [0, 0.7] over ordered daily values. */
function lag1Rho(ordered: (number | null)[]): number {
  const pairs: [number, number][] = [];
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1] != null && ordered[i] != null) pairs.push([ordered[i - 1]!, ordered[i]!]);
  }
  if (pairs.length < 10) return 0;
  const mx = pairs.reduce((a, [x]) => a + x, 0) / pairs.length;
  const my = pairs.reduce((a, [, y]) => a + y, 0) / pairs.length;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (const [x, y] of pairs) {
    num += (x - mx) * (y - my);
    dx += (x - mx) ** 2;
    dy += (y - my) ** 2;
  }
  if (dx <= 0 || dy <= 0) return 0;
  return Math.max(0, Math.min(0.7, num / Math.sqrt(dx * dy)));
}

/** Detrend outcome series by 28-day trailing mean (when >=28 days exist) to remove slow seasonal drift without erasing weekend habits like alcohol. */
function detrendOutcomes(outcomes: OutcomeDay[]): { map: Map<string, Record<ImpactMetric, number | null>>; rho: Record<ImpactMetric, number> } {
  const sorted = [...outcomes].sort((a, b) => a.day.localeCompare(b.day));
  const residuals: Record<ImpactMetric, Map<string, number>> = { recovery: new Map(), hrvZ: new Map(), sleepPerf: new Map() };
  const rho: Record<ImpactMetric, number> = { recovery: 0, hrvZ: 0, sleepPerf: 0 };

  for (const m of IMPACT_METRICS) {
    const validCount = sorted.filter((o) => o[m] != null).length;
    const detrend = validCount >= 28;
    const orderedVals: (number | null)[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const v = sorted[i][m];
      if (v == null) {
        orderedVals.push(null);
        continue;
      }
      if (!detrend) {
        residuals[m].set(sorted[i].day, v);
        orderedVals.push(v);
        continue;
      }
      // Subtract trailing 28-day mean excluding today so a strong single-day habit isn't pulled into its own baseline.
      const win = sorted.slice(Math.max(0, i - 28), i).map((o) => o[m]).filter((x): x is number => x != null);
      const val = win.length >= 14 ? v - mean(win) : v - mean(sorted.map((o) => o[m]).filter((x): x is number => x != null));
      residuals[m].set(sorted[i].day, val);
      orderedVals.push(val);
    }
    rho[m] = lag1Rho(orderedVals);
  }

  const map = new Map<string, Record<ImpactMetric, number | null>>();
  for (const o of sorted) {
    map.set(o.day, {
      recovery: residuals.recovery.get(o.day) ?? null,
      hrvZ: residuals.hrvZ.get(o.day) ?? null,
      sleepPerf: residuals.sleepPerf.get(o.day) ?? null,
    });
  }
  return { map, rho };
}

interface RawStat {
  effect: Effect;
  pValue: number | null;
  tStat: number;
}

function welchEffect(yes: number[], no: number[], rho: number): RawStat {
  const n = { nYes: yes.length, nNo: no.length };
  if (yes.length < journalImpactConfig.minDays || no.length < journalImpactConfig.minDays) {
    return { effect: { ...n, delta: null, ciLow: null, ciHigh: null, label: "not_enough_data" }, pValue: null, tStat: 0 };
  }
  const delta = mean(yes) - mean(no);
  const vYes = sampleVar(yes);
  const vNo = sampleVar(no);
  // Autocorrelation-adjusted effective sample size: n_eff = n * (1 - ρ) / (1 + ρ).
  const effScale = (1 - rho) / (1 + rho);
  const nEffYes = Math.max(2, yes.length * effScale);
  const nEffNo = Math.max(2, no.length * effScale);
  const se2 = vYes / nEffYes + vNo / nEffNo;
  const se = Math.sqrt(se2);
  if (se === 0) {
    const label: ImpactLabel = delta > 0 ? "positive" : delta < 0 ? "negative" : "no_clear_effect";
    return { effect: { ...n, delta, ciLow: delta, ciHigh: delta, label }, pValue: delta === 0 ? 1 : 0, tStat: delta === 0 ? 0 : Infinity };
  }
  // Welch–Satterthwaite degrees of freedom.
  const dfNum = se2 * se2;
  const dfDen = (vYes / nEffYes) ** 2 / Math.max(1, nEffYes - 1) + (vNo / nEffNo) ** 2 / Math.max(1, nEffNo - 1);
  const df = dfDen > 0 ? dfNum / dfDen : nEffYes + nEffNo - 2;
  const half = tCrit90(df) * se;
  const ciLow = delta - half;
  const ciHigh = delta + half;
  const tStat = Math.abs(delta) / se;
  // Two-sided p-value via t-to-z adjustment for finite df.
  const zEq = tStat * (1 - 1 / (4 * Math.max(df, 2)));
  const pValue = Math.max(0, Math.min(1, 2 * (1 - normCdf(zEq))));
  return {
    effect: { ...n, delta, ciLow, ciHigh, label: "no_clear_effect" },
    pValue,
    tStat,
  };
}

/**
 * Impact of every tag answered in the window (asOf − 90 … asOf − 1), on the next day's detrended outcomes.
 * Applies Benjamini–Hochberg FDR control (q = 0.10) and requires >= labelMinDays per arm for directional labels.
 * Sorted by recovery |t-stat| descending, then other analysed tags, then "not enough data"; ties by tag name.
 */
export function journalImpact(entries: JournalDay[], outcomes: OutcomeDay[], asOf: string): TagImpact[] {
  const from = addDays(asOf, -journalImpactConfig.windowDays);
  const { map: detrended, rho } = detrendOutcomes(outcomes);
  const arms = new Map<string, { yes: (Record<ImpactMetric, number | null> | undefined)[]; no: (Record<ImpactMetric, number | null> | undefined)[] }>();
  for (const e of [...entries].sort((a, b) => a.day.localeCompare(b.day))) {
    if (e.day < from || e.day >= asOf) continue;
    const next = detrended.get(addDays(e.day, 1));
    for (const [tag, v] of Object.entries(e.tags)) {
      const a = arms.get(tag) ?? { yes: [], no: [] };
      arms.set(tag, a);
      (Number(v) > 0 ? a.yes : a.no).push(next);
    }
  }
  const values = (days: (Record<ImpactMetric, number | null> | undefined)[], m: ImpactMetric) =>
    days.map((d) => d?.[m]).filter((v): v is number => v != null);

  const rawRows: { tag: string; status: "ok" | "not_enough_data"; nYes: number; nNo: number; stats: Record<ImpactMetric, RawStat> }[] =
    [...arms].map(([tag, { yes, no }]) => {
      const enough = yes.length >= journalImpactConfig.minDays && no.length >= journalImpactConfig.minDays;
      const stats = Object.fromEntries(
        IMPACT_METRICS.map((m) => [m, welchEffect(values(yes, m), values(no, m), rho[m])]),
      ) as Record<ImpactMetric, RawStat>;
      return { tag, status: enough ? "ok" : "not_enough_data", nYes: yes.length, nNo: no.length, stats };
    });

  // Benjamini–Hochberg FDR across all analysed (nYes >= minDays && nNo >= minDays) tests.
  const tests: { stat: RawStat; p: number }[] = [];
  for (const row of rawRows) {
    for (const m of IMPACT_METRICS) {
      const st = row.stats[m];
      if (st.pValue != null && st.effect.nYes >= journalImpactConfig.minDays && st.effect.nNo >= journalImpactConfig.minDays) {
        tests.push({ stat: st, p: st.pValue });
      }
    }
  }
  tests.sort((a, b) => a.p - b.p);
  let maxPass = -1;
  for (let i = 0; i < tests.length; i++) {
    if (tests[i].p <= ((i + 1) / tests.length) * journalImpactConfig.fdrQ) maxPass = i;
  }
  for (let i = 0; i <= maxPass; i++) {
    const ef = tests[i].stat.effect;
    if (ef.ciLow != null && ef.ciLow > 0) ef.label = "positive";
    else if (ef.ciHigh != null && ef.ciHigh < 0) ef.label = "negative";
  }

  const result: (TagImpact & { _t: number })[] = rawRows.map((r) => ({
    tag: r.tag,
    status: r.status,
    nYes: r.nYes,
    nNo: r.nNo,
    effects: { recovery: r.stats.recovery.effect, hrvZ: r.stats.hrvZ.effect, sleepPerf: r.stats.sleepPerf.effect },
    _t: r.status !== "ok" ? -2 : r.stats.recovery.effect.delta == null ? -1 : r.stats.recovery.tStat,
  }));
  return result
    .sort((a, b) => b._t - a._t || a.tag.localeCompare(b.tag))
    .map(({ tag, status, nYes, nNo, effects }) => ({ tag, status, nYes, nNo, effects }));
}
