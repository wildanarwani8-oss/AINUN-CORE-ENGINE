import { DatabaseSync } from "node:sqlite";

export type WorkflowStatus = "running" | "succeeded" | "failed" | "partial" | "interrupted";
export type WorkflowStepStatus = "pending" | "running" | "succeeded" | "failed" | "blocked" | "interrupted";

export type StoredWorkflowStep = {
  stepId: string;
  dependsOn: readonly string[];
  agentId: string;
  capability?: string;
  inputFrom?: readonly { stepId: string; outputKey: string; inputKey: string }[];
  status: WorkflowStepStatus;
  runId?: string;
  updatedAt: number;
};

export type StoredWorkflow = {
  workflowId: string;
  status: WorkflowStatus;
  createdAt: number;
  updatedAt: number;
  steps: readonly StoredWorkflowStep[];
};

/**
 * Local durable workflow metadata. Task inputs and raw orchestration requests
 * are deliberately not persisted; callers must supply the plan again to resume.
 */
export class SqliteWorkflowStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(filePath: string, now: () => number = Date.now) {
    if (!filePath.trim()) throw new Error("workflow_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.now = now;
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_workflows (
        workflow_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','partial','interrupted')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ainun_workflow_steps (
        workflow_id TEXT NOT NULL REFERENCES ainun_workflows(workflow_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        capability TEXT,
        input_bindings_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','blocked','interrupted')),
        run_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workflow_id, step_id)
      );
      CREATE INDEX IF NOT EXISTS ainun_workflow_status_idx ON ainun_workflows(status);
    `);
    const columns = this.db.prepare("PRAGMA table_info(ainun_workflow_steps)").all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === "capability")) {
      this.db.exec("ALTER TABLE ainun_workflow_steps ADD COLUMN capability TEXT");
    }
    if (!columns.some(column => column.name === "input_bindings_json")) {
      this.db.exec("ALTER TABLE ainun_workflow_steps ADD COLUMN input_bindings_json TEXT NOT NULL DEFAULT '[]'");
    }
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  create(workflowId: string, steps: readonly { stepId: string; dependsOn?: readonly string[]; agentId: string; capability?: string; inputFrom?: readonly { stepId: string; outputKey: string; inputKey: string }[] }[]): StoredWorkflow {
    if (!workflowId.trim() || steps.length === 0 ||
      steps.some(step => !step.stepId.trim() || !step.agentId.trim()) ||
      new Set(steps.map(step => step.stepId)).size !== steps.length) {
      throw new Error("workflow_store_invalid_workflow");
    }
    const timestamp = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO ainun_workflows (workflow_id,status,created_at,updated_at) VALUES (?, 'running', ?, ?)")
        .run(workflowId, timestamp, timestamp);
      const insert = this.db.prepare(`
        INSERT INTO ainun_workflow_steps
          (workflow_id,step_id,depends_on_json,agent_id,capability,input_bindings_json,status,run_id,updated_at)
        VALUES (?,?,?,?,?,?, 'pending', NULL, ?)
      `);
      for (const step of steps) insert.run(workflowId, step.stepId, JSON.stringify(step.dependsOn ?? []), step.agentId, step.capability ?? null, JSON.stringify(step.inputFrom ?? []), timestamp);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(workflowId)!;
  }

  get(workflowId: string): StoredWorkflow | undefined {
    const row = this.db.prepare("SELECT * FROM ainun_workflows WHERE workflow_id = ?").get(workflowId) as
      | { workflow_id: string; status: WorkflowStatus; created_at: number; updated_at: number }
      | undefined;
    if (!row) return undefined;
    const rows = this.db.prepare("SELECT * FROM ainun_workflow_steps WHERE workflow_id = ? ORDER BY rowid")
      .all(workflowId) as Array<{
        step_id: string; depends_on_json: string; agent_id: string; capability: string | null; input_bindings_json: string; status: WorkflowStepStatus;
        run_id: string | null; updated_at: number;
      }>;
    return {
      workflowId: row.workflow_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      steps: rows.map(step => ({
        stepId: step.step_id, dependsOn: JSON.parse(step.depends_on_json) as string[],
        agentId: step.agent_id, ...(step.capability === null ? {} : { capability: step.capability }), inputFrom: JSON.parse(step.input_bindings_json) as Array<{ stepId: string; outputKey: string; inputKey: string }>, status: step.status,
        ...(step.run_id === null ? {} : { runId: step.run_id }), updatedAt: step.updated_at
      }))
    };
  }

  updateStep(workflowId: string, stepId: string, status: WorkflowStepStatus, runId?: string, agentId?: string): StoredWorkflow {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare(
        "SELECT status FROM ainun_workflow_steps WHERE workflow_id = ? AND step_id = ?"
      ).get(workflowId, stepId) as { status: WorkflowStepStatus } | undefined;
      if (!current) throw new Error("workflow_step_not_found");
      const allowed: Record<WorkflowStepStatus, readonly WorkflowStepStatus[]> = {
        pending: ["running", "blocked"], running: ["running", "succeeded", "failed", "interrupted"],
        succeeded: [], failed: [], blocked: ["running"], interrupted: ["running"]
      };
      if (!allowed[current.status].includes(status)) throw new Error("invalid_workflow_step_transition");
      this.db.prepare(`
        UPDATE ainun_workflow_steps SET status = ?, run_id = COALESCE(?, run_id), agent_id = COALESCE(?, agent_id), updated_at = ?
        WHERE workflow_id = ? AND step_id = ?
      `).run(status, runId ?? null, agentId ?? null, this.now(), workflowId, stepId);
      this.db.prepare("UPDATE ainun_workflows SET updated_at = ? WHERE workflow_id = ?")
        .run(this.now(), workflowId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(workflowId)!;
  }

  finish(workflowId: string, status: Exclude<WorkflowStatus, "running">): StoredWorkflow {
    const current = this.get(workflowId);
    if (!current) throw new Error("workflow_not_found");
    if (current.status !== "running" && current.status !== "interrupted") throw new Error("invalid_workflow_transition");
    this.db.prepare("UPDATE ainun_workflows SET status = ?, updated_at = ? WHERE workflow_id = ?")
      .run(status, this.now(), workflowId);
    return this.get(workflowId)!;
  }

  recoverInterrupted(): number {
    const timestamp = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare("UPDATE ainun_workflows SET status = 'interrupted', updated_at = ? WHERE status = 'running'").run(timestamp);
      this.db.prepare("UPDATE ainun_workflow_steps SET status = 'interrupted', updated_at = ? WHERE status = 'running'")
        .run(timestamp);
      this.db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.db.close(); }
}
