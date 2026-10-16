import { NextResponse } from "next/server";

import { failJob } from "@/lib/inference/queue";
import { jobIdParam, leaseGone, readJson, withWorker } from "@/lib/inference/worker-api";

/**
 * `{ error: string, retry?: boolean }`. `retry: true` is for failures that
 * aren't the job's fault (out of GPU memory, Ollama restarting): the job goes
 * back in the queue while attempts remain.
 */
export async function POST(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  return withWorker(request, async (worker) => {
    const jobId = await jobIdParam(params);
    const body = (await readJson(request)) ?? {};
    if (!jobId || !failJob(worker, jobId, body.error, body.retry)) return leaseGone();
    return NextResponse.json({ ok: true });
  });
}
