/**
 * The inference job queue — docs/critique-audio-grading.md, "Where the work
 * runs". grader never calls a model server itself (outside the direct mode in
 * ./ollama.ts): it writes jobs here and workers pull them over
 * /api/inference/*. A worker leases the oldest queued job its capabilities
 * can run; while it works it renews the lease; a lease that lapses puts the
 * job back in the queue, and a job that has lapsed MAX_ATTEMPTS times fails.
 *
 * Server-only. better-sqlite3 is synchronous, so each lease is a single
 * transaction and two workers can never lease the same job.
 */

import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  critiqueSessions,
  critiqueTranscripts,
  inferenceJobs,
  inferenceWorkers,
  type InferenceJobKind,
} from "@/db/schema";
import { hashToken, sqlTimestamp } from "@/lib/auth/tokens";
import { canRun, parseCapabilities, sanitizeCapabilities, type JobRequirements, type WorkerCapabilities } from "./capabilities";

export const LEASE_MS = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
/** A worker that hasn't sent a heartbeat in this long is shown as offline. */
export const ONLINE_MS = 90 * 1000;

export type Worker = { id: number; name: string };

const now = () => sqlTimestamp(new Date());
const inMs = (ms: number) => sqlTimestamp(new Date(Date.now() + ms));

// ─── Workers ────────────────────────────────────────────────────────────

/** The worker a bearer token belongs to, or null for a missing, unknown or revoked token. */
export function authenticateWorker(authorization: string | null): Worker | null {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!m) return null;
  const row = db
    .select({ id: inferenceWorkers.id, name: inferenceWorkers.name, revokedAt: inferenceWorkers.revokedAt })
    .from(inferenceWorkers)
    .where(eq(inferenceWorkers.tokenHash, hashToken(m[1])))
    .get();
  if (!row || row.revokedAt) return null;
  return { id: row.id, name: row.name };
}

/** Records a heartbeat: what the worker can run now, and whether its own self-test passed. */
export function recordHeartbeat(worker: Worker, report: { capabilities?: unknown; healthy?: unknown; detail?: unknown }) {
  const caps = sanitizeCapabilities(report.capabilities);
  db.update(inferenceWorkers)
    .set({
      capabilities: caps ? JSON.stringify(caps) : null,
      healthy: report.healthy === false ? 0 : 1,
      healthDetail: typeof report.detail === "string" ? report.detail.slice(0, 500) : null,
      lastSeenAt: now(),
    })
    .where(eq(inferenceWorkers.id, worker.id))
    .run();
  return caps;
}

export type OnlineWorker = { id: number; name: string; capabilities: WorkerCapabilities | null; healthy: boolean; detail: string | null };

/** Workers that have sent a heartbeat recently and aren't revoked. */
export function onlineWorkers(): OnlineWorker[] {
  return db
    .select()
    .from(inferenceWorkers)
    .where(and(isNull(inferenceWorkers.revokedAt), sql`${inferenceWorkers.lastSeenAt} >= ${sqlTimestamp(new Date(Date.now() - ONLINE_MS))}`))
    .all()
    .map((w) => ({
      id: w.id,
      name: w.name,
      capabilities: parseCapabilities(w.capabilities),
      healthy: w.healthy === 1,
      detail: w.healthDetail,
    }));
}

/** Is some healthy worker online that could run this job right now? */
export function anyWorkerCanRun(kind: InferenceJobKind, requires: JobRequirements): OnlineWorker | null {
  return onlineWorkers().find((w) => w.healthy && canRun(w.capabilities, kind, requires)) ?? null;
}

// ─── Jobs ───────────────────────────────────────────────────────────────

