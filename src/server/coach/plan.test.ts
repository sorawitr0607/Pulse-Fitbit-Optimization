import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type Config } from "../config";
import type { Db } from "../db";
import { exercises } from "../db/schema";
import { notifyWorkoutDebrief } from "../push";
import { addUser, ctxFor, freshDb } from "../testing";
import { getTrainingPlan, logWorkoutDebrief, upsertTrainingPlan } from "./plan";
import { saveSubscription } from "../push";
import { setCoachMode, setConsent } from "./store";

const h = vi.hoisted(() => ({ cfg: undefined as unknown, sent: [] as unknown[] }));
vi.mock("../config", async (orig) => ({ ...(await orig<object>()), getConfig: () => h.cfg as Config }));
vi.mock("web-push", () => ({
  default: {
    sendNotification: vi.fn(async (_sub: unknown, body: string) => {
      h.sent.push(JSON.parse(body));
    }),
  },
}));

const googleVapid = () =>
  parseConfig({
    DATA_SOURCE: "google",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    BETTER_AUTH_SECRET: "x".repeat(32),
    ADMIN_EMAILS: "owner@pulse.test",
    VAPID_PUBLIC_KEY: "pub",
    VAPID_PRIVATE_KEY: "priv",
    VAPID_SUBJECT: "mailto:test@pulse.test",
  });

describe("structured weekly training plan & post-workout debrief", () => {
  let db: Db;
  let u1: number;
  let u2: number;

  beforeEach(async () => {
    h.cfg = googleVapid();
    h.sent = [];
    db = await freshDb();
    u1 = await addUser(db, "runner@pulse.test");
    u2 = await addUser(db, "other@pulse.test");
  });

  it("matches scheduled sessions against synced Fitbit workouts, computes adherence, and isolates users", async () => {
    await upsertTrainingPlan(db, u1, [
      { day: "2026-10-05", title: "Easy Zone 2 Run", kind: "run", targetMin: 40, targetZone: "Zone 2" },
      { day: "2026-10-06", title: "Lower-Body Strength", kind: "strength", targetMin: 45, targetZone: "RIR 2" },
      { day: "2026-10-07", title: "Rest Day", kind: "rest" },
    ]);

    const startTs = Math.floor(Date.parse("2026-10-05T06:00:00Z") / 1000);
    await db.insert(exercises).values({
      userId: u1,
      id: "ex-run-1",
      day: "2026-10-05",
      startTs,
      endTs: startTs + 42 * 60,
      type: "RUNNING",
      name: "Morning Run",
      calories: 420,
      distanceM: 7100,
      source: "FITBIT",
    });

    const plan = await getTrainingPlan(ctxFor(db, undefined, u1), "2026-10-05", "2026-10-07");
    expect(plan.summary).toMatchObject({ plannedSessions: 2, completedSessions: 1, skippedSessions: 0, adherencePct: 50 });
    expect(plan.days[0].sessions[0].status).toBe("completed");
    expect(plan.days[0].workouts).toHaveLength(1);
    expect(plan.days[1].sessions[0].status).toBe("planned");

    // User 2 sees none of user 1's plan.
    const otherPlan = await getTrainingPlan(ctxFor(db, undefined, u2), "2026-10-05", "2026-10-07");
    expect(otherPlan.summary.plannedSessions).toBe(0);
  });

  it("records RPE and soreness debriefs on matching planned sessions or unplanned workouts", async () => {
    const startTs = Math.floor(Date.parse("2026-10-05T06:00:00Z") / 1000);
    await db.insert(exercises).values({
      userId: u1,
      id: "ex-run-2",
      day: "2026-10-05",
      startTs,
      endTs: startTs + 35 * 60,
      type: "RUNNING",
      name: "Tempo Run",
      calories: 380,
      distanceM: 6000,
      source: "FITBIT",
    });

    const res = await logWorkoutDebrief(ctxFor(db, undefined, u1), { exerciseId: "ex-run-2", rpe: 8, soreness: "calves 3/10", notes: "Humid morning" });
    expect(res).toMatchObject({ logged: true, day: "2026-10-05", rpe: 8, soreness: "calves 3/10", exerciseId: "ex-run-2" });

    const plan = await getTrainingPlan(ctxFor(db, undefined, u1), "2026-10-05", "2026-10-05");
    expect(plan.days[0].sessions[0]).toMatchObject({ status: "completed", rpe: 8, soreness: "calves 3/10" });
  });

  it("sends one proactive post-workout debrief push per recent workout (>=20 min) and deduplicates repeats", async () => {
    await setCoachMode(db, "everyone");
    await setConsent(db, u1, true);
    await saveSubscription(db, u1, { endpoint: "https://push.example/u1", keys: { p256dh: "k", auth: "a" } });

    const now = Math.floor(Date.parse("2026-10-05T07:30:00Z") / 1000);
    await db.insert(exercises).values({
      userId: u1,
      id: "ex-push-1",
      day: "2026-10-05",
      startTs: now - 3600,
      endTs: now - 1200, // 40 min workout, ended 20 min ago
      type: "RUNNING",
      name: "Lumpini Run",
      calories: 400,
      distanceM: 6500,
      source: "FITBIT",
    });

    await notifyWorkoutDebrief(db, u1, now);
    await notifyWorkoutDebrief(db, u1, now + 60); // second tick must not duplicate
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      title: "Lumpini Run processed · 40 min",
      url: "/coach?debrief=ex-push-1",
      tag: "workout-debrief",
    });
  });
});
