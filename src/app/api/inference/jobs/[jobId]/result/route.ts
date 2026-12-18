import { NextResponse } from "next/server";

import { completeJob, failJob, JobResultError } from "@/lib/inference/queue";
import { jobIdParam, leaseGone, readJson, withWorker } from "@/lib/inference/worker-api";

/**
 * `{ result, runtime_ms? }`. A result that isn't the right shape fails the
 * job (shown to the professor) rather than being stored.
 */
export async function POST(request: Request, { params }: { params: Promise<{ jobId: string }> }) {
  return withWorker(request, async (worker) => {
    const jobId = await jobIdParam(params);
    if (!jobId) return leaseGone();
    const body = await readJson(request);
    if (!body) return NextResponse.json({ error: "Expected a JSON body (at most 50 MB)." }, { status: 400 });
    try {
      if (!completeJob(worker, jobId, body.result, body.runtime_ms)) return leaseGone();
    } catch (err) {
      if (!(err instanceof JobResultError)) throw err;
      failJob(worker, jobId, err.message, false);
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    return NextResponse.json({ ok: true });
  });
}
