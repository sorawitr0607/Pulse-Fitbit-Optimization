import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import webpush from "web-push";
import { buildSeeded, NOW, PROFILE, USER } from "./testing";
import { saveProfile } from "./profile";
import { coachSettings, dailyScores, exercises, pushSubscriptions } from "./db/schema";
import { setCoachMode, setConsent, setPreferences } from "./coach/store";
import {
  drainMobileNotifications,
  getNotificationPrefs,
  isQuietHours,
  notifyBedtime,
  notifyBrief,
  notifyHealthAlert,
  notifyRecovery,
  notifySyncProblem,
  notifyWorkoutDebrief,
  registerMobileDevice,
  saveNotificationPrefs,
  saveSubscription,
  sendTestPush,
  unregisterMobileDevice,
} from "./push";

vi.mock("web-push", () => ({ default: { sendNotification: vi.fn() } }));
vi.mock("./config", () => ({ getConfig: () => ({ dataSource: "google", vapid: { publicKey: "pub", privateKey: "priv", subject: "mailto:a@b.c" } }) }));
const send = vi.mocked(webpush.sendNotification);
const sub = (n: number) => ({ endpoint: `https://push.test/${n}`, keys: { p256dh: "k", auth: "a" } });

// Braces: a returned mock would run as beforeEach's cleanup callback.
beforeEach(() => {
  send.mockReset().mockResolvedValue({} as never);
});

