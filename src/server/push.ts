// Web Push (browsers/PWA via VAPID) + native mobile background notifications (Capacitor Android/iOS via pull token).
// WHOOP/Oura-style low-noise cadence: quiet hours 22:30-06:00, one consolidated Morning Read + Brief, high-signal
// workouts (>=20 min / Strain >=6, 2h cooldown), high-bar Health Monitor alerts, and optional Bedtime Wind-Down.
import crypto from "node:crypto";
import { and, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import webpush from "web-push";
import type { VitalKey } from "@/core/algorithms/healthMonitor";
import { toStrainScale } from "@/core/scoring/strain";
import { BAND_WORD, recoveryBand } from "@/lib/bands";
import { getConfig } from "./config";
import { type Db } from "./db";
import {
  coachSettings,
  dailyScores,
  exercises,
  mobileNotifications,
  mobilePushDevices,
  notificationPrefs,
  pushSubscriptions,
} from "./db/schema";
import { coachAccess } from "./coach/store";
import type { HealthMonitorRow, RecoveryRow, SleepPlannerRow, SleepRow, Stage1Activity, StrainTargetRow } from "./pipeline/types";
import { userTimeZone } from "./profile";
import { localDay, localMidnight, localMinutes, wall } from "./time";

export type PushPayload = { title: string; body: string; url: string; tag: string };
export type MobileNotificationItem = PushPayload & { id: number };
export type NotificationPrefs = { morning: boolean; workout: boolean; health: boolean; bedtime: boolean };
type Sub = { endpoint: string; p256dh: string; auth: string };
type DailyClaimCol = "lastRecoveryDay" | "lastSyncAlertDay" | "lastHealthAlertDay";

const DEFAULT_PREFS: NotificationPrefs = { morning: true, workout: true, health: true, bedtime: false };
const MOBILE_TTL_S = 48 * 3600;
const QUIET_START_MIN = 22 * 60 + 30; // 22:30 local
const QUIET_END_MIN = 6 * 60; // 06:00 local
const WORKOUT_COOLDOWN_S = 2 * 3600; // max 1 workout push per 2 hours
const WORKOUT_MIN_DURATION_S = 20 * 60; // >=20 min (or Strain >=6)
const WALK_MIN_DURATION_S = 30 * 60; // casual walks require >=30 min (or Strain >=5)

const VITAL_LABELS: Record<VitalKey, string> = {
  resp: "Respiratory rate",
  spo2: "Blood oxygen",
  restingHr: "Resting heart rate",
  hrv: "Heart rate variability",
  skinTempDev: "Skin temperature",
};

/** True during local sleep quiet hours (22:30–06:00), suppressing automated routine alerts. */
export const isQuietHours = (localMinuteOfDay: number): boolean =>
  localMinuteOfDay >= QUIET_START_MIN || localMinuteOfDay < QUIET_END_MIN;

const fmtHm = (minutes: number): string => {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return h > 0 ? `${h}h ${rem}m` : `${rem}m`;
};

/** The key the browser subscribes with; null when Web Push is off on this server. */
export const pushPublicKey = () => getConfig().vapid?.publicKey ?? null;

export const hashMobileToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** Reads a user's notification category toggles (defaults: morning/workout/health ON, bedtime OFF). */
export async function getNotificationPrefs(db: Db, userId: number): Promise<NotificationPrefs> {
  const [row] = await db
    .select({
      morning: notificationPrefs.morning,
      workout: notificationPrefs.workout,
      health: notificationPrefs.health,
      bedtime: notificationPrefs.bedtime,
    })
    .from(notificationPrefs)
    .where(eq(notificationPrefs.userId, userId));
  return row ?? { ...DEFAULT_PREFS };
}

/** Updates any subset of a user's notification category toggles. */
export async function saveNotificationPrefs(
  db: Db,
  userId: number,
  patch: Partial<NotificationPrefs>,
  now = Math.floor(Date.now() / 1000),
): Promise<NotificationPrefs> {
  const cur = await getNotificationPrefs(db, userId);
  const next: NotificationPrefs = {
    morning: patch.morning ?? cur.morning,
    workout: patch.workout ?? cur.workout,
    health: patch.health ?? cur.health,
    bedtime: patch.bedtime ?? cur.bedtime,
  };
  await db
    .insert(notificationPrefs)
    .values({ userId, ...next, updatedAt: now })
    .onConflictDoUpdate({
      target: notificationPrefs.userId,
      set: { ...next, updatedAt: now },
    });
  return next;
}

/** One endpoint belongs to one browser profile: signing in as someone else there moves it to them. */
export async function saveSubscription(db: Db, userId: number, s: { endpoint: string; keys: { p256dh: string; auth: string } }, now = Math.floor(Date.now() / 1000)) {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, s.endpoint));
  await db.insert(pushSubscriptions).values({ userId, endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, createdAt: now });
}

