#!/usr/bin/env node
/**
 * Deletes critique audio whose time is up — docs/critique-audio-grading.md,
 * "Privacy and policy". Run daily by grader-critique-purge.timer.
 *
 * A recording is due when its course is archived, or when its retention (the
 * recording's own override if it has one, else the course's
 * critique_audio_retention_days; NULL = until archived) has passed since
 * upload. That rule is also `audioDue` in src/lib/inference/retention.ts,
 * which the app uses for "Audio will be deleted on …" and the settings
 * preview; the two are checked against the same cases in
 * test/purge-critique-audio.test.mjs and retention.test.ts.
 *
 * Deleting audio removes the file and sets audio_purged_at. The transcript
 * stays: it's the record of why a grade was given. Each deletion is written
 * to audit_log. Also clears model jobs that are finished or abandoned, since
 * a chat job holds critique text.
 *
 *   node scripts/purge-critique-audio.mjs             # delete what's due
 *   node scripts/purge-critique-audio.mjs --dry-run   # list it, change nothing
 *   DB_PATH=... APP_DIR=... node scripts/purge-critique-audio.mjs
 */
import Database from "better-sqlite3";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AUDIO_DIR = path.join("storage", "critique-audio");

const sqlNow = (now) => now.toISOString().replace("T", " ").slice(0, 19);

export function findDueAudio(db, now = new Date()) {
  return db
    .prepare(
      `SELECT id, assignment_id AS assignmentId, audio_path AS audioPath, archived, days FROM (
         SELECT s.id, s.assignment_id, s.audio_path, s.created_at, c.archived,
                CASE WHEN s.audio_retention_override = 1 THEN s.audio_retention_days
                     ELSE c.critique_audio_retention_days END AS days
         FROM critique_sessions s
         JOIN assignments a ON a.id = s.assignment_id
         JOIN courses c ON c.id = a.course_id
         WHERE s.audio_path IS NOT NULL AND s.audio_purged_at IS NULL
       )
       WHERE archived = 1 OR (days IS NOT NULL AND datetime(created_at, '+' || days || ' days') <= datetime(?))
       ORDER BY id`,
    )
    .all(sqlNow(now));
}

export function purgeDueAudio(db, appDir, { now = new Date(), dryRun = false } = {}) {
  const due = findDueAudio(db, now);
  const root = path.resolve(appDir, AUDIO_DIR);
  const purged = [];
  for (const s of due) {
    const abs = path.resolve(appDir, s.audioPath);
    if (!abs.startsWith(root + path.sep)) {
      console.error(`  session ${s.id}: ${s.audioPath} is not under ${AUDIO_DIR}; skipped`);
      continue;
    }
    const reason = s.archived ? "course archived" : `kept ${s.days} days`;
    if (dryRun) {
      console.log(`  session ${s.id}: would delete ${s.audioPath} (${reason})`);
      purged.push(s.id);
      continue;
    }
    try {
      unlinkSync(abs);
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error(`  session ${s.id}: could not delete ${s.audioPath}: ${err.message}`);
        continue;
      }
    }
    const ts = sqlNow(now);
    db.transaction(() => {
      db.prepare(
        `UPDATE critique_sessions SET audio_purged_at = ?, updated_at = ?,
           status = CASE WHEN status IN ('queued', 'transcribing', 'uploading') THEN 'failed' ELSE status END,
           error = CASE WHEN status IN ('queued', 'transcribing', 'uploading') THEN 'The audio was deleted before it was transcribed.' ELSE error END
         WHERE id = ?`,
      ).run(ts, ts, s.id);
      db.prepare(
        `UPDATE inference_jobs SET status = 'cancelled', lease_until = NULL, finished_at = ?
         WHERE critique_session_id = ? AND status IN ('queued', 'leased')`,
      ).run(ts, s.id);
      db.prepare(
        `INSERT INTO audit_log (actor_id, actor_email, action, target_type, target_id, detail, created_at)
         VALUES (NULL, 'system:critique-retention', 'critique.audio_purge', 'critique_session', ?, ?, ?)`,
      ).run(s.id, JSON.stringify({ assignmentId: s.assignmentId, reason }), ts);
    })();
    console.log(`  session ${s.id}: deleted ${s.audioPath} (${reason})`);
    purged.push(s.id);
  }
  return purged;
}

/**
 * Chat jobs carry (name-redacted) critique text; the app deletes each once
 * it's read, so anything left is abandoned. Finished transcription jobs are
 * kept a month for "how long does a recording take" estimates.
 */
export function clearOldJobs(db, { now = new Date(), dryRun = false } = {}) {
  const dayAgo = sqlNow(new Date(now.getTime() - 24 * 3600 * 1000));
  const monthAgo = sqlNow(new Date(now.getTime() - 30 * 24 * 3600 * 1000));
  const where = `(kind = 'chat' AND created_at <= ?) OR (status IN ('done', 'failed', 'cancelled') AND created_at <= ?)`;
  if (dryRun) return db.prepare(`SELECT COUNT(*) AS n FROM inference_jobs WHERE ${where}`).get(dayAgo, monthAgo).n;
  return db.prepare(`DELETE FROM inference_jobs WHERE ${where}`).run(dayAgo, monthAgo).changes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const appDir = process.env.APP_DIR || process.cwd();
  const dbPath = process.env.DB_PATH || path.join(appDir, "storage", "grader.db");
  const dryRun = process.argv.includes("--dry-run");
  const db = new Database(dbPath);
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  try {
    console.log(`Critique audio retention sweep${dryRun ? " (dry run)" : ""}:`);
    const purged = purgeDueAudio(db, appDir, { dryRun });
    const jobs = clearOldJobs(db, { dryRun });
    console.log(`${dryRun ? "Would delete" : "Deleted"} ${purged.length} recording(s); ${dryRun ? "would clear" : "cleared"} ${jobs} old job(s).`);
  } finally {
    db.close();
  }
}
