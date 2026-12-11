import type { NextRequest } from "next/server";
import { z } from "zod";
import { requestUser } from "@/server/auth";
import { getDb } from "@/server/db";
import { getNotificationPrefs, saveNotificationPrefs } from "@/server/push";

const NO_STORE = { "cache-control": "no-store" };

const PatchPrefs = z.object({
  morning: z.boolean().optional(),
  workout: z.boolean().optional(),
  health: z.boolean().optional(),
  bedtime: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return Response.json({ ok: false, error: "Signed out. Sign in again." }, { status: 401, headers: NO_STORE });
  const prefs = await getNotificationPrefs(getDb(), user.userId);
  return Response.json({ ok: true, prefs }, { headers: NO_STORE });
}

export async function PUT(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return Response.json({ ok: false, error: "Signed out. Sign in again." }, { status: 401, headers: NO_STORE });
  const parsed = PatchPrefs.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ ok: false, error: "Bad request" }, { status: 400, headers: NO_STORE });
  const prefs = await saveNotificationPrefs(getDb(), user.userId, parsed.data);
  return Response.json({ ok: true, prefs }, { headers: NO_STORE });
}
