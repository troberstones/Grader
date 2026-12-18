import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { assignments, courses, critiqueSessions, critiqueTranscripts, inferenceJobs, inferenceWorkers } from "@/db/schema";
import { generateToken, hashToken, sqlTimestamp } from "@/lib/auth/tokens";
import { POST as heartbeat } from "@/app/api/inference/heartbeat/route";
import { POST as lease } from "@/app/api/inference/jobs/lease/route";
import { GET as audio } from "@/app/api/inference/jobs/[jobId]/audio/route";
import { POST as progress } from "@/app/api/inference/jobs/[jobId]/progress/route";
import { POST as result } from "@/app/api/inference/jobs/[jobId]/result/route";
import { POST as fail } from "@/app/api/inference/jobs/[jobId]/error/route";

import { enqueueJob, MAX_ATTEMPTS, onlineWorkers, waitForJob } from "./queue";
import type { WorkerCapabilities } from "./capabilities";

const GPU: WorkerCapabilities = {
  transcribe: { backend: "faster-whisper", device: "cuda", models: ["large-v3-turbo"], diarize: true },
  chat: { models: { "qwen3.6:latest": "sha256:abc123" } },
};
const CHAT_ONLY: WorkerCapabilities = { chat: { models: { "gemma4:e4b": "sha256:def456" } } };

async function addWorker(name: string) {
  const token = generateToken();
  await db.insert(inferenceWorkers).values({ name, tokenHash: hashToken(token) });
  return token;
}

const call = (token: string | null, body?: unknown, url = "http://localhost/api/inference") =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = (jobId: number) => ({ params: Promise.resolve({ jobId: String(jobId) }) });

async function leaseAs(token: string, capabilities: WorkerCapabilities) {
  const res = await lease(call(token, { capabilities, healthy: true }));
  return res.status === 204 ? null : ((await res.json()) as { id: number; kind: string; payload: Record<string, unknown> });
}

let appDir: string;
let sessionId: number;

beforeEach(async () => {
  appDir = mkdtempSync(path.join(tmpdir(), "grader-queue-"));
  vi.spyOn(process, "cwd").mockReturnValue(appDir);
  const [course] = await db.insert(courses).values({ name: "Shading", code: "ART 455", year: 2026, term: "fall" }).returning();
  const [assignment] = await db.insert(assignments).values({ courseId: course.id, name: "Final review", pointsPossible: 100 }).returning();
  const rel = `storage/critique-audio/${assignment.id}/1.m4a`;
  mkdirSync(path.join(appDir, path.dirname(rel)), { recursive: true });
  writeFileSync(path.join(appDir, rel), "fake audio");
  const [s] = await db
    .insert(critiqueSessions)
    .values({ assignmentId: assignment.id, title: "Final review", status: "queued", audioPath: rel, audioSha256: "x" })
    .returning();
  sessionId = s.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(appDir, { recursive: true, force: true });
});

const TRANSCRIPT = {
  title: "Final review",
  duration_seconds: 12.5,
  segments: [
    { speaker: "SPEAKER_00", start: 0, end: 4, text: "Okay. Next is Kelly.", words: [{ word: "Okay.", start: 0, end: 0.5, speaker: "SPEAKER_00" }] },
    { speaker: "SPEAKER_01", start: 4, end: 12.5, text: "Thanks.", evil: "<script>" },
  ],
  transcriber: { backend: "faster-whisper", model: "large-v3-turbo", device: "cuda", worker: "vm" },
};

describe("worker authentication", () => {
  it("refuses a missing, unknown or revoked token", async () => {
    expect((await heartbeat(call(null, { capabilities: GPU }))).status).toBe(401);
    expect((await heartbeat(call("not-a-token", { capabilities: GPU }))).status).toBe(401);
    const token = await addWorker("mac");
    await db.update(inferenceWorkers).set({ revokedAt: sqlTimestamp(new Date()) });
    expect((await heartbeat(call(token, { capabilities: GPU }))).status).toBe(401);
  });

  it("shows a worker as online once it has sent a heartbeat", async () => {
    const token = await addWorker("vm");
    expect(onlineWorkers()).toEqual([]);
    expect((await heartbeat(call(token, { capabilities: GPU, healthy: true }))).status).toBe(200);
    expect(onlineWorkers().map((w) => [w.name, w.healthy, w.capabilities?.transcribe?.device])).toEqual([["vm", true, "cuda"]]);
  });
});

