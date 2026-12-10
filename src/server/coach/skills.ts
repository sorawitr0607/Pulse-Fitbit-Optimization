// On-demand coaching playbooks loaded via `load_skill` only when relevant (zero idle prompt tokens).
// Each skill pairs Pulse's deterministic v11 metrics with evidence-backed coaching heuristics.

export const SKILL_NAMES = [
  "running-periodization",
  "bangkok-heat-pacing",
  "strength-progression",
  "sleep-recovery",
  "illness-return",
  "thai-nutrition",
  "weekly-review",
] as const;

export type SkillName = (typeof SKILL_NAMES)[number];

export type CoachSkill = {
  name: SkillName;
  title: string;
  when: string;
  guide: string;
};

export const COACH_SKILLS: Record<SkillName, CoachSkill> = {
  "running-periodization": {
    name: "running-periodization",
    title: "Running Periodization & Autoregulation",
    when: "Building a multi-week running plan, race taper, or balancing easy vs hard sessions.",
    guide: [
      "Structure weekly running on an 80/20 polarized or pyramidal split: ~80% easy aerobic work (Zones 1-2, conversational) and ~20% quality work (threshold/tempo or intervals, Zones 4-5).",
      "Use a 3:1 mesocycle (3 progressive build weeks increasing weekly volume/TRIMP by <=10%, followed by 1 deload week at ~65-75% volume).",
      "Anchor intensity to Pulse's deterministic load metrics: keep ACWR in 0.8-1.3 (sweet spot). If ACWR > 1.3 or TSB < -20, swap quality sessions for easy aerobic volume or rest.",
      "Space hard sessions (intervals, tempo, long run, heavy lower-body strength) by at least 48 hours.",
      "Autoregulate daily: Green Recovery (67-100%) supports scheduled quality work if ACWR allows; Yellow (34-66%) favours controlled aerobic volume or shortening intervals; Red (0-33%) shifts to rest or gentle mobility.",
      "Race taper (10K-marathon): cut volume 30-50% over the final 10-14 days while keeping 1-2 short, crisp strides/tempo touches so TSB rises into +5 to +15 without losing sharpness.",
      "Save the active training block, goal race date, and weekly run days with save_memory so future chats stay aligned.",
    ].join("\n- "),
  },
  "bangkok-heat-pacing": {
    name: "bangkok-heat-pacing",
    title: "Tropical Heat & Humidity Pacing (Thailand)",
    when: "Running or training outdoors in Bangkok/Thailand heat, high humidity, or explaining elevated HR/cardiac drift.",
    guide: [
      "In high heat and humidity (typical Thailand dew point 22-26 C), heart rate rises 5-15 bpm at the same pace (cardiac drift). Coach by HR zone and effort (RPE), not cool-weather pace.",
      "Expect 4-10% slower paces on easy and tempo runs when heat/humidity is high; forcing cool-weather pace turns an easy Zone 2 run into an unproductive Zone 3-4 fatigue session.",
      "Timing: recommend pre-dawn (05:00-07:00) or after sunset for quality/long runs; treat midday/afternoon heat as an extra physiological stressor.",
      "Hydration & sodium: pre-hydrate 300-500 ml 1-2 h before, drink 400-800 ml/h during runs >45 min, and include electrolytes (sodium ~500-800 mg/h for salty sweaters) rather than plain water alone.",
      "Heat acclimation takes 7-14 days of easy-to-moderate exposure; keep strain conservative during the first week of hotter weather or after travel.",
    ].join("\n- "),
  },
  "strength-progression": {
    name: "strength-progression",
    title: "Strength Training & Hybrid Progression",
    when: "Planning lifting sessions, progressive overload, or combining strength with running/endurance.",
    guide: [
      "Use double progression: keep load steady until the user hits the top of the target rep range with 1-2 reps in reserve (RIR 1-2), then add 2.5-5% load.",
      "Autoregulate by Recovery band: Green = progress load or top sets; Yellow = maintain weight/RIR 2-3 with crisp technique; Red = cut volume 30-50% or swap for mobility/core.",
      "Hybrid spacing: place heavy lower-body strength either on the same day *after* a quality run (keep hard days hard, easy days easy) or separated by >=24-48 h from intervals/long runs.",
      "Remember wrist HR underestimates lifting strain (Pulse's cardiovascular strain reflects HR, not local muscular fatigue). Ask about muscle soreness/RPE before stacking leg sessions.",
    ].join("\n- "),
  },
  "sleep-recovery": {
    name: "sleep-recovery",
    title: "Sleep Debt & Circadian Optimization",
    when: "High sleep debt, low sleep performance/efficiency, erratic bedtimes, or persistent low HRV/Recovery.",
    guide: [
      "Prioritize wake-time consistency first (anchors circadian rhythm and raises Sleep Regularity Index) before chasing occasional weekend catch-up sleep.",
      "Repay sleep debt gradually using Pulse's Sleep Planner (up to +60 min earlier bedtime per night rather than drastic 3-hour swings).",
      "Audit the top 3 modifiable levers via get_journal_day and get_journal_impacts: caffeine within 8-10 h of bed, alcohol within 3-4 h of bed (suppresses REM and elevates sleeping RHR), and heavy late meals or hard late workouts.",
      "Keep bedroom cool, dark, and quiet; recommend a 30-45 min wind-down buffer off bright screens when efficiency is <85%.",
    ].join("\n- "),
  },
  "illness-return": {
    name: "illness-return",
    title: "Illness Detection & Return-to-Play",
    when: "Health Monitor flags out-of-range vitals (RHR, Resp, Skin Temp, HRV), illness signal is raised, or user feels unwell.",
    guide: [
      "Treat 2+ nights of elevated RHR/respiratory rate/skin temperature with suppressed HRV as an early physiological stress/illness warning — even before strong symptoms appear.",
      "Red flags requiring rest and medical evaluation (never prescribe workouts): fever, chest pain/tightness, resting shortness of breath, dizziness/fainting, SpO2 < 90%, or irregular rhythm alert.",
      "Neck check: mild above-the-neck symptoms (light sniffles, no fever, normal vitals) = at most light Zone 1 walk; below-the-neck symptoms (chest cough, body aches, fever, GI illness) = full rest.",
      "Graded return-to-play after illness: wait until fever-free >=24-48 h and resting vitals trend back into personal range, then build over 3-5 days: (1) 20-30 min easy walk/Zone 1 -> (2) 30-45 min easy Zone 2 -> (3) normal aerobic duration -> (4) moderate tempo -> (5) full intensity.",
    ].join("\n- "),
  },
  "thai-nutrition": {
    name: "thai-nutrition",
    title: "Practical Thai Nutrition & Fueling",
    when: "Discussing meals, protein/carb fueling around workouts, hydration, or weight management in Thailand.",
    guide: [
      "Frame fueling around training demand rather than strict dieting: aim for ~1.4-1.8 g/kg/day protein for active training and scale carbs up around long/hard sessions.",
      "Give practical everyday Thai meal examples: lean protein upgrades (khao man gai non-skin/extra chicken breast, grilled pork neck -> lean moo ping/gai yang, boiled/steamed fish, suki nam, tom yum goong, egg/tofu add-ons, Greek yogurt/milk/soy milk), paired with rice/noodles/fruit around runs.",
      "Post-workout window (especially after >60 min or hard sessions): combine ~20-35 g protein + carbs + fluids/electrolytes within 1-2 hours.",
      "Never recommend extreme calorie deficits, crash dieting, or disordered eating behaviours; keep weight guidance gradual (~0.25-0.5 kg/week when requested).",
    ].join("\n- "),
  },
  "weekly-review": {
    name: "weekly-review",
    title: "Structured Weekly Coaching Review",
    when: "Running a weekly check-in, retrospective, or setting next week's training and recovery focus.",
    guide: [
      "Pull get_report(kind: 'week') and get_health() (plus get_activities(days: 7) if workout detail is needed).",
      "Follow a 4-part motivational-interviewing review: (1) Wins & consistency first, (2) Load vs Recovery balance (ACWR, Recovery band mix, sleep debt), (3) Key bottleneck or habit lever from data, (4) 1-2 specific, achievable SMART goals for the coming week.",
      "End with one short check-in question asking whether the proposed focus fits their real schedule next week, and offer to save agreed goals to memory.",
    ].join("\n- "),
  },
};

export function loadSkill(name: SkillName) {
  const s = COACH_SKILLS[name];
  return { name: s.name, title: s.title, guidance: `- ${s.guide}` };
}