export function enqueueJob(job: {
  kind: InferenceJobKind;
  requires?: JobRequirements;
  payload: unknown;
  critiqueSessionId?: number;
}): number {
  const row = db
    .insert(inferenceJobs)
    .values({
      kind: job.kind,
      requires: JSON.stringify(job.requires ?? {}),
      payload: JSON.stringify(job.payload),
      critiqueSessionId: job.critiqueSessionId ?? null,
    })
    .returning({ id: inferenceJobs.id })
    .get();
  return row.id;
}

/**
 * Puts jobs whose lease lapsed back in the queue (or fails them after
 * MAX_ATTEMPTS). Called before every lease, so there's no separate timer to
 * forget to run.
 */
export function requeueExpired(): void {
  db.transaction((tx) => {
    const lapsed = tx
      .select({ id: inferenceJobs.id, attempts: inferenceJobs.attempts, kind: inferenceJobs.kind, sessionId: inferenceJobs.critiqueSessionId })
      .from(inferenceJobs)
      .where(and(eq(inferenceJobs.status, "leased"), lt(inferenceJobs.leaseUntil, now())))
      .all();
    for (const job of lapsed) {
      if (job.attempts >= MAX_ATTEMPTS) {
        const error = `The worker stopped responding ${MAX_ATTEMPTS} times; giving up.`;
        tx.update(inferenceJobs).set({ status: "failed", error, finishedAt: now(), leaseUntil: null }).where(eq(inferenceJobs.id, job.id)).run();
        if (job.sessionId) setSessionStatus(tx, job.sessionId, "failed", error);
      } else {
        tx.update(inferenceJobs)
          .set({ status: "queued", workerId: null, leaseUntil: null, progress: null, progressMessage: "The worker stopped responding; waiting for another try." })
          .where(eq(inferenceJobs.id, job.id))
          .run();
        if (job.sessionId) setSessionStatus(tx, job.sessionId, "queued");
      }
    }
  });
}

export type LeasedJob = { id: number; kind: InferenceJobKind; payload: unknown; leaseUntil: string };

/** Leases the oldest queued job this worker can run, or returns null. */
export function leaseNext(worker: Worker, caps: WorkerCapabilities | null): LeasedJob | null {
  requeueExpired();
  return db.transaction((tx) => {
    const queued = tx
      .select({ id: inferenceJobs.id, kind: inferenceJobs.kind, requires: inferenceJobs.requires, payload: inferenceJobs.payload, sessionId: inferenceJobs.critiqueSessionId })
      .from(inferenceJobs)
      .where(eq(inferenceJobs.status, "queued"))
      .orderBy(asc(inferenceJobs.id))
      .limit(100)
      .all();
    const job = queued.find((j) => canRun(caps, j.kind, safeJson<JobRequirements>(j.requires, {})));
    if (!job) return null;
    const leaseUntil = inMs(LEASE_MS);
    tx.update(inferenceJobs)
      .set({
        status: "leased",
        workerId: worker.id,
        leaseUntil,
        attempts: sql`${inferenceJobs.attempts} + 1`,
        startedAt: now(),
        progress: 0,
        progressMessage: `Started on ${worker.name}`,
      })
      .where(eq(inferenceJobs.id, job.id))
      .run();
    if (job.sessionId) setSessionStatus(tx, job.sessionId, "transcribing");
    return { id: job.id, kind: job.kind, payload: safeJson(job.payload, {}), leaseUntil };
  });
}

/** The job, if this worker holds a live lease on it. */
export function heldJob(worker: Worker, jobId: number) {
  const job = db.select().from(inferenceJobs).where(eq(inferenceJobs.id, jobId)).get();
  if (!job || job.status !== "leased" || job.workerId !== worker.id) return null;
  return job;
}

/** Progress from the worker, which also renews its lease. False if the lease is gone. */
export function reportProgress(worker: Worker, jobId: number, progress?: unknown, message?: unknown): boolean {
  if (!heldJob(worker, jobId)) return false;
  const patch: Partial<typeof inferenceJobs.$inferInsert> = { leaseUntil: inMs(LEASE_MS) };
  if (typeof progress === "number" && Number.isFinite(progress)) patch.progress = Math.min(1, Math.max(0, progress));
  if (typeof message === "string") patch.progressMessage = message.slice(0, 200);
  db.update(inferenceJobs).set(patch).where(eq(inferenceJobs.id, jobId)).run();
  return true;
}

