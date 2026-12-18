"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Loader2, RotateCcw, Trash2, Upload, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  deleteCritiqueAudio,
  deleteCritiqueSession,
  getCritiqueTranscript,
  listCritiqueSessions,
  retryCritiqueTranscription,
  setCritiqueSessionRetention,
  type CritiqueRetention,
  type CritiqueSessionRow,
  type CritiqueWorkerRow,
} from "@/actions/critique-sessions";
import { formatTime } from "@/lib/feedback/critique-transcript";
import { RETENTION_CHOICES } from "@/lib/inference/retention";

const AUDIO_ACCEPT = "audio/*,video/*,.m4a,.mp3,.wav,.aac,.flac,.ogg,.opus,.webm,.mp4,.mov,.m4v";
const POLL_MS = 4000;

const dateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const sqlDate = (ts: string) => new Date(ts.replace(" ", "T") + "Z");
const plusDays = (days: number) => new Date(Date.now() + days * 86_400_000);

function retentionLabel(r: CritiqueRetention, courseDays: number | null) {
  if (r === "course") return `Course setting (${courseDays === null ? "until archived" : `${courseDays} days`})`;
  if (r === "archive") return "Until the course is archived";
  return `${r} days`;
}

function RetentionSelect({ value, courseDays, onChange, disabled }: { value: CritiqueRetention; courseDays: number | null; onChange: (r: CritiqueRetention) => void; disabled?: boolean }) {
  return (
    <select
      value={String(value)}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === "course" || e.target.value === "archive" ? e.target.value : Number(e.target.value))}
      className="rounded-md border border-border bg-input px-2 py-1 text-xs"
    >
      {(["course", ...RETENTION_CHOICES, "archive"] as CritiqueRetention[]).map((r) => (
        <option key={String(r)} value={String(r)}>
          {retentionLabel(r, courseDays)}
        </option>
      ))}
    </select>
  );
}

/**
 * Upload a critique recording and pick a finished transcript — the Phase 1
 * front of the transcript path (docs/critique-audio-grading.md). The audio is
 * transcribed by whichever worker is online; this polls while anything is
 * waiting, so the professor can leave the dialog open and watch.
 */
