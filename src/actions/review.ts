"use server";

import path from "path";
import { and, asc, count, eq, gt, isNull, max, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { assignments, reviewMedia, reviewPrefs, reviewStrokes, submissions } from "@/db/schema";
import { ingestFile, slideOf } from "@grader/art-review/server";
import type { FrameMarker, ReviewItem } from "@grader/art-review";
import { requireCapability } from "@/lib/auth/require";
import { GLOBAL } from "@/lib/auth/roles";
import { assignmentResource, submissionResource } from "@/lib/auth/resource-lookup";
import { publishIngestProgress } from "@/lib/ingest-progress";
import { buildReviewItems } from "@/lib/review-items";
import { Semaphore } from "@/lib/semaphore";

/**
 * Server side of ReviewDataAdapter.
 *
 * Item ids are `sub:{submissionId}` so a stroke stays attached to a file even
 * if the playlist is reordered or the student uploads more work.
 */

export type StoredStrokeRow = {
  id: number;
  seq: number;
  localId: string;
  frameIn: number;
  frameOut: number;
  authorId: string;
  b: string;
  createdAt: string;
};

const REVIEW_DIR = "storage/review";

/**
 * `sub:{submissionId}` → submissionId (items are built in
 * src/lib/review-items.ts) — every itemId-keyed action gates on this
 * submission's course.
 */
function parseItemId(itemId: string): number | null {
  const m = /^sub:(\d+)$/.exec(itemId);
  return m ? Number(m[1]) : null;
}

export async function parseContext(contextId: string): Promise<{ assignmentId: number; studentId: number }> {
  const m = /^assignment:(\d+):student:(\d+)$/.exec(contextId);
  if (!m) throw new Error(`bad context id: ${contextId}`);
  return { assignmentId: Number(m[1]), studentId: Number(m[2]) };
}

// ── Ingest ────────────────────────────────────────────────────────────────────

// Ingest state lives on globalThis, not in module scope: Next.js can load
// this module more than once — once for route handlers (the upload routes'
// after() ingest) and once for server actions (the review page) — and each
// copy would get its own map. That is how one upload got transcoded twice at
// the same moment into the same proxy file, leaving it undecodable.
type IngestState = {
  inFlight: Map<number, Promise<void>>;
  limiter: Semaphore;
  attempts: Map<number, { count: number; lastAttemptAt: number }>;
};
const ingestState: IngestState = ((globalThis as { __graderIngest?: IngestState }).__graderIngest ??= {
  inFlight: new Map(),
  limiter: new Semaphore(2),
  attempts: new Map(),
});

// So two tabs opening the same student don't transcode twice.
const inFlight = ingestState.inFlight;

// Caps how many ffmpeg processes run at once, process-wide — a review page
// for a student with a dozen submissions used to fire a dozen transcodes in
// parallel via Promise.all in listReviewItems(); everything still kicks off
// together, but only this many actually run ffmpeg at a time, the rest queue.
const transcodeLimiter = ingestState.limiter;

// Backoff for a submission whose ingest keeps failing (ffmpeg missing, disk
// full, SIGTERM mid-deploy, etc.) — without this, every review-page open
// re-runs the failed transcode forever. Not persisted: a process restart
// resets the budget, which is fine (the schema has no column for it and this
// is explicitly allowed to live in memory per the task) and just means a
// deploy gives failed ingests one fresh attempt.
const MAX_AUTO_INGEST_ATTEMPTS = 3;
const MIN_INGEST_RETRY_INTERVAL_MS = 5 * 60 * 1000;
const ingestAttempts = ingestState.attempts;

/**
 * Produce web-safe derivatives for a submission if they don't exist yet.
 *
 * Idempotent and cheap on the second call — the expensive work is guarded by
 * the presence of review_media rows, not by re-running ffmpeg.
 *
 * A prior failure is retried automatically, but backed off: at most
 * MAX_AUTO_INGEST_ATTEMPTS attempts, no more often than every
 * MIN_INGEST_RETRY_INTERVAL_MS, so a permanently-broken upload doesn't burn
 * ffmpeg on every page open. `force` (used by retryIngest, the manual "Retry
 * processing" path) bypasses both limits for a single attempt.
 */
export async function ensureIngested(submissionId: number, opts?: { force?: boolean }): Promise<void> {
  await requireCapability("roster.view", await submissionResource(submissionId));
  const existing = await db
    .select({ id: reviewMedia.id })
    .from(reviewMedia)
    .where(and(eq(reviewMedia.submissionId, submissionId), eq(reviewMedia.status, "ready")))
    .limit(1);
  if (existing.length > 0) return;

  const running = inFlight.get(submissionId);
  if (running) return running;

  const force = opts?.force ?? false;
  if (force) {
    ingestAttempts.delete(submissionId);
  } else {
    const state = ingestAttempts.get(submissionId);
    if (state) {
      if (state.count >= MAX_AUTO_INGEST_ATTEMPTS) return;
      if (Date.now() - state.lastAttemptAt < MIN_INGEST_RETRY_INTERVAL_MS) return;
    }
  }

  const job = (async () => {
    const rows = await db.select().from(submissions).where(eq(submissions.id, submissionId));
    const sub = rows[0];
    if (!sub) return;

    // A retry starts here — clear the prior failed row(s) so a success
    // doesn't leave a stale failure sitting alongside the new ready rows
    // (buildReviewItems already prefers ready over failed, but there's no
    // reason to keep the dead row around either).
    await db
      .delete(reviewMedia)
      .where(and(eq(reviewMedia.submissionId, submissionId), eq(reviewMedia.status, "failed")));

    const absolute = path.join(process.cwd(), sub.filePath);
    const outDir = path.join(process.cwd(), REVIEW_DIR, String(sub.assignmentId), String(sub.studentId));
    const baseName = `s${submissionId}`;

    try {
      const result = await transcodeLimiter.run(() =>
        ingestFile(absolute, sub.fileName, {
          outDir,
          baseName,
          maxWidth: 1920,
          allIntra: true,
          onProgress: (stage, pct) => publishIngestProgress(submissionId, stage, pct),
        }),
      );

      const relative = (p: string) => path.relative(process.cwd(), p);

      const warnings = result.warnings.join("; ") || null;
      const rows =
        result.derivatives.length === 0
          ? // PDFs render client-side, so there is nothing on disk to register —
            // but the item still needs a row to carry its page count.
            [{ variant: "original", idx: 0, path: sub.filePath, mime: sub.fileType } as const]
          : result.derivatives.map((d) => ({ ...d, path: relative(d.path) }));

      db.transaction((tx) => {
        // The in-memory guard above covers one server process; this covers
        // anything it misses. Whoever registers first wins, and a late
        // duplicate run adds nothing — above all, it must not remap the
        // strokes a second time.
        const already = tx
          .select({ id: reviewMedia.id })
          .from(reviewMedia)
          .where(and(eq(reviewMedia.submissionId, submissionId), eq(reviewMedia.status, "ready")))
          .limit(1)
          .all();
        if (already.length > 0) return;

        for (const d of rows) {
          tx.insert(reviewMedia).values({
            submissionId,
            variant: d.variant,
            idx: d.idx,
            path: d.path,
            mime: d.mime,
            kind: result.kind,
            width: ("width" in d ? d.width : undefined) ?? result.width,
            height: ("height" in d ? d.height : undefined) ?? result.height,
            frameCount: ("frameCount" in d ? d.frameCount : undefined) ?? result.frameCount,
            fps: ("fps" in d ? d.fps : undefined) ?? result.fps,
            duration: ("duration" in d ? d.duration : undefined) ?? result.duration,
            colorPrimaries: "colorPrimaries" in d ? d.colorPrimaries : undefined,
            colorTransfer: "colorTransfer" in d ? d.colorTransfer : undefined,
            status: "ready",
            warnings,
          }).run();
        }

        if (result.slideStarts) {
          // A video that turned out to be a slideshow: any strokes already on
          // it were drawn against an earlier video ingest (re-ingest only
          // runs when no ready media exists), so their frame numbers are
          // video frames. Move each onto the slide that frame showed.
          const starts = result.slideStarts;
          const strokes = tx
            .select({ id: reviewStrokes.id, frameIn: reviewStrokes.frameIn, frameOut: reviewStrokes.frameOut })
            .from(reviewStrokes)
            .where(eq(reviewStrokes.itemId, `sub:${submissionId}`))
            .all();
          for (const st of strokes) {
            tx.update(reviewStrokes)
              .set({ frameIn: slideOf(st.frameIn, starts), frameOut: slideOf(st.frameOut, starts) })
              .where(eq(reviewStrokes.id, st.id))
              .run();
          }
        } else if (result.fps || result.frameCount) {
          // Backfill the columns the old review page reads, now that they are
          // known authoritatively rather than guessed by the browser after
          // playback. Skipped for a slideshow, whose submission row should keep
          // describing the video file it actually is.
          tx.update(submissions)
            .set({
              fps: result.fps ?? undefined,
              frameCount: result.frameCount ?? undefined,
              duration: result.duration ?? undefined,
            })
            .where(eq(submissions.id, submissionId))
            .run();
        }
      });

      // A clean run means whatever backoff state was tracked no longer
      // applies — the next failure (if any) starts its own fresh budget.
      ingestAttempts.delete(submissionId);
    } catch (e) {
      await db.insert(reviewMedia).values({
        submissionId,
        variant: "original",
        idx: 0,
        path: sub.filePath,
        mime: sub.fileType,
        kind: sub.mediaType === "video" ? "video" : "still",
        status: "failed",
        warnings: e instanceof Error ? e.message : String(e),
      });
      const prev = ingestAttempts.get(submissionId);
      ingestAttempts.set(submissionId, { count: (prev?.count ?? 0) + 1, lastAttemptAt: Date.now() });
    }
  })().finally(() => inFlight.delete(submissionId));

  inFlight.set(submissionId, job);
  return job;
}

/**
 * Manual "Retry processing" path: bypasses the auto-retry attempt cap and
 * backoff window for one immediate attempt. Same authorization and the same
 * no-op-if-already-ready behavior as ensureIngested() — this is just a way
 * to say "try again now" once the professor has fixed whatever caused a
 * failure (installed ffmpeg, freed disk, re-uploaded, etc.) without waiting
 * out the backoff window or restarting the server.
 */
export async function retryIngest(submissionId: number): Promise<void> {
  await requireCapability("course.edit", await submissionResource(submissionId));
  return ensureIngested(submissionId, { force: true });
}

// ── Playlist ──────────────────────────────────────────────────────────────────

/**
 * Who has any work for this assignment, read fresh. The student-stepping
 * buttons call it on every click: a list captured when the page loaded goes
 * stale the moment anyone uploads, and the buttons then skip or stop at
 * students who do have artwork.
 */
export async function studentIdsWithWork(assignmentId: number): Promise<number[]> {
  await requireCapability("roster.view", await assignmentResource(assignmentId));
  const rows = await db
    .selectDistinct({ studentId: submissions.studentId })
    .from(submissions)
    .where(eq(submissions.assignmentId, assignmentId));
  return rows.map((r) => r.studentId);
}

export async function listReviewItems(contextId: string): Promise<ReviewItem[]> {
  const { assignmentId, studentId } = await parseContext(contextId);
  await requireCapability("roster.view", await assignmentResource(assignmentId));

  const subs = await db
    .select()
    .from(submissions)
    .where(and(eq(submissions.assignmentId, assignmentId), eq(submissions.studentId, studentId)))
    .orderBy(asc(submissions.id));

  await Promise.all(subs.map((s) => ensureIngested(s.id).catch(() => {})));

  return buildReviewItems(subs);
}

// ── Comparing against another assignment ─────────────────────────────────────

/**
 * Other assignments in the same course where this student has work, for the
 * "compare with" picker — how they did last time, next to how they did now.
 */
export async function comparableAssignments(
  contextId: string,
): Promise<{ id: number; name: string; files: number }[]> {
  const { assignmentId, studentId } = await parseContext(contextId);
  const resource = await assignmentResource(assignmentId);
  await requireCapability("roster.view", resource);
  if (resource.kind !== "assignment") return [];

  return db
    .select({ id: assignments.id, name: assignments.name, files: count(submissions.id) })
    .from(assignments)
    .innerJoin(submissions, eq(submissions.assignmentId, assignments.id))
    .where(
      and(
        eq(assignments.courseId, resource.courseId),
        ne(assignments.id, assignmentId),
        eq(submissions.studentId, studentId),
      ),
    )
    .groupBy(assignments.id)
    .orderBy(asc(assignments.sortOrder), asc(assignments.id));
}

/**
 * The student's files from `otherAssignmentId`, ready to append to the
 * playlist as reference: labelled with the assignment, grouped so the rail
 * can pair them with the work under review, and read-only so Remove never
 * reaches into another assignment from here. Notes on them still save to
 * their own submission, as they would from that assignment's page.
 */
export async function listComparisonItems(
  contextId: string,
  otherAssignmentId: number,
): Promise<ReviewItem[]> {
  const { assignmentId, studentId } = await parseContext(contextId);
  const here = await assignmentResource(assignmentId);
  const there = await assignmentResource(otherAssignmentId);
  await requireCapability("roster.view", here);
  await requireCapability("roster.view", there);
  // Same course only: the picker never offers anything else, and the context
  // must not become a way to read across courses.
  if (here.kind !== "assignment" || there.kind !== "assignment" || here.courseId !== there.courseId) {
    return [];
  }

  const [other] = await db
    .select({ name: assignments.name })
    .from(assignments)
    .where(eq(assignments.id, otherAssignmentId));
  if (!other) return [];

  const subs = await db
    .select()
    .from(submissions)
    .where(and(eq(submissions.assignmentId, otherAssignmentId), eq(submissions.studentId, studentId)))
    .orderBy(asc(submissions.id));

  await Promise.all(subs.map((s) => ensureIngested(s.id).catch(() => {})));

  const items = await buildReviewItems(subs);
  return items.map((it) => ({
    ...it,
    label: `${other.name} · ${it.label}`,
    group: other.name,
    readOnly: true,
  }));
}

// ── Strokes ───────────────────────────────────────────────────────────────────

export async function getStrokes(
  itemId: string,
  sinceSeq?: number,
): Promise<{ strokes: StoredStrokeRow[]; deleted: number[]; head: number }> {
  const submissionId = parseItemId(itemId);
  await requireCapability("roster.view", submissionId !== null ? await submissionResource(submissionId) : GLOBAL);
  const base = and(
    eq(reviewStrokes.itemId, itemId),
    sinceSeq ? gt(reviewStrokes.seq, sinceSeq) : undefined,
  );

  const rows = await db
    .select()
    .from(reviewStrokes)
    .where(and(base, isNull(reviewStrokes.deletedAt)))
    .orderBy(asc(reviewStrokes.seq));

  const removed = sinceSeq
    ? await db
        .select({ id: reviewStrokes.id })
        .from(reviewStrokes)
        .where(and(eq(reviewStrokes.itemId, itemId), sql`${reviewStrokes.deletedAt} IS NOT NULL`))
    : [];

  const headRow = await db
    .select({ head: max(reviewStrokes.seq) })
    .from(reviewStrokes)
    .where(eq(reviewStrokes.itemId, itemId));

  return {
    strokes: rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      localId: r.localId,
      frameIn: r.frameIn,
      frameOut: r.frameOut,
      authorId: r.authorId,
      b: Buffer.from(r.data as Buffer).toString("base64"),
      createdAt: r.createdAt,
    })),
    deleted: removed.map((r) => r.id),
    head: headRow[0]?.head ?? 0,
  };
}

