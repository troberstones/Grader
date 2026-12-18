import { NextResponse } from "next/server";

import { reportProgress } from "@/lib/inference/queue";
import { jobIdParam, leaseGone, readJson, withWorker } from "@/lib/inference/worker-api";

/** `{ progress?: 0..1, message?: string }`. Also renews the lease, so the worker sends it at least every minute. */
export async function POST(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  return withWorker(request, async (worker) => {
    const jobId = await jobIdParam(params);
    const body = (await readJson(request)) ?? {};
    if (!jobId || !reportProgress(worker, jobId, body.progress, body.message)) return leaseGone();
    return NextResponse.json({ ok: true });
  });
}
