"use server";

import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";

import { db } from "@/db";
import { assignments, courses, critiqueSessions, critiqueTranscripts, inferenceJobs } from "@/db/schema";
import { requireCapability } from "@/lib/auth/require";
import { assignmentResource } from "@/lib/auth/resource-lookup";
import { sqlTimestamp } from "@/lib/auth/tokens";
import { writeAudit } from "@/lib/audit";
import { describeTranscriber } from "@/lib/inference/capabilities";
import { removeAudioFile } from "@/lib/inference/critique-audio";
import { cancelSessionJobs, enqueueJob, onlineWorkers } from "@/lib/inference/queue";
import { audioDeleteAt, audioDue, effectiveRetentionDays, parseRetentionDays } from "@/lib/inference/retention";

/**
 * Recorded critiques for one assignment — Phase 1 of
 * docs/critique-audio-grading.md. Uploading is a route handler
 * (/api/assignments/[id]/critique-audio, since the body is the audio); this
 * is everything else the comment-ingest dialog does with a recording.
 */

export type CritiqueRetention = "course" | "archive" | number;

export type CritiqueSessionRow = {
  id: number;
  title: string;
  status: "uploading" | "queued" | "transcribing" | "transcribed" | "failed";
  error: string | null;
  createdAt: string;
  duration: number | null;
  hasTranscript: boolean;
  transcriber: string | null;
  job: { progress: number | null; message: string | null } | null;
  audio: {
    /** The file is still on the server. */
    present: boolean;
    purgedAt: string | null;
    /** ISO date it will be deleted, or null for "when the course is archived". */
    deleteAt: string | null;
    retention: CritiqueRetention;
  };
};

export type CritiqueWorkerRow = { name: string; transcriber: string | null; healthy: boolean; detail: string | null };

async function sessionFor(sessionId: number) {
  const session = db.select().from(critiqueSessions).where(eq(critiqueSessions.id, sessionId)).get();
  if (!session) throw new Error("That recording no longer exists.");
  const user = await requireCapability("grade.write", await assignmentResource(session.assignmentId));
  return { session, user };
}

const retentionOf = (s: { audioRetentionOverride: number; audioRetentionDays: number | null }): CritiqueRetention =>
  !s.audioRetentionOverride ? "course" : s.audioRetentionDays === null ? "archive" : s.audioRetentionDays;

export async function listCritiqueSessions(assignmentId: number): Promise<{
  sessions: CritiqueSessionRow[];
  workers: CritiqueWorkerRow[];
  courseRetentionDays: number | null;
}> {
  await requireCapability("grade.write", await assignmentResource(assignmentId));
  const course = db
    .select({ days: courses.critiqueAudioRetentionDays })
    .from(assignments)
    .innerJoin(courses, eq(courses.id, assignments.courseId))
    .where(eq(assignments.id, assignmentId))
    .get();
  const courseDays = course?.days ?? null;

  const rows = db
    .select()
    .from(critiqueSessions)
    .where(eq(critiqueSessions.assignmentId, assignmentId))
    .orderBy(desc(critiqueSessions.createdAt), desc(critiqueSessions.id))
    .all();
  const ids = rows.map((r) => r.id);
  const withTranscript = new Set(
    ids.length
      ? db.select({ id: critiqueTranscripts.sessionId }).from(critiqueTranscripts).where(inArray(critiqueTranscripts.sessionId, ids)).all().map((r) => r.id)
      : [],
  );
  const jobs = new Map(
    (ids.length
      ? db
          .select({ sessionId: inferenceJobs.critiqueSessionId, progress: inferenceJobs.progress, message: inferenceJobs.progressMessage })
          .from(inferenceJobs)
          .where(and(inArray(inferenceJobs.critiqueSessionId, ids), inArray(inferenceJobs.status, ["queued", "leased"])))
          .all()
      : []
    ).map((j) => [j.sessionId!, { progress: j.progress, message: j.message }]),
  );

  const sessions = rows.map((s): CritiqueSessionRow => {
    const days = effectiveRetentionDays(s, { critiqueAudioRetentionDays: courseDays });
    const transcriber = s.transcriber ? (JSON.parse(s.transcriber) as Record<string, string>) : null;
    return {
      id: s.id,
      title: s.title,
      status: s.status,
      error: s.error,
      createdAt: s.createdAt,
      duration: s.duration,
      hasTranscript: withTranscript.has(s.id),
      transcriber: transcriber ? [transcriber.worker, transcriber.device?.toUpperCase(), transcriber.model].filter(Boolean).join(" · ") : null,
      job: jobs.get(s.id) ?? null,
      audio: {
        present: !!s.audioPath && !s.audioPurgedAt,
        purgedAt: s.audioPurgedAt,
        deleteAt: audioDeleteAt(s.createdAt, days)?.toISOString() ?? null,
        retention: retentionOf(s),
      },
    };
  });

  const workers = onlineWorkers().map((w) => ({
    name: w.name,
    transcriber: describeTranscriber(w.capabilities),
    healthy: w.healthy,
    detail: w.detail,
  }));
  return { sessions, workers, courseRetentionDays: courseDays };
}