export async function appendStrokes(
  itemId: string,
  strokes: { localId: string; frameIn: number; frameOut: number; authorId: string; b: string }[],
): Promise<StoredStrokeRow[]> {
  const submissionId = parseItemId(itemId);
  await requireCapability("annotation.write", submissionId !== null ? await submissionResource(submissionId) : GLOBAL);
  if (strokes.length === 0) return [];

  const headRow = await db
    .select({ head: max(reviewStrokes.seq) })
    .from(reviewStrokes)
    .where(eq(reviewStrokes.itemId, itemId));
  let seq = headRow[0]?.head ?? 0;

  const out: StoredStrokeRow[] = [];
  for (const s of strokes) {
    seq += 1;
    const data = Buffer.from(s.b, "base64");
    try {
      const inserted = await db
        .insert(reviewStrokes)
        .values({
          itemId,
          seq,
          localId: s.localId,
          frameIn: s.frameIn,
          frameOut: s.frameOut,
          authorId: s.authorId,
          data,
        })
        .returning();
      const row = inserted[0];
      out.push({
        id: row.id,
        seq: row.seq,
        localId: row.localId,
        frameIn: row.frameIn,
        frameOut: row.frameOut,
        authorId: row.authorId,
        b: s.b,
        createdAt: row.createdAt,
      });
    } catch {
      // Unique (item_id, local_id) — a retried save is not a new stroke.
      const existing = await db
        .select()
        .from(reviewStrokes)
        .where(and(eq(reviewStrokes.itemId, itemId), eq(reviewStrokes.localId, s.localId)));
      if (existing[0]) {
        out.push({
          id: existing[0].id,
          seq: existing[0].seq,
          localId: existing[0].localId,
          frameIn: existing[0].frameIn,
          frameOut: existing[0].frameOut,
          authorId: existing[0].authorId,
          b: s.b,
          createdAt: existing[0].createdAt,
        });
      }
      seq -= 1;
    }
  }
  return out;
}