export class JobResultError extends Error {}

/**
 * Accepts a finished job's output. A transcription lands in
 * critique_transcripts (validated first: a reply that isn't a transcript
 * fails the job rather than being stored); a chat result is kept on the job
 * for `waitForJob` to read.
 */
export function completeJob(worker: Worker, jobId: number, result: unknown, runtimeMs?: unknown): boolean {
  const job = heldJob(worker, jobId);
  if (!job) return false;
  const runtime = typeof runtimeMs === "number" && Number.isFinite(runtimeMs) ? Math.round(runtimeMs) : null;

  if (job.kind === "transcribe") {
    const t = validateTranscript(result);
    db.transaction((tx) => {
      tx.update(inferenceJobs)
        .set({ status: "done", leaseUntil: null, progress: 1, progressMessage: null, runtimeMs: runtime, finishedAt: now(), result: null })
        .where(eq(inferenceJobs.id, jobId))
        .run();
      if (!job.critiqueSessionId) return;
      tx.insert(critiqueTranscripts)
        .values({ sessionId: job.critiqueSessionId, data: JSON.stringify(t.data) })
        .onConflictDoUpdate({ target: critiqueTranscripts.sessionId, set: { data: JSON.stringify(t.data), createdAt: now() } })
        .run();
      tx.update(critiqueSessions)
        .set({ status: "transcribed", error: null, duration: t.duration, transcriber: t.transcriber ? JSON.stringify(t.transcriber) : null, updatedAt: now() })
        .where(eq(critiqueSessions.id, job.critiqueSessionId))
        .run();
    });
    return true;
  }

  const text = (result as { text?: unknown } | null)?.text;
  if (typeof text !== "string") throw new JobResultError("A chat result needs a text field.");
  const r = result as { model?: unknown; digest?: unknown };
  db.update(inferenceJobs)
    .set({
      status: "done",
      leaseUntil: null,
      progress: 1,
      runtimeMs: runtime,
      finishedAt: now(),
      result: JSON.stringify({ text, model: typeof r.model === "string" ? r.model : null, digest: typeof r.digest === "string" ? r.digest : null }),
    })
    .where(eq(inferenceJobs.id, jobId))
    .run();
  return true;
}

/**
 * The worker couldn't run the job. `retry` puts it back in the queue (for
 * another worker, or this one later) while attempts remain; otherwise it
 * fails, with the worker's message shown to the professor.
 */
export function failJob(worker: Worker, jobId: number, error: unknown, retry: unknown): boolean {
  const job = heldJob(worker, jobId);
  if (!job) return false;
  const message = (typeof error === "string" && error.trim() ? error.trim() : "The worker reported an error.").slice(0, 1000);
  db.transaction((tx) => {
    if (retry === true && job.attempts < MAX_ATTEMPTS) {
      tx.update(inferenceJobs).set({ status: "queued", workerId: null, leaseUntil: null, progress: null, progressMessage: message }).where(eq(inferenceJobs.id, jobId)).run();
      if (job.critiqueSessionId) setSessionStatus(tx, job.critiqueSessionId, "queued");
    } else {
      tx.update(inferenceJobs).set({ status: "failed", leaseUntil: null, error: message, finishedAt: now() }).where(eq(inferenceJobs.id, jobId)).run();
      if (job.critiqueSessionId) setSessionStatus(tx, job.critiqueSessionId, "failed", message);
    }
  });
  return true;
}

