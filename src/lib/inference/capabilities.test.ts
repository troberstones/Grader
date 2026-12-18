import { describe, expect, it } from "vitest";

import { canRun, sameModel, sanitizeCapabilities, type WorkerCapabilities } from "./capabilities";

const vm: WorkerCapabilities = {
  transcribe: { backend: "faster-whisper", device: "cuda", models: ["large-v3-turbo"], diarize: true },
  chat: { models: { "qwen3.6:27b": "sha256:aaaa1111bbbb", "gemma4:e4b": "sha256:cccc2222" } },
};
const macNoToken: WorkerCapabilities = {
  transcribe: { backend: "mlx", device: "mps", models: ["large-v3-turbo"], diarize: false },
};

describe("canRun", () => {
  it("matches a transcription to any transcriber, but diarization only to one that can diarize", () => {
    expect(canRun(vm, "transcribe", { diarize: true })).toBe(true);
    expect(canRun(macNoToken, "transcribe", {})).toBe(true);
    expect(canRun(macNoToken, "transcribe", { diarize: true })).toBe(false);
  });

  it("matches chat on the model tag, treating a bare name as :latest", () => {
    expect(canRun(vm, "chat", { model: "qwen3.6:27b" })).toBe(true);
    expect(canRun(vm, "chat", { model: "qwen3.6" })).toBe(false);
    expect(canRun({ chat: { models: { "qwen3.6:latest": "x" } } }, "chat", { model: "qwen3.6" })).toBe(true);
    expect(canRun(macNoToken, "chat", { model: "qwen3.6:27b" })).toBe(false);
  });

  it("pins chat to a digest when the job names one, accepting a short prefix either way", () => {
    expect(canRun(vm, "chat", { model: "qwen3.6:27b", digest: "aaaa1111bbbb" })).toBe(true);
    expect(canRun(vm, "chat", { model: "qwen3.6:27b", digest: "sha256:aaaa1111" })).toBe(true);
    expect(canRun(vm, "chat", { model: "qwen3.6:27b", digest: "sha256:ffff" })).toBe(false);
  });

  it("runs nothing without capabilities, or for a kind it doesn't know", () => {
    expect(canRun(null, "transcribe", {})).toBe(false);
    expect(canRun(vm, "embed", {})).toBe(false);
    expect(canRun(vm, "chat", {})).toBe(false);
  });
});

describe("sanitizeCapabilities", () => {
  it("keeps only well-typed fields from what a worker reports", () => {
    const caps = sanitizeCapabilities({
      transcribe: { backend: "mlx", device: "mps", models: ["large-v3-turbo", 7], diarize: "yes" },
      chat: { models: { "gemma4:e4b": "sha256:abc", bad: 3 } },
      shell: "rm -rf /",
    });
    expect(caps).toEqual({
      transcribe: { backend: "mlx", device: "mps", models: ["large-v3-turbo"], diarize: false },
      chat: { models: { "gemma4:e4b": "sha256:abc" } },
    });
    expect(sanitizeCapabilities("nope")).toBeNull();
  });
});

it("sameModel", () => {
  expect(sameModel("a", "a:latest")).toBe(true);
  expect(sameModel("a:7b", "a")).toBe(false);
});
