# Fitness level: VO2max percentile

Code: `src/core/algorithms/fitnessLevel.ts`. Tests: `fitnessLevel.test.ts`.

Fitness level places a VO2max value among people of the same sex and age, smoothly interpolated across FRIEND treadmill decade midpoints (25–75) so percentiles never jump on a decade birthday. The percentile maps to six ACSM/Cooper categories with a ±1 MET (±3.5 mL·kg⁻¹·min⁻¹) uncertainty range. The same table supplies the 55th-percentile VO2max that Healthspan scores against.

## Formula

1. **Interpolate the age row** smoothly between FRIEND decade midpoints (25, 35, … 75), flat under 25 and over 75.
2. **Interpolate the percentile** linearly between the published columns (5, 10, 25, 50, 75, 90, 95), clamped to [5, 95]. Also returns `percentileRange` at `vo2max ± 3.5` mL·kg⁻¹·min⁻¹ (1 MET wearable uncertainty, Klepin 2019).
3. **Category by percentile (ACSM/Cooper 6-band):**

   | Category | Percentile |
   |---|---|
   | Poor | < 20 |
   | Fair | 20–39 |
   | Average | 40–59 |
   | Good | 60–79 |
   | Excellent | 80–94 |
   | Superior | ≥ 95 |

   The bands are half-open, so 39.9 is Fair and 40 is Average.
4. **The Healthspan reference**, `referenceVo2max(age, sex)`, interpolates the 55th percentile across the same smooth age row.

## Inputs

| Input | Unit | Notes |
|---|---|---|
| `vo2max` | mL O₂·kg⁻¹·min⁻¹ | U10 picks the value with Healthspan's source rule: the latest `run-vo2-max` within 90 days, otherwise the latest `daily-vo2-max`. |
| `age` | years | Fractional is fine. |
| `sex` | `"male"` or `"female"` | FRIEND publishes only these two. |

FRIEND is **measured** VO2max from treadmill CPX tests, with RER ≥ 1.0. Fitbit's values are estimates, from runs or from resting HR, so the percentile is an estimate against a lab standard.

## Table

This is Kaminsky et al. 2015, Table 2, "Men/Women from FRIEND": 7,783 maximal treadmill tests, 2014–2015, eight US labs, adults without cardiovascular disease. The code holds the full 12 rows × 7 columns (6 decades × 2 sexes, ages 20–79) in `FRIEND_TREADMILL`.

| Men | 5th | 10th | 25th | 50th | 75th | 90th | 95th |
|---|---|---|---|---|---|---|---|
| 20–29 | 29.0 | 32.1 | 40.1 | 48.0 | 55.2 | 61.8 | 66.3 |
| 30–39 | 27.2 | 30.2 | 35.9 | 42.4 | 49.2 | 56.5 | 59.8 |
| 40–49 | 24.2 | 26.8 | 31.9 | 37.8 | 45.0 | 52.1 | 55.6 |
| 50–59 | 20.9 | 22.8 | 27.1 | 32.6 | 39.7 | 45.6 | 50.7 |
| 60–69 | 17.4 | 19.8 | 23.7 | 28.2 | 34.5 | 40.3 | 43.0 |
| 70–79 | 16.3 | 17.1 | 20.4 | 24.4 | 30.4 | 36.6 | 39.7 |

| Women | 5th | 10th | 25th | 50th | 75th | 90th | 95th |
|---|---|---|---|---|---|---|---|
| 20–29 | 21.7 | 23.9 | 30.5 | 37.6 | 44.7 | 51.3 | 56.0 |
| 30–39 | 19.0 | 20.9 | 25.3 | 30.2 | 36.1 | 41.4 | 45.8 |
| 40–49 | 17.0 | 18.8 | 22.1 | 26.7 | 32.4 | 38.4 | 41.7 |
| 50–59 | 16.0 | 17.3 | 19.9 | 23.4 | 27.6 | 32.0 | 35.9 |
| 60–69 | 13.4 | 14.6 | 17.2 | 20.0 | 23.8 | 27.0 | 29.4 |
| 70–79 | 13.1 | 13.6 | 15.6 | 18.3 | 20.8 | 23.1 | 24.1 |

**The 2022 update** (Kaminsky et al. 2022) adds 80–89 and more labs, with 16,278 treadmill tests from 1968 to 2021. Its full text was not reachable while this was written: the publisher returned 403, and the paper is not in PubMed Central. Its abstract reports that the updated treadmill standards are 1.5–4.6 mL·kg⁻¹·min⁻¹ lower than the 2015 ones. Because of that, a given VO2max scores a little lower against the 2015 table than it would against the 2022 table. To switch, replace the `FRIEND_TREADMILL` rows and add an 80–89 row.

## Constants

| Constant | Value | Kind |
|---|---|---|
| `FRIEND_TREADMILL`, `FRIEND_PERCENTILES` | Table 2 | cited: Kaminsky 2015 |
| `fitnessLevelConfig.categoryFloors` | 20 / 40 / 60 / 80 / 95 | ACSM/Cooper 6-band thresholds |
| `fitnessLevelConfig.referencePercentile` | 55 | Healthspan reference percentile |
| `fitnessLevelConfig.uncertaintyMet` | 3.5 | 1 MET uncertainty band (Klepin 2019) |

## Worked examples

1. **A man of 35 with VO2max 45.** The 30–39 row has 42.4 at the 50th and 49.2 at the 75th, so the percentile is 50 + 25 × (45 − 42.4) / (49.2 − 42.4) = **59.6**, which is Good.
2. **A woman of 52 with VO2max 30.** The 50–59 row has 27.6 at the 75th and 32.0 at the 90th, so the percentile is 75 + 15 × 2.4 / 4.4 = **83.2**, which is Superior.
3. **A woman of 45 with VO2max 16.** This is below the 5th column (17.0), so the percentile is **5** (clamped), which is Poor.
4. **The Healthspan reference for a man of 38** is 49.2 + (45.0 − 49.2) × 3 / 10 = **47.9**. At exactly 35 it is 49.2.

## Sources

- Kaminsky LA, Arena R, Myers J. Reference standards for cardiorespiratory fitness measured with cardiopulmonary exercise testing: data from the Fitness Registry and the Importance of Exercise National Database. *Mayo Clin Proc* 2015;90(11):1515–1523. doi:10.1016/j.mayocp.2015.07.026. Table 2. Free full text: PMC4919021.
- Kaminsky LA, Arena R, Myers J, et al. Updated reference standards for cardiorespiratory fitness measured with cardiopulmonary exercise testing: data from the Fitness Registry and the Importance of Exercise National Database (FRIEND). *Mayo Clin Proc* 2022;97(2):285–293. doi:10.1016/j.mayocp.2021.08.020. Abstract only; not used for values.
