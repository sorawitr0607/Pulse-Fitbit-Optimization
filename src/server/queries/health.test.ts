import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../db";
import { dailyMetrics, dailyValues, healthRecords } from "../db/schema";
import { coachTools } from "../coach/tools";
import { recompute } from "../pipeline";
import { SCENARIO, SEED_DAYS } from "../sources/seed/scenario";
import { copyDb, ctxFor, dayAt, freshDb, OPTS, seeded, USER } from "../testing";
import { getHealthHub, getHealthspan, getMonitor } from "./health";
import { getHome } from "./home";

let db: Db;
beforeAll(async () => {
  db = await seeded();
});

const today = dayAt(SEED_DAYS - 1);

describe("getMonitor heart rhythm", () => {
  it("lists the seeded ECG readings newest first, with Fitbit's labels, and counts the notification", async () => {
    const { ecg, irn } = (await getMonitor(today, ctxFor(db))).heartRhythm;
    expect(ecg.map((e) => e.label)).toEqual(["Normal sinus rhythm", "Inconclusive: high heart rate", "Normal sinus rhythm"]);
    expect(ecg.map((e) => e.tone)).toEqual(["optimal", "neutral", "optimal"]);
    expect(ecg[0].at).toBeGreaterThan(ecg[1].at);
    expect(ecg[0].avgBpm).toBe(66);
    expect(irn).toMatchObject({ count: 1, latestDay: dayAt(SEED_DAYS - 22) });
  });

  it("shows only what had happened by the selected day", async () => {
    const { ecg, irn } = (await getMonitor(dayAt(SEED_DAYS - 30), ctxFor(db))).heartRhythm;
    expect(ecg).toHaveLength(1);
    expect(irn).toEqual({ count: 0, latestAt: null, latestDay: null });
  });

  it("reads an unknown classification as no result, never as normal", async () => {
    const db2 = await copyDb(db);
    await db2.insert(healthRecords).values({ userId: USER, id: "x", kind: "ecg", ts: 1, day: today, data: { result: "SOMETHING_NEW" } });
    const x = (await getMonitor(today, ctxFor(db2))).heartRhythm.ecg.find((e) => e.id === "x")!;
    expect(x).toMatchObject({ label: "No result", tone: "neutral", avgBpm: null });
  });
});

describe("getMonitor measurements", () => {
  it("shows weight and body fat against the readings of the 30 days before, and hides metrics never recorded", async () => {
    const m = (await getMonitor(today, ctxFor(db))).measurements;
    expect(m.map((x) => x.key)).toEqual(["weight", "body_fat"]);
    const w = async (d: string) =>
      (await db.select({ w: dailyMetrics.weightKg }).from(dailyMetrics).where(and(eq(dailyMetrics.userId, USER), eq(dailyMetrics.day, d))))[0].w;
    // Monthly weigh-ins on day indexes 2, 32, ... 152: the latest is 152, compared with 122.
    expect(m[0].metric.value).toBe(await w(dayAt(152)));
    expect(m[0].average).toBe(await w(dayAt(122)));
    expect(m[0].caption).toMatch(/^\w{3}, \w{3} \d+$/);
  });

  it("adds blood glucose and core temperature once there is a value, and says no data before the first", async () => {
    const db2 = await copyDb(db);
    await db2.insert(dailyValues).values([
      { userId: USER, day: dayAt(170), key: "glucose", value: 98 },
      { userId: USER, day: dayAt(175), key: "glucose", value: 104 },
      { userId: USER, day: dayAt(176), key: "core_temp", value: 36.8 },
    ]);
    const m = (await getMonitor(today, ctxFor(db2))).measurements;
    expect(m.map((x) => x.key)).toEqual(["weight", "body_fat", "glucose", "core_temp"]);
    expect(m[2]).toMatchObject({ metric: { value: 104 }, average: 98, unit: "mg/dL" });
    expect(m[3].average).toBeNull();
    const before = (await getMonitor(dayAt(160), ctxFor(db2))).measurements[2];
    expect(before.metric).toMatchObject({ value: null, reason: "no_data" });
  });
});

describe("getHealthspan factors", () => {
  it("each factor carries its 6-month and 30-day means, how it stands and its Trend View", async () => {
    const vm = await getHealthspan(dayAt(170), ctxFor(db));
    const shown = vm.contributors.filter((c) => c.metric.value !== null);
    expect(shown.length).toBeGreaterThan(5);
    for (const c of shown) {
      expect(c.recent, c.key).not.toBeNull();
      expect(c.state?.title, c.key).toMatch(/^(Outperforming|On track|Room to improve)$/);
    }
    expect(Object.fromEntries(vm.contributors.map((c) => [c.key, c.trendHref]))).toMatchObject({
      sleepHours: "/trend/hours",
      sri: "/trend/consistency",
      zone13: "/trend/zones13",
      restingHr: "/trend/rhr",
      vo2max: "/trend/vo2max",
      leanMass: "/trend/lean_mass",
    });
  });
});

