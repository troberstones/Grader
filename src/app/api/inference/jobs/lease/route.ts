import { NextResponse } from "next/server";

import { leaseNext, recordHeartbeat } from "@/lib/inference/queue";
import { readJson, withWorker } from "@/lib/inference/worker-api";

const MAX_WAIT_S = 25;

/**
 * Long-poll for work. The body is a heartbeat (`{ capabilities, healthy }`);
 * the answer is the oldest queued job those capabilities can run, leased to
 * this worker, or 204 after `wait` seconds (at most 25) with nothing to do.
 * An unhealthy worker is never given a job.
 */
export async function POST(request: Request) {
  return withWorker(request, async (worker) => {
    const body = await readJson(request);
    if (!body) return NextResponse.json({ error: "Expected a JSON body." }, { status: 400 });
    const caps = recordHeartbeat(worker, body);
    if (body.healthy === false) return new NextResponse(null, { status: 204 });

    const wait = Math.min(MAX_WAIT_S, Math.max(0, Number(new URL(request.url).searchParams.get("wait") ?? 0) || 0));
    const deadline = Date.now() + wait * 1000;
    for (;;) {
      const job = leaseNext(worker, caps);
      if (job) return NextResponse.json(job);
      if (Date.now() >= deadline || request.signal.aborted) return new NextResponse(null, { status: 204 });
      await new Promise((r) => setTimeout(r, 1000));
    }
  });
}
