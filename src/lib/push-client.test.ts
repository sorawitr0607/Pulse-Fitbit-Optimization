import { afterEach, describe, expect, it, vi } from "vitest";

/** A fake Android PulseNativePush bridge: saves the token on `register` but can drop that reply, as the field bug did. */
function fakeBridge(dropRegisterReply: boolean) {
  let saved: string | null = null;
  const bridge = {
    onmessage: null as ((ev: { data: string }) => void) | null,
    postMessage(raw: string) {
      const req = JSON.parse(raw) as { id: string; action: string; token?: string };
      const reply = (body: Record<string, unknown>) => queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify({ id: req.id, ...body }) }));
      if (req.action === "requestPermission") reply({ status: "granted" });
      else if (req.action === "status") reply({ enabled: saved != null, permission: "granted", token: saved });
      else if (req.action === "register") {
        saved = req.token ?? null;
        if (!dropRegisterReply) reply({ ok: true });
      }
    },
  };
  return bridge;
}

async function enableWith(dropRegisterReply: boolean) {
  vi.resetModules();
  vi.stubGlobal("window", { PulseNativePush: fakeBridge(dropRegisterReply) });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, token: "tok_0123456789abcdef" })));
  const { enablePush } = await import("./push-client");
  const result = enablePush(null);
  await vi.advanceTimersByTimeAsync(20_000);
  return result;
}

describe("enablePush on the Android app", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("succeeds when the app confirms register", async () => {
    vi.useFakeTimers();
    expect(await enableWith(false)).toBe("ok");
  });

  it("succeeds when the app saved the token but its register reply never arrived", async () => {
    vi.useFakeTimers();
    expect(await enableWith(true)).toBe("ok");
  });
});
