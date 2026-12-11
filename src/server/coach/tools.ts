// The coach's tools, bound to the signed-in user's QueryCtx by closure (the model never names a user). The read tools
// are each a compact digest of an existing screen query; a metric without a value carries its reason code instead, so
// the model can say "calibrating" rather than guess. No chart series, ids or raw payloads. The log tools (logTools.ts)
// write only after the user approves each call.
import { tool, type InferToolOutput } from "ai";
import { z } from "zod";
import { trainingGuidance } from "@/core/algorithms/coaching";

import type { Metric } from "@/lib/reasons";
import { getActivity } from "../queries/activity";
import { energyBankVM } from "../queries/home";
import { activityItem, dayStartOf, exercisesBetween, firstDay, loadDays, maybe, meanSd, todayOf, type QueryCtx } from "../queries/common";
import { acwrStatus, getFitness, getHealthHub, getHealthspan, getMonitor, getStress } from "../queries/health";
import { getJournal, getJournalInsights } from "../queries/journal";
import { getLog } from "../queries/log";
import { getRecovery } from "../queries/recovery";
import { getReport } from "../queries/reports";
import { getMore } from "../queries/settings";
import { getSleep } from "../queries/sleep";
import { getStrain } from "../queries/strain";
import { TREND_METRICS, type TrendMetricKey } from "../queries/trends";
import { addDays, daysBetween, wall, wholeYears } from "../time";
import { logTools } from "./logTools";
import { deleteMemory, MEMORY_CATEGORIES, saveMemory } from "./memory";
import { getTrainingPlan, logWorkoutDebrief, PLAN_KINDS, PLAN_STATUSES, upsertTrainingPlan } from "./plan";
import { loadSkill, SKILL_NAMES } from "./skills";
import { searchChats } from "./store";
import { defaultTexts, type Texts } from "./texts";

const round = (v: number, dp = 0) => Math.round(v * 10 ** dp) / 10 ** dp;
/** Formats Unix ms timestamp as user-local HH:mm so the LLM never has to convert raw epoch milliseconds. */
const localClock = (ms: number, tz: string) => wall(Math.floor(ms / 1000), tz).time.slice(0, 5);
/** Formats pace seconds/km as "m:ss /km". */
const formatPace = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;

/** A number metric as `{ value }` or `{ value: null, reason }`; provisional only when it is. */
export function num(m: Metric<number>, dp = 0) {
  return { value: m.value === null ? null : round(m.value, dp), reason: m.value === null ? m.reason ?? "no_data" : null, provisional: m.provisional, ...(m.nightsLeft !== undefined && { nightsLeft: m.nightsLeft }) };
}

const Day = (description: string) => z.iso.date().optional().describe(description);

async function dayOf(ctx: QueryCtx, day: string | undefined) {
  const today = todayOf(ctx);
  if (!day || day > today) return today;
  const first = await firstDay(ctx);
  return first && day < first ? first : day;
}

export async function sleepDigest(ctx: QueryCtx, day: string) {
  const s = await getSleep(day, ctx);
  const tz = ctx.timeZone;
  return {
    day, timeZone: tz,
    performance: { ...num(s.performance), unit: "%" },
    asleepMinutes: num(s.hours.value ? { ...s.hours, value: s.hours.value.asleepMin } : { ...s.hours, value: null }),
    need: s.hoursVsNeed,
    summary: s.summary.map((v) => ({ key: v.key, label: v.label, unit: v.unit ?? null, ...num(v.metric, 1), baseline: v.average, status: v.status ?? null })),
    details: s.details.map((v) => ({ key: v.key, label: v.label, unit: v.unit ?? null, ...num(v.metric, 1), baseline: v.average })),
    stages: s.stages?.value
      ? {
          value: {
            bedAt: s.stages.value.bed,
            bedLocal: localClock(s.stages.value.bed, tz),
            wakeAt: s.stages.value.wake,
            wakeLocal: localClock(s.stages.value.wake, tz),
            rows: s.stages.value.rows.map((r) => ({ stage: r.label, minutes: round(r.minutes), pct: round(r.pct) })),
          },
          reason: null,
          provisional: s.stages.provisional,
        }
      : { value: null, reason: s.stages?.reason ?? "no_data", provisional: false },
    naps: (await loadDays(ctx, day, day)).get(day)?.sleep?.naps.map((n) => ({ startLocal: localClock(n.start * 1000, tz), endLocal: localClock(n.end * 1000, tz), asleepMin: round(n.asleepMin) })) ?? [],
    planner: s.planner.value
      ? {
          ...s.planner,
          value: {
            ...s.planner.value,
            wakeLocal: localClock(s.planner.value.wakeAt, tz),
            plans: s.planner.value.plans.map((p) => ({ ...p, bedtimeLocal: localClock(p.bedtimeAt, tz) })),
          },
        }
      : s.planner,
    insight: s.insight,
  };
}