describe("push", () => {
  it("sends Recovery ready once per local day", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    await notifyRecovery(db, USER, NOW);
    await notifyRecovery(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ title: "Recovery ready", url: "/recovery", tag: "recovery" });
    await notifyRecovery(db, USER, NOW + 86_400); // tomorrow has no score yet: nothing
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends the brief notification once a day, at or after the chosen time, only when asked for", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await saveSubscription(db, USER, sub(1));
    await setCoachMode(db, "everyone");
    await notifyBrief(db, USER, NOW); // no brief time chosen: nothing
    await setConsent(db, USER, true);
    await setPreferences(db, USER, { briefMinute: 24 * 60 - 1 }); // 23:59 local: later than NOW
    await notifyBrief(db, USER, NOW);
    expect(send).not.toHaveBeenCalled();
    await setPreferences(db, USER, { briefMinute: 0 });
    await notifyBrief(db, USER, NOW);
    await notifyBrief(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ title: "Your brief is ready", url: "/coach?brief=1", tag: "brief" });
  });

  it("sends the sync alert once per day, to the settings page", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await notifySyncProblem(db, USER, NOW);
    await notifySyncProblem(db, USER, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1] as string)).toMatchObject({ url: "/settings", tag: "sync" });
    await notifySyncProblem(db, USER, NOW + 86_400);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("drops a subscription the push service reports gone (410), keeps one that merely failed", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await saveSubscription(db, USER, sub(2));
    send.mockImplementation(async (s) => {
      throw Object.assign(new Error("x"), { statusCode: s.endpoint.endsWith("/1") ? 410 : 500 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await notifySyncProblem(db, USER, NOW);
    expect((await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, USER))).map((r) => r.endpoint)).toEqual(["https://push.test/2"]);
  });

  it("an endpoint moves to the latest user who subscribes with it", async () => {
    const db = await buildSeeded([NOW], { compute: false });
    await saveSubscription(db, USER, sub(1));
    await saveSubscription(db, USER, sub(1));
    expect(await db.select().from(pushSubscriptions)).toHaveLength(1);
  });

  it("does not burn Morning Brief or workout debrief claims when no device is subscribed, and delivers to native mobile devices", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await setCoachMode(db, "everyone");
    await setConsent(db, USER, true);
    await setPreferences(db, USER, { briefMinute: 0 });
    await db.insert(exercises).values({
      userId: USER,
      id: "ex-recent-1",
      day: "2026-10-02",
      startTs: NOW - 3600,
      endTs: NOW - 1200,
      type: "RUNNING",
      name: "Tempo Run",
      source: "FITBIT",
    });

    // With 0 web subs and 0 mobile devices, neither brief nor workout debrief should burn its claim.
    await notifyBrief(db, USER, NOW);
    await notifyWorkoutDebrief(db, USER, NOW);
    const [csBefore] = await db.select().from(coachSettings).where(eq(coachSettings.userId, USER));
    expect(csBefore.lastBriefDay).toBeNull();
    expect(csBefore.lastWorkoutPushId).toBeNull();

    // Register a native Android device: notifyRecovery yields to Morning Brief so only 1 morning ping fires.
    const { token } = await registerMobileDevice(db, USER, {}, NOW);
    await notifyRecovery(db, USER, NOW);
    await notifyBrief(db, USER, NOW);
    await notifyWorkoutDebrief(db, USER, NOW);
    expect(await sendTestPush(db, USER, NOW)).toBe(true);

    const drained = await drainMobileNotifications(db, token, NOW);
    expect(drained?.map((x) => x.tag).sort()).toEqual(["brief", "test", "workout-debrief"]);
    expect(drained?.find((x) => x.tag === "workout-debrief")?.title).toContain("Tempo Run processed");
    expect(await drainMobileNotifications(db, token, NOW)).toEqual([]);
    expect(await drainMobileNotifications(db, "invalid-token-1234567890", NOW)).toBeNull();

    await unregisterMobileDevice(db, token, USER);
    expect(await drainMobileNotifications(db, token, NOW)).toBeNull();
  });

  it("enforces quiet hours (22:30-06:00), morning consolidation on illness days, workout cooldown, and optional bedtime", async () => {
    expect(isQuietHours(3 * 60)).toBe(true);
    expect(isQuietHours(22 * 60 + 30)).toBe(true);
    expect(isQuietHours(6 * 60)).toBe(false);
    expect(isQuietHours(22 * 60 + 29)).toBe(false);

    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    await setCoachMode(db, "everyone");
    await setConsent(db, USER, true);
    await setPreferences(db, USER, { briefMinute: 7 * 60 });
    const { token } = await registerMobileDevice(db, USER, {}, NOW);

    // 1. Quiet hours (03:00 local on illness peak 2026-08-04): automated alerts suppressed; manual Test still sends.
    const nightTs = Date.parse("2026-08-04T03:00:00+05:30") / 1000;
    await notifyRecovery(db, USER, nightTs);
    await notifyBrief(db, USER, nightTs);
    await notifyHealthAlert(db, USER, nightTs);
    expect(await drainMobileNotifications(db, token, nightTs)).toEqual([]);
    expect(await sendTestPush(db, USER, nightTs)).toBe(true);
    expect((await drainMobileNotifications(db, token, nightTs))?.map((x) => x.tag)).toEqual(["test"]);

    // 2. Consolidated morning on illness peak (08:00 local): Recovery + Brief + Health Monitor collapse into 1 single ping!
    const morningTs = Date.parse("2026-08-04T08:00:00+05:30") / 1000;
    await notifyRecovery(db, USER, morningTs);
    await notifyBrief(db, USER, morningTs);
    await notifyHealthAlert(db, USER, morningTs);
    const morningItems = await drainMobileNotifications(db, token, morningTs);
    expect(morningItems).toHaveLength(1);
    expect(morningItems![0].tag).toBe("brief");
    expect(morningItems![0].body).toContain("Possible illness signal");

    // 3. Workout noise filter & 2-hour cooldown: short 12-min walk is ignored; 35-min run sends; second workout 20 min later is suppressed.
    await db.insert(exercises).values({
      userId: USER,
      id: "walk-short",
      day: "2026-10-02",
      startTs: NOW - 1500,
      endTs: NOW - 780, // 12 min
      type: "WALKING",
      name: "Walk",
      source: "FITBIT",
    });
    await notifyWorkoutDebrief(db, USER, NOW);
    expect(await drainMobileNotifications(db, token, NOW)).toEqual([]);

    await db.insert(exercises).values({
      userId: USER,
      id: "run-real-1",
      day: "2026-10-02",
      startTs: NOW - 2400,
      endTs: NOW - 300, // 35 min
      type: "RUNNING",
      name: "Intervals",
      source: "FITBIT",
    });
    await notifyWorkoutDebrief(db, USER, NOW);
    expect((await drainMobileNotifications(db, token, NOW))?.map((x) => x.tag)).toEqual(["workout-debrief"]);

    await db.insert(exercises).values({
      userId: USER,
      id: "run-real-2",
      day: "2026-10-02",
      startTs: NOW + 100,
      endTs: NOW + 1900, // 30 min, 20 min after previous push (within 2h cooldown)
      type: "RUNNING",
      name: "Cooldown",
      source: "FITBIT",
    });
    await notifyWorkoutDebrief(db, USER, NOW + 2000);
    expect(await drainMobileNotifications(db, token, NOW + 2000)).toEqual([]);

    // 4. Category prefs & optional bedtime wind-down (default OFF -> toggle ON -> fires once in 45-min window before Perform bedtime).
    expect(await getNotificationPrefs(db, USER)).toEqual({ morning: true, workout: true, health: true, bedtime: false });
    const [scoreRow] = await db.select({ planner: dailyScores.sleepPlanner }).from(dailyScores).where(eq(dailyScores.day, "2026-10-02"));
    const planner = scoreRow.planner as { reason: null; wakeDay: string; plans: { bedtimeMin: number }[] };
    const performMin = planner.plans[1].bedtimeMin;
    // Pick a time 25 min before Perform bedtime (clamped to 21:30 local if Perform is after 22:30 so we also test wind-down cleanly).
    const wakeMidnight = Date.parse(`${planner.wakeDay}T00:00:00+05:30`) / 1000;
    const performTs = wakeMidnight + Math.round(performMin * 60);
    const windDownTs = performTs - 25 * 60;
    await notifyBedtime(db, USER, windDownTs);
    expect(await drainMobileNotifications(db, token, windDownTs)).toEqual([]); // bedtime is OFF by default

    await saveNotificationPrefs(db, USER, { bedtime: true }, NOW);
    // Ensure a predictable 22:00 Perform bedtime on 2026-10-02 so windDownTs (21:35) is guaranteed outside quiet hours.
    const testBedtimeTs = Date.parse("2026-10-02T21:35:00+05:30") / 1000;
    await db
      .update(dailyScores)
      .set({ sleepPlanner: { ...planner, wakeDay: "2026-10-03", plans: [planner.plans[0], { ...planner.plans[1], bedtimeMin: -120 }, planner.plans[2]] } })
      .where(eq(dailyScores.day, "2026-10-02"));
    await notifyBedtime(db, USER, testBedtimeTs);
    await notifyBedtime(db, USER, testBedtimeTs + 300); // deduped once per day
    const bedItems = await drainMobileNotifications(db, token, testBedtimeTs + 300);
    expect(bedItems).toHaveLength(1);
    expect(bedItems![0]).toMatchObject({ title: "Wind down for 22:00 bedtime", url: "/sleep", tag: "bedtime" });
  });

  it("sends a standalone Health Monitor alert once per day when not already included in morning read", async () => {
    const db = await buildSeeded();
    await saveProfile(db, USER, { ...PROFILE, maxHr: null, heightCm: null });
    const { token } = await registerMobileDevice(db, USER, {}, NOW);
    // Day 120 in seed (2026-08-04) is the illness peak; test notifyHealthAlert on that local day.
    const illNow = Date.parse("2026-08-04T10:00:00+05:30") / 1000;
    await notifyHealthAlert(db, USER, illNow);
    await notifyHealthAlert(db, USER, illNow);
    const items = await drainMobileNotifications(db, token, illNow);
    expect(items).toHaveLength(1);
    expect(items![0]).toMatchObject({ url: "/health/monitor", tag: "health-monitor" });
  });
});
