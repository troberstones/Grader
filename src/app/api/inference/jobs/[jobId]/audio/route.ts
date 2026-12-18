import { NextResponse } from "next/server";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { critiqueSessions } from "@/db/schema";
import { heldJob } from "@/lib/inference/queue";
import { jobIdParam, leaseGone, withWorker } from "@/lib/inference/worker-api";

/**
 * The recording for a transcription job, to the worker holding its lease and
 * nobody else. A remote worker deletes its copy when it posts the result
 * (docs/critique-audio-grading.md: "audio only goes where the job goes").
 */
export async function GET(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  return withWorker(request, async (worker) => {
    const jobId = await jobIdParam(params);
    const job = jobId ? heldJob(worker, jobId) : null;
    if (!job || job.kind !== "transcribe" || !job.critiqueSessionId) return leaseGone();

    const session = db.select().from(critiqueSessions).where(eq(critiqueSessions.id, job.critiqueSessionId)).get();
    if (!session?.audioPath || session.audioPurgedAt) {
      return NextResponse.json({ error: "This recording's audio has been deleted." }, { status: 410 });
    }
    const abs = path.join(/*turbopackIgnore: true*/ process.cwd(), session.audioPath);
    let size: number;
    try {
      size = (await stat(abs)).size;
    } catch {
      return NextResponse.json({ error: "The audio file is missing on the server." }, { status: 410 });
    }
    const body = Readable.toWeb(createReadStream(abs)) as ReadableStream;
    return new Response(body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(size),
        "content-disposition": `attachment; filename="session-${session.id}${path.extname(abs)}"`,
        "x-audio-sha256": session.audioSha256 ?? "",
        "cache-control": "no-store",
      },
    });
  });
}
