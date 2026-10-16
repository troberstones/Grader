/**
 * How long critique audio is kept — docs/critique-audio-grading.md, "Privacy
 * and policy". The professor sets it per course and can override it per
 * recording. The clock starts at upload; null days means "until the course is
 * archived", and archiving always deletes it.
 *
 * The deletion itself is scripts/purge-critique-audio.mjs (a daily timer),
 * whose SQL has to agree with `audioDue` below: retention.test.ts and
 * test/purge-critique-audio.test.mjs check the same cases against each.
 */

// No server imports: the recordings panel uses RETENTION_CHOICES in the browser.

export const RETENTION_CHOICES = [7, 14, 30, 60, 90, 180, 365] as const;
export const DEFAULT_RETENTION_DAYS = 30;

/** The days that apply to one recording: its own override, or the course's. */
export function effectiveRetentionDays(
  session: { audioRetentionOverride: number; audioRetentionDays: number | null },
  course: { critiqueAudioRetentionDays: number | null },
): number | null {
  return session.audioRetentionOverride ? session.audioRetentionDays : course.critiqueAudioRetentionDays;
}

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) → Date. */
function fromSql(ts: string): Date {
  return new Date(ts.replace(" ", "T") + "Z");
}

/** When the audio is due for deletion, or null for "when the course is archived". */
export function audioDeleteAt(createdAt: string, days: number | null): Date | null {
  if (days === null) return null;
  const d = fromSql(createdAt);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

/** Would the next sweep delete this recording's audio? */
export function audioDue(createdAt: string, days: number | null, courseArchived: boolean, now = new Date()): boolean {
  if (courseArchived) return true;
  const at = audioDeleteAt(createdAt, days);
  return at !== null && at.getTime() <= now.getTime();
}

/** Validates a retention value from a client: a whole number of days in range, or null. */
export function parseRetentionDays(value: unknown): number | null {
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3650) throw new Error("Retention must be between 1 and 3650 days.");
  return n;
}
