/**
 * Calls to the local language model.
 *
 * Phase 0 of docs/critique-audio-grading.md talks to Ollama directly — on
 * this machine, or wherever OLLAMA_URL points. Phase 1 moves this behind the
 * inference-job queue so a worker on another machine can answer instead;
 * callers only see `chat()` and `modelStatus()`, so they won't change.
 *
 * Server-only: OLLAMA_URL must never be reachable from a browser (Ollama has
 * no authentication), so nothing here is called from client code.
 */

export function inferenceConfig() {
  return {
    url: (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, ""),
    model: process.env.CRITIQUE_MODEL || "qwen3.6:latest",
  };
}

/** The model can't be reached at all — not running, or not installed. Callers fall back. */
export class InferenceUnavailable extends Error {}

export type ModelStatus = { available: true; model: string } | { available: false; model: string; reason: string };

const sameModel = (a: string, b: string) => a === b || a === `${b}:latest` || `${a}:latest` === b;

export async function modelStatus(): Promise<ModelStatus> {
  const { url, model } = inferenceConfig();
  try {
    const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { available: false, model, reason: `Ollama answered ${res.status}.` };
    const body = (await res.json()) as { models?: { name: string }[] };
    if (!(body.models ?? []).some((m) => sameModel(m.name, model))) {
      return { available: false, model, reason: `${model} isn't installed in Ollama (ollama pull ${model}).` };
    }
    return { available: true, model };
  } catch {
    return { available: false, model, reason: "Ollama isn't running, or OLLAMA_URL is wrong." };
  }
}

/**
 * One chat completion, deterministic (temperature 0, fixed seed) so the same
 * critique drafts the same feedback twice. `think` is off: these are short
 * rewriting tasks and thinking models are several times slower with it on.
 */
export async function chat({
  system,
  user,
  numCtx = 8192,
  timeoutMs = 180_000,
}: {
  system: string;
  user: string;
  numCtx?: number;
  timeoutMs?: number;
}): Promise<{ text: string; model: string }> {
  const { url, model } = inferenceConfig();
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
        options: { temperature: 0, seed: 7, num_ctx: numCtx },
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
  const text = (body?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return { text, model };
}
