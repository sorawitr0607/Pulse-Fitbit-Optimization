import { beforeEach, describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import type { Db } from "../db";
import { addUser, ctxFor, freshDb } from "../testing";
import { coachInstructions } from "./instructions";
import { deleteAllMemories, deleteMemory, listMemories, MAX_MEMORIES, saveMemory } from "./memory";
import { loadSkill, SKILL_NAMES } from "./skills";
import { saveChat, searchChats } from "./store";

const msg = (id: string, role: "user" | "assistant", text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });

describe("coach harness: memory, skills and chat search", () => {
  let db: Db;
  let u1: number;
  let u2: number;

  beforeEach(async () => {
    db = await freshDb();
    u1 = await addUser(db, "a@pulse.test");
    u2 = await addUser(db, "b@pulse.test");
  });

  it("saves, deduplicates, caps and isolates cross-chat memories per user", async () => {
    const a = await saveMemory(db, u1, "goal", "Run a sub-50 min 10K in March");
    expect(a).toMatchObject({ saved: true, updated: false });
    const dup = await saveMemory(db, u1, "plan", "  run a sub-50 min 10k in march  ");
    expect(dup).toMatchObject({ saved: true, updated: true });
    expect(await listMemories(db, u1)).toHaveLength(1);
    expect((await listMemories(db, u1))[0].category).toBe("plan");
    expect(await listMemories(db, u2)).toEqual([]);

    // User 2 cannot delete user 1's memory.
    if (a.saved) {
      expect(await deleteMemory(db, u2, a.id)).toBe(false);
      expect(await deleteMemory(db, u1, a.id)).toBe(true);
    }
    expect(await listMemories(db, u1)).toEqual([]);

    // Enforces MAX_MEMORIES cap cleanly.
    for (let i = 0; i < MAX_MEMORIES + 3; i++) {
      await saveMemory(db, u1, "note", `Fact number ${i}`);
    }
    expect(await listMemories(db, u1)).toHaveLength(MAX_MEMORIES);
    await deleteAllMemories(db, u1);
    expect(await listMemories(db, u1)).toEqual([]);
  });

  it("injects saved memories into coachInstructions without overriding rules", async () => {
    await saveMemory(db, u1, "injury", "Mild right calf tightness on speed work");
    const memories = await listMemories(db, u1);
    const prompt = coachInstructions(ctxFor(db, undefined, u1), undefined, "Reply in Thai.", memories);
    expect(prompt).toContain("<coach_memory>");
    expect(prompt).toContain("[injury] Mild right calf tightness on speed work");
    expect(prompt).toContain("<user_notes>\nReply in Thai.\n</user_notes>");
  });

  it("loads every registered coaching playbook skill", () => {
    for (const name of SKILL_NAMES) {
      const s = loadSkill(name);
      expect(s.name).toBe(name);
      expect(s.title.length).toBeGreaterThan(3);
      expect(s.guidance.length).toBeGreaterThan(40);
    }
  });

  it("searches past chats strictly within the signed-in user's history", async () => {
    await saveChat(db, u1, "chat-marathon", [
      msg("1", "user", "Let's plan my Bangkok half marathon taper for November"),
      msg("2", "assistant", "Keep easy runs in Zone 2 and cut volume 40% in the final 10 days."),
    ]);
    await saveChat(db, u2, "chat-other", [msg("3", "user", "Bangkok marathon nutrition")]);

    const hits = await searchChats(db, u1, "marathon", 5, "Asia/Bangkok");
    expect(hits).toHaveLength(1);
    expect(hits[0].chatId).toBe("chat-marathon");
    expect(hits[0].matches.length).toBeGreaterThan(0);
    expect(await searchChats(db, u1, "nonexistentkeyword", 5, "Asia/Bangkok")).toEqual([]);
  });
});