export async function trendDigest(ctx: QueryCtx, metric: TrendMetricKey, start?: string, end?: string) {
  const today = todayOf(ctx);
  const to = end && end < today ? end : today;
  const first = await firstDay(ctx);
  const floor = first && first < to ? first : addDays(to, -3650);
  const requested = start ?? addDays(to, -13);
  const clamped = requested < floor ? floor : requested;
  const from = clamped > to ? to : clamped;
  const count = daysBetween(from, to) + 1;
  const priorEnd = addDays(from, -1);
  const priorStart = addDays(from, -count);
  const rows = await loadDays(ctx, priorStart, to);
  const m = TREND_METRICS.find((m) => m.key === metric)!;
  const points = (a: string, b: string) => {
    const out = [];
    for (let day = a; day <= b; day = addDays(day, 1)) {
      const row = rows.get(day)!;
      const partial = !!m.partialToday && day === todayOf(ctx);
      const v = partial ? null : m.pick(row);
      const rec = row.recovery;
      const reason = metric === "recovery" && rec?.reason ? rec.reason : "no_data";
      out.push({ day, ...num(maybe(v, reason, !!m.provisional?.(row)), 1), ...(partial && { excludedPartialDay: true }) });
    }
    return out;
  };
  const current = points(from, to);
  const previous = points(priorStart, priorEnd);
  const stats = (p: typeof current) => ({ average: num(maybe(meanSd(p.map((d) => d.value)).mean, "no_data", p.some((d) => d.provisional)), 1), observedDays: p.filter((d) => d.value !== null).length });
  return { metric: m.label, key: metric, unit: m.unit ?? (m.format === "duration" ? "min" : null), start: from, end: to, requestedStart: start ?? null, requestedEnd: end ?? null, calendarDays: count, ...stats(current), previous: { start: priorStart, end: priorEnd, ...stats(previous) }, points: current };
}

