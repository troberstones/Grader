import { NextResponse } from "next/server";

import { recordHeartbeat } from "@/lib/inference/queue";
import { readJson, withWorker } from "@/lib/inference/worker-api";

/**
 * A worker's heartbeat, every 30 s: what it can run, and whether its own
 * start-up self-test passed. The session page's "worker online" line reads
 * from these. See docs/critique-audio-grading.md.
 */
export async function POST(request: Request) {
  return withWorker(request, async (worker) => {
    const body = await readJson(request);
    if (!body) return NextResponse.json({ error: "Expected a JSON body." }, { status: 400 });
    recordHeartbeat(worker, body);
    return NextResponse.json({ ok: true, worker: worker.name });
  });
}
