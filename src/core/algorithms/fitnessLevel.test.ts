import { describe, expect, it } from "vitest";
import { FRIEND_TREADMILL, fitnessCategory, fitnessLevel, referenceVo2max, vo2maxPercentile } from "./fitnessLevel";

describe("vo2maxPercentile (FRIEND 2015 Table 2, smooth age interpolation)", () => {
  it("returns the published percentile at decade midpoints and clamps outside 25–75", () => {
    expect(vo2maxPercentile(48.0, 25, "male")).toBeCloseTo(50, 10);
    expect(vo2maxPercentile(49.2, 35, "male")).toBeCloseTo(75, 10);
    expect(vo2maxPercentile(31.9, 45, "male")).toBeCloseTo(25, 10);
    expect(vo2maxPercentile(16.3, 75, "male")).toBeCloseTo(5, 10);
    expect(vo2maxPercentile(51.3, 25, "female")).toBeCloseTo(90, 10);
    expect(vo2maxPercentile(23.4, 55, "female")).toBeCloseTo(50, 10);
    expect(vo2maxPercentile(23.8, 65, "female")).toBeCloseTo(75, 10);
  });

  it("interpolates linearly between published columns and smoothly across ages", () => {
    expect(vo2maxPercentile((48.0 + 55.2) / 2, 25, "male")).toBeCloseTo(62.5, 10);
    expect(vo2maxPercentile(30.2 + (36.1 - 30.2) * 0.2, 35, "female")).toBeCloseTo(55, 10);
    // Smooth across age 30 midpoint between 25 and 35 (no decade birthday jump).
    expect(vo2maxPercentile((48.0 + 42.4) / 2, 30, "male")).toBeCloseTo(50, 10);
  });

  it("clamps to [5, 95] and uses the edge decades outside 20–79", () => {
    expect(vo2maxPercentile(10, 30, "male")).toBeCloseTo(5, 10);
    expect(vo2maxPercentile(90, 30, "male")).toBeCloseTo(95, 10);
    expect(vo2maxPercentile(48.0, 18, "male")).toBeCloseTo(50, 10);
    expect(vo2maxPercentile(18.3, 85, "female")).toBeCloseTo(50, 10);
  });

  it("every published row increases", () => {
    for (const rows of Object.values(FRIEND_TREADMILL))
      for (const row of rows) for (let i = 1; i < row.length; i++) expect(row[i]).toBeGreaterThan(row[i - 1]);
  });
});

describe("fitnessCategory", () => {
  it("cuts at ACSM/Cooper 20 / 40 / 60 / 80 / 95", () => {
    expect(fitnessCategory(19.99)).toBe("poor");
    expect(fitnessCategory(20)).toBe("fair");
    expect(fitnessCategory(39.99)).toBe("fair");
    expect(fitnessCategory(40)).toBe("average");
    expect(fitnessCategory(59.99)).toBe("average");
    expect(fitnessCategory(60)).toBe("good");
    expect(fitnessCategory(79.99)).toBe("good");
    expect(fitnessCategory(80)).toBe("excellent");
    expect(fitnessCategory(94.99)).toBe("excellent");
    expect(fitnessCategory(95)).toBe("superior");
  });

  it("fitnessLevel combines percentile, category, and ±1 MET uncertainty range", () => {
    const r = fitnessLevel(49.2, 35, "male");
    expect(r.percentile).toBeCloseTo(75, 10);
    expect(r.category).toBe("good");
    expect(r.percentileRange[0]).toBeLessThan(r.percentile);
    expect(r.percentileRange[1]).toBeGreaterThan(r.percentile);
    expect(fitnessLevel(16.0, 45, "female")).toMatchObject({ percentile: 5, category: "poor" });
  });
});

describe("referenceVo2max", () => {
  it("is the 55th percentile at decade midpoints, linear between them, flat outside", () => {
    const p55 = (p50: number, p75: number) => p50 + (p75 - p50) * ((55 - 50) / (75 - 50));
    expect(referenceVo2max(35, "male")).toBeCloseTo(p55(42.4, 49.2), 10);
    expect(referenceVo2max(40, "male")).toBeCloseTo((p55(42.4, 49.2) + p55(37.8, 45.0)) / 2, 10);
    expect(referenceVo2max(20, "male")).toBeCloseTo(p55(48.0, 55.2), 10);
    expect(referenceVo2max(85, "female")).toBeCloseTo(p55(18.3, 20.8), 10);
  });
});
