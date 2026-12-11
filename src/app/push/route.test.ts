// POST /push: the server later POSTs to the stored endpoint, so only https browser push services are accepted.
import { NextRequest } from "next/server";
import { beforeAll, expect, it, vi } from "vitest";
import type { Db } from "@/server/db";
import { pushSubscriptions } from "@/server/db/schema";
import { freshDb, USER } from "@/server/testing";
import { POST } from "./route";
import { DELETE as DELETE_MOBILE, GET as GET_MOBILE, POST as POST_MOBILE } from "./mobile/route";
import { POST as POST_TEST } from "./test/route";

const h = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@/server/db", async (orig) => ({ ...(await orig<object>()), getDb: () => h.db as Db }));
vi.mock("@/server/auth", async (orig) => ({ ...(await orig<object>()), requestUser: async () => ({ userId: USER }) }));

let db: Db;
beforeAll(async () => {
  db = h.db = await freshDb();
});

const subscribe = (endpoint: string) =>
  POST(new NextRequest("http://pulse:3000/push", { method: "POST", body: JSON.stringify({ endpoint, keys: { p256dh: "k", auth: "a" } }) }));

it("stores a browser push service endpoint and refuses internal or plain-http ones", async () => {
  for (const ok of ["https://fcm.googleapis.com/fcm/send/abc", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/Q"]) {
    expect((await subscribe(ok)).status).toBe(200);
  }
  for (const bad of ["http://127.0.0.1:8443/internal", "https://10.0.0.5/x", "http://fcm.googleapis.com/fcm/send/abc", "https://fcm.googleapis.com.evil.example/x", "https://evilfcm.googleapis.com.example/x"]) {
    expect((await subscribe(bad)).status).toBe(400);
  }
  expect((await db.select().from(pushSubscriptions)).length).toBe(3);
});

it("/push/mobile registers, drains queued test notifications via bearer token, and unregisters cleanly", async () => {
  // Missing or invalid bearer token is rejected.
  expect((await GET_MOBILE(new NextRequest("http://pulse:3000/push/mobile"))).status).toBe(401);
  expect((await GET_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { headers: { authorization: "Bearer invalid_token_123456" } }))).status).toBe(401);

  const regRes = await POST_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { method: "POST", body: JSON.stringify({}) }));
  expect(regRes.status).toBe(200);
  const { token } = (await regRes.json()) as { ok: boolean; token: string };
  expect(token.length).toBeGreaterThanOrEqual(32);

  // Test push queues for the registered mobile device.
  const testRes = await POST_TEST(new NextRequest("http://pulse:3000/push/test", { method: "POST" }));
  expect(testRes.status).toBe(200);

  const poll1 = await GET_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { headers: { authorization: `Bearer ${token}` } }));
  expect(poll1.status).toBe(200);
  const body1 = (await poll1.json()) as { ok: boolean; items: { tag: string; title: string }[] };
  expect(body1.items.some((x) => x.tag === "test")).toBe(true);

  // Second poll returns empty list.
  const poll2 = await GET_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { headers: { authorization: `Bearer ${token}` } }));
  expect(((await poll2.json()) as { items: unknown[] }).items).toEqual([]);

  // Unregister drops the device so subsequent polls get 401.
  expect((await DELETE_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { method: "DELETE", headers: { authorization: `Bearer ${token}` } }))).status).toBe(200);
  expect((await GET_MOBILE(new NextRequest("http://pulse:3000/push/mobile", { headers: { authorization: `Bearer ${token}` } }))).status).toBe(401);
});
