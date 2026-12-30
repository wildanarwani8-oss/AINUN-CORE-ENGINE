import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AgentCollaborationResult } from "./collaboration.ts";
import type { Principal } from "./identity.ts";

export type FounderReviewDecision = "approved" | "rejected";
export type FounderReviewRecord = {
  reviewId: string;
  collaborationId: string;
  resultDigest: string;
  status: "pending" | FounderReviewDecision;
  requestedAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decisionNote?: string;
};
export type FounderReviewAuditEvent = {
  eventId: string;
  reviewId: string;
  collaborationId: string;
  eventType: "review.submitted" | "review.approved" | "review.rejected";
  occurredAt: number;
  actorId: string;
  resultDigest: string;
  note?: string;
};
export interface FounderReviewSessionVerifier {
  verifyFounderSession(sessionCredential: string): Promise<Principal | null>;
}
export interface FounderReviewStore {
  create(record: FounderReviewRecord, event: FounderReviewAuditEvent): Promise<void>;
  get(reviewId: string): Promise<FounderReviewRecord | undefined>;
  decide(
    reviewId: string,
    decision: FounderReviewDecision,
    founderId: string,
    decidedAt: number,
    note?: string
  ): Promise<FounderReviewRecord | undefined>;
  listAuditEvents(reviewId?: string): Promise<readonly FounderReviewAuditEvent[]>;
}

function digestResult(result: AgentCollaborationResult): string {
  const canonical = JSON.stringify({
    collaborationId: result.collaborationId,
    participants: result.participants,
    workflow: {
      workflowId: result.workflow.workflowId,
      status: result.workflow.status,
      steps: result.workflow.steps.map(step => step.status === "succeeded"
        ? { stepId: step.stepId, status: step.status, runId: step.run.runId, agentId: step.run.agentId }
        : step),
      aggregate: result.workflow.aggregate
    }
  });
  if (Buffer.byteLength(canonical, "utf8") > 262144) throw new Error("review_result_too_large");
  return createHash("sha256").update(canonical).digest("hex");
}

function copy(record: FounderReviewRecord): FounderReviewRecord {
  return { ...record };
}

export class InMemoryFounderReviewStore implements FounderReviewStore {
  private readonly records = new Map<string, FounderReviewRecord>();
  private readonly events: FounderReviewAuditEvent[] = [];

  async create(record: FounderReviewRecord, event: FounderReviewAuditEvent): Promise<void> {
    if ([...this.records.values()].some(item => item.collaborationId === record.collaborationId) ||
        this.records.has(record.reviewId)) throw new Error("review_already_submitted");
    this.records.set(record.reviewId, copy(record));
    this.events.push({ ...event });
  }
  async get(reviewId: string): Promise<FounderReviewRecord | undefined> {
    const record = this.records.get(reviewId);
    return record ? copy(record) : undefined;
  }
  async decide(reviewId: string, decision: FounderReviewDecision, founderId: string,
    decidedAt: number, note?: string): Promise<FounderReviewRecord | undefined> {
    const record = this.records.get(reviewId);
    if (!record || record.status !== "pending") return undefined;
    const updated: FounderReviewRecord = {
      ...record, status: decision, decidedAt, decidedBy: founderId,
      ...(note ? { decisionNote: note } : {})
    };
    this.records.set(reviewId, updated);
    this.events.push({
      eventId: randomUUID(), reviewId, collaborationId: record.collaborationId,
      eventType: decision === "approved" ? "review.approved" : "review.rejected",
      occurredAt: decidedAt, actorId: founderId, resultDigest: record.resultDigest,
      ...(note ? { note } : {})
    });
    return copy(updated);
  }
  async listAuditEvents(reviewId?: string): Promise<readonly FounderReviewAuditEvent[]> {
    return this.events.filter(event => !reviewId || event.reviewId === reviewId).map(event => ({ ...event }));
  }
}

