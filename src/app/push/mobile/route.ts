import type { NextRequest } from "next/server";
import { z } from "zod";
import { requestUser } from "@/server/auth";
import { getDb } from "@/server/db";
import {
  drainMobileNotifications,
  notifyBedtime,
  notifyBrief,
  notifyHealthAlert,
  notifyRecovery,
  notifyWorkoutDebrief,
  registerMobileDevice,
  unregisterMobileDevice,
} from "@/server/push";

const NO_STORE = { "cache-control": "no-store" };

function bearerToken(req: NextRequest): string | null {
  const auth = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(auth.trim());
  return match ? match[1] : null;
}

/** Background Android/iOS poll: authenticates with the device's bearer pull token and drains unread notifications. */
export async function GET(req: NextRequest) {
  const token = bearerToken(req);
  if (!token) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const items = await drainMobileNotifications(getDb(), token);
  if (items === null) return Response.json({ ok: false, error: "Invalid token" }, { status: 401, headers: NO_STORE });
  return Response.json({ ok: true, items }, { headers: NO_STORE });
}

const RegisterBody = z
  .object({
    existingToken: z.string().min(16).max(128).optional().nullable(),
    replaceToken: z.string().min(16).max(128).optional().nullable(),
  })
  .optional();

/** Registers the signed-in user's native mobile app for background notifications and queues any alerts already due today. */
export async function POST(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return Response.json({ ok: false, error: "Signed out. Sign in again." }, { status: 401, headers: NO_STORE });
  const parsed = RegisterBody.safeParse(await req.json().catch(() => undefined));
  if (!parsed.success) return Response.json({ ok: false, error: "Bad request" }, { status: 400, headers: NO_STORE });
  const db = getDb();
  const { token } = await registerMobileDevice(db, user.userId, parsed.data ?? {});
  // Run sequentially so consolidated Morning Brief claims Health Alert before standalone Health Alert checks it.
  try {
    await notifyRecovery(db, user.userId);
    await notifyBrief(db, user.userId);
    await notifyHealthAlert(db, user.userId);
    await notifyWorkoutDebrief(db, user.userId);
    await notifyBedtime(db, user.userId);
  } catch {
    // Best-effort initial queue
  }
  return Response.json({ ok: true, token }, { headers: NO_STORE });
}

/** Unregisters a mobile device (by bearer token or signed-in session + `{ token }`). */
export async function DELETE(req: NextRequest) {
  const headerToken = bearerToken(req);
  if (headerToken) {
    await unregisterMobileDevice(getDb(), headerToken);
    return Response.json({ ok: true }, { headers: NO_STORE });
  }
  const user = await requestUser(req);
  if (!user) return Response.json({ ok: false, error: "Signed out. Sign in again." }, { status: 401, headers: NO_STORE });
  const parsed = z.object({ token: z.string().min(16).max(128) }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "Bad request" }, { status: 400, headers: NO_STORE });
  await unregisterMobileDevice(getDb(), parsed.data.token, user.userId);
  return Response.json({ ok: true }, { headers: NO_STORE });
}