export async function removeSubscription(db: Db, userId: number, endpoint: string) {
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}

/** Registers (or refreshes) a native mobile device pull token for `userId`. Stores only the SHA-256 hash. */
export async function registerMobileDevice(
  db: Db,
  userId: number,
  opts: { existingToken?: string | null; replaceToken?: string | null } = {},
  now = Math.floor(Date.now() / 1000),
): Promise<{ token: string }> {
  if (opts.existingToken) {
    const existingHash = hashMobileToken(opts.existingToken);
    const [found] = await db
      .update(mobilePushDevices)
      .set({ lastSeenAt: now })
      .where(and(eq(mobilePushDevices.userId, userId), eq(mobilePushDevices.tokenHash, existingHash)))
      .returning({ tokenHash: mobilePushDevices.tokenHash });
    if (found) return { token: opts.existingToken };
  }
  if (opts.replaceToken) {
    await unregisterMobileDevice(db, opts.replaceToken, userId);
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashMobileToken(token);
  await db.insert(mobilePushDevices).values({ userId, tokenHash, createdAt: now, lastSeenAt: now });
  return { token };
}

/** Removes a native mobile device registration and any queued unread notifications for it. */
export async function unregisterMobileDevice(db: Db, token: string, userId?: number) {
  const tokenHash = hashMobileToken(token);
  const whereDev = userId != null ? and(eq(mobilePushDevices.userId, userId), eq(mobilePushDevices.tokenHash, tokenHash)) : eq(mobilePushDevices.tokenHash, tokenHash);
  const whereNotif = userId != null ? and(eq(mobileNotifications.userId, userId), eq(mobileNotifications.tokenHash, tokenHash)) : eq(mobileNotifications.tokenHash, tokenHash);
  await db.delete(mobileNotifications).where(whereNotif);
  await db.delete(mobilePushDevices).where(whereDev);
}

/** Atomically drains pending notifications for a mobile pull token; returns null if the token is invalid/revoked. */
export async function drainMobileNotifications(
  db: Db,
  token: string,
  now = Math.floor(Date.now() / 1000),
): Promise<MobileNotificationItem[] | null> {
  const tokenHash = hashMobileToken(token);
  const [dev] = await db
    .update(mobilePushDevices)
    .set({ lastSeenAt: now })
    .where(eq(mobilePushDevices.tokenHash, tokenHash))
    .returning({ userId: mobilePushDevices.userId });
  if (!dev) return null;
  const cutoff = now - MOBILE_TTL_S;
  await db.delete(mobileNotifications).where(and(eq(mobileNotifications.userId, dev.userId), eq(mobileNotifications.tokenHash, tokenHash), lt(mobileNotifications.createdAt, cutoff)));
  const rows = await db
    .delete(mobileNotifications)
    .where(and(eq(mobileNotifications.userId, dev.userId), eq(mobileNotifications.tokenHash, tokenHash)))
    .returning({
      id: mobileNotifications.id,
      title: mobileNotifications.title,
      body: mobileNotifications.body,
      url: mobileNotifications.url,
      tag: mobileNotifications.tag,
    });
  return rows.sort((a, b) => a.id - b.id);
}

/** True when the user has at least one reachable push target (Web Push with VAPID, or a registered mobile device). */
export async function hasNotificationTargets(db: Db, userId: number): Promise<boolean> {
  const [mobile, web] = await Promise.all([
    db.select({ tokenHash: mobilePushDevices.tokenHash }).from(mobilePushDevices).where(eq(mobilePushDevices.userId, userId)).limit(1),
    getConfig().vapid
      ? db.select({ endpoint: pushSubscriptions.endpoint }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)).limit(1)
      : Promise.resolve([]),
  ]);
  return mobile.length > 0 || web.length > 0;
}