export async function dayDigest(ctx: QueryCtx, day: string) {
  const [rec, sleep, strain, stress, rows, exs] = await Promise.all([
    getRecovery(day, ctx),
    getSleep(day, ctx),
    getStrain(day, ctx),
    getStress(day, ctx),
    loadDays(ctx, day, day),
    exercisesBetween(ctx, day, day),
  ]);
  const row = rows.get(day);
  const bank = energyBankVM(ctx, row, day, rec.isToday, null);
  const workouts = exs
    .map((e) => activityItem(e, row))
    .sort((a, b) => a.start - b.start)
    .map((i) => ({
      id: i.id,
      startLocal: localClock(i.start, ctx.timeZone),
      name: i.name,
      minutes: Math.round((i.end - i.start) / 60_000),
      strain: num(i.strain, 1),
      distanceKm: i.distanceKm === null ? null : round(i.distanceKm, 1),
    }));
  return {
    day,
    isToday: rec.isToday,
    guidance: trainingGuidance({ recovery: rec.recovery.value, provisional: rec.recovery.provisional, sleepPerformance: sleep.performance.value, strain: strain.strain.value, targetHigh: strain.target.value?.high ?? null, loadStatus: row?.trainingLoad?.acwr == null ? null : acwrStatus(row.trainingLoad.acwr).status }),
    recovery: {
      ...num(rec.recovery),
      unit: "%",
      band: rec.band,
      contributors: rec.contributors.map((c) => ({
        label: c.label,
        unit: c.unit,
        ...num(c.metric, 1),
        baseline: c.baseline && round(c.baseline.mean, 1),
        points: c.points === null ? null : round(c.points, 1),
      })),
    },
    sleep: {
      performance: { ...num(sleep.performance), unit: "%" },
      hoursAsleep: sleep.hours.value ? round(sleep.hours.value.asleepMin / 60, 1) : null,
      hoursNeeded: sleep.hoursVsNeed.value ? round(sleep.hoursVsNeed.value.needMin / 60, 1) : null,
      stages: sleep.stages?.value?.rows.map((r) => ({ stage: r.label, minutes: Math.round(r.minutes), pct: Math.round(r.pct) })) ?? null,
    },
    strain: {
      ...num(strain.strain, 1),
      scale: "0-21",
      soFar: strain.soFar,
      target: strain.target.value ? [round(strain.target.value.low, 1), round(strain.target.value.high, 1)] : null,
      coachLine: strain.coach,
      summary: strain.summary.map((s) => ({ key: s.key, label: s.label, unit: s.unit ?? null, ...num(s.metric, 1) })),
    },
    energyBank: {
      value: bank.value
        ? { current: round(bank.value.current), charged: round(bank.value.charged), drained: round(bank.value.drained), asOf: bank.value.until, asOfLocal: localClock(bank.value.until, ctx.timeZone) }
        : null,
      reason: bank.reason,
      provisional: bank.provisional,
    },
    stress: stress.gauge.value
      ? {
          ...num({ ...stress.gauge, value: stress.gauge.value.value }, 1),
          level: stress.gauge.value.level,
          levels: stress.levels.value ? { lowMin: stress.levels.value.lowMin, mediumMin: stress.levels.value.mediumMin, highMin: stress.levels.value.highMin } : null,
          insight: stress.insight,
        }
      : num({ ...stress.gauge, value: null }),
    workouts,
  };
}

/**
 * The tool set for one signed-in user. `t` gives each description: the admin dashboard's current wording, else the
 * default in texts.ts. Parameter types and what each tool reads are fixed here.
 */