/** The stored transcript, as AudioTranscriber JSON for parseTranscript. */
export async function getCritiqueTranscript(sessionId: number): Promise<string> {
  await sessionFor(sessionId);
  const row = db.select({ data: critiqueTranscripts.data }).from(critiqueTranscripts).where(eq(critiqueTranscripts.sessionId, sessionId)).get();
  if (!row) throw new Error("This recording hasn't been transcribed yet.");
  return row.data;
}

/**
 * "Delete audio now". Removes the file and stops any transcription still
 * waiting for it; the transcript, if there is one, stays.
 */
export async function deleteCritiqueAudio(sessionId: number): Promise<void> {
  const { session, user } = await sessionFor(sessionId);
  if (!session.audioPath || session.audioPurgedAt) return;
  await removeAudioFile(session.audioPath);
  cancelSessionJobs(sessionId);
  const stillWaiting = session.status === "queued" || session.status === "transcribing";
  db.update(critiqueSessions)
    .set({
      audioPurgedAt: sqlTimestamp(new Date()),
      ...(stillWaiting ? { status: "failed" as const, error: "The audio was deleted before it was transcribed." } : {}),
      updatedAt: sqlTimestamp(new Date()),
    })
    .where(eq(critiqueSessions.id, sessionId))
    .run();
  await writeAudit(user, { action: "critique.audio_delete", targetType: "critique_session", targetId: sessionId, detail: { assignmentId: session.assignmentId } });
}

/** Deletes the recording, its transcript and its jobs. Saved feedback is untouched. */
export async function deleteCritiqueSession(sessionId: number): Promise<void> {
  const { session, user } = await sessionFor(sessionId);
  if (session.audioPath && !session.audioPurgedAt) await removeAudioFile(session.audioPath);
  db.delete(critiqueSessions).where(eq(critiqueSessions.id, sessionId)).run();
  await writeAudit(user, { action: "critique.session_delete", targetType: "critique_session", targetId: sessionId, detail: { assignmentId: session.assignmentId, title: session.title } });
}

/** Queues transcription again after a failure, if the audio is still there. */
export async function retryCritiqueTranscription(sessionId: number): Promise<void> {
  const { session } = await sessionFor(sessionId);
  if (session.status !== "failed") return;
  if (!session.audioPath || session.audioPurgedAt) throw new Error("The audio has been deleted, so it can't be transcribed again.");
  const last = db
    .select({ payload: inferenceJobs.payload, requires: inferenceJobs.requires })
    .from(inferenceJobs)
    .where(and(eq(inferenceJobs.critiqueSessionId, sessionId), eq(inferenceJobs.kind, "transcribe")))
    .orderBy(desc(inferenceJobs.id))
    .get();
  if (!last) throw new Error("There's no transcription request to retry; upload the recording again.");
  db.transaction(() => {
    enqueueJob({ kind: "transcribe", requires: JSON.parse(last.requires), payload: JSON.parse(last.payload), critiqueSessionId: sessionId });
    db.update(critiqueSessions).set({ status: "queued", error: null, updatedAt: sqlTimestamp(new Date()) }).where(eq(critiqueSessions.id, sessionId)).run();
  });
}

