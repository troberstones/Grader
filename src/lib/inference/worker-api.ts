/**
 * Shared plumbing for the routes under /api/inference, which workers call
 * with `Authorization: Bearer <worker token>` — never a browser session.
 * A worker token can lease and complete jobs and nothing else.
 */

import { NextResponse } from "next/server";

import { authenticateWorker, type Worker } from "./queue";

const MAX_BODY = 50 * 1024 * 1024;

export async function withWorker(request: Request, handle: (worker: Worker) => Promise<Response> | Response): Promise<Response> {
  const worker = authenticateWorker(request.headers.get("authorization"));
  if (!worker) return NextResponse.json({ error: "Unknown or revoked worker token." }, { status: 401 });
  return handle(worker);
}

/** The request's JSON body, or null if it's missing, malformed or too large. */
export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return null;
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const jobIdParam = async (params: Promise<{ jobId: string }>) => {
  const id = Number((await params).jobId);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/** The worker no longer holds this job: its lease lapsed, or the job was cancelled. Stop working on it. */
export const leaseGone = () => NextResponse.json({ error: "This job is no longer leased to you." }, { status: 409 });