describe("cross-surface Health Monitor alert agreement (v12 regressions)", () => {
  const toolOpts = { toolCallId: "hm", messages: [] } as never;

  it("surfaces 89% SpO2 without a calibrated baseline across Home, Health Hub, Health Monitor, and Coach", async () => {
    const empty = await freshDb({ install: false });
    const day = "2026-07-01";
    await empty.insert(dailyMetrics).values({ userId: USER, day, spo2Pct: 89, source: "google" });
    await recompute(empty, OPTS);

    const ctx = ctxFor(empty, Date.parse("2026-07-01T12:00:00+05:30") / 1000);
    const [mon, home, hub, coach] = await Promise.all([
      getMonitor(day, ctx),
      getHome(day, ctx),
      getHealthHub(ctx),
      coachTools(ctx).get_health.execute!({ day }, toolOpts) as unknown as Promise<{
        flaggedCount: number;
        vitals: { vital: string; status: string; alertState: string; flagged: boolean; baselineAvailable: boolean }[];
      }>,
    ]);

    const spo2 = mon.vitals.find((v) => v.key === "spo2")!;
    expect(spo2).toMatchObject({
      status: "low",
      range: null,
      baselineAvailable: false,
      alertState: "absolute_floor",
      flagged: true,
      chip: { tone: "warning", text: "Below 90%" },
    });
    expect(mon.count.value).toMatchObject({ outOfRange: 1, status: "out" });
    expect(home.monitorAlert).toEqual({ kind: "flagged", count: 1, names: ["Blood oxygen"] });
    expect(hub.monitor.value?.flagged).toBe(1);
    expect(coach.flaggedCount).toBe(1);
    expect(coach.vitals.find((v) => v.vital === "Blood oxygen")).toMatchObject({
      status: "low",
      alertState: "absolute_floor",
      flagged: true,
      baselineAvailable: false,
    });
  });

  it("keeps a single isolated out-of-range night unflagged on every surface, and flags once persistent 2-of-3 nights", async () => {
    const c = await copyDb(db);
    // Day 60 is calm in the seed; spike RHR on day 60 alone (isolated 1-night shift).
    const d1 = dayAt(60);
    const d2 = dayAt(61);
    await c.update(dailyMetrics).set({ rhrBpm: 72 }).where(and(eq(dailyMetrics.userId, USER), eq(dailyMetrics.day, d1)));
    await recompute(c, OPTS);

    const ctx1 = ctxFor(c, Date.parse(`${d1}T12:00:00+05:30`) / 1000);
    const [mon1, home1, hub1, coach1] = await Promise.all([
      getMonitor(d1, ctx1),
      getHome(d1, ctx1),
      getHealthHub(ctx1),
      coachTools(ctx1).get_health.execute!({ day: d1 }, toolOpts) as unknown as Promise<{ flaggedCount: number }>,
    ]);
    const rhr1 = mon1.vitals.find((v) => v.key === "restingHr")!;
    expect(rhr1).toMatchObject({ status: "high", alertState: "isolated", flagged: false });
    expect(rhr1.chip?.tone).toBe("neutral");
    expect(mon1.count.value).toMatchObject({ outOfRange: 0, status: "within" });
    expect(home1.monitorAlert).toBeNull();
    expect(hub1.monitor.value?.flagged).toBe(0);
    expect(coach1.flaggedCount).toBe(0);

    // Add a second consecutive elevated RHR night on day 61 -> persistent flag on every surface.
    await c.update(dailyMetrics).set({ rhrBpm: 72 }).where(and(eq(dailyMetrics.userId, USER), eq(dailyMetrics.day, d2)));
    await recompute(c, OPTS);

    const ctx2 = ctxFor(c, Date.parse(`${d2}T12:00:00+05:30`) / 1000);
    const [mon2, home2, hub2, coach2] = await Promise.all([
      getMonitor(d2, ctx2),
      getHome(d2, ctx2),
      getHealthHub(ctx2),
      coachTools(ctx2).get_health.execute!({ day: d2 }, toolOpts) as unknown as Promise<{ flaggedCount: number }>,
    ]);
    const rhr2 = mon2.vitals.find((v) => v.key === "restingHr")!;
    expect(rhr2).toMatchObject({ status: "high", alertState: "persistent", flagged: true });
    expect(rhr2.chip?.tone).toBe("warning");
    expect(mon2.count.value?.outOfRange).toBeGreaterThanOrEqual(1);
    expect(mon2.count.value?.status).toBe("out");
    expect(home2.monitorAlert?.names).toContain("Resting heart rate");
    expect(hub2.monitor.value?.flagged).toBeGreaterThanOrEqual(1);
    expect(coach2.flaggedCount).toBeGreaterThanOrEqual(1);
  });

  it("raises illness alert and persistent flagged vital chips on the seeded peak illness day", async () => {
    const illDay = dayAt(SCENARIO.illness.start + 2);
    const [home, mon] = await Promise.all([getHome(illDay, ctxFor(db)), getMonitor(illDay, ctxFor(db))]);
    expect(home.monitorAlert?.kind).toBe("illness");
    expect(mon.illness).not.toBeNull();
    const flaggedChips = mon.vitals
      .filter((v) => v.flagged && v.chip?.tone === "warning")
      .map((v) => v.chip?.text ?? "");
    expect(flaggedChips.length).toBeGreaterThanOrEqual(1);
    expect(flaggedChips.some((t) => /(Below|Above|Elevated, above|Low, below) /.test(t))).toBe(true);
  });
});
