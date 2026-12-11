// Structured weekly training plan (scheduled vs completed Fitbit workouts) and post-workout RPE/soreness debriefs.
// Strictly scoped by user_id; deterministically compares planned sessions against synced exercises.
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import type { Db } from "../db";
import { coachPlanSessions, exercises } from "../db/schema";
import { activityItem, exercisesBetween, loadDays, todayOf, type QueryCtx } from "../queries/common";
import { addDays, daysBetween, wall } from "../time";

export const PLAN_KINDS = ["run", "strength", "cross", "recovery", "rest"] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

export const PLAN_STATUSES = ["planned", "completed", "adjusted", "skipped"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type PlanSessionInput = {
  day: string;
  title: string;
  kind: PlanKind;
  targetMin?: number | null;
  targetZone?: string | null;
  notes?: string | null;
  status?: PlanStatus;
};

const nowSec = () => Math.floor(Date.now() / 1000);
const round = (v: number, dp = 1) => Math.round(v * 10 ** dp) / 10 ** dp;
const localClock = (ms: number, tz: string) => wall(Math.floor(ms / 1000), tz).time.slice(0, 5);

/** Monday of the ISO week containing `day` (YYYY-MM-DD). */
function mondayOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  return addDays(day, -dow);
}

export async function getTrainingPlan(ctx: QueryCtx, start?: string, end?: string) {
  const today = todayOf(ctx);
  const from = start ?? mondayOf(today);
  const rawTo = end ?? addDays(from, 6);
  const to = rawTo < from ? from : daysBetween(from, rawTo) > 27 ? addDays(from, 27) : rawTo;

  const [plannedRows, exs, dayRows] = await Promise.all([
    ctx.db
      .select()
      .from(coachPlanSessions)
      .where(and(eq(coachPlanSessions.userId, ctx.userId), gte(coachPlanSessions.day, from), lte(coachPlanSessions.day, to)))
      .orderBy(asc(coachPlanSessions.day), asc(coachPlanSessions.id)),
    exercisesBetween(ctx, from, to),
    loadDays(ctx, from, to),
  ]);

  const byDayPlan = new Map<string, typeof plannedRows>();
  for (const r of plannedRows) byDayPlan.set(r.day, [...(byDayPlan.get(r.day) ?? []), r]);

  const byDayEx = new Map<string, typeof exs>();
  for (const e of exs) byDayEx.set(e.day, [...(byDayEx.get(e.day) ?? []), e]);

  const nDays = daysBetween(from, to) + 1;
  let plannedActive = 0;
  let completedActive = 0;
  let skipped = 0;
  let unplannedWorkouts = 0;

  const days = Array.from({ length: nDays }, (_, idx) => {
    const day = addDays(from, idx);
    const row = dayRows.get(day);
    const workouts = (byDayEx.get(day) ?? [])
      .map((e) => activityItem(e, row))
      .sort((a, b) => a.start - b.start)
      .map((i) => ({
        id: i.id,
        startLocal: localClock(i.start, ctx.timeZone),
        name: i.name,
        minutes: Math.round((i.end - i.start) / 60_000),
        strain: i.strain.value == null ? null : round(i.strain.value, 1),
        distanceKm: i.distanceKm == null ? null : round(i.distanceKm, 1),
      }));

    const sessions = (byDayPlan.get(day) ?? []).map((p) => {
      // Deterministically mark a non-rest planned session as matched when a real workout synced that day.
      const autoDone = p.kind !== "rest" && p.status === "planned" && workouts.length > 0;
      const effectiveStatus: PlanStatus = autoDone ? "completed" : p.status;
      if (p.kind !== "rest") {
        plannedActive++;
        if (effectiveStatus === "completed") completedActive++;
        if (effectiveStatus === "skipped") skipped++;
      }
      return {
        id: p.id,
        title: p.title,
        kind: p.kind,
        targetMin: p.targetMin,
        targetZone: p.targetZone,
        notes: p.notes,
        status: effectiveStatus,
        rpe: p.rpe,
        soreness: p.soreness,
        exerciseId: p.exerciseId,
      };
    });

    if (sessions.filter((s) => s.kind !== "rest").length === 0 && workouts.length > 0) {
      unplannedWorkouts += workouts.length;
    }

    return { day, sessions, workouts };
  });

  return {
    start: from,
    end: to,
    today,
    summary: {
      plannedSessions: plannedActive,
      completedSessions: completedActive,
      skippedSessions: skipped,
      unplannedWorkouts,
      adherencePct: plannedActive > 0 ? Math.round((completedActive / plannedActive) * 100) : null,
    },
    days,
  };
}

