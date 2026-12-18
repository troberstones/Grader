#!/usr/bin/env node
/**
 * Issues and revokes tokens for inference workers — the machines that
 * transcribe critique recordings and run the local model (see
 * docs/critique-audio-grading.md). Run on the grader host. A token is shown
 * once and only its SHA-256 is stored; put it in the worker's config.yaml
 * as grader.worker_token.
 *
 *   node scripts/inference-worker.mjs add <name>      # e.g. vm-5090, chris-mac
 *   node scripts/inference-worker.mjs list
 *   node scripts/inference-worker.mjs revoke <name>
 *   npm run worker -- add vm-5090
 */
import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

const dbPath = process.env.DB_PATH || path.join(process.cwd(), "storage", "grader.db");
const [command, name] = process.argv.slice(2);
const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");

const sqlNow = () => new Date().toISOString().replace("T", " ").slice(0, 19);

try {
  if (command === "add" && name) {
    if (!/^[\w.-]{1,40}$/.test(name)) throw new Error("Use letters, digits, '.', '-' or '_' (at most 40) for the name.");
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(token, "utf8").digest("hex");
    const existing = db.prepare("SELECT id, revoked_at FROM inference_workers WHERE name = ?").get(name);
    if (existing && !existing.revoked_at) throw new Error(`A worker named ${name} already exists. Revoke it first to issue a new token.`);
    if (existing) db.prepare("UPDATE inference_workers SET token_hash = ?, revoked_at = NULL, healthy = 0, capabilities = NULL WHERE id = ?").run(hash, existing.id);
    else db.prepare("INSERT INTO inference_workers (name, token_hash) VALUES (?, ?)").run(name, hash);
    console.log(`Worker ${name} added. Its token (shown once — put it in the worker's config.yaml):\n\n  ${token}\n`);
  } else if (command === "list") {
    const rows = db.prepare("SELECT name, healthy, health_detail, last_seen_at, revoked_at, capabilities FROM inference_workers ORDER BY name").all();
    if (rows.length === 0) console.log("No workers yet. Add one with: node scripts/inference-worker.mjs add <name>");
    for (const r of rows) {
      const state = r.revoked_at ? `revoked ${r.revoked_at}` : r.last_seen_at ? `last seen ${r.last_seen_at} UTC${r.healthy ? "" : " (unhealthy)"}` : "never connected";
      const caps = r.capabilities ? JSON.parse(r.capabilities) : {};
      const what = [caps.transcribe && `transcribe (${caps.transcribe.device}, ${caps.transcribe.backend})`, caps.chat && `chat: ${Object.keys(caps.chat.models).join(", ")}`].filter(Boolean).join("; ");
      console.log(`${r.name}: ${state}${what ? ` — ${what}` : ""}${r.health_detail ? `\n    ${r.health_detail}` : ""}`);
    }
  } else if (command === "revoke" && name) {
    const res = db.prepare("UPDATE inference_workers SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(sqlNow(), name);
    if (res.changes === 0) throw new Error(`No active worker named ${name}.`);
    // Its leases go back in the queue at once rather than waiting to lapse.
    db.prepare(
      `UPDATE inference_jobs SET status = 'queued', worker_id = NULL, lease_until = NULL
       WHERE status = 'leased' AND worker_id = (SELECT id FROM inference_workers WHERE name = ?)`,
    ).run(name);
    console.log(`Worker ${name} revoked. Its token no longer works.`);
  } else {
    console.log("Usage: node scripts/inference-worker.mjs add <name> | list | revoke <name>");
    process.exitCode = 1;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  db.close();
}
