import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { assignments, courseEnrollments, courses, critiqueSessions, students } from "@/db/schema";
import { apiRequireCapability } from "@/lib/auth/api";
import { assignmentResource } from "@/lib/auth/resource-lookup";
import { writeAudit } from "@/lib/audit";
import { transcriptionPrompt } from "@/lib/feedback/critique-transcript";
import { audioExtension, audioRelPath, AUDIO_EXTENSIONS, MAX_AUDIO_BYTES, removeAudioFile } from "@/lib/inference/critique-audio";
import { enqueueJob } from "@/lib/inference/queue";
import { parseRetentionDays } from "@/lib/inference/retention";

/**
 * Upload a critique recording: Phase 1 of docs/critique-audio-grading.md.
 * The audio is the raw request body (it can be a couple of GB of video, so
 * it's streamed to disk, never held in memory), the file's name is in
 * `x-file-name`, and `x-retention` is "course", "archive" or a number of
 * days. The recording is filed, and a transcription job is queued for
 * whichever worker can take it.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ assignmentId: string }> }) {
  const assignmentId = Number((await params).assignmentId);
  const auth = await apiRequireCapability("grade.write", await assignmentResource(assignmentId), request);
  if (!auth.user) return auth.response;
  if (!request.body) return NextResponse.json({ error: "Choose a recording." }, { status: 400 });

  const fileName = decodeURIComponent(request.headers.get("x-file-name") ?? "").slice(0, 200);
  const ext = audioExtension(fileName);
  if (!ext) return NextResponse.json({ error: `Choose an audio or video file (${AUDIO_EXTENSIONS.join(", ")}).` }, { status: 400 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_AUDIO_BYTES) {
    return NextResponse.json({ error: "Recordings can be at most 2 GB." }, { status: 413 });
  }

  let override = 0;
  let days: number | null = null;
  const retention = request.headers.get("x-retention") ?? "course";
  try {
    if (retention === "archive") override = 1;
    else if (retention !== "course") [override, days] = [1, parseRetentionDays(retention)];
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }

  const assignment = db
    .select({ courseId: assignments.courseId, vocabulary: courses.critiqueVocabulary })
    .from(assignments)
    .innerJoin(courses, eq(courses.id, assignments.courseId))
    .where(eq(assignments.id, assignmentId))
    .get();
  if (!assignment) return NextResponse.json({ error: "Assignment not found." }, { status: 404 });

  const session = db
    .insert(critiqueSessions)
    .values({
      assignmentId,
      title: path.basename(fileName, path.extname(fileName)) || "Critique",
      status: "uploading",
      audioRetentionOverride: override,
      audioRetentionDays: days,
      createdBy: auth.user.id,
    })
    .returning({ id: critiqueSessions.id })
    .get();
  const rel = audioRelPath(assignmentId, session.id, ext);
  const abs = path.join(/*turbopackIgnore: true*/ process.cwd(), rel);

  try {
    await mkdir(path.dirname(abs), { recursive: true });
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > MAX_AUDIO_BYTES) return done(new Error("Recordings can be at most 2 GB."));
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(request.body as NodeReadableStream), meter, createWriteStream(abs));
    if (size === 0) throw new Error("That file is empty.");

    const roster = db
      .select({ id: students.id, name: students.name, sortName: students.sortName, netId: students.netId })
      .from(courseEnrollments)
      .innerJoin(students, eq(students.id, courseEnrollments.studentId))
      .where(eq(courseEnrollments.courseId, assignment.courseId))
      .all();

    db.transaction((tx) => {
      tx.update(critiqueSessions)
        .set({ status: "queued", audioPath: rel, audioSize: size, audioSha256: hash.digest("hex") })
        .where(eq(critiqueSessions.id, session.id))
        .run();
      enqueueJob({
        kind: "transcribe",
        requires: { diarize: true },
        critiqueSessionId: session.id,
        payload: {
          sessionId: session.id,
          ext,
          // Speakers matter for everything after this (only the instructor's
          // voice is evidence), so diarization is required, with at least the
          // instructor and one student.
          diarize: true,
          minSpeakers: 2,
          initialPrompt: transcriptionPrompt(roster, assignment.vocabulary),
        },
      });
    });
  } catch (err) {
    await removeAudioFile(rel).catch(() => {});
    db.delete(critiqueSessions).where(eq(critiqueSessions.id, session.id)).run();
    return NextResponse.json({ error: err instanceof Error ? err.message : "Upload failed." }, { status: 400 });
  }

  await writeAudit(auth.user, {
    action: "critique.audio_upload",
    targetType: "critique_session",
    targetId: session.id,
    detail: { assignmentId, retention },
  });
  return NextResponse.json({ sessionId: session.id });
}
