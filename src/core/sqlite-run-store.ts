import { DatabaseSync } from "node:sqlite";
import type { RunStatus } from "./contracts.ts";
import type { RunRecord, RunStore, RunTransitionPatch } from "./orchestrator.ts";

type StoredRun = {
  run_id: string;
  task_id: string;
  idempotency_key: string;
  actor_id: string;
  action: string;
  resource: string;
  agent_id: string;
  status: RunStatus;
  created_at: number;
  updated_at: number;
  result_json: string | null;
  failure_json: string | null;
};

const transitions: Record<RunStatus, readonly RunStatus[]> = {
  accepted: ["queued", "failed", "cancelled"],
  queued: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: []
};

function encode(value: unknown): string | null {
  if (value === undefined) return null;
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("run_store_invalid_json");
  return json;
}

function decode<T>(value: string | null): T | undefined {
  return value === null ? undefined : JSON.parse(value) as T;
}

function fromRow(row: StoredRun): RunRecord {
  return {
    runId: row.run_id,
    taskId: row.task_id,
    idempotencyKey: row.idempotency_key,
    actorId: row.actor_id,
    action: row.action,
    resource: row.resource,
    agentId: row.agent_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.result_json === null ? {} : { result: decode(row.result_json) }),
    ...(row.failure_json === null ? {} : { failure: decode(row.failure_json) })
  };
}

/**
 * Durable, local SQLite RunStore using Node's built-in node:sqlite module.
 * It creates only its own table and never opens a network connection.
 */
export class SqliteRunStore implements RunStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(filePath: string, now: () => number = Date.now) {
    if (!filePath.trim()) throw new Error("run_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.now = now;
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted','queued','running','succeeded','failed','cancelled')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        result_json TEXT,
        failure_json TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_runs_task_id_idx ON ainun_runs(task_id);
      CREATE INDEX IF NOT EXISTS ainun_runs_status_idx ON ainun_runs(status);
    `);
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM ainun_runs WHERE run_id = ?").get(runId) as unknown as StoredRun | undefined;
    return row ? fromRow(row) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<RunRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM ainun_runs WHERE idempotency_key = ?").get(key) as unknown as StoredRun | undefined;
    return row ? fromRow(row) : undefined;
  }

  async create(record: RunRecord): Promise<void> {
    try {
      this.db.prepare(`
        INSERT INTO ainun_runs (
          run_id, task_id, idempotency_key, actor_id, action, resource,
          agent_id, status, created_at, updated_at, result_json, failure_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.runId, record.taskId, record.idempotencyKey, record.actorId,
        record.action, record.resource, record.agentId, record.status,
        record.createdAt, record.updatedAt, encode(record.result), encode(record.failure)
      );
    } catch {
      throw new Error("run_or_idempotency_conflict");
    }
  }

  async transition(
    runId: string,
    next: RunStatus,
    patch: RunTransitionPatch = {}
  ): Promise<RunRecord> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentRow = this.db.prepare("SELECT * FROM ainun_runs WHERE run_id = ?").get(runId) as unknown as StoredRun | undefined;
      if (!currentRow) throw new Error("run_not_found");
      if (!transitions[currentRow.status].includes(next)) {
        throw new Error("invalid_run_transition");
      }

      const hasResult = Object.prototype.hasOwnProperty.call(patch, "result");
      const hasFailure = Object.prototype.hasOwnProperty.call(patch, "failure");
      const resultJson = hasResult ? encode(patch.result) : currentRow.result_json;
      const failureJson = hasFailure ? encode(patch.failure) : currentRow.failure_json;
      this.db.prepare(`
        UPDATE ainun_runs
        SET status = ?, updated_at = ?, result_json = ?, failure_json = ?
        WHERE run_id = ?
      `).run(next, this.now(), resultJson, failureJson, runId);

      const updatedRow = this.db.prepare("SELECT * FROM ainun_runs WHERE run_id = ?").get(runId) as unknown as StoredRun | undefined;
      if (!updatedRow) throw new Error("run_not_found");
      this.db.exec("COMMIT");
      return fromRow(updatedRow);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