/** Sends to Web Push subscriptions and/or queues for native mobile devices. Drops 404/410 Web Push endpoints. Never throws. */
export async function sendPush(
  db: Db,
  userId: number,
  payload: PushPayload,
  subs?: Sub[],
  mobileHashes?: string[],
  now = Math.floor(Date.now() / 1000),
) {
  const vapid = getConfig().vapid;
  try {
    const tasks: Promise<unknown>[] = [];
    if (vapid) {
      tasks.push(
        (async () => {
          const targets = subs ?? (await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)));
          if (!targets.length) return;
          const body = JSON.stringify(payload);
          await Promise.all(
            targets.map(async (s) => {
              try {
                await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, {
                  vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
                  TTL: 6 * 3600,
                  timeout: 10_000,
                });
              } catch (err) {
                const status = (err as { statusCode?: number }).statusCode;
                if (status === 404 || status === 410) await removeSubscription(db, userId, s.endpoint);
                else console.error(`[push] user ${userId} send failed: ${status ?? (err instanceof Error ? err.message : String(err))}`);
              }
            }),
          );
        })(),
      );
    }
    tasks.push(
      (async () => {
        const hashes =
          mobileHashes ??
          (await db.select({ tokenHash: mobilePushDevices.tokenHash }).from(mobilePushDevices).where(eq(mobilePushDevices.userId, userId))).map((r) => r.tokenHash);
        if (!hashes.length) return;
        for (const tokenHash of hashes) {
          await db
            .delete(mobileNotifications)
            .where(and(eq(mobileNotifications.userId, userId), eq(mobileNotifications.tokenHash, tokenHash), eq(mobileNotifications.tag, payload.tag)));
          await db.insert(mobileNotifications).values({
            userId,
            tokenHash,
            title: payload.title,
            body: payload.body,
            url: payload.url,
            tag: payload.tag,
            createdAt: now,
          });
        }
      })(),
    );
    await Promise.all(tasks);
  } catch (err) {
    console.error(`[push] user ${userId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function claimAll(db: Db, userId: number, column: DailyClaimCol, day: string): Promise<{ subs: Sub[]; mobileHashes: string[] }> {
  const webCol = pushSubscriptions[column];
  const mobCol = mobilePushDevices[column];
  const [subs, mob] = await Promise.all([
    getConfig().vapid
      ? db
          .update(pushSubscriptions)
          .set({ [column]: day })
          .where(and(eq(pushSubscriptions.userId, userId), or(isNull(webCol), lt(webCol, day))))
          .returning({ endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth })
      : Promise.resolve([]),
    db
      .update(mobilePushDevices)
      .set({ [column]: day })
      .where(and(eq(mobilePushDevices.userId, userId), or(isNull(mobCol), lt(mobCol, day))))
      .returning({ tokenHash: mobilePushDevices.tokenHash }),
  ]);
  return { subs, mobileHashes: mob.map((r) => r.tokenHash) };
}

function healthAlertInfo(hm: HealthMonitorRow | null): { illness: boolean; keys: VitalKey[]; note: string | null } {
  if (!hm || hm.reason !== null) return { illness: false, keys: [], note: null };
  const illness =
    hm.illness.level === "raised" ||
    (hm.illness.level === "alreadyUnwell" && hm.illness.score >= 50 && hm.illness.signalCount >= 2);
  const keys = Array.isArray(hm.flaggedKeys) ? hm.flaggedKeys : hm.vitals.filter((v) => v.flagged).map((v) => v.key);
  if (illness) return { illness: true, keys, note: "Possible illness signal" };
  if (keys.length) return { illness: false, keys, note: `${keys.map((k) => VITAL_LABELS[k]).join(", ")} flagged` };
  return { illness: false, keys: [], note: null };
}

function buildMorningSummary(
  rec: RecoveryRow | null,
  sleep: SleepRow | null,
  target: StrainTargetRow | null,
  hm: HealthMonitorRow | null,
  includeHealth: boolean,
): { body: string; hasHealthNote: boolean } | null {
  if (rec?.value == null) return null;
  const value = Math.round(rec.value);
  const parts = [`${value}%: ${BAND_WORD[recoveryBand(value)]}`];
  if (sleep?.performance != null) {
    const dur = sleep.main ? ` (${fmtHm(sleep.main.asleepMin)})` : "";
    parts.push(`Sleep ${Math.round(sleep.performance)}%${dur}`);
  }
  if (target && target.reason === null) {
    parts.push(`Target ${target.low.toFixed(1)}–${target.high.toFixed(1)}`);
  }
  const health = includeHealth ? healthAlertInfo(hm) : { illness: false, keys: [], note: null };
  if (health.note) parts.push(health.note);
  return { body: parts.join(" · "), hasHealthNote: health.note !== null };
}

async function briefEnabled(db: Db, userId: number): Promise<{ active: boolean; minute: number | null }> {
  const [c] = await db
    .select({ minute: coachSettings.briefMinute, consent: coachSettings.consentAt })
    .from(coachSettings)
    .where(eq(coachSettings.userId, userId));
  if (c?.minute == null || !c.consent) return { active: false, minute: null };
  if (!(await coachAccess(db, userId))) return { active: false, minute: null };
  return { active: true, minute: c.minute };
}

/**
 * Morning Recovery summary once per local day (outside quiet hours). Yields to `notifyBrief` when Coach Morning Brief
 * is enabled so the user receives ONE consolidated morning notification instead of back-to-back morning pings.
 */
export async function notifyRecovery(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    const prefs = await getNotificationPrefs(db, userId);
    if (!prefs.morning) return;
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuietHours(localMinutes(now, tz))) return;
    // Consolidate morning read: when Morning Brief is active, let notifyBrief deliver the single morning notification.
    if ((await briefEnabled(db, userId)).active) return;

    const day = localDay(now, tz);
    const [row] = await db
      .select({
        recovery: dailyScores.recovery,
        sleep: dailyScores.sleep,
        strainTarget: dailyScores.strainTarget,
        healthMonitor: dailyScores.healthMonitor,
      })
      .from(dailyScores)
      .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, day)));
    const summary = buildMorningSummary(
      (row?.recovery ?? null) as RecoveryRow | null,
      (row?.sleep ?? null) as SleepRow | null,
      (row?.strainTarget ?? null) as StrainTargetRow | null,
      (row?.healthMonitor ?? null) as HealthMonitorRow | null,
      prefs.health,
    );
    if (!summary) return;
    const { subs, mobileHashes } = await claimAll(db, userId, "lastRecoveryDay", day);
    if (!subs.length && !mobileHashes.length) return;
    if (summary.hasHealthNote) await claimAll(db, userId, "lastHealthAlertDay", day);
    await sendPush(db, userId, { title: "Recovery ready", body: summary.body, url: "/recovery", tag: "recovery" }, subs, mobileHashes, now);
  } catch (err) {
    console.error(`[push] user ${userId} recovery alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** When Google access is lost: "Pulse can't sync", once per local day (outside quiet hours). */
export async function notifySyncProblem(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuietHours(localMinutes(now, tz))) return;
    const { subs, mobileHashes } = await claimAll(db, userId, "lastSyncAlertDay", localDay(now, tz));
    if (!subs.length && !mobileHashes.length) return;
    await sendPush(
      db,
      userId,
      { title: "Pulse can’t sync", body: "Google access was lost. Open Settings to reconnect.", url: "/settings", tag: "sync" },
      subs,
      mobileHashes,
      now,
    );
  } catch (err) {
    console.error(`[push] user ${userId} sync alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Standalone Health Monitor alert once per local day (outside quiet hours) when Illness Watch is raised or persistent
 * vitals qualify as flagged. Skipped automatically if already folded into that morning's consolidated summary.
 */
export async function notifyHealthAlert(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    const prefs = await getNotificationPrefs(db, userId);
    if (!prefs.health) return;
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuietHours(localMinutes(now, tz))) return;
    const day = localDay(now, tz);
    const [r] = await db
      .select({ hm: dailyScores.healthMonitor })
      .from(dailyScores)
      .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, day)));
    const info = healthAlertInfo((r?.hm ?? null) as HealthMonitorRow | null);
    if (!info.illness && !info.keys.length) return;
    const { subs, mobileHashes } = await claimAll(db, userId, "lastHealthAlertDay", day);
    if (!subs.length && !mobileHashes.length) return;
    const names = info.keys.map((k) => VITAL_LABELS[k]);
    const payload: PushPayload = info.illness
      ? {
          title: "Possible illness signal",
          body: "Several vitals moved away from your normal range together. Consider an easier day.",
          url: "/health/monitor",
          tag: "health-monitor",
        }
      : {
          title: `${info.keys.length} ${info.keys.length === 1 ? "vital" : "vitals"} outside range`,
          body: `${names.join(", ")} flagged on Health Monitor.`,
          url: "/health/monitor",
          tag: "health-monitor",
        };
    await sendPush(db, userId, payload, subs, mobileHashes, now);
  } catch (err) {
    console.error(`[push] user ${userId} health alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Consolidated Morning Brief notification once per local day, at or after the user's chosen `briefMinute` (outside
 * quiet hours). Never burns `lastBriefDay` when no device is subscribed, and folds in Recovery, Sleep, Strain Target,
 * and any Health Monitor flag so the user gets ONE crisp morning ping.
 */
export async function notifyBrief(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    if (!(await hasNotificationTargets(db, userId))) return;
    const prefs = await getNotificationPrefs(db, userId);
    if (!prefs.morning) return;
    const brief = await briefEnabled(db, userId);
    if (!brief.active || brief.minute == null) return;
    const tz = await userTimeZone(db, userId);
    if (!tz) return;
    const locMin = localMinutes(now, tz);
    if (isQuietHours(locMin) || locMin < brief.minute) return;

    const day = localDay(now, tz);
    const [row] = await db
      .select({
        recovery: dailyScores.recovery,
        sleep: dailyScores.sleep,
        strainTarget: dailyScores.strainTarget,
        healthMonitor: dailyScores.healthMonitor,
      })
      .from(dailyScores)
      .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, day)));
    const summary = buildMorningSummary(
      (row?.recovery ?? null) as RecoveryRow | null,
      (row?.sleep ?? null) as SleepRow | null,
      (row?.strainTarget ?? null) as StrainTargetRow | null,
      (row?.healthMonitor ?? null) as HealthMonitorRow | null,
      prefs.health,
    );
    if (!summary) return;
    const [claimed] = await db
      .update(coachSettings)
      .set({ lastBriefDay: day })
      .where(and(eq(coachSettings.userId, userId), or(isNull(coachSettings.lastBriefDay), lt(coachSettings.lastBriefDay, day))))
      .returning({ userId: coachSettings.userId });
    if (!claimed) return;
    // Mark recovery (and health alert if folded in) as claimed for today so no duplicate morning alerts follow.
    await claimAll(db, userId, "lastRecoveryDay", day);
    if (summary.hasHealthNote) await claimAll(db, userId, "lastHealthAlertDay", day);
    await sendPush(
      db,
      userId,
      { title: "Your brief is ready", body: `${summary.body}. Tap for today’s brief.`, url: "/coach?brief=1", tag: "brief" },
      undefined,
      undefined,
      now,
    );
  } catch (err) {
    console.error(`[push] user ${userId} brief alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * WHOOP-style "Activity processed" push: triggers outside quiet hours for meaningful recent workouts (>=20 min or
 * Strain >=6; walks >=30 min or Strain >=5) with a 2-hour burst cooldown. Includes computed 0-21 Strain and avg HR,
 * opening Coach RPE debrief when Coach is active or Activity detail otherwise.
 */
export async function notifyWorkoutDebrief(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    if (!(await hasNotificationTargets(db, userId))) return;
    const prefs = await getNotificationPrefs(db, userId);
    if (!prefs.workout) return;
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuietHours(localMinutes(now, tz))) return;

    const [[prefRow], [coachRow]] = await Promise.all([
      db
        .select({ lastId: notificationPrefs.lastWorkoutPushId, lastAt: notificationPrefs.lastWorkoutPushAt })
        .from(notificationPrefs)
        .where(eq(notificationPrefs.userId, userId)),
      db
        .select({ consent: coachSettings.consentAt, lastId: coachSettings.lastWorkoutPushId })
        .from(coachSettings)
        .where(eq(coachSettings.userId, userId)),
    ]);
    if (prefRow?.lastAt != null && now - prefRow.lastAt < WORKOUT_COOLDOWN_S) return;

    const recentCutoff = now - 3 * 3600;
    const [ex] = await db
      .select({ id: exercises.id, day: exercises.day, name: exercises.name, type: exercises.type, startTs: exercises.startTs, endTs: exercises.endTs })
      .from(exercises)
      .where(and(eq(exercises.userId, userId), gte(exercises.endTs, recentCutoff)))
      .orderBy(desc(exercises.endTs))
      .limit(1);
    if (!ex || prefRow?.lastId === ex.id || coachRow?.lastId === ex.id) return;

    const [scoreRow] = await db
      .select({ activities: dailyScores.activities })
      .from(dailyScores)
      .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, ex.day)));
    const act = ((scoreRow?.activities ?? []) as Stage1Activity[]).find((a) => a.id === ex.id);
    const strainVal = act?.effort != null ? toStrainScale(act.effort) : null;
    const durationS = ex.endTs - ex.startTs;
    const isWalk = /WALK/i.test(ex.type);
    const meaningful = isWalk
      ? durationS >= WALK_MIN_DURATION_S || (strainVal != null && strainVal >= 5.0)
      : durationS >= WORKOUT_MIN_DURATION_S || (strainVal != null && strainVal >= 6.0);
    if (!meaningful) return;

    await db
      .insert(notificationPrefs)
      .values({ userId, ...prefs, lastWorkoutPushId: ex.id, lastWorkoutPushAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: notificationPrefs.userId,
        set: { lastWorkoutPushId: ex.id, lastWorkoutPushAt: now, updatedAt: now },
      });
    if (coachRow) {
      await db.update(coachSettings).set({ lastWorkoutPushId: ex.id }).where(eq(coachSettings.userId, userId));
    }

    const mins = Math.round(durationS / 60);
    const label = ex.name?.trim() || ex.type.toLowerCase().replaceAll("_", " ").replace(/^\w/, (ch) => ch.toUpperCase());
    const hasCoach = Boolean(coachRow?.consent && (await coachAccess(db, userId)));
    const title = strainVal != null ? `${label} processed · Strain ${strainVal.toFixed(1)}` : `${label} processed · ${mins} min`;
    const avgHr = act?.avgHr != null ? ` · Avg ${Math.round(act.avgHr)} bpm` : "";
    const body = hasCoach ? `${mins} min${avgHr} · Tap to log RPE & debrief.` : `${mins} min${avgHr} · Tap to view heart-rate zones.`;
    const url = hasCoach ? `/coach?debrief=${encodeURIComponent(ex.id)}` : `/activity/${encodeURIComponent(ex.id)}`;
    await sendPush(db, userId, { title, body, url, tag: "workout-debrief" }, undefined, undefined, now);
  } catch (err) {
    console.error(`[push] user ${userId} workout debrief alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Optional WHOOP Sleep Planner / Oura Bedtime Wind-Down reminder (OFF by default). Fires once per local day when local
 * time enters the 45-minute window before tonight's Perform (85%) recommended bedtime.
 */
export async function notifyBedtime(db: Db, userId: number, now = Math.floor(Date.now() / 1000)) {
  try {
    if (!(await hasNotificationTargets(db, userId))) return;
    const prefs = await getNotificationPrefs(db, userId);
    if (!prefs.bedtime) return;
    const tz = (await userTimeZone(db, userId)) ?? "UTC";
    if (isQuietHours(localMinutes(now, tz))) return;

    const day = localDay(now, tz);
    const [prefRow] = await db
      .select({ lastBedtimeDay: notificationPrefs.lastBedtimeDay })
      .from(notificationPrefs)
      .where(eq(notificationPrefs.userId, userId));
    if (prefRow?.lastBedtimeDay && prefRow.lastBedtimeDay >= day) return;

    const [row] = await db
      .select({ planner: dailyScores.sleepPlanner })
      .from(dailyScores)
      .where(and(eq(dailyScores.userId, userId), eq(dailyScores.day, day)));
    const planner = (row?.planner ?? null) as SleepPlannerRow | null;
    if (!planner || planner.reason !== null) return;
    const perform = planner.plans[1];
    if (!perform) return;

    const bedtimeTs = localMidnight(planner.wakeDay, tz) + Math.round(perform.bedtimeMin * 60);
    const minsUntil = Math.round((bedtimeTs - now) / 60);
    if (minsUntil < 0 || minsUntil > 45) return;

    await db
      .insert(notificationPrefs)
      .values({ userId, ...prefs, lastBedtimeDay: day, updatedAt: now })
      .onConflictDoUpdate({
        target: notificationPrefs.userId,
        set: { lastBedtimeDay: day, updatedAt: now },
      });

    const hhmm = wall(bedtimeTs, tz).time.slice(0, 5);
    await sendPush(
      db,
      userId,
      {
        title: `Wind down for ${hhmm} bedtime`,
        body: `Sleep need ${fmtHm(planner.needMin)} tonight · Tap for Sleep Planner.`,
        url: "/sleep",
        tag: "bedtime",
      },
      undefined,
      undefined,
      now,
    );
  } catch (err) {
    console.error(`[push] user ${userId} bedtime alert: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Sends a test notification to all active browser + mobile devices of `userId` (bypasses quiet hours). */
export async function sendTestPush(db: Db, userId: number, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!(await hasNotificationTargets(db, userId))) return false;
  await sendPush(
    db,
    userId,
    {
      title: "Pulse notifications active",
      body: "Morning read, workouts, and Health Monitor alerts will appear here.",
      url: "/settings?s=app",
      tag: "test",
    },
    undefined,
    undefined,
    now,
  );
  return true;
}
