import { NextResponse, type NextRequest } from "next/server";
import { requestUser } from "@/server/auth";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { connectedGoogleEmail, forgetSyncedData, setGoogleAccount } from "@/server/avatar";
import { appOrigin, consumeMobileState, consumeState, exchangeCode, GoogleError, redirectUri } from "@/server/sources/google/oauth";
import { requestSync } from "@/server/worker";

/**
 * Google's redirect back after Connect Google. Browser sessions require a Pulse session + matching user state;
 * consent initiated from the PulseApp mobile shell completes via its single-use 256-bit handoff state and
 * deep-links back to `pulse://oauth?result=...` so the user doesn't have to sign in twice.
 */
export async function GET(request: NextRequest) {
  const { google } = getConfig();
  if (!google) return new Response("Not found", { status: 404 });

  const params = request.nextUrl.searchParams;
  const origin = appOrigin(request, google.appUrl);
  const state = params.get("state");
  const user = await requestUser(request);
  let userId: number;
  let mobileHandoff = false;
  if (user) {
    if (!consumeState(state, user.userId)) return NextResponse.redirect(`${origin}/settings?oauth=expired`, 302);
    userId = user.userId;
  } else {
    const mobileUserId = consumeMobileState(state);
    if (mobileUserId === null) return NextResponse.redirect(`${origin}/login`, 302);
    userId = mobileUserId;
    mobileHandoff = true;
  }
  const back = (result: string) =>
    NextResponse.redirect(
      mobileHandoff ? `pulse://oauth?result=${encodeURIComponent(result)}` : `${origin}/settings?oauth=${encodeURIComponent(result)}`,
      302,
    );

  const db = getDb();
  const code = params.get("code");
  if (!code) return back("access_denied");
  try {
    const previous = await connectedGoogleEmail(db, userId);
    const account = await exchangeCode(db, userId, { google, redirectUri: redirectUri(origin), code });
    // Another Google account than the last one: what the old one synced is cleared, so two accounts never mix.
    if (previous !== null && previous !== account.email) await forgetSyncedData(db, userId);
    await setGoogleAccount(db, userId, account);
    // Start the import now, not at the next timer tick. Fire-and-forget, so the redirect doesn't wait on the sync.
    requestSync({ userId, force: true });
    return back("connected");
  } catch (err) {
    // GoogleError messages hold a status and code only; anything else is logged by name alone.
    console.error(`[oauth] callback failed: ${err instanceof GoogleError ? err.message : (err as Error)?.name}`);
    return back(err instanceof GoogleError ? err.code : "error");
  }
}