/** Stops queued or running jobs for a session — its audio was deleted, or the session was. */
export function cancelSessionJobs(sessionId: number): void {
  db.update(inferenceJobs)
    .set({ status: "cancelled", leaseUntil: null, finishedAt: now() })
    .where(and(eq(inferenceJobs.critiqueSessionId, sessionId), inArray(inferenceJobs.status, ["queued", "leased"])))
    .run();
}

/**
 * Waits for a job to finish, for callers that need the answer in the same
 * request (drafting one student's feedback). On timeout the job is cancelled
 * so a worker that picks it up later doesn't do the work for nothing. A
 * finished chat job is deleted once read: it holds critique text, and nothing
 * needs it after the professor has the draft.
 */
export async function waitForJob(jobId: number, timeoutMs: number): Promise<{ result: unknown } | { error: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = db.select().from(inferenceJobs).where(eq(inferenceJobs.id, jobId)).get();
    if (!job) return { error: "The job disappeared." };
    if (job.status === "done") {
      db.delete(inferenceJobs).where(eq(inferenceJobs.id, jobId)).run();
      return { result: safeJson(job.result, null) };
    }
    if (job.status === "failed" || job.status === "cancelled") {
      db.delete(inferenceJobs).where(eq(inferenceJobs.id, jobId)).run();
      return { error: job.error ?? "The job was cancelled." };
    }
    if (Date.now() > deadline) {
      db.delete(inferenceJobs).where(eq(inferenceJobs.id, jobId)).run();
      return { error: `No answer after ${Math.round(timeoutMs / 1000)}s.` };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function setSessionStatus(tx: Tx, sessionId: number, status: "queued" | "transcribing" | "failed", error?: string) {
  tx.update(critiqueSessions)
    .set({ status, error: error ?? null, updatedAt: now() })
    .where(and(eq(critiqueSessions.id, sessionId), inArray(critiqueSessions.status, ["queued", "transcribing", "failed"])))
    .run();
}

function safeJson<T>(json: string | null, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/**
 * Checks a worker's transcription result is the AudioTranscriber shape
 * parseTranscript reads — a segments array of timed text — and keeps only the
 * fields grader uses, so a misbehaving worker can't store arbitrary JSON.
 */
export function validateTranscript(raw: unknown): { data: unknown; duration: number | null; transcriber: Record<string, string> | null } {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.segments)) throw new JobResultError("A transcription result needs a segments array.");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const segments = o.segments.flatMap((s) => {
    const seg = s as Record<string, unknown>;
    const start = num(seg?.start);
    const end = num(seg?.end);
    const text = str(seg?.text, 20_000);
    if (start === null || end === null || !text) return [];
    const words = Array.isArray(seg.words)
      ? seg.words.flatMap((w) => {
          const word = w as Record<string, unknown>;
          const ws = num(word?.start);
          const we = num(word?.end);
          const wt = str(word?.word, 100);
          if (!wt) return [];
          return [{ word: wt, start: ws, end: we, ...(str(word.speaker, 40) ? { speaker: str(word.speaker, 40) } : {}) }];
        })
      : undefined;
    return [{ ...(str(seg.speaker, 40) ? { speaker: str(seg.speaker, 40) } : {}), start, end, text, ...(words ? { words } : {}) }];
  });
  if (segments.length === 0) throw new JobResultError("The transcription came back empty — the recording may be silent.");
  const duration = num(o.duration_seconds) ?? segments[segments.length - 1].end;
  const t = o.transcriber as Record<string, unknown> | undefined;
  const transcriber =
    t && typeof t === "object"
      ? Object.fromEntries(
          ["backend", "model", "device", "version", "worker"].flatMap((k) => (str(t[k], 80) ? [[k, str(t[k], 80)!]] : [])),
        )
      : null;
  const speakers = [...new Set(segments.map((s) => s.speaker).filter((s): s is string => !!s))].sort();
  return {
    data: { title: str(o.title), language: str(o.language, 10), duration_seconds: duration, speakers, segments },
    duration,
    transcriber,
  };
}
