import { and, eq } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import { connection } from "next/server"
import { notFound } from "next/navigation"
import { exercises } from "@/server/db/schema"
import { providerOptions } from "@/server/coach/options"
import { coachAccess, coachSetup, groupChats, listChats, loadChat } from "@/server/coach/store"
import { userCtx } from "@/server/queries/common"
import { DetailShell } from "@/components/shells/DetailShell"
import { coachSuggestions } from "@/server/coach/suggestions"
import { Coach, CoachBarActions } from "./Coach"
import { CoachViewport } from "@/components/shells/CoachViewport"
import { Consent, ProviderForm } from "./CoachSetup"

export const metadata = { title: "Coach" }

const FRAME = "xl:-ml-[144px] xl:has-data-[chats=closed]:pl-[76px] xl:has-data-[chats=open]:pl-[284px]"

export default async function CoachPage({ searchParams }: { searchParams: Promise<{ c?: string; q?: string; brief?: string; debrief?: string }> }) {
  await connection()
  const ctx = await userCtx()
  const { db, userId, now, timeZone } = ctx
  if (!(await coachAccess(db, userId))) notFound()
  const [setup, { chats, next }, { c, q, brief, debrief }] = await Promise.all([coachSetup(db, userId), listChats(db, userId), searchParams])

  if (!setup.consent || !setup.provider)
    return (
      <div className={FRAME}>
        <DetailShell
          title="Coach"
          primary={
            <div className="mx-auto w-full max-w-[560px] pb-10">
              {!setup.consent ? (
                <Consent />
              ) : (
                <div className="space-y-4">
                  <h2 className="text-[22px] leading-7 font-bold text-balance">Connect your AI provider</h2>
                  <p className="text-[15px] leading-[22px] text-pretty text-foreground-secondary">The coach runs on your own account with a provider, so you pay them directly for what you use.</p>
                  <ProviderForm providers={providerOptions()} current={setup} />
                </div>
              )}
            </div>
          }
        />
      </div>
    )

  const saved = c && /^[\w-]{8,64}$/.test(c) ? await loadChat(db, userId, c) : null
  const id = saved ? c! : randomUUID()
  let debriefPrompt: string | null = null
  if (debrief && !saved) {
    const [ex] = await db
      .select({ id: exercises.id, day: exercises.day, name: exercises.name, type: exercises.type, startTs: exercises.startTs, endTs: exercises.endTs })
      .from(exercises)
      .where(and(eq(exercises.userId, userId), eq(exercises.id, debrief)))
    if (ex) {
      const label = ex.name?.trim() || ex.type.toLowerCase().replaceAll("_", " ").replace(/^\w/, (ch) => ch.toUpperCase())
      const mins = Math.round((ex.endTs - ex.startTs) / 60)
      debriefPrompt = `Debrief my ${label} workout (${ex.day}, ${mins} min, id: ${ex.id}): inspect it and ask me for my RPE (1-10) and muscle soreness so we can log it.`
    }
  }
  const suggestions = await coachSuggestions(ctx)
  const groups = groupChats(chats, now, timeZone)
  const chatCount = groups.reduce((n, g) => n + g.chats.length, 0)
  const autoPrompt = brief === "1" && !saved ? "Today's brief" : debriefPrompt
  return (
    <CoachViewport>
      <DetailShell
        contained
        title="Coach"
        action={<CoachBarActions chatCount={chatCount} chatOpen={(saved?.length ?? 0) > 0} />}
        primary={<Coach key={id} id={id} initial={saved ?? []} groups={groups} next={next} prefill={autoPrompt ?? (q ?? "").slice(0, 500)} auto={autoPrompt !== null} suggestions={suggestions} />}
      />
    </CoachViewport>
  )
}
