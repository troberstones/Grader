/**
 * Direct mode: grader calls Ollama itself — on this machine, or wherever
 * OLLAMA_URL points — instead of queueing a job for a worker. For
 * development, or a single machine that doesn't want to run a worker; see
 * ./index.ts for how the mode is chosen.
 *
 * Server-only: OLLAMA_URL must never be reachable from a browser (Ollama has
 * no authentication), so nothing here is called from client code.
 */

import { chatOptions, InferenceUnavailable, stripThinking, type ChatRequest, type ChatResult, type ModelStatus } from "./types";
import { sameModel } from "./capabilities";

const ollamaUrl = () => (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");

export async function directModelStatus(model: string): Promise<ModelStatus> {
  const url = ollamaUrl();
  try {
    const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { available: false, model, reason: `Ollama answered ${res.status}.` };
    const body = (await res.json()) as { models?: { name: string }[] };
    if (!(body.models ?? []).some((m) => sameModel(m.name, model))) {
      return { available: false, model, reason: `${model} isn't installed in Ollama (ollama pull ${model}).` };
    }
    return { available: true, model, where: "this server" };
  } catch {
    return { available: false, model, reason: "Ollama isn't running, or OLLAMA_URL is wrong." };
  }
}

export async function directChat(model: string, { system, user, numCtx, timeoutMs }: Required<ChatRequest>): Promise<ChatResult> {
  const url = ollamaUrl();
  let res: Response;
  try {
    res = await fetch(`${url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        keep_alive: "10m",
        // Ollama silently drops input past num_ctx, so it's always set
        // explicitly rather than left at the server's default.
        options: chatOptions(numCtx),
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") throw new Error(`${model} took longer than ${timeoutMs / 1000}s.`);
    throw new InferenceUnavailable("Ollama isn't running, or OLLAMA_URL is wrong.");
  }
  const body = (await res.json().catch(() => null)) as { message?: { content?: string }; error?: string } | null;
  if (!res.ok) {
    if (res.status === 404) throw new InferenceUnavailable(`${model} isn't installed in Ollama.`);
    throw new Error(body?.error ?? `Ollama answered ${res.status}.`);
  }
  return { text: stripThinking(body?.message?.content ?? ""), model };
}