export function CritiqueRecordings({ assignmentId, onUse }: { assignmentId: number; onUse: (json: string, title: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [sessions, setSessions] = useState<CritiqueSessionRow[] | null>(null);
  const [workers, setWorkers] = useState<CritiqueWorkerRow[]>([]);
  const [courseDays, setCourseDays] = useState<number | null>(30);
  const [retention, setRetention] = useState<CritiqueRetention>("course");
  const [uploading, setUploading] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await listCritiqueSessions(assignmentId);
      setSessions(r.sessions);
      setWorkers(r.workers);
      setCourseDays(r.courseRetentionDays);
    } catch (err) {
      setSessions((prev) => prev ?? []);
      toast.error(err instanceof Error ? err.message : "Couldn't load recordings.");
    }
  }, [assignmentId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const waiting = sessions?.some((s) => s.status === "queued" || s.status === "transcribing") ?? false;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [waiting, refresh]);

  function upload(file: File) {
    // XMLHttpRequest rather than fetch, for upload progress on a recording that can be a GB.
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/assignments/${assignmentId}/critique-audio`);
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    xhr.setRequestHeader("x-retention", String(retention));
    xhr.upload.onprogress = (e) => e.lengthComputable && setUploading(e.loaded / e.total);
    xhr.onload = () => {
      setUploading(null);
      if (xhr.status === 200) {
        toast.success("Uploaded. Transcription is queued.");
        refresh();
      } else {
        let message = "Upload failed.";
        try {
          message = (JSON.parse(xhr.responseText) as { error?: string }).error ?? message;
        } catch {}
        toast.error(xhr.status === 401 ? "Your session expired — sign in again and retry." : message);
      }
    };
    xhr.onerror = () => {
      setUploading(null);
      toast.error("Upload failed — check the connection and try again.");
    };
    setUploading(0);
    xhr.send(file);
  }

  async function act(id: number, fn: () => Promise<void>) {
    setBusy(id);
    try {
      await fn();
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setBusy(null);
    }
  }

  async function use(s: CritiqueSessionRow) {
    setBusy(s.id);
    try {
      onUse(await getCritiqueTranscript(s.id), s.title);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't load the transcript.");
    } finally {
      setBusy(null);
    }
  }

  const days = retention === "course" ? courseDays : retention === "archive" ? null : retention;
  const online = workers.filter((w) => w.transcriber);

  return (
    <section className="space-y-3">
      <div className="space-y-2">
        <p className="text-sm font-medium">Upload a recording</p>
        <p className="text-xs text-muted-foreground leading-relaxed">
          The recording is transcribed on a BYU machine, never a cloud service, with the roster&apos;s first names as
          hints. It stays on the grader server only as long as you choose here.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept={AUDIO_ACCEPT}
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) upload(file);
            }}
          />
          <Button size="sm" disabled={uploading !== null} onClick={() => fileRef.current?.click()}>
            {uploading !== null ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Upload className="mr-2 h-3.5 w-3.5" />}
            {uploading !== null ? `Uploading ${Math.round(uploading * 100)}%` : "Choose recording"}
          </Button>
          <span className="text-xs text-muted-foreground">Keep audio:</span>
          <RetentionSelect value={retention} courseDays={courseDays} onChange={setRetention} disabled={uploading !== null} />
        </div>
        <p className="text-xs text-muted-foreground">
          {days === null
            ? "Audio will be deleted when the course is archived."
            : `Audio will be deleted on ${dateFmt.format(plusDays(days))}.`}{" "}
          The transcript is kept.
        </p>
        <p className={`text-xs ${online.length ? "text-muted-foreground" : "text-amber-600"}`}>
          {online.length
            ? `Transcription runs on ${online.map((w) => `${w.name} (${w.transcriber}${w.healthy ? "" : ", unhealthy"})`).join(", ")}.`
            : "No transcription worker is online. Recordings wait in the queue and start when one connects."}
        </p>
      </div>

      {sessions === null ? (
        <p className="text-xs text-muted-foreground">Loading recordings…</p>
      ) : sessions.length > 0 ? (
        <div className="rounded-lg border border-border divide-y divide-border">
          {sessions.map((s) => (
            <div key={s.id} className="px-3 py-2.5 text-sm space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium truncate max-w-[18rem]" title={s.title}>
                  {s.title}
                </span>
                <span className="text-xs text-muted-foreground">
                  {dateFmt.format(sqlDate(s.createdAt))}
                  {s.duration ? ` · ${formatTime(s.duration)}` : ""}
                </span>
                <span className="ml-auto flex items-center gap-1.5">
                  {s.status === "transcribed" && (
                    <Button size="sm" disabled={busy === s.id} onClick={() => use(s)}>
                      Use this transcript
                    </Button>
                  )}
                  {s.status === "failed" && s.audio.present && (
                    <Button size="sm" variant="outline" disabled={busy === s.id} onClick={() => act(s.id, () => retryCritiqueTranscription(s.id))}>
                      <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                      Retry
                    </Button>
                  )}
                  {s.audio.present && (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Delete audio now"
                      disabled={busy === s.id}
                      onClick={() => {
                        if (confirm(`Delete the audio of “${s.title}” now?${s.hasTranscript ? " The transcript is kept." : " It hasn't been transcribed yet."}`))
                          act(s.id, () => deleteCritiqueAudio(s.id));
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    title="Remove this recording and its transcript"
                    disabled={busy === s.id}
                    onClick={() => {
                      if (confirm(`Remove “${s.title}” and its transcript? Feedback you've already saved is not affected.`))
                        act(s.id, () => deleteCritiqueSession(s.id));
                    }}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </span>
              </div>
              <SessionStatus s={s} online={online.length > 0} />
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {s.audio.present ? (
                  <>
                    <span>
                      {s.audio.deleteAt ? `Audio kept until ${dateFmt.format(new Date(s.audio.deleteAt))}` : "Audio kept until the course is archived"}
                    </span>
                    <RetentionSelect
                      value={s.audio.retention}
                      courseDays={courseDays}
                      disabled={busy === s.id}
                      onChange={(r) => act(s.id, () => setCritiqueSessionRetention(s.id, r))}
                    />
                  </>
                ) : (
                  <span>{s.audio.purgedAt ? `Audio deleted on ${dateFmt.format(sqlDate(s.audio.purgedAt))}` : "No audio"}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function SessionStatus({ s, online }: { s: CritiqueSessionRow; online: boolean }) {
  if (s.status === "transcribed") {
    return <p className="text-xs text-muted-foreground">Transcribed{s.transcriber ? ` · ${s.transcriber}` : ""}</p>;
  }
  if (s.status === "failed") return <p className="text-xs text-destructive">{s.error ?? "Transcription failed."}</p>;
  if (s.status === "uploading") return <p className="text-xs text-muted-foreground">Uploading…</p>;
  if (s.status === "queued") {
    return (
      <p className="text-xs text-muted-foreground">
        Waiting for a worker{online ? "…" : " — none is online right now."}
        {s.job?.message ? ` ${s.job.message}` : ""}
      </p>
    );
  }
  const pct = Math.round((s.job?.progress ?? 0) * 100);
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">
        <Loader2 className="inline mr-1 h-3 w-3 animate-spin" />
        {s.job?.message ?? "Transcribing"} · {pct}%
      </p>
      <div className="h-1 rounded bg-secondary overflow-hidden">
        <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
