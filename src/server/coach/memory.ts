// Persistent cross-chat coaching memories per user (a compact, user-editable MEMORY.md in Postgres).
// Strictly scoped by user_id; never holds raw daily biometrics (those stay in synced tables).
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db";
import { coachMemories } from "../db/schema";

export const MEMORY_CATEGORIES = ["goal", "injury", "preference", "schedule", "plan", "note"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MAX_MEMORIES = 30;
export const MAX_FACT_LEN = 240;

export type CoachMemory = {
  id: number;
  category: MemoryCategory;
  fact: string;
  updatedAt: number;
};

const now = () => Math.floor(Date.now() / 1000);
const norm = (s: string) => s.trim().replace(/\s+/g, " ");

export async function listMemories(db: Db, userId: number): Promise<CoachMemory[]> {
  const rows = await db
    .select({ id: coachMemories.id, category: coachMemories.category, fact: coachMemories.fact, updatedAt: coachMemories.updatedAt })
    .from(coachMemories)
    .where(eq(coachMemories.userId, userId))
    .orderBy(desc(coachMemories.updatedAt), desc(coachMemories.id))
    .limit(MAX_MEMORIES);
  return rows;
}

/** Saves a durable fact, deduplicating exact case-insensitive matches and enforcing MAX_MEMORIES. */
export async function saveMemory(db: Db, userId: number, category: MemoryCategory, rawFact: string): Promise<{ saved: true; id: number; updated: boolean; memory: CoachMemory } | { saved: false; error: string }> {
  const fact = norm(rawFact).slice(0, MAX_FACT_LEN);
  if (!fact) return { saved: false, error: "Empty fact." };
  const existing = await listMemories(db, userId);
  const dup = existing.find((m) => m.fact.toLowerCase() === fact.toLowerCase());
  const ts = now();
  if (dup) {
    await db.update(coachMemories).set({ category, fact, updatedAt: ts }).where(and(eq(coachMemories.userId, userId), eq(coachMemories.id, dup.id)));
    return { saved: true, id: dup.id, updated: true, memory: { id: dup.id, category, fact, updatedAt: ts } };
  }
  if (existing.length >= MAX_MEMORIES) {
    // Drop the oldest memory so the cap stays bounded without failing a coaching turn.
    const oldest = existing[existing.length - 1];
    await db.delete(coachMemories).where(and(eq(coachMemories.userId, userId), eq(coachMemories.id, oldest.id)));
  }
  const [inserted] = await db
    .insert(coachMemories)
    .values({ userId, category, fact, createdAt: ts, updatedAt: ts })
    .returning({ id: coachMemories.id, category: coachMemories.category, fact: coachMemories.fact, updatedAt: coachMemories.updatedAt });
  return { saved: true, id: inserted.id, updated: false, memory: inserted };
}

export async function deleteMemory(db: Db, userId: number, id: number): Promise<boolean> {
  const deleted = await db
    .delete(coachMemories)
    .where(and(eq(coachMemories.userId, userId), eq(coachMemories.id, id)))
    .returning({ id: coachMemories.id });
  return deleted.length > 0;
}

export async function deleteAllMemories(db: Db, userId: number): Promise<void> {
  await db.delete(coachMemories).where(eq(coachMemories.userId, userId));
}
