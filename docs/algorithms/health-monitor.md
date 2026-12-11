# Health Monitor

Code: `src/core/algorithms/healthMonitor.ts`. Tests: `healthMonitor.test.ts`.

The Health Monitor checks last night's five vitals against your own normal ranges and shows "N of 5 in range". The vitals are resting HR, HRV (folded in `ln(RMSSD)` space and mapped back to ms), respiratory rate, SpO2 and skin-temperature deviation (centered at 0 °C). Where Google gives a range, Pulse uses it; every other range is your baseline ± 2σ, and SpO2 uses a fixed nocturnal floor of **90 %** (Apple Heart & Movement Study; Google Help). Clinically concerning directional deviations (RHR high, HRV low, resp high, skin temp high, SpO2 low) count as `flagged` once they persist **2 of the last 3 nights** (or immediately if SpO2 < 90 %). The multi-night illness signal runs alongside as a combined flag. This is a wellness view, not a diagnosis.

## Flow

```mermaid
flowchart TB
  D[Nightly rows, oldest first] --> P[Prior nights]
  D --> T[Last night]
  T --> G{Google range for this vital?}
  G -->|yes| C
  G -->|no| F
  P --> F[foldHistory per vital: Winsorized EWMA]
  F --> U{Baseline usable?}
  U -->|no| ND[no_data]
  U -->|yes| R[Range = mean ± 2σ]
  R --> S{SpO2?}
  S -->|yes| FL[low = max of range low, 90; high = 100; <90% flags even without baseline]
  S -->|no| C
  FL --> C[Compare last night's value]
  T --> C
  C --> ST[in_range, high or low]
  ST --> N[N of 5 in range, flagged count]
  D --> IL[illness.illnessFromDays]
  IL --> OUT[Combined illness flag]
  N --> OUT
```

## Formula