/** Soft delete keeps `seq` monotonic, so every peer's sync cursor stays valid. */
export async function deleteStrokes(itemId: string, ids: number[]): Promise<void> {
  const submissionId = parseItemId(itemId);
  await requireCapability("annotation.write", submissionId !== null ? await submissionResource(submissionId) : GLOBAL);
  if (ids.length === 0) return;
  for (const id of ids) {
    await db
      .update(reviewStrokes)
      .set({ deletedAt: sql`(datetime('now'))` })
      .where(and(eq(reviewStrokes.id, id), eq(reviewStrokes.itemId, itemId)));
  }
}

/** Timeline ticks straight from the index — no stroke bodies decoded. */
export async function getMarkers(itemId: string): Promise<FrameMarker[]> {
  const submissionId = parseItemId(itemId);
  await requireCapability("roster.view", submissionId !== null ? await submissionResource(submissionId) : GLOBAL);
  const rows = await db
    .select({
      frameIn: reviewStrokes.frameIn,
      frameOut: max(reviewStrokes.frameOut),
      count: sql<number>`count(*)`,
    })
    .from(reviewStrokes)
    .where(and(eq(reviewStrokes.itemId, itemId), isNull(reviewStrokes.deletedAt)))
    .groupBy(reviewStrokes.frameIn)
    .orderBy(asc(reviewStrokes.frameIn));

  return rows.map((r) => ({
    frameIn: r.frameIn,
    frameOut: r.frameOut ?? r.frameIn,
    count: Number(r.count),
  }));
}

// ── Preferences ───────────────────────────────────────────────────────────────

export async function savePrefs(contextId: string, prefs: Record<string, unknown>): Promise<void> {
  const { assignmentId } = await parseContext(contextId);
  await requireCapability("annotation.write", await assignmentResource(assignmentId));
  await db
    .insert(reviewPrefs)
    .values({ contextId, data: JSON.stringify(prefs) })
    .onConflictDoUpdate({
      target: reviewPrefs.contextId,
      set: { data: JSON.stringify(prefs), updatedAt: sql`(datetime('now'))` },
    });
}

export async function loadPrefs(contextId: string): Promise<Record<string, unknown> | null> {
  const { assignmentId } = await parseContext(contextId);
  await requireCapability("course.view", await assignmentResource(assignmentId));
  const rows = await db.select().from(reviewPrefs).where(eq(reviewPrefs.contextId, contextId));
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].data) as Record<string, unknown>;
  } catch {
    return null;
  }
}
