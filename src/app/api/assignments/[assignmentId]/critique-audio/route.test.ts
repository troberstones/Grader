import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { assignments, auditLog, courseEnrollments, courseMembers, courses, critiqueSessions, inferenceJobs, students, users } from "@/db/schema";
import { createSession } from "@/lib/auth/session";
import { hashPassword } from "@/lib/auth/password";
import {
  deleteCritiqueAudio,
  listCritiqueSessions,
  previewCritiqueRetention,
  setCritiqueSettings,
} from "@/actions/critique-sessions";

import { POST } from "./route";

let appDir: string;

beforeEach(() => {
  appDir = mkdtempSync(path.join(tmpdir(), "grader-critique-audio-"));
  vi.spyOn(process, "cwd").mockReturnValue(appDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(appDir, { recursive: true, force: true });
});

async function seed({ signIn = true } = {}) {
  const [user] = await db
    .insert(users)
    .values({ name: "Instructor", email: `i-${Math.random()}@example.test`, passwordHash: await hashPassword("password123456"), status: "active" })
    .returning();
  if (signIn) await createSession(user.id, {});
  const [course] = await db
    .insert(courses)
    .values({ name: "Shading", code: "ART 455", year: 2026, term: "fall", critiqueVocabulary: "subsurface, Arnold" })
    .returning();
  await db.insert(courseMembers).values({ courseId: course.id, userId: user.id, role: "owner" });
  const [assignment] = await db.insert(assignments).values({ courseId: course.id, name: "Final review", pointsPossible: 100 }).returning();
  const [kelly] = await db.insert(students).values({ name: "Kelly Ng", sortName: "Ng, Kelly" }).returning();
  await db.insert(courseEnrollments).values({ courseId: course.id, studentId: kelly.id });
  return { user, course, assignment };
}

function upload(assignmentId: number, body: string, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest(`http://localhost/api/assignments/${assignmentId}/critique-audio`, {
      method: "POST",
      body,
      headers: { "x-file-name": encodeURIComponent("Final review.m4a"), ...headers },
    }),
    { params: Promise.resolve({ assignmentId: String(assignmentId) }) },
  );
}

describe("POST /api/assignments/[id]/critique-audio", () => {
  it("401s without a session, writing nothing", async () => {
    const { assignment } = await seed({ signIn: false });
    const res = await upload(assignment.id, "audio");
    expect(res.status).toBe(401);
    expect(db.select().from(critiqueSessions).all()).toEqual([]);
    expect(existsSync(path.join(appDir, "storage"))).toBe(false);
  });

  it("refuses a file that isn't audio or video", async () => {
    const { assignment } = await seed();
    const res = await upload(assignment.id, "x", { "x-file-name": "notes.txt" });
    expect(res.status).toBe(400);
    expect(db.select().from(critiqueSessions).all()).toEqual([]);
  });

  it("files the recording and queues a transcription prompted with first names and course terms", async () => {
    const { assignment } = await seed();
    const res = await upload(assignment.id, "fake audio bytes", { "x-retention": "14" });
    expect(res.status).toBe(200);
    const { sessionId } = await res.json();

    const session = db.select().from(critiqueSessions).get()!;
    expect(session).toMatchObject({ id: sessionId, title: "Final review", status: "queued", audioSize: 16, audioRetentionOverride: 1, audioRetentionDays: 14 });
    expect(readFileSync(path.join(appDir, session.audioPath!), "utf8")).toBe("fake audio bytes");

    const job = db.select().from(inferenceJobs).get()!;
    expect(job.kind).toBe("transcribe");
    expect(JSON.parse(job.requires)).toEqual({ diarize: true });
    expect(JSON.parse(job.payload).initialPrompt).toBe("A class critique of student work. Students: Kelly. Terms: subsurface, Arnold.");
    expect(db.select().from(auditLog).all().map((a) => a.action)).toContain("critique.audio_upload");
  });
});

describe("critique session actions", () => {
  it("lists a recording with its deletion date, and deletes its audio on request", async () => {
    const { assignment } = await seed();
    await upload(assignment.id, "fake audio");
    const [row] = (await listCritiqueSessions(assignment.id)).sessions;
    expect(row.audio).toMatchObject({ present: true, retention: "course" });
    const days = (Date.parse(row.audio.deleteAt!) - Date.parse(row.createdAt.replace(" ", "T") + "Z")) / 86400000;
    expect(days).toBe(30);

    await deleteCritiqueAudio(row.id);
    const after = (await listCritiqueSessions(assignment.id)).sessions[0];
    expect(after.audio.present).toBe(false);
    expect(after.status).toBe("failed");
    expect(existsSync(path.join(appDir, db.select().from(critiqueSessions).get()!.audioPath!))).toBe(false);
    expect(db.select().from(inferenceJobs).get()?.status).toBe("cancelled");
    expect(db.select().from(auditLog).all().map((a) => a.action)).toContain("critique.audio_delete");
  });

  it("says how many recordings a shorter course setting would delete, and ignores ones with their own", async () => {
    const { course, assignment } = await seed();
    await upload(assignment.id, "a");
    await upload(assignment.id, "b", { "x-retention": "archive" });
    db.update(critiqueSessions).set({ createdAt: "2026-01-01 00:00:00" }).run();
    expect(await previewCritiqueRetention(course.id, 30)).toBe(1);
    expect(await previewCritiqueRetention(course.id, null)).toBe(0);
    await setCritiqueSettings(course.id, { retentionDays: 7, vocabulary: " Houdini " });
    expect(db.select({ d: courses.critiqueAudioRetentionDays, v: courses.critiqueVocabulary }).from(courses).where(eq(courses.id, course.id)).get()).toEqual({ d: 7, v: "Houdini" });
  });
});
