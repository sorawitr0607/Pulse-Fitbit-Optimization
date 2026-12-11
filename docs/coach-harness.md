# Pulse Coach Harness & Agentic Workflow

Pulse treats Coach as a lightweight personal health & training agent built on top of Pulse's deterministic v11 physiology engine (`Recovery`, `Strain`/`TRIMP`, `ACWR`/`CTL`/`ATL`/`TSB`, `Sleep Planner`, `Health Monitor`, `Journal Impact`, `Healthspan`). Inspired by Google's **Personal Health Agent (PHA/PHIA)** and hybrid constraint-solver + LLM personal trainer architectures, deterministic math stays in TypeScript/Postgres while the LLM handles synthesis, personalization, and bilingual Thai/English coaching.

## Architecture (3-Tier Memory + On-Demand Skills)

1. **System Instructions & Prompt Versioning (`src/server/coach/texts.ts`, `/admin/coach`):**
   - Base instructions, grounding rules, Thai/English bilingual rules, clinical red-flag guardrails, and every tool/parameter schema description are versioned in `coach_prompts` and editable live in `/admin/coach`.
2. **Tier 1 — Working Memory & In-Chat Compaction (`src/server/coach/history.ts`):**
   - Recent turns stay verbatim; older turns inside a long chat are automatically compacted into a <=250-word `SUMMARY_INSTRUCTIONS` block so token usage stays bounded.
   - `/api/coach` decouples `streamText` from `req.signal` (`AbortSignal.timeout(180_000)`) with `result.consumeStream()` so navigating away mid-turn still finishes and saves the reply.
3. **Tier 2 — Persistent Cross-Chat Memory (`src/server/coach/memory.ts`, `coach_memories`):**
   - Stores up to **30** concise, user-visible facts (`goal`, `injury`, `preference`, `schedule`, `plan`, `note`) per user in Postgres — injected compactly as `<coach_memory>` into every turn (~200–400 tokens, zero vector DB needed).
   - Coach maintains memories via `save_memory` / `delete_memory`; never stores raw daily biometrics. You can inspect, delete, or clear all memories anytime in **Settings › Coach › Saved memory**.
4. **Tier 3 — Episodic All-Time History (`src/server/coach/tools.ts`, `store.ts`):**
   - All-time read tools clamped at `dataStart` → `today`: `get_day` (includes that day's workouts), `get_sleep`, `get_trend`, `get_activities` (date-ranged), `get_activity`, `get_journal_day`, `get_journal_impacts`, `get_health`, `get_report` (supports historical `YYYY-MM` / `YYYY-Www` periods), `get_profile`, and `search_chats` (keyword search across past conversations).
   - Confirmation-gated write tools (`logTools.ts`) require explicit tap-to-confirm cards before logging water, food, weight, mood, symptoms, or cycle events.
5. **On-Demand Coaching Playbooks / Skills (`src/server/coach/skills.ts`):**
   - Loaded via `load_skill(name)` **only when relevant** (zero idle input tokens on routine questions):
     - `running-periodization` — 80/20 split, 3:1 build/deload, ACWR/TSB taper rules
     - `bangkok-heat-pacing` — tropical heat/humidity HR-based pacing, cardiac drift, hydration/electrolytes
     - `strength-progression` — double progression, RIR autoregulation by Recovery band, hybrid spacing
     - `sleep-recovery` — circadian consistency, sleep debt repayment, caffeine/alcohol cutoffs
     - `illness-return` — 2-of-3 vital anomaly checks, fever/red flags, 5-stage return-to-play
     - `thai-nutrition` — practical everyday Thai meals, fueling around workouts, safe targets
     - `weekly-review` — motivational-interviewing weekly debrief + 1–2 SMART goals
6. **Structured Weekly Training Plan & Proactive Post-Workout Debrief (`src/server/coach/plan.ts`, `src/server/push.ts`):**
   - `coach_plan_sessions` stores scheduled workouts (`run`, `strength`, `cross`, `recovery`, `rest`, target duration/zone, status) alongside post-workout subjective **RPE (1–10)** and **soreness**.
   - `get_training_plan` deterministically matches planned sessions against synced Fitbit `exercises` (adherence %, completed vs unplanned workouts); `set_training_plan` writes or autoregulates upcoming sessions; `log_workout_debrief` saves RPE & soreness.
   - `notifyWorkoutDebrief` sends a Web Push notification once a workout (>=15 min, ended within 3 h) finishes syncing; tapping opens `/coach?debrief=<exerciseId>` and runs the debrief on demand (zero LLM spend unless tapped).

## Adding or Tuning a Skill

1. Edit [src/server/coach/skills.ts](../src/server/coach/skills.ts) to add a new slug to `SKILL_NAMES` and entry to `COACH_SKILLS` (keep each guide concise: 4–7 concrete rules).
2. Mention the new slug in `INSTRUCTIONS` in [src/server/coach/texts.ts](../src/server/coach/texts.ts).
3. Run `corepack pnpm typecheck && corepack pnpm lint && corepack pnpm test`.

## Workspace, Environment & Agentic Deploy Workflow

### Local Workspace Layout
- **Repo:** `Pulse-Fitbit-Optimization` (Next.js 16 + Drizzle + Postgres 18 + Capacitor Android in `mobile/`).
- **Secrets hygiene:** Keep `.env`, SSH keys (`~/.ssh/pulse_gcp_ed25519`), Google OAuth JSON (`~/.ssh/pulse_google_oauth_client.json`), and Gemini API keys (`~/.ssh/api_key.txt`) strictly **outside** the git repository.
- **Coach evals:** Run `corepack pnpm coach:eval` (`scripts/eval-coach.mts`) after editing prompts/skills to verify grounding, safety, and tool selection.

### Production Environment (GCP Always Free `e2-micro` + Tailscale)
- **Server `.env` (`/home/pulse/pulse/.env`, `chmod 600`):** `DATA_SOURCE=google`, `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`, `ADMIN_EMAILS`, `SIGNUP=invite`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `APP_URL=https://<host>.ts.net`, plus `VAPID_*` keys for morning briefs.
- **Coach BYOK:** Never placed in `.env` — stored AES-GCM encrypted per user in `coach_settings` via **Settings › Coach** (recommended daily model: `gemini-4-hydrogen` or `gemini-2.5-flash` for low latency and low cost).
- **Container limits (`/home/pulse/pulse/compose.override.yaml`):** `mem_limit: 768m` on `pulse` + `2 GB` swapfile on the VM + `127.0.0.1:3000:3000` exposed privately through `tailscale serve --bg 3000`.
- **CI/CD Loop:**
  1. Edit & verify locally (`typecheck`, `lint`, `test`).
  2. `git commit -s` and `git push origin main` → GitHub Actions builds `linux/amd64` Docker image to GHCR in ~2–3 min (`docker.yml`) and runs full CI (`ci.yml`).
  3. On the VM, run `~/update-pulse.sh` (pulls image, restarts container, runs Drizzle migrations automatically on boot, prunes old images).
  4. Daily Postgres backups run automatically at `03:00` Bangkok time (`~/backup-pulse.sh`, 14-day retention in `~/backups/`).
