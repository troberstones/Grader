/** Shared by both inference modes (./ollama.ts direct, ./queue.ts via a worker). */

/** The model can't be reached at all — no worker has it, or Ollama isn't running. Callers fall back. */
export class InferenceUnavailable extends Error {}

export type ModelStatus =
  | { available: true; model: string; where: string }
  | { available: false; model: string; reason: string };

export type ChatRequest = { system: string; user: string; numCtx?: number; timeoutMs?: number };
export type ChatResult = { text: string; model: string };

/**
 * Deterministic (temperature 0, fixed seed) so the same critique drafts the
 * same feedback twice. Ollama silently drops input past num_ctx, so it's
 * always set explicitly rather than left at the server's default.
 */
export const chatOptions = (numCtx: number) => ({ temperature: 0, seed: 7, num_ctx: numCtx });

export const stripThinking = (text: string) => text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
