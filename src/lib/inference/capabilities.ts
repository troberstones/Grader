/**
 * What a worker can run, and what a job needs — docs/critique-audio-grading.md,
 * "Capabilities, not hostnames". Pure, so the matching rules are tested
 * without a database.
 */

/** Reported by a worker on every heartbeat and lease request. */
export type WorkerCapabilities = {
  transcribe?: {
    /** "faster-whisper" | "mlx" */
    backend: string;
    /** "cuda" | "cpu" | "mps" */
    device: string;
    models: string[];
    /** Speaker identification needs a Hugging Face token on the worker. */
    diarize: boolean;
  };
  chat?: {
    /** Model tag → digest, as `ollama list` reports them. */
    models: Record<string, string>;
  };
};

/** What one job needs of the worker that runs it. */
export type JobRequirements = {
  /** chat: the model tag. transcribe: optional Whisper model. */
  model?: string;
  /** chat only: pin to one build of the model, so results stay comparable. */
  digest?: string;
  /** transcribe only. */
  diarize?: boolean;
};

/** "qwen3.6" and "qwen3.6:latest" are the same model to Ollama. */
export function sameModel(a: string, b: string): boolean {
  const norm = (m: string) => (m.includes(":") ? m : `${m}:latest`);
  return norm(a) === norm(b);
}

/** Digests compare on their hex alone: Ollama shows both "sha256:abc…" and a 12-character prefix. */
function sameDigest(a: string, b: string): boolean {
  const hex = (d: string) => d.replace(/^sha256:/, "").toLowerCase();
  const x = hex(a);
  const y = hex(b);
  return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
}

export function canRun(caps: WorkerCapabilities | null | undefined, kind: string, requires: JobRequirements): boolean {
  if (!caps) return false;
  if (kind === "transcribe") {
    const t = caps.transcribe;
    if (!t) return false;
    if (requires.diarize && !t.diarize) return false;
    if (requires.model && !t.models.includes(requires.model)) return false;
    return true;
  }
  if (kind === "chat") {
    const models = caps.chat?.models ?? {};
    if (!requires.model) return false;
    return Object.entries(models).some(
      ([tag, digest]) => sameModel(tag, requires.model!) && (!requires.digest || sameDigest(digest, requires.digest)),
    );
  }
  return false;
}

/** Reads a stored capabilities column, tolerating anything malformed as "can run nothing". */
export function parseCapabilities(json: string | null | undefined): WorkerCapabilities | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as unknown;
    return sanitizeCapabilities(raw);
  } catch {
    return null;
  }
}

/** Keeps only the fields matching relies on, with the right types — the worker is a client, not trusted input. */
export function sanitizeCapabilities(raw: unknown): WorkerCapabilities | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const out: WorkerCapabilities = {};
  const t = o.transcribe as Record<string, unknown> | undefined;
  if (t && typeof t === "object") {
    out.transcribe = {
      backend: typeof t.backend === "string" ? t.backend.slice(0, 40) : "unknown",
      device: typeof t.device === "string" ? t.device.slice(0, 20) : "unknown",
      models: Array.isArray(t.models) ? t.models.filter((m): m is string => typeof m === "string").slice(0, 20) : [],
      diarize: t.diarize === true,
    };
  }
  const c = o.chat as Record<string, unknown> | undefined;
  if (c && typeof c === "object" && c.models && typeof c.models === "object") {
    const models: Record<string, string> = {};
    for (const [tag, digest] of Object.entries(c.models as Record<string, unknown>).slice(0, 50)) {
      if (typeof digest === "string") models[tag.slice(0, 120)] = digest.slice(0, 80);
    }
    out.chat = { models };
  }
  return out;
}

/** "CUDA, faster-whisper" — the UI's one-line description of where transcription will run. */
export function describeTranscriber(caps: WorkerCapabilities | null): string | null {
  const t = caps?.transcribe;
  if (!t) return null;
  return `${t.device.toUpperCase()}, ${t.backend}`;
}