describe("a transcription job, start to finish", () => {
  it("is leased only to a worker that can run it, serves it the audio, and stores the transcript", async () => {
    enqueueJob({ kind: "transcribe", requires: { diarize: true }, critiqueSessionId: sessionId, payload: { sessionId } });
    const mac = await addWorker("mac");
    const vm = await addWorker("vm");

    expect(await leaseAs(mac, CHAT_ONLY)).toBeNull();
    const job = await leaseAs(vm, GPU);
    expect(job?.kind).toBe("transcribe");
    expect(job?.payload).toEqual({ sessionId });
    expect(db.select().from(critiqueSessions).get()?.status).toBe("transcribing");

    // Nobody else can lease it, fetch its audio, or post its result.
    expect(await leaseAs(mac, GPU)).toBeNull();
    const steal = await audio(new Request("http://localhost", { headers: { authorization: `Bearer ${mac}` } }), params(job!.id));
    expect(steal.status).toBe(409);

    const got = await audio(new Request("http://localhost", { headers: { authorization: `Bearer ${vm}` } }), params(job!.id));
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("fake audio");

    expect((await progress(call(vm, { progress: 0.4, message: "Diarizing" }), params(job!.id))).status).toBe(200);
    expect((await result(call(mac, { result: TRANSCRIPT }), params(job!.id))).status).toBe(409);
    expect((await result(call(vm, { result: TRANSCRIPT, runtime_ms: 61000 }), params(job!.id))).status).toBe(200);

    const session = db.select().from(critiqueSessions).get()!;
    expect(session.status).toBe("transcribed");
    expect(session.duration).toBe(12.5);
    expect(JSON.parse(session.transcriber!)).toMatchObject({ device: "cuda", worker: "vm" });
    const stored = JSON.parse(db.select().from(critiqueTranscripts).get()!.data);
    expect(stored.speakers).toEqual(["SPEAKER_00", "SPEAKER_01"]);
    expect(stored.segments[0].words).toEqual([{ word: "Okay.", start: 0, end: 0.5, speaker: "SPEAKER_00" }]);
    expect(stored.segments[1]).not.toHaveProperty("evil");
    expect(db.select().from(inferenceJobs).get()?.status).toBe("done");
  });

  it("fails the job rather than storing a result that isn't a transcript", async () => {
    enqueueJob({ kind: "transcribe", critiqueSessionId: sessionId, payload: {} });
    const vm = await addWorker("vm");
    const job = await leaseAs(vm, GPU);
    const res = await result(call(vm, { result: { segments: [] } }), params(job!.id));
    expect(res.status).toBe(422);
    expect(db.select().from(critiqueSessions).get()).toMatchObject({ status: "failed" });
    expect(db.select().from(critiqueTranscripts).all()).toEqual([]);
  });

  it("goes back in the queue when the lease lapses, and fails after the last attempt", async () => {
    const id = enqueueJob({ kind: "transcribe", critiqueSessionId: sessionId, payload: {} });
    const vm = await addWorker("vm");
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const job = await leaseAs(vm, GPU);
      expect(job?.id).toBe(id);
      db.update(inferenceJobs).set({ leaseUntil: "2000-01-01 00:00:00" }).where(eq(inferenceJobs.id, id)).run();
    }
    expect(await leaseAs(vm, GPU)).toBeNull();
    expect(db.select().from(inferenceJobs).get()).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(db.select().from(critiqueSessions).get()?.status).toBe("failed");
  });

  it("requeues a retryable error for another try, and fails one that isn't", async () => {
    enqueueJob({ kind: "transcribe", critiqueSessionId: sessionId, payload: {} });
    const vm = await addWorker("vm");
    let job = await leaseAs(vm, GPU);
    await fail(call(vm, { error: "CUDA out of memory", retry: true }), params(job!.id));
    expect(db.select().from(critiqueSessions).get()?.status).toBe("queued");
    job = await leaseAs(vm, GPU);
    await fail(call(vm, { error: "ffmpeg could not decode the file" }), params(job!.id));
    expect(db.select().from(critiqueSessions).get()).toMatchObject({ status: "failed", error: "ffmpeg could not decode the file" });
  });

  it("gives an unhealthy worker nothing", async () => {
    enqueueJob({ kind: "transcribe", critiqueSessionId: sessionId, payload: {} });
    const vm = await addWorker("vm");
    const res = await lease(call(vm, { capabilities: GPU, healthy: false, detail: "CUDA smoke test failed" }));
    expect(res.status).toBe(204);
  });
});

describe("a chat job", () => {
  it("returns its answer to the waiting caller, then is deleted", async () => {
    const id = enqueueJob({ kind: "chat", requires: { model: "qwen3.6" }, payload: { messages: [] } });
    const waiting = waitForJob(id, 5000);
    const vm = await addWorker("vm");
    expect(await leaseAs(vm, CHAT_ONLY)).toBeNull();
    const job = await leaseAs(vm, GPU);
    await result(call(vm, { result: { text: "Nice lighting.", model: "qwen3.6:latest", digest: "sha256:abc123" } }), params(job!.id));
    expect(await waiting).toEqual({ result: { text: "Nice lighting.", model: "qwen3.6:latest", digest: "sha256:abc123" } });
    expect(db.select().from(inferenceJobs).all()).toEqual([]);
  });

  it("is withdrawn if no answer comes in time", async () => {
    const id = enqueueJob({ kind: "chat", requires: { model: "qwen3.6" }, payload: {} });
    expect(await waitForJob(id, 300)).toEqual({ error: "No answer after 0s." });
    expect(db.select().from(inferenceJobs).all()).toEqual([]);
  });
});
