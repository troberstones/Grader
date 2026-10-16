"use client";

import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { previewCritiqueRetention, setCritiqueSettings } from "@/actions/critique-sessions";
import { RETENTION_CHOICES } from "@/lib/inference/retention";

/**
 * The course's settings for recorded critiques (docs/critique-audio-grading.md):
 * how long audio is kept, and words to help transcription. Each recording can
 * override the retention when it's uploaded.
 */
export function CritiqueSettings({ courseId, retentionDays, vocabulary }: { courseId: number; retentionDays: number | null; vocabulary: string }) {
  const [days, setDays] = useState<number | null>(retentionDays);
  const [vocab, setVocab] = useState(vocabulary);
  const [saved, setSaved] = useState({ days: retentionDays, vocab: vocabulary });
  const [saving, setSaving] = useState(false);
  const dirty = days !== saved.days || vocab !== saved.vocab;

  async function save() {
    setSaving(true);
    try {
      if (days !== saved.days) {
        const n = await previewCritiqueRetention(courseId, days);
        if (n > 0 && !confirm(`${n} recording${n === 1 ? "'s" : "s'"} audio will be deleted at the next nightly sweep. Their transcripts are kept. Save?`)) return;
      }
      await setCritiqueSettings(courseId, { retentionDays: days, vocabulary: vocab });
      setSaved({ days, vocab });
      toast.success("Saved.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-10 rounded-xl border p-4 space-y-3 max-w-2xl">
      <div>
        <h3 className="text-sm font-semibold">Critique recordings</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          For recorded critiques uploaded through Ingest comments. Transcripts are kept with the grades; audio is deleted
          on schedule.
        </p>
      </div>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Delete audio
        <select
          value={days === null ? "archive" : String(days)}
          onChange={(e) => setDays(e.target.value === "archive" ? null : Number(e.target.value))}
          className="rounded-md border border-border bg-input px-2 py-1 text-sm"
        >
          {RETENTION_CHOICES.map((d) => (
            <option key={d} value={d}>
              {d} days after upload
            </option>
          ))}
          {days !== null && !(RETENTION_CHOICES as readonly number[]).includes(days) && <option value={days}>{days} days after upload</option>}
          <option value="archive">when the course is archived</option>
        </select>
      </label>
      <div className="space-y-1">
        <p className="text-sm">Words to help transcription</p>
        <Textarea
          value={vocab}
          onChange={(e) => setVocab(e.target.value)}
          rows={2}
          placeholder="subsurface scattering, Arnold, Houdini, displacement"
          className="text-sm"
        />
        <p className="text-xs text-muted-foreground">Comma-separated. Given to Whisper after the roster&apos;s first names.</p>
      </div>
      <Button size="sm" disabled={!dirty || saving} onClick={save}>
        Save
      </Button>
    </div>
  );
}
