// Client side of Push notifications: native Android WebView bridge (PulseNativePush via origin-scoped
// WebMessageListener) when running inside the Capacitor APK, else W3C Web Push (service worker + PushManager).

type NativeBridge = {
  postMessage: (message: string) => void
  onmessage: ((ev: { data: string }) => void) | null
}

type NativeReply = {
  id?: string
  ok?: boolean
  enabled?: boolean
  permission?: "granted" | "denied" | "prompt"
  token?: string | null
  status?: "granted" | "denied"
}

declare global {
  interface Window {
    PulseNativePush?: NativeBridge
  }
}

export const nativePushAvailable = () => typeof window !== "undefined" && typeof window.PulseNativePush?.postMessage === "function"

const browserPushSupported = () =>
  typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window

/** Push works inside the Pulse Android APK (native bridge) or in browsers with ServiceWorker + PushManager. */
export const pushSupported = () => nativePushAvailable() || browserPushSupported()

const pendingNative = new Map<string, (reply: NativeReply) => void>()
let bridgeBound = false
let reqSeq = 0

function callNative(action: string, extra: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<NativeReply | null> {
  if (!nativePushAvailable()) return Promise.resolve(null)
  const bridge = window.PulseNativePush!
  if (!bridgeBound) {
    bridgeBound = true
    bridge.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as NativeReply
        const resolve = msg.id ? pendingNative.get(msg.id) : undefined
        if (resolve && msg.id) {
          pendingNative.delete(msg.id)
          resolve(msg)
        }
      } catch {
        // Ignore malformed messages
      }
    }
  }
  const id = `p${++reqSeq}_${Date.now()}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingNative.delete(id)
      resolve(null)
    }, timeoutMs)
    pendingNative.set(id, (reply) => {
      clearTimeout(timer)
      resolve(reply)
    })
    try {
      bridge.postMessage(JSON.stringify({ id, action, ...extra }))
    } catch {
      clearTimeout(timer)
      pendingNative.delete(id)
      resolve(null)
    }
  })
}

const key = (b64: string) => {
  const raw = atob(b64.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64.length / 4) * 4, "="))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const registration = () => navigator.serviceWorker.getRegistration().then((r) => r ?? navigator.serviceWorker.ready)

/** This browser's current Web Push subscription, or null. */
export async function currentSubscription() {
  if (!browserPushSupported()) return null
  return (await registration()).pushManager.getSubscription()
}

/** Current device push state across native Android APK and browser Web Push. */
export async function pushStatus(publicKey: string | null): Promise<"on" | "off" | "denied" | "unsupported"> {
  if (nativePushAvailable()) {
    const r = await callNative("status", {}, 5_000)
    if (!r) return "off"
    if (r.permission === "denied") return "denied"
    return r.enabled ? "on" : "off"
  }
  if (!publicKey || !browserPushSupported()) return "unsupported"
  if (Notification.permission === "denied") return "denied"
  const sub = await currentSubscription().catch(() => null)
  return sub && Notification.permission === "granted" ? "on" : "off"
}

/** "ok" when subscribed; "denied" when blocked by OS/browser; "error" for the rest. */
export async function enablePush(publicKey: string | null): Promise<"ok" | "denied" | "error"> {
  if (nativePushAvailable()) {
    try {
      const perm = await callNative("requestPermission", {}, 60_000)
      if (!perm || perm.status === "denied") return "denied"
      const st = await callNative("status", {}, 5_000)
      const res = await fetch("/push/mobile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ existingToken: st?.token ?? null }),
      })
      if (!res.ok) return "error"
      const data = (await res.json()) as { ok?: boolean; token?: string }
      if (!data.ok || !data.token) return "error"
      const reg = await callNative("register", { token: data.token }, 10_000)
      if (reg?.ok) return "ok"
      // Older APKs save the token but can drop the reply (e.g. a JobScheduler error): trust the saved state instead.
      const after = await callNative("status", {}, 5_000)
      return after?.enabled && after.token === data.token ? "ok" : "error"
    } catch {
      return "error"
    }
  }
  if (!publicKey || !browserPushSupported()) return "error"
  try {
    if ((await Notification.requestPermission()) !== "granted") return "denied"
    const reg = await registration()
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key(publicKey) }))
    const res = await fetch("/push", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sub.toJSON()) })
    if (!res.ok) {
      await sub.unsubscribe()
      return "error"
    }
    return "ok"
  } catch {
    return "error"
  }
}

/** Unsubscribes this device (native Android or browser Web Push) and tells the server. */
export async function disablePush() {
  if (nativePushAvailable()) {
    const st = await callNative("status", {}, 5_000).catch(() => null)
    if (st?.token) {
      await fetch("/push/mobile", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: st.token }) }).catch(() => {})
    }
    await callNative("unregister", {}, 5_000).catch(() => {})
    return
  }
  const sub = await currentSubscription().catch(() => null)
  if (!sub) return
  await fetch("/push", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {})
  await sub.unsubscribe().catch(() => {})
}

/** True when this device currently has an active push registration (used by SignOutForm). */
export async function hasActivePush(): Promise<boolean> {
  if (nativePushAvailable()) {
    const st = await callNative("status", {}, 3_000).catch(() => null)
    return Boolean(st?.enabled || st?.token)
  }
  return Boolean(await currentSubscription().catch(() => null))
}

/** Sends a real test notification and immediately polls if running in the native Android APK. */
export async function sendTestNotification(): Promise<boolean> {
  try {
    const res = await fetch("/push/test", { method: "POST" })
    if (!res.ok) return false
    if (nativePushAvailable()) await callNative("poll", {}, 10_000)
    return true
  } catch {
    return false
  }
}