/** Replaces planned sessions on the specified dates (preserving any completed RPE debrief rows on those dates unless overwritten). */
export async function upsertTrainingPlan(db: Db, userId: number, sessions: PlanSessionInput[]) {
  if (!sessions.length) return { saved: 0, days: [] as string[] };
  const targetDays = [...new Set(sessions.map((s) => s.day))].sort();
  const ts = nowSec();
  await db.transaction(async (tx) => {
    await tx.delete(coachPlanSessions).where(and(eq(coachPlanSessions.userId, userId), inArray(coachPlanSessions.day, targetDays)));
    await tx.insert(coachPlanSessions).values(
      sessions.map((s) => ({
        userId,
        day: s.day,
        title: s.title.trim().slice(0, 100),
        kind: s.kind,
        targetMin: s.targetMin ?? null,
        targetZone: s.targetZone?.trim().slice(0, 40) ?? null,
        notes: s.notes?.trim().slice(0, 240) ?? null,
        status: s.status ?? "planned",
        updatedAt: ts,
      })),
    );
  });
  return { saved: sessions.length, days: targetDays };
}

/** Logs post-workout subjective RPE (1-10), soreness and notes against a planned session or synced Fitbit workout. */
export async function logWorkoutDebrief(
  ctx: QueryCtx,
  input: { day?: string; exerciseId?: string; rpe: number; soreness?: string | null; notes?: string | null },
) {
  const ts = nowSec();
  const soreness = input.soreness?.trim().slice(0, 120) || null;
  const notes = input.notes?.trim().slice(0, 240) || null;
  let day = input.day ?? todayOf(ctx);
  let exName: string | null = null;
  let exId: string | null = input.exerciseId ?? null;

  if (exId) {
    const [ex] = await ctx.db
      .select({ id: exercises.id, day: exercises.day, name: exercises.name, type: exercises.type })
      .from(exercises)
      .where(and(eq(exercises.userId, ctx.userId), eq(exercises.id, exId)));
    if (ex) {
      day = ex.day;
      exName = ex.name ?? ex.type.replaceAll("_", " ").toLowerCase();
    } else {
      exId = null;
    }
  }

  const existing = await ctx.db
    .select()
    .from(coachPlanSessions)
    .where(and(eq(coachPlanSessions.userId, ctx.userId), eq(coachPlanSessions.day, day)))
    .orderBy(asc(coachPlanSessions.id));

  const match = (exId ? existing.find((r) => r.exerciseId === exId) : undefined) ?? existing.find((r) => r.kind !== "rest") ?? existing[0];
  if (match) {
    await ctx.db
      .update(coachPlanSessions)
      .set({
        status: "completed",
        rpe: input.rpe,
        soreness,
        notes: notes ?? match.notes,
        exerciseId: exId ?? match.exerciseId,
        updatedAt: ts,
      })
      .where(and(eq(coachPlanSessions.userId, ctx.userId), eq(coachPlanSessions.id, match.id)));
    return { logged: true as const, id: match.id, day, title: match.title, rpe: input.rpe, soreness, notes: notes ?? match.notes, exerciseId: exId ?? match.exerciseId };
  }

  const title = exName ? `${exName.charAt(0).toUpperCase()}${exName.slice(1)}` : "Workout debrief";
  const [created] = await ctx.db
    .insert(coachPlanSessions)
    .values({
      userId: ctx.userId,
      day,
      title,
      kind: "cross",
      status: "completed",
      rpe: input.rpe,
      soreness,
      notes,
      exerciseId: exId,
      updatedAt: ts,
    })
    .returning({ id: coachPlanSessions.id });
  return { logged: true as const, id: created.id, day, title, rpe: input.rpe, soreness, notes, exerciseId: exId };
}
