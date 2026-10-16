// node --test — see package.json's "test:purge".
//
// A scratch DB and storage tree per test, so this never touches the real
// storage/. The CASES match src/lib/inference/retention.test.ts, which checks
// the app's own `audioDue` against them: the sweep and the "Audio will be
// deleted on …" the professor sees have to agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { migrate } from "../scripts/lib/migrations.mjs";
import { clearOldJobs, findDueAudio, purgeDueAudio } from "../scripts/purge-critique-audio.mjs";

const DRIZZLE_DIR = path.join(import.meta.dirname, "..", "drizzle");
const NOW = new Date("2026-10-16T12:00:00Z");
const CASES = [
  { name: "inside its 30 days", createdAt: "2026-09-20 12:00:00", days: 30, archived: false, due: false },
  { name: "past its 30 days", createdAt: "2026-09-15 12:00:00", days: 30, archived: false, due: true },
  { name: "exactly at its 30 days", createdAt: "2026-09-16 12:00:00", days: 30, archived: false, due: true },
  { name: "kept until archived, course active", createdAt: "2025-01-01 00:00:00", days: null, archived: false, due: false },
  { name: "kept until archived, course archived", createdAt: "2026-10-15 00:00:00", days: null, archived: true, due: true },
  { name: "inside its days but the course is archived", createdAt: "2026-10-15 00:00:00", days: 90, archived: true, due: true },
];

function scratch() {
  const root = mkdtempSync(path.join(tmpdir(), "purge-critique-"));
  const dbPath = path.join(root, "test.db");
  migrate(dbPath, { drizzleDir: DRIZZLE_DIR });
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  return { root, db, cleanup: () => (db.close(), rmSync(root, { recursive: true, force: true })) };
}

/** One course and recording per case; `override` puts the days on the recording instead of the course. */
function addRecording(db, root, c, { override = false } = {}) {
  const { id: courseId } = db
    .prepare("INSERT INTO courses (name, code, year, term, archived, critique_audio_retention_days) VALUES ('C', 'ART 1', 2026, 'fall', ?, ?) RETURNING id")
    .get(c.archived ? 1 : 0, override ? 365 : c.days);
  const { id: assignmentId } = db.prepare("INSERT INTO assignments (course_id, name, points_possible) VALUES (?, 'A', 10) RETURNING id").get(courseId);
  const { id } = db
    .prepare(
      `INSERT INTO critique_sessions (assignment_id, title, status, audio_path, audio_retention_override, audio_retention_days, created_at)
       VALUES (?, ?, 'transcribed', 'pending', ?, ?, ?) RETURNING id`,
    )
    .get(assignmentId, c.name, override ? 1 : 0, override ? c.days : null, c.createdAt);
  const rel = `storage/critique-audio/${assignmentId}/${id}.m4a`;
  mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  writeFileSync(path.join(root, rel), "audio");
  db.prepare("UPDATE critique_sessions SET audio_path = ? WHERE id = ?").run(rel, id);
  return { id, abs: path.join(root, rel) };
}

for (const override of [false, true]) {
  test(`finds exactly the recordings that are due (retention on the ${override ? "recording" : "course"})`, () => {
    const { root, db, cleanup } = scratch();
    try {
      const rows = CASES.map((c) => ({ ...c, ...addRecording(db, root, c, { override }) }));
      const due = new Set(findDueAudio(db, NOW).map((r) => r.id));
      for (const r of rows) assert.equal(due.has(r.id), r.due, r.name);
    } finally {
      cleanup();
    }
  });
}

test("deletes the file, keeps the transcript, cancels waiting work and writes the audit log", () => {
  const { root, db, cleanup } = scratch();
  try {
    const keep = addRecording(db, root, CASES[0]);
    const gone = addRecording(db, root, CASES[1]);
    db.prepare("INSERT INTO critique_transcripts (session_id, data) VALUES (?, '{}')").run(gone.id);
    db.prepare("INSERT INTO inference_jobs (kind, critique_session_id, status) VALUES ('transcribe', ?, 'queued')").run(gone.id);

    assert.deepEqual(purgeDueAudio(db, root, { now: NOW, dryRun: true }), [gone.id]);
    assert.ok(existsSync(gone.abs), "a dry run deletes nothing");

    assert.deepEqual(purgeDueAudio(db, root, { now: NOW }), [gone.id]);
    assert.ok(!existsSync(gone.abs));
    assert.ok(existsSync(keep.abs));
    const s = db.prepare("SELECT audio_purged_at, status FROM critique_sessions WHERE id = ?").get(gone.id);
    assert.ok(s.audio_purged_at);
    assert.equal(s.status, "transcribed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM critique_transcripts").get().n, 1);
    assert.equal(db.prepare("SELECT status FROM inference_jobs").get().status, "cancelled");
    const audit = db.prepare("SELECT actor_email, action, target_id FROM audit_log").all();
    assert.deepEqual(audit, [{ actor_email: "system:critique-retention", action: "critique.audio_purge", target_id: gone.id }]);

    assert.deepEqual(purgeDueAudio(db, root, { now: NOW }), [], "already purged is not due again");
  } finally {
    cleanup();
  }
});

test("never deletes outside storage/critique-audio", () => {
  const { root, db, cleanup } = scratch();
  try {
    const r = addRecording(db, root, CASES[1]);
    const outside = path.join(root, "grader.db.important");
    writeFileSync(outside, "x");
    db.prepare("UPDATE critique_sessions SET audio_path = '../grader.db.important' WHERE id = ?").run(r.id);
    assert.deepEqual(purgeDueAudio(db, root, { now: NOW }), []);
    assert.ok(existsSync(outside));
  } finally {
    cleanup();
  }
});

test("clears abandoned chat jobs after a day and finished jobs after a month", () => {
  const { db, cleanup } = scratch();
  try {
    const add = db.prepare("INSERT INTO inference_jobs (kind, status, created_at) VALUES (?, ?, ?)");
    add.run("chat", "queued", "2026-10-16 06:00:00"); // hours old: kept
    add.run("chat", "leased", "2026-10-14 00:00:00"); // abandoned: cleared
    add.run("transcribe", "done", "2026-10-01 00:00:00"); // kept for estimates
    add.run("transcribe", "done", "2026-08-01 00:00:00"); // cleared
    add.run("transcribe", "queued", "2026-08-01 00:00:00"); // still waiting: kept
    assert.equal(clearOldJobs(db, { now: NOW }), 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inference_jobs").get().n, 3);
  } finally {
    cleanup();
  }
});