/** SQLite-backed review state. Decisions and their audit events commit atomically. */
export class SqliteFounderReviewStore implements FounderReviewStore {
  private readonly db: DatabaseSync;
  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("review_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_founder_reviews (
        review_id TEXT PRIMARY KEY,
        collaboration_id TEXT NOT NULL UNIQUE,
        result_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
        requested_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT,
        decision_note TEXT
      );
      CREATE TABLE IF NOT EXISTS ainun_founder_review_audit (
        event_id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('review.submitted','review.approved','review.rejected')),
        occurred_at INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        result_digest TEXT NOT NULL,
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_founder_review_audit_review_idx
        ON ainun_founder_review_audit(review_id);
    `);
  }
  async create(record: FounderReviewRecord, event: FounderReviewAuditEvent): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO ainun_founder_reviews
        (review_id, collaboration_id, result_digest, status, requested_at)
        VALUES (?, ?, ?, ?, ?)`).run(record.reviewId, record.collaborationId,
          record.resultDigest, record.status, record.requestedAt);
      this.insertEvent(event);
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
      throw new Error("review_already_submitted");
    }
  }
  private insertEvent(event: FounderReviewAuditEvent): void {
    this.db.prepare(`INSERT INTO ainun_founder_review_audit
      (event_id, review_id, collaboration_id, event_type, occurred_at, actor_id, result_digest, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(event.eventId, event.reviewId,
        event.collaborationId, event.eventType, event.occurredAt, event.actorId,
        event.resultDigest, event.note ?? null);
  }
  async get(reviewId: string): Promise<FounderReviewRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM ainun_founder_reviews WHERE review_id = ?")
      .get(reviewId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      reviewId: String(row.review_id), collaborationId: String(row.collaboration_id),
      resultDigest: String(row.result_digest), status: row.status as FounderReviewRecord["status"],
      requestedAt: Number(row.requested_at),
      ...(row.decided_at === null ? {} : { decidedAt: Number(row.decided_at) }),
      ...(row.decided_by === null ? {} : { decidedBy: String(row.decided_by) }),
      ...(row.decision_note === null ? {} : { decisionNote: String(row.decision_note) })
    };
  }
  async decide(reviewId: string, decision: FounderReviewDecision, founderId: string,
    decidedAt: number, note?: string): Promise<FounderReviewRecord | undefined> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const record = await this.get(reviewId);
      if (!record || record.status !== "pending") {
        this.db.exec("COMMIT");
        return undefined;
      }
      this.db.prepare(`UPDATE ainun_founder_reviews SET status = ?, decided_at = ?,
        decided_by = ?, decision_note = ? WHERE review_id = ? AND status = 'pending'`)
        .run(decision, decidedAt, founderId, note ?? null, reviewId);
      this.insertEvent({
        eventId: randomUUID(), reviewId, collaborationId: record.collaborationId,
        eventType: decision === "approved" ? "review.approved" : "review.rejected",
        occurredAt: decidedAt, actorId: founderId, resultDigest: record.resultDigest,
        ...(note ? { note } : {})
      });
      this.db.exec("COMMIT");
      return this.get(reviewId);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async listAuditEvents(reviewId?: string): Promise<readonly FounderReviewAuditEvent[]> {
    const rows = (reviewId
      ? this.db.prepare("SELECT * FROM ainun_founder_review_audit WHERE review_id = ? ORDER BY occurred_at, event_id").all(reviewId)
      : this.db.prepare("SELECT * FROM ainun_founder_review_audit ORDER BY occurred_at, event_id").all()) as Record<string, unknown>[];
    return rows.map(row => ({
      eventId: String(row.event_id), reviewId: String(row.review_id),
      collaborationId: String(row.collaboration_id),
      eventType: row.event_type as FounderReviewAuditEvent["eventType"],
      occurredAt: Number(row.occurred_at), actorId: String(row.actor_id),
      resultDigest: String(row.result_digest),
      ...(row.note === null ? {} : { note: String(row.note) })
    }));
  }
  close(): void { this.db.close(); }
}

export class FounderReviewService {
  private readonly verifier: FounderReviewSessionVerifier;
  private readonly store: FounderReviewStore;
  private readonly now: () => number;
  constructor(verifier: FounderReviewSessionVerifier, store: FounderReviewStore, now: () => number = Date.now) {
    this.verifier = verifier;
    this.store = store;
    this.now = now;
  }
  async submit(result: AgentCollaborationResult): Promise<FounderReviewRecord> {
    if (!result.collaborationId.trim() || result.workflow.workflowId !== result.collaborationId ||
        result.workflow.status !== "succeeded" ||
        result.workflow.aggregate.successfulStepCount !== result.workflow.aggregate.outputs.length ||
        result.workflow.aggregate.successfulStepCount === 0) {
      throw new Error("review_requires_successful_collaboration");
    }
    const timestamp = this.now();
    if (!Number.isFinite(timestamp)) throw new Error("invalid_review_time");
    const record: FounderReviewRecord = {
      reviewId: randomUUID(), collaborationId: result.collaborationId,
      resultDigest: digestResult(result), status: "pending", requestedAt: timestamp
    };
    await this.store.create(record, {
      eventId: randomUUID(), reviewId: record.reviewId, collaborationId: record.collaborationId,
      eventType: "review.submitted", occurredAt: timestamp, actorId: "system",
      resultDigest: record.resultDigest
    });
    return copy(record);
  }
  async decide(reviewId: string, decision: FounderReviewDecision, sessionCredential: string,
    note?: string): Promise<FounderReviewRecord> {
    if (!reviewId.trim() || (decision !== "approved" && decision !== "rejected") ||
        !sessionCredential.trim() || (note !== undefined && (note.length > 1000 || note.trim().length === 0))) {
      throw new Error("invalid_founder_review_decision");
    }
    const founder = await this.verifier.verifyFounderSession(sessionCredential);
    if (!founder || founder.kind !== "human" || founder.status !== "active" ||
        !founder.roles.includes("founder") || !founder.subject.trim() || !founder.issuer.trim()) {
      throw new Error("founder_verification_failed");
    }
    const record = await this.store.decide(reviewId, decision, founder.subject, this.now(), note);
    if (!record) throw new Error("review_not_pending");
    return record;
  }
  async assertApproved(reviewId: string, result: AgentCollaborationResult): Promise<void> {
    const record = await this.store.get(reviewId);
    if (!record || record.status !== "approved" || record.collaborationId !== result.collaborationId ||
        record.resultDigest !== digestResult(result)) throw new Error("founder_review_not_approved");
  }
  get(reviewId: string): Promise<FounderReviewRecord | undefined> { return this.store.get(reviewId); }
}
