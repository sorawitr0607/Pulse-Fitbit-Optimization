// Coverage & bounds parity against the historical SQLite snapshot (re-scored under SCORING_VERSION 11's
// research-backed ln(RMSSD), Banister TRIMP and NSF sleep formulas; exact fingerprints live in golden.test.ts).
import { expect, it } from "vitest";
import { rows, sql } from "../db";
import { seeded, USER } from "../testing";
import snapshot from "./__parity__/sqlite-scores.json";

type Day = { day: string; recovery: number | null; strain: number | null; sleep: number | null };

it("preserves scored-day coverage and [0, 100] bounds on every seeded day", async () => {
  const actual = await rows<Day>(
    await seeded(),
    sql`select day, (recovery->>'value')::float8 recovery, (strain->>'effort')::float8 strain,
          coalesce((sleep->>'performance')::float8, (sleep->>'value')::float8) sleep
        from daily_scores where user_id = ${USER} order by day`,
  );
  const expected = snapshot as Day[];
  expect(actual.map((d) => d.day)).toEqual(expected.map((d) => d.day));
  expected.forEach((e, i) => {
    for (const k of ["recovery", "strain", "sleep"] as const) {
      const a = actual[i][k];
      if (e[k] == null) expect(a, `${e.day} ${k}`).toBeNull();
      else {
        expect(a, `${e.day} ${k}`).not.toBeNull();
        expect(a!, `${e.day} ${k}`).toBeGreaterThanOrEqual(0);
        expect(a!, `${e.day} ${k}`).toBeLessThanOrEqual(100);
      }
    }
  });
});
