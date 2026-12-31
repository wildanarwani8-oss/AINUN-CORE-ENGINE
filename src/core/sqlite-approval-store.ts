import { DatabaseSync } from "node:sqlite";
import type { ApprovalGrant } from "./contracts.ts";
import type { ApprovalAuditEvent, ApprovalAuditSink, ApprovalStore } from "./approval.ts";

type StoredApproval = {
  approval_id: string;
  status: "approved";
  actor_id: string;
  approved_by: string;
  approver_role: "founder";
  task_id: string;
  action: string;
  resource: string;
  request_id: string;
  expires_at: number;
};

type StoredAuditEvent = {
  event_id: string;
  event_type: ApprovalAuditEvent["eventType"];
  approval_id: string;
  actor_id: string;
  task_id: string;
  action: string;
  resource: string;
  request_id: string;
  occurred_at: number;
  founder_id: string | null;
  reason: ApprovalAuditEvent["reason"] | null;
};

function fromApproval(row: StoredApproval): ApprovalGrant {
  return {
    approvalId: row.approval_id,
    status: row.status,
    actorId: row.actor_id,
    approvedBy: row.approved_by,
    approverRole: row.approver_role,
    taskId: row.task_id,
    action: row.action,
    resource: row.resource,
    requestId: row.request_id,
    expiresAt: row.expires_at
  };
}

function fromAudit(row: StoredAuditEvent): ApprovalAuditEvent {
  return {
    eventId: row.event_id,
    eventType: row.event_type,
    approvalId: row.approval_id,
    actorId: row.actor_id,
    taskId: row.task_id,
    action: row.action,
    resource: row.resource,
    requestId: row.request_id,
    occurredAt: row.occurred_at,
    ...(row.founder_id === null ? {} : { founderId: row.founder_id }),
    ...(row.reason === null ? {} : { reason: row.reason })
  };
}

/**
 * Durable local approval and audit storage.
 * Consumption uses a write transaction so concurrent consumers cannot both
 * receive the same approval. Only these two namespaced tables are created.
 */
export class SqliteApprovalStore implements ApprovalStore, ApprovalAuditSink {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("approval_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_approvals (
        approval_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status = 'approved'),
        actor_id TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approver_role TEXT NOT NULL CHECK (approver_role = 'founder'),
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        request_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ainun_approvals_expires_at_idx
        ON ainun_approvals(expires_at);
      CREATE TABLE IF NOT EXISTS ainun_approval_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (
          event_type IN ('approval.issued','approval.consumed','approval.consume_denied')
        ),
        approval_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        request_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        founder_id TEXT,
        reason TEXT CHECK (reason IS NULL OR reason IN ('expired','binding_mismatch'))
      );
      CREATE INDEX IF NOT EXISTS ainun_approval_audit_approval_id_idx
        ON ainun_approval_audit(approval_id);
    `);
  }

  async put(grant: ApprovalGrant): Promise<void> {
    try {
      this.db.prepare(`
        INSERT INTO ainun_approvals (
          approval_id, status, actor_id, approved_by, approver_role,
          task_id, action, resource, request_id, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        grant.approvalId, grant.status, grant.actorId, grant.approvedBy,
        grant.approverRole, grant.taskId, grant.action, grant.resource,
        grant.requestId, grant.expiresAt
      );
    } catch {
      throw new Error("approval_id_collision");
    }
  }

  async consume(approvalId: string): Promise<ApprovalGrant | undefined> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(
        "SELECT * FROM ainun_approvals WHERE approval_id = ?"
      ).get(approvalId) as unknown as StoredApproval | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }
      this.db.prepare("DELETE FROM ainun_approvals WHERE approval_id = ?").run(approvalId);
      this.db.exec("COMMIT");
      return fromApproval(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async append(event: ApprovalAuditEvent): Promise<void> {
    this.db.prepare(`
      INSERT INTO ainun_approval_audit (
        event_id, event_type, approval_id, actor_id, task_id, action,
        resource, request_id, occurred_at, founder_id, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.eventId, event.eventType, event.approvalId, event.actorId,
      event.taskId, event.action, event.resource, event.requestId,
      event.occurredAt, event.founderId ?? null, event.reason ?? null
    );
  }

  async listAuditEvents(approvalId?: string): Promise<readonly ApprovalAuditEvent[]> {
    const rows = (approvalId
      ? this.db.prepare(
          "SELECT * FROM ainun_approval_audit WHERE approval_id = ? ORDER BY occurred_at, event_id"
        ).all(approvalId)
      : this.db.prepare(
          "SELECT * FROM ainun_approval_audit ORDER BY occurred_at, event_id"
        ).all()) as unknown as StoredAuditEvent[];
    return rows.map(fromAudit);
  }

  close(): void {
    this.db.close();
  }
}
