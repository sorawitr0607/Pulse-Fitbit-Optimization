# Journal impact

Code: `src/core/algorithms/journalImpact.ts`. Tests: `journalImpact.test.ts`.

Journal impact shows how each logged behaviour (alcohol, late caffeine, meditation and so on) goes with the next day's scores. For each tag it compares days answered "yes" with days answered "no" on 28-day detrended outcomes (removing slow seasonal drift while preserving weekend habits like alcohol), using autocorrelation-adjusted Welch t-intervals and Benjamini–Hochberg FDR control (`q = 0.10`). This is an observational two-group comparison, not a causal model, so the UI labels it an association ("on days after X, recovery was N lower").

## Flow

```mermaid
flowchart LR
  E[Journal check-ins: day, tag → yes/no or a count] --> W[Window: the 90 days before asOf]
  W --> P[Pair each answered day D with the outcomes of D + 1]
  O[Daily outcomes: recovery, HRV z, sleep performance] --> P
  P --> G{At least 5 yes and 5 no?}
  G -- no --> N[not enough data]
  G -- yes --> D[Δ = mean yes − mean no]
  D --> B[1,000 seeded bootstrap resamples → 5th and 95th percentiles]
  B --> L[positive / negative if the CI excludes 0, else no clear effect]
  L --> R[Rank tags by abs Δ recovery]
```

## Formula

1. **Window.** Behaviour days D with `asOf − 90 ≤ D ≤ asOf − 1`. The behaviour on day D is paired with the outcomes of day D + 1, so the newest pair ends on `asOf`. A check-in for today counts from tomorrow.
2. **Arms.** A tag present in a day's `tags` is an answer. `true` or a number above 0 is "yes"; `false` or 0 is "no". A tag missing from a day was not answered, and the day is left out for that tag.
3. **Minimum.** A tag needs at least 5 "yes" days and 5 "no" days, counted over answered days. Otherwise its status is `not_enough_data`. Each metric is then checked again on the days that have that metric the next day, for example nights without HRV, and falls back to `not_enough_data` on its own.
4. **Detrending & Effect.** When ≥ 28 outcome days exist, subtract the trailing 28-day mean (excluding today) from each outcome to remove seasonal/block drift without erasing weekend habits. Δ = mean(yes) − mean(no).
5. **Confidence interval (autocorrelation-adjusted Welch t).** Compute effective sample size `n_eff = max(2, n × (1 − ρ) / (1 + ρ))` using lag-1 autocorrelation `ρ ∈ [0, 0.7]`, Welch–Satterthwaite df, and a 90% two-sided t-interval (Cornish–Fisher critical t).
6. **Label (Benjamini–Hochberg FDR).** Collect two-sided p-values across all analysed tag × metric tests and apply Benjamini–Hochberg FDR at `q = 0.10`. A test that passes FDR is labelled `positive` when CI low > 0 or `negative` when CI high < 0; otherwise `no_clear_effect`.
7. **Ranking.** Analysed tags with a recovery effect come first, ranked by `|t| = |Δ| / SE` descending (while displaying Δ), then analysed tags without one, then `not_enough_data`. Ties go by tag name.

**Determinism.** The bootstrap uses mulberry32, seeded with the FNV-1a hash of `"<tag>:<metric>"`, the same generator as the seed source. Entries are sorted by day before resampling. The same data therefore always gives the same CI, whatever the input order and whichever other tags exist.

## Inputs

| Input | Shape | Notes |
|---|---|---|
| `entries` | `{ day, tags: Record<tag, boolean \| number> }[]` | One row per day with a check-in. U10 builds it from `journal_entries`, with values 0/1 or counts. |
| `outcomes` | `{ day, recovery, hrvZ, sleepPerf }[]` | One row per day, with nulls where a score is missing. Recovery and sleep performance are 0–100. `hrvZ` is the night's HRV z-score against its baseline. |
| `asOf` | `YYYY-MM-DD` | Usually today. For a report, the period's last day. |

## Outputs

`TagImpact[]`, one per tag answered in the window: `{ tag, status, nYes, nNo, effects }`. `effects` has an entry for `recovery`, `hrvZ` and `sleepPerf`, each `{ nYes, nNo, delta, ciLow, ciHigh, label }`. `delta` and the CI are null when the label is `not_enough_data`.

## Constants

| Constant | Value | Kind |
|---|---|---|
| `journalImpactConfig.windowDays` | 90 | *tunable*: the plan's 90 days, about one season |
| `journalImpactConfig.minDays` | 5 | *tunable*: per arm. Below this the bootstrap CI is unstable. |
| `journalImpactConfig.resamples` | 1,000 | choice: the plan's spec |
| `journalImpactConfig.ciLevel` | 0.9 | two-sided 90% Welch t-interval |
| `journalImpactConfig.fdrQ` | 0.1 | Benjamini–Hochberg false discovery rate (Benjamini & Hochberg 1995) |

## Edge rules

- **Cost.** Each analysed tag runs 3 × 1,000 resamples over at most 90 values, about 0.3 M additions per tag. Computing it once per pipeline run is cheap. Computing it per report period multiplies that by the number of periods, so U10 can reuse the latest result instead.
- **Small arms.** With 5 days in an arm the CI is wide, so most rare behaviours honestly show "no clear effect".
- **Multiple comparisons.** About 9 tags × 3 metrics are tested. At 90% roughly 1 in 10 null effects is labelled by chance. That is acceptable for a personal journal, and ranking by |Δ| puts large effects first.

## Worked examples

From the tests:

1. **Alcohol.** 90 days with alcohol every 4th day. The next day loses 15 recovery points, 1 HRV z and 8 sleep-performance points on top of noise. All three effects are `negative`, with CI high < 0, and Δ recovery ≈ −15.
2. **An unrelated tag** on a pattern independent of the noise: `no_clear_effect`.
3. **A rare tag** with 2 "yes" days: `not_enough_data`, with n = 2 reported.

## Sources

- Benjamini Y, Hochberg Y. Controlling the false discovery rate: a practical and powerful approach to multiple testing. *JRSS B* 1995;57(1):289–300.
- Hesterberg TC. What teachers should know about the bootstrap: resampling in the undergraduate statistics curriculum. *Am Stat* 2015;69(4):371–386.
