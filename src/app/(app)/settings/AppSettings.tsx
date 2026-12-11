"use client"

import * as React from "react"
import { Check } from "lucide-react"
import { toast } from "sonner"
import { disablePush, enablePush, hasActivePush, nativePushAvailable, pushStatus, sendTestNotification } from "@/lib/push-client"
import { useInstall } from "@/lib/install"
import { SectionShell } from "@/components/shells/SectionShell"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"

const ROW = "flex min-h-13 items-center justify-between gap-3 py-2"
const LABEL = "text-[15px] leading-[22px]"
const HINT = "text-[13px] leading-[18px] text-pretty text-muted-foreground"

type Prefs = { morning: boolean; workout: boolean; health: boolean; bedtime: boolean }
const DEFAULT_PREFS: Prefs = { morning: true, workout: true, health: true, bedtime: false }

const CATEGORIES: { key: keyof Prefs; label: string; hint: string }[] = [
  { key: "morning", label: "Morning summary & brief", hint: "One consolidated read with Recovery, Sleep and Target Strain." },
  { key: "workout", label: "Activity processed", hint: "Meaningful workouts (20+ min) with Strain and quick RPE debrief." },
  { key: "health", label: "Health Monitor alerts", hint: "Persistent 2-of-3-night shifts, SpO2 <90%, or Illness Watch." },
  { key: "bedtime", label: "Bedtime wind-down", hint: "45 min before your Sleep Planner Perform bedtime." },
]

/** Install the app (a button where the browser has a prompt, the Share steps on iOS) and turn notifications on or off for this device. */
export function AppSettings({ pushKey }: { pushKey: string | null }) {
  const { ready, installed, ios, canPrompt, install } = useInstall()
  // null until the browser is asked: the server render shows nothing for either row.
  const [push, setPush] = React.useState<"off" | "on" | "denied" | "unsupported" | null>(null)
  const [prefs, setPrefs] = React.useState<Prefs>(DEFAULT_PREFS)
  const [busy, setBusy] = React.useState(false)
  const [testing, setTesting] = React.useState(false)

  React.useEffect(() => {
    if (!pushKey && !nativePushAvailable()) return
    let live = true
    pushStatus(pushKey).then((v) => {
      if (!live) return
      setPush(v)
      if (v === "on") {
        fetch("/push/prefs")
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { prefs?: Prefs } | null) => live && d?.prefs && setPrefs(d.prefs))
          .catch(() => {})
      }
    })
    return () => {
      live = false
    }
  }, [pushKey])

  const toggle = async (on: boolean) => {
    if (!pushKey && !nativePushAvailable()) return
    setBusy(true)
    if (on) {
      const r = await enablePush(pushKey)
      setPush(r === "ok" ? "on" : r === "denied" ? "denied" : "off")
      if (r === "ok") {
        fetch("/push/prefs")
          .then((res) => (res.ok ? res.json() : null))
          .then((d: { prefs?: Prefs } | null) => d?.prefs && setPrefs(d.prefs))
          .catch(() => {})
      } else if (r === "error") {
        toast.error("Couldn’t turn on notifications. Try again.")
      }
    } else {
      await disablePush()
      setPush("off")
    }
    setBusy(false)
  }

  const togglePref = async (key: keyof Prefs, value: boolean) => {
    const prev = prefs
    setPrefs({ ...prev, [key]: value })
    try {
      const res = await fetch("/push/prefs", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [key]: value }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setPrefs(prev)
      toast.error("Couldn’t save notification preference.")
    }
  }

  const sendTest = async () => {
    setTesting(true)
    const ok = await sendTestNotification()
    if (ok) toast.success("Test notification sent.")
    else toast.error("Couldn’t send test notification.")
    setTesting(false)
  }

  const showInstall = ready && !installed && (canPrompt || ios)
  const showPush = push !== null
  if (!showInstall && !showPush) return null
  return (
    <SectionShell variant="card" level={2} id="app" title="App">
      <div className="divide-y divide-border">
        {showInstall && (
          <div className={ROW}>
            <div className="min-w-0">
              <p className={LABEL}>Install Pulse</p>
              <p className={HINT}>{canPrompt ? "Opens full screen, like an app." : "Tap Share, then Add to Home Screen."}</p>
            </div>
            {canPrompt && (
              <Button type="button" variant="secondary" size="touch" onClick={install}>
                Install
              </Button>
            )}
          </div>
        )}
        {ready && installed && (
          <div className={ROW}>
            <p className={LABEL}>Installed</p>
            <Check aria-hidden className="size-5 text-muted-foreground" strokeWidth={2} />
          </div>
        )}
        {showPush && (
          <div className={ROW}>
            <div className="min-w-0">
              <p id="push-label" className={LABEL}>
                Notifications
              </p>
              <p className={HINT}>
                {push === "unsupported"
                  ? ios && !installed
                    ? "Add Pulse to your Home Screen first, then turn this on."
                    : "This browser can’t show notifications."
                  : push === "denied"
                    ? "Blocked in this device’s notification settings."
                    : "Low-noise alerts only. Quiet hours 22:30–06:00 local time."}
              </p>
            </div>
            {push !== "unsupported" && push !== "denied" && (
              <div className="flex items-center gap-2">
                {push === "on" && (
                  <Button type="button" variant="secondary" size="sm" aria-label="Send test notification" disabled={testing || busy} onClick={sendTest}>
                    {testing ? "Sending…" : "Test"}
                  </Button>
                )}
                <Switch aria-labelledby="push-label" checked={push === "on"} disabled={busy} onCheckedChange={toggle} />
              </div>
            )}
          </div>
        )}
        {showPush && push === "on" && (
          <>
            {CATEGORIES.map((c) => (
              <div key={c.key} className={ROW}>
                <div className="min-w-0">
                  <p id={`push-pref-${c.key}`} className={LABEL}>
                    {c.label}
                  </p>
                  <p className={HINT}>{c.hint}</p>
                </div>
                <Switch aria-labelledby={`push-pref-${c.key}`} checked={prefs[c.key]} disabled={busy} onCheckedChange={(v) => togglePref(c.key, v)} />
              </div>
            ))}
          </>
        )}
      </div>
    </SectionShell>
  )
}

/** Sign out: first drops this device's push subscription (so the next person to sign in here isn't sent your alerts), then posts to /logout. A plain form post when there's nothing to drop, so it works before hydration. */
export function SignOutForm({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <form
      method="post"
      action="/logout"
      className={className}
      onSubmit={async (e) => {
        const form = e.currentTarget
        if (!(await hasActivePush())) return
        e.preventDefault()
        await disablePush()
        form.submit()
      }}
    >
      {children}
    </form>
  )
}