/** Changes how long one recording's audio is kept. Shortening it can make it due at the next daily sweep. */
export async function setCritiqueSessionRetention(sessionId: number, retention: CritiqueRetention): Promise<void> {
  const { user } = await sessionFor(sessionId);
  const patch =
    retention === "course"
      ? { audioRetentionOverride: 0, audioRetentionDays: null }
      : retention === "archive"
        ? { audioRetentionOverride: 1, audioRetentionDays: null }
        : { audioRetentionOverride: 1, audioRetentionDays: parseRetentionDays(retention) };
  db.update(critiqueSessions).set({ ...patch, updatedAt: sqlTimestamp(new Date()) }).where(eq(critiqueSessions.id, sessionId)).run();
  await writeAudit(user, { action: "critique.retention_change", targetType: "critique_session", targetId: sessionId, detail: { retention } });
}

// ─── Course settings ────────────────────────────────────────────────────

export type CritiqueSettings = { retentionDays: number | null; vocabulary: string };

export async function getCritiqueSettings(courseId: number): Promise<CritiqueSettings> {
  await requireCapability("course.edit", { kind: "course", courseId });
  const row = db.select({ days: courses.critiqueAudioRetentionDays, vocab: courses.critiqueVocabulary }).from(courses).where(eq(courses.id, courseId)).get();
  if (!row) throw new Error("Course not found.");
  return { retentionDays: row.days, vocabulary: row.vocab ?? "" };
}

/** How many recordings the next sweep would delete if the course kept audio for `days`. */
export async function previewCritiqueRetention(courseId: number, days: number | null): Promise<number> {
  await requireCapability("course.edit", { kind: "course", courseId });
  const d = days === null ? null : parseRetentionDays(days);
  return courseSessionsWithAudio(courseId).filter(
    (s) => !s.audioRetentionOverride && audioDue(s.createdAt, d, s.archived === 1),
  ).length;
}

export async function setCritiqueSettings(courseId: number, settings: CritiqueSettings): Promise<void> {
  const user = await requireCapability("course.edit", { kind: "course", courseId });
  const days = settings.retentionDays === null ? null : parseRetentionDays(settings.retentionDays);
  const vocabulary = settings.vocabulary.trim().slice(0, 2000) || null;
  const before = db.select({ days: courses.critiqueAudioRetentionDays }).from(courses).where(eq(courses.id, courseId)).get();
  db.update(courses)
    .set({ critiqueAudioRetentionDays: days, critiqueVocabulary: vocabulary, updatedAt: new Date().toISOString() })
    .where(eq(courses.id, courseId))
    .run();
  if (before?.days !== days) {
    await writeAudit(user, { action: "critique.retention_change", targetType: "course", targetId: courseId, detail: { from: before?.days ?? null, to: days } });
  }
}

function courseSessionsWithAudio(courseId: number) {
  return db
    .select({
      createdAt: critiqueSessions.createdAt,
      audioRetentionOverride: critiqueSessions.audioRetentionOverride,
      archived: courses.archived,
    })
    .from(critiqueSessions)
    .innerJoin(assignments, eq(assignments.id, critiqueSessions.assignmentId))
    .innerJoin(courses, eq(courses.id, assignments.courseId))
    .where(and(eq(assignments.courseId, courseId), isNotNull(critiqueSessions.audioPath), isNull(critiqueSessions.audioPurgedAt)))
    .all();
}