0. **Google's range first.** The caller (`scores.ts` `googleRanges`) passes last night's ranges from Google: resting HR = `[rhr_range_low, rhr_range_high]` and HRV = `[hrv_range_low, hrv_range_high]` from the `dailyRollUp` personal ranges, and skin temperature = ± 2 × `temp_sd_c` (Google's 30-night SD of nightly − baseline) around 0, since the deviation is already relative to Google's baseline. A vital with one uses it as is (`rangeSource: "google"`), even before Pulse's baseline is usable; steps 1–2 are skipped for it. Google's skin-temperature range has no floor, so it can be narrower than Pulse's ±0.75 °C.
1. **Baselines.** For each vital, fold the prior nights' values, oldest first and excluding last night, through `baselines.foldHistory` with that vital's `MetricCfg`. This gives a Winsorized EWMA centre and spread, with hard outliers rejected once settled.
2. **Range** = centre ± 2 × `baselines.sigma(state)`, where σ = 1.253 × spread. The floor spreads keep σ from collapsing on smooth nightly values.
3. **SpO2** is one-sided. The low bound is max(centre − 2σ, 90), and the high bound is 100, so a high SpO2 is never flagged (applied consistently even if a Google range is provided). A valid daily-average SpO2 reading below 90 % is also flagged (`alertState: "absolute_floor"`, `status: "low"`) independently of personal baseline availability.
4. **Status & Alert State.** Each `VitalReading` exposes `baselineAvailable`, `status` (`in_range`, `high`, `low`, or `no_data`), `alertState` (`none`, `isolated`, `persistent`, or `absolute_floor`), and `flagged`. Isolated 1-night concerning shifts (`alertState: "isolated"`) and benign-direction shifts (`alertState: "none"`) do not count toward `flagged` / `flaggedKeys`, which are shared across Home, Health Hub, Health Monitor detail, and Coach.
5. **Counts.** `inRange` is the number of `in_range` vitals, shown as "N of 5". `flagged` / `flaggedKeys` list clinically concerning directional deviations (RHR high, HRV low, resp high, skin temp high, SpO2 low) that persist ≥ 2 of the last 3 nights, plus daily-average SpO2 < 90 % immediately (Alavi 2022).
6. **Illness.** `illness.illnessFromDays(days, journal)` runs over the same rows with floored EWMA baselines (`ln(RMSSD)` for HRV, 2-night baseline lag, ≥ 14 accepted prior nights). Both triggers — 2 of the last 3 multi-signal nights (`mild`/`raised`) and 2 consecutive nights of RHR ≥ +4 bpm over accepted baseline (`mild`) — are evaluated before applying shared confounder suppression (`alcohol`, `stress`, `hardOrLateWorkout`, `travelPhaseJump`; never `sauna`) and strict precedence (`raised > mild > quiet`).

## Inputs

| Input | Unit | Notes |
|---|---|---|
| `days` | rows, oldest first | The last row is the night shown. Fields: `rhr` (bpm), `hrv` (ms), `resp` (breaths/min), `spo2` (%) and `skinTempDev` (°C). |
| `skinTempDev` | °C | `nightly_temp_c` minus Google's `baselineTemperatureCelsius` (its 30-night median), else minus Pulse's causal skin-temperature baseline: the same deviation Recovery and the illness signal use. |
| `ranges` | per vital | Google's ranges for last night (step 0); a vital without one keeps Pulse's. |
| `journal` | confounders | `alcohol`, `sauna`, `travelPhaseJump` and so on, passed to the illness signal, which then reports "suppressed" instead of "raised". |

**Which RHR.** The same resting HR as Recovery and the illness signal: Google's `daily-resting-heart-rate`, and `sessionRestingHR` only on a day Google has none.

**Unconfirmed.** The personal-range roll-ups are documented on `dailyRollUp` ("returned by default when rolling up data points from the `daily-resting-heart-rate` data type"), but the data types table lists only `list` for those two types. Until a real account syncs, it is not known whether Google answers, or whether each day's range covers that day. With no answer, the sync job records its error in Settings (Personal ranges) and Pulse's own range stays.

## Constants

| Constant | Value | Kind |
|---|---|---|
| `healthMonitorConfig.rangeSigmas` | 2 | spec |
| `healthMonitorConfig.spo2FloorPct` | 90 | Apple Heart & Movement Study; Google nocturnal SpO2 norm (>90%) |
| `healthMonitorConfig.spo2Cfg` | plausible 70–100, floor spread 0.5 | *tunable*; there is no noop config for SpO2 |
| `healthMonitorConfig.skinTempDevCfg` | plausible −5 to 5 °C, floor spread 0.3 | *tunable*; `skin_temp`'s floor, with bounds for a deviation |
| RHR, HRV, respiration configs | floor spreads 2 bpm, 5 ms, 0.5 | noop: `Baselines.kt` (`metricCfg`) |

**The floors set the narrowest range.** At each floor, ±2σ is about ±5.0 bpm for RHR, ±12.5 ms for HRV, ±1.25 for respiration, ±1.25 points for SpO2 and ±0.75 °C for skin temperature.

## Edge rules

- **Fewer than 4 prior nights** with a value make that vital `no_data`, with no range, unless Google gave one.
- **A stale baseline** (no value for more than 14 nights) is also `no_data`, until it has refreshed.
- **`inRange` never counts `no_data`**, so a sparse night can show "3 of 5" with nothing flagged. The UI should show the no-data vitals as such, not as out of range.

## Worked examples

1. **Ordinary night** (a test). Forty nights with RHR around 55, HRV 60, respiration 14.5, SpO2 97 and skin temperature ±0.1 °C. A night at those values is **5 of 5**, with the illness signal quiet.
2. **SpO2 89** (a test). Nights alternate 89 and 95, so the personal range is wide and includes 89. The floor still makes it **low**, with range [90, 100], `alertState: "absolute_floor"`, and `flagged: true`. Even with fewer than 4 prior nights (`range: null`, `baselineAvailable: false`), an 89 % reading still flags under `absolute_floor`.
3. **The seeded illness peak, 2026-08-04 in `data/demo.db`:**

   | Vital | Value | Range | Status |
   |---|---|---|---|
   | Resting HR | 62 | 51.4–61.8 | high |
   | HRV | 40.8 | 36.2–66.6 | in range |
   | Respiration | 16.3 | 13.5–16.0 | high |
   | SpO2 | 93.5 | 95.0–100 (personal) | low |
   | Skin temp | +0.4 | −0.7 to +0.8 | in range |

   That is **2 of 5 in range, 3 flagged**, and the illness signal is **raised** (score 63). The day before, it is raised too, with SpO2 low only. The test builds the same peak from the seed's `EFFECTS.illness` on a flat history, and it flags at least 3 of 5.

## Sources

- noop (`ryanbr/noop`), `Baselines.kt` (Winsorized EWMA, floor spreads), `IllnessSignalEngine.kt` and `V5HealthSignals.kt`, ported in `src/core/scoring/baselines.ts` and `illness.ts`.
- SpO2 floor: 90 % is a non-diagnostic personal wellness check aligned with nocturnal wearable guidance (Google's daily SpO2 is a daily average typically calculated during sleep, not a clinical oximetry diagnostic).
- The reference app Health Monitor: the design target only.
