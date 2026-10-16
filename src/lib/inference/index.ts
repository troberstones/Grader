/**
 * Calls to the local language model, wherever it runs.
 *
 * By default (CRITIQUE_INFERENCE unset, or "worker") a chat is a job in the
 * queue (./queue.ts), answered by whichever online worker has the model — the
 * grader VM's own worker while it has the GPU, a Mac's otherwise. With
 * CRITIQUE_INFERENCE=direct, grader calls Ollama at OLLAMA_URL itself, which
 * is handy in development. Callers see only `chat()` and `modelStatus()`.
 *
 * Server-only.
 */

import { describeTranscriber } from "./capabilities";
import { directChat, directModelStatus } from "./ollama";
import { anyWorkerCanRun, enqueueJob, waitForJob } from "./queue";
import { chatOptions, InferenceUnavailable, stripThinking, type ChatRequest, type ChatResult, type ModelStatus } from "./types";

export { InferenceUnavailable, type ModelStatus } from "./types";

export function inferenceConfig() {
  return {
    mode: process.env.CRITIQUE_INFERENCE === "direct" ? ("direct" as const) : ("worker" as const),
    model: process.env.CRITIQUE_MODEL || "qwen3.6:latest",
  };
}

export async function modelStatus(): Promise<ModelStatus> {
  const { mode, model } = inferenceConfig();
  if (mode === "direct") return directModelStatus(model);
  const worker = anyWorkerCanRun("chat", { model });
  if (!worker) return { available: false, model, reason: `No worker with ${model} is online.` };
  const how = describeTranscriber(worker.capabilities);
  return { available: true, model, where: how ? `${worker.name} (${how})` : worker.name };
}

export async function chat({ system, user, numCtx = 8192, timeoutMs = 180_000 }: ChatRequest): Promise<ChatResult> {
  const { mode, model } = inferenceConfig();
  if (mode === "direct") return directChat(model, { system, user, numCtx, timeoutMs });

  if (!anyWorkerCanRun("chat", { model })) throw new InferenceUnavailable(`No worker with ${model} is online.`);
  const jobId = enqueueJob({
    kind: "chat",
    requires: { model },
    payload: {
      model,
      think: false,
      keep_alive: "10m",
      options: chatOptions(numCtx),
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    },
  });
  const outcome = await waitForJob(jobId, timeoutMs);
  if ("error" in outcome) throw new Error(outcome.error);
  const r = outcome.result as { text?: string; model?: string | null } | null;
  return { text: stripThinking(r?.text ?? ""), model: r?.model ?? model };
}
