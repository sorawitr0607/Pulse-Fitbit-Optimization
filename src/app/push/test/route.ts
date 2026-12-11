import type { NextRequest } from "next/server";
import { requestUser } from "@/server/auth";
import { getDb } from "@/server/db";
import { sendTestPush } from "@/server/push";

const NO_STORE = { "cache-control": "no-store" };

/** Sends a test push notification to every subscribed browser and registered mobile app for the signed-in user. */
export async function POST(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return Response.json({ ok: false, error: "Signed out. Sign in again." }, { status: 401, headers: NO_STORE });
  const sent = await sendTestPush(getDb(), user.userId);
  if (!sent) return Response.json({ ok: false, error: "Turn on notifications on this device first." }, { status: 400, headers: NO_STORE });
  return Response.json({ ok: true }, { headers: NO_STORE });
}
