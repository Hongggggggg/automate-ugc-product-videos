import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { nowIso, sha256 } from "./common.mjs";

const STATUSES = new Set(["drafted", "awaiting_approval", "queued", "running", "downloaded", "failed", "blocked"]);

function json(value) {
  return JSON.stringify(value ?? null);
}

function decode(row) {
  if (!row) return null;
  return { ...row, variant_no: Number(row.variant_no), attempts: Number(row.attempts), retry_generation: Number(row.retry_generation) };
}

export function openState(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS tasks (
      task_key TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      variant_no INTEGER NOT NULL,
      creative_signature TEXT NOT NULL,
      claim_ids_json TEXT NOT NULL,
      prompt_en TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      images_json TEXT NOT NULL,
      status TEXT NOT NULL,
      job_id TEXT,
      idempotency_key TEXT NOT NULL,
      output_file TEXT NOT NULL,
      error_code TEXT,
      error_message TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_generation INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tasks_batch_status ON tasks(batch_id, status);
    CREATE TABLE IF NOT EXISTS image_uploads (
      source_hash TEXT PRIMARY KEY,
      image_id TEXT NOT NULL,
      expires_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_key TEXT,
      event_type TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

export function initializeTasks(db, manifest) {
  const find = db.prepare("SELECT prompt_hash FROM tasks WHERE task_key = ?");
  const insert = db.prepare(`
    INSERT INTO tasks (task_key,batch_id,product_id,product_name,variant_no,creative_signature,claim_ids_json,prompt_en,prompt_hash,images_json,status,idempotency_key,output_file,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const task of manifest.tasks) {
      const promptHash = sha256(task.prompt_en);
      const existing = find.get(task.task_key);
      if (existing && existing.prompt_hash !== promptHash) throw new Error(`Immutable prompt changed for existing task ${task.task_key}`);
      if (!existing) {
        const idempotency = `ugc-${sha256(`${manifest.batch_id}:${task.task_key}:0`).slice(0, 40)}`;
        insert.run(task.task_key, manifest.batch_id, task.product_id, task.product_name, task.variant_no, task.creative_signature, json(task.claim_ids), task.prompt_en, promptHash, json(task.images), "awaiting_approval", idempotency, task.output_file, nowIso());
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function listTasks(db, batchId) {
  return db.prepare("SELECT * FROM tasks WHERE batch_id = ? ORDER BY product_id, variant_no").all(batchId).map(decode);
}

export function getTask(db, taskKey) {
  return decode(db.prepare("SELECT * FROM tasks WHERE task_key = ?").get(taskKey));
}

export function updateTask(db, taskKey, changes, eventType = "state_changed") {
  const allowed = new Set(["status", "job_id", "output_file", "error_code", "error_message", "attempts", "idempotency_key", "retry_generation"]);
  const entries = Object.entries(changes).filter(([key]) => allowed.has(key));
  if (changes.status && !STATUSES.has(changes.status)) throw new Error(`Invalid task status: ${changes.status}`);
  if (!entries.length) return getTask(db, taskKey);
  entries.push(["updated_at", nowIso()]);
  const sql = `UPDATE tasks SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE task_key = ?`;
  const result = db.prepare(sql).run(...entries.map(([, value]) => value ?? null), taskKey);
  if (!result.changes) throw new Error(`Unknown task_key: ${taskKey}`);
  addEvent(db, taskKey, eventType, changes);
  return getTask(db, taskKey);
}

export function addEvent(db, taskKey, eventType, details = {}) {
  db.prepare("INSERT INTO events (task_key,event_type,details_json,created_at) VALUES (?,?,?,?)").run(taskKey || null, eventType, json(details), nowIso());
}

export function latestEventTime(db, eventType) {
  return db.prepare("SELECT created_at FROM events WHERE event_type = ? ORDER BY id DESC LIMIT 1").get(eventType)?.created_at || null;
}

export function getUpload(db, sourceHash) {
  return db.prepare("SELECT * FROM image_uploads WHERE source_hash = ?").get(sourceHash) || null;
}

export function saveUpload(db, sourceHash, imageId, expiresAt = null) {
  db.prepare(`
    INSERT INTO image_uploads (source_hash,image_id,expires_at,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(source_hash) DO UPDATE SET image_id=excluded.image_id, expires_at=excluded.expires_at, updated_at=excluded.updated_at
  `).run(sourceHash, imageId, expiresAt, nowIso());
}

export function resetFailedTasks(db, batchId) {
  const rows = db.prepare("SELECT task_key,retry_generation FROM tasks WHERE batch_id = ? AND status = 'failed'").all(batchId);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      const generation = Number(row.retry_generation) + 1;
      const key = `ugc-${sha256(`${batchId}:${row.task_key}:${generation}`).slice(0, 40)}`;
      updateTask(db, row.task_key, { status: "awaiting_approval", job_id: null, error_code: null, error_message: null, attempts: 0, retry_generation: generation, idempotency_key: key }, "failed_task_retried");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return rows.length;
}

export function statusCounts(rows) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  return counts;
}