export function coachTools(ctx: QueryCtx, t: Texts = defaultTexts) {
  return {
    get_day: tool({
      description: t("tool.get_day"),
      inputSchema: z.object({ day: Day(t("tool.get_day.day")) }),
      execute: async ({ day }) => dayDigest(ctx, await dayOf(ctx, day)),
    }),
    get_sleep: tool({
      description: t("tool.get_sleep"),
      inputSchema: z.object({ day: Day(t("tool.get_sleep.day")) }),
      execute: async ({ day }) => sleepDigest(ctx, await dayOf(ctx, day)),
    }),
    get_trend: tool({
      description: t("tool.get_trend"),
      inputSchema: z.object({ metric: z.enum(TREND_METRICS.map((m) => m.key) as [TrendMetricKey, ...TrendMetricKey[]]).describe(t("tool.get_trend.metric")), start: Day(t("tool.get_trend.start")), end: Day(t("tool.get_trend.end")) }),
      execute: async ({ metric, start, end }) => trendDigest(ctx, metric, start, end),
    }),
    get_activities: tool({
      description: t("tool.get_activities"),
      inputSchema: z.object({
        days: z.number().int().min(1).max(3650).default(14).describe(t("tool.get_activities.days")),
        start: Day(t("tool.get_activities.start")),
        end: Day(t("tool.get_activities.end")),
      }),
      execute: async ({ days, start, end }) => {
        const today = todayOf(ctx);
        const to = end && end < today ? end : today;
        const first = await firstDay(ctx);
        const floor = first && first < to ? first : addDays(to, -3650);
        const rawFrom = start ?? addDays(to, -(days - 1));
        const clamped = rawFrom < floor ? floor : rawFrom;
        const from = clamped > to ? to : clamped;
        const [rows, exs] = await Promise.all([loadDays(ctx, from, to), exercisesBetween(ctx, from, to)]);
        const all = exs
          .map((e) => ({ day: e.day, item: activityItem(e, rows.get(e.day)) }))
          .sort((a, b) => b.item.start - a.item.start)
          .map(({ day, item: i }) => ({
            id: i.id,
            day,
            startLocal: localClock(i.start, ctx.timeZone),
            name: i.name,
            minutes: Math.round((i.end - i.start) / 60_000),
            strain: num(i.strain, 1),
            distanceKm: i.distanceKm === null ? null : round(i.distanceKm, 1),
          }));
        return { start: from, end: to, total: all.length, truncated: all.length > 60, workouts: all.slice(0, 60) };
      },
    }),
    get_activity: tool({
      description: t("tool.get_activity"),
      inputSchema: z.object({ id: z.string().min(1).max(100).describe(t("tool.get_activity.id")) }),
      execute: async ({ id }) => {
        const a = await getActivity(id, ctx);
        if (!a || a.day > todayOf(ctx)) return { workout: null, reason: "no_data" as const };
        return {
          workout: {
            id: a.id,
            day: a.day,
            startLocal: localClock(a.start, ctx.timeZone),
            name: a.name,
            minutes: Math.round((a.end - a.start) / 60_000),
            strain: num(a.strain, 1),
            strainAverage: a.strainAverage == null ? null : round(a.strainAverage, 1),
            stats: a.stats.map((v) => ({
              label: v.label,
              unit: v.unit ?? null,
              ...num(v.metric, 1),
              ...(v.format === "pace" && v.metric.value != null ? { formatted: `${formatPace(v.metric.value)} /km` } : {}),
              baseline: v.average,
              ...(v.format === "pace" && v.average != null ? { baselineFormatted: `${formatPace(v.average)} /km` } : {}),
            })),
            zones: a.zones,
            zoneNote: a.zoneNote,
            hrRecovery: a.hrr,
            insight: a.insight,
          },
          reason: null,
        };
      },
    }),
    get_journal_impacts: tool({
      description: t("tool.get_journal_impacts"),
      inputSchema: z.object({ outcome: z.enum(["recovery", "hrv", "sleep"]).default("recovery").describe(t("tool.get_journal_impacts.outcome")) }),
      execute: async ({ outcome }) => {
        const j = await getJournalInsights(outcome, ctx);
        return {
          outcome,
          unit: j.unit,
          effects: j.items.map((i) => ({ key: i.key, behaviour: i.label, effect: i.effect, confidenceInterval: i.ci ?? null, delta: round(i.delta, 1), withAvg: i.avgWith, withoutAvg: i.avgWithout, yesDays: i.yes, noDays: i.no })),
          needsMoreData: j.needsMore.map((n) => ({ behaviour: n.label, yesDays: n.yes, noDays: n.no })),
        };
      },
    }),
    get_journal_day: tool({
      description: t("tool.get_journal_day"),
      inputSchema: z.object({ day: Day(t("tool.get_journal_day.day")) }),
      execute: async ({ day }) => {
        const d = await dayOf(ctx, day);
        const [j, l] = await Promise.all([getJournal(d, ctx), getLog(d, ctx)]);
        const labels = new Map(j.tags.map((tag) => [tag.tag, tag.label]));
        const answered = Object.entries(j.checkIn.entries);
        return {
          day: d,
          checkIn: {
            answered: answered.length,
            yes: j.checkIn.yes.map((y) => ({ tag: y.tag, label: y.label, ...(j.checkIn.details[y.tag] != null ? { detail: j.checkIn.details[y.tag] } : {}) })),
            no: answered.filter(([, v]) => v === 0).map(([k]) => labels.get(k) ?? k),
          },
          note: j.checkIn.note || null,
          waterMl: l.water.total,
          food: l.food.total
            ? {
                kcal: round(l.food.total.kcal),
                proteinG: l.food.total.protein == null ? null : round(l.food.total.protein),
                carbsG: l.food.total.carbs == null ? null : round(l.food.total.carbs),
                fatG: l.food.total.fat == null ? null : round(l.food.total.fat),
                meals: l.food.meals.filter((m) => m.entries.length > 0).map((m) => ({ meal: m.label, kcal: round(m.kcal), count: m.entries.length })),
              }
            : null,
          weight: l.body.weighins.length ? l.body.weighins.map((w) => ({ kg: w.kg, fatPct: w.pct })) : l.body.latest ? [l.body.latest] : [],
          moods: l.moods.map((e) => e.data),
          symptoms: l.symptoms.map((e) => e.data),
          ...(ctx.profile.sex === "female" ? { cycle: l.cycle.map((e) => ({ type: e.type, data: e.data })) } : {}),
        };
      },
    }),
    get_health: tool({
      description: t("tool.get_health"),
      inputSchema: z.object({ day: Day(t("tool.get_health.day")) }),
      execute: async ({ day }) => {
        const d = await dayOf(ctx, day);
        const dated = { ...ctx, now: Math.min(ctx.now, dayStartOf(ctx, addDays(d, 1)) - 1) };
        const [mon, hub, fit, hs] = await Promise.all([getMonitor(d, dated), getHealthHub(dated), getFitness(dated), getHealthspan(d, dated)]);
        const latestLoad = fit.load.at(-1) ?? null;
        return {
          day: d, asOf: hub.day,
          trainingLoad: fit.trainingLoad,
          loadCurves: latestLoad
            ? {
                ctl: latestLoad.ctl == null ? null : round(latestLoad.ctl, 1),
                atl: latestLoad.atl == null ? null : round(latestLoad.atl, 1),
                tsb: latestLoad.tsb == null ? null : round(latestLoad.tsb, 1),
              }
            : null,
          vitals: mon.vitals.map((v) => ({
            vital: v.label,
            unit: v.unit,
            ...num(v.metric, 1),
            status: v.status,
            alertState: v.alertState,
            flagged: v.flagged,
            baselineAvailable: v.baselineAvailable,
            range: v.range,
          })),
          flaggedCount: mon.count.value?.outOfRange ?? 0,
          illness: mon.illness,
          heartRhythm: mon.heartRhythm,
          pulseAge: {
            value: hs.result.value
              ? {
                  years: round(hs.result.value.pulseAge, 1),
                  vsActualAge: round(hs.result.value.deltaYears, 1),
                  paceOfAging: round(hs.result.value.pace, 2),
                  paceProvisional: hs.result.value.paceProvisional,
                  contributors: hs.contributors.map((c) => ({ key: c.key, label: c.label, years: c.years == null ? null : round(c.years, 2) })),
                }
              : null,
            reason: hs.result.reason,
            provisional: hs.result.provisional,
          },
          vo2max: { value: hub.fitness.value ? { vo2max: round(hub.fitness.value.vo2max, 1), category: hub.fitness.value.category, percentile: round(hub.fitness.value.percentile) } : null, reason: hub.fitness.reason, provisional: hub.fitness.provisional },
          trainingLoadRatio: hub.fitness.value?.acwr ?? null,
        };
      },
    }),
    get_report: tool({
      description: t("tool.get_report"),
      inputSchema: z.object({
        kind: z.enum(["week", "month"]).default("week").describe(t("tool.get_report.kind")),
        period: z
          .string()
          .regex(/^\d{4}-(\d{2}|W\d{2})$/)
          .optional()
          .describe(t("tool.get_report.period")),
      }),
      execute: async ({ kind, period }) => {
        let target = period ?? null;
        if (!target) {
          const more = await getMore(ctx);
          target = (kind === "week" ? more.latestWeek : more.latestMonth)?.period ?? null;
        }
        const r = target && (await getReport(target, ctx));
        if (!r) return { report: null, reason: "no_data" };
        return {
          period: r.period,
          start: r.start,
          end: r.end,
          partial: r.partial,
          scores: r.dials.map((d) => ({ score: d.label, ...num(d.metric, 1), changeVsPrevious: d.delta })),
          averages: r.averages.map((a) => ({ label: a.label, unit: a.unit ?? null, ...num(a.metric, 1) })),
          bands: r.bands,
          trainingBalance: r.trainingBalance.value?.line ?? null,
          bestWorst: r.bestWorst,
          topImpacts: r.topImpacts,
          summary: r.insight,
        };
      },
    }),
    get_profile: tool({
      description: t("tool.get_profile"),
      inputSchema: z.object({}),
      execute: async () => {
        const p = ctx.profile;
        const today = todayOf(ctx);
        const age = wholeYears(p.birthDate, today);
        return {
          age,
          sex: p.sex,
          heightCm: p.heightCm,
          maxHr: p.maxHr,
          maxHrSource: p.maxHrSource,
          timeZone: ctx.timeZone,
          timeFormat: p.timeFormat,
          firstDayWithData: await firstDay(ctx),
          today,
          weekAgo: addDays(today, -7),
        };
      },
    }),
    load_skill: tool({
      description: t("tool.load_skill"),
      inputSchema: z.object({ name: z.enum(SKILL_NAMES).describe(t("tool.load_skill.name")) }),
      execute: async ({ name }) => loadSkill(name),
    }),
    search_chats: tool({
      description: t("tool.search_chats"),
      inputSchema: z.object({
        query: z.string().trim().min(2).max(100).describe(t("tool.search_chats.query")),
        limit: z.number().int().min(1).max(10).default(5).describe(t("tool.search_chats.limit")),
      }),
      execute: async ({ query, limit }) => ({
        query,
        hits: await searchChats(ctx.db, ctx.userId, query, limit, ctx.timeZone),
      }),
    }),
    save_memory: tool({
      description: t("tool.save_memory"),
      inputSchema: z.object({
        category: z.enum(MEMORY_CATEGORIES).describe(t("tool.save_memory.category")),
        fact: z.string().trim().min(2).max(240).describe(t("tool.save_memory.fact")),
      }),
      execute: async ({ category, fact }) => saveMemory(ctx.db, ctx.userId, category, fact),
    }),
    delete_memory: tool({
      description: t("tool.delete_memory"),
      inputSchema: z.object({
        id: z.number().int().positive().describe(t("tool.delete_memory.id")),
      }),
      execute: async ({ id }) => ({ deleted: await deleteMemory(ctx.db, ctx.userId, id), id }),
    }),
    get_training_plan: tool({
      description: t("tool.get_training_plan"),
      inputSchema: z.object({
        start: Day(t("tool.get_training_plan.start")),
        end: Day(t("tool.get_training_plan.end")),
      }),
      execute: async ({ start, end }) => getTrainingPlan(ctx, start, end),
    }),
    set_training_plan: tool({
      description: t("tool.set_training_plan"),
      inputSchema: z.object({
        sessions: z
          .array(
            z.object({
              day: z.iso.date(),
              title: z.string().trim().min(2).max(100),
              kind: z.enum(PLAN_KINDS),
              targetMin: z.number().int().min(5).max(360).nullable().optional(),
              targetZone: z.string().trim().max(40).nullable().optional(),
              notes: z.string().trim().max(240).nullable().optional(),
              status: z.enum(PLAN_STATUSES).optional(),
            }),
          )
          .min(1)
          .max(14)
          .describe(t("tool.set_training_plan.sessions")),
      }),
      execute: async ({ sessions }) => upsertTrainingPlan(ctx.db, ctx.userId, sessions),
    }),
    log_workout_debrief: tool({
      description: t("tool.log_workout_debrief"),
      inputSchema: z.object({
        day: Day(t("tool.log_workout_debrief.day")),
        exerciseId: z.string().min(1).max(120).optional().describe(t("tool.log_workout_debrief.exerciseId")),
        rpe: z.number().int().min(1).max(10).describe(t("tool.log_workout_debrief.rpe")),
        soreness: z.string().trim().max(120).optional().describe(t("tool.log_workout_debrief.soreness")),
        notes: z.string().trim().max(240).optional().describe(t("tool.log_workout_debrief.notes")),
      }),
      execute: async (input) => logWorkoutDebrief(ctx, input),
    }),
    ...logTools(ctx, t),
  };
}

export type CoachTools = ReturnType<typeof coachTools>;

export type CoachOutputs = { [K in keyof CoachTools]: InferToolOutput<CoachTools[K]> };
