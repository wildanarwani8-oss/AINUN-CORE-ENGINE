import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AgentCollaborationResult } from "./collaboration.ts";
import type { FounderReviewRecord, FounderReviewService } from "./review.ts";
import type { WorkflowOutputEntry } from "./workflow.ts";

export type ApprovedDeliverablePayload = {
  schemaVersion: 1;
  collaborationId: string;
  reviewId: string;
  approvedBy: string;
  approvedAt: number;
  participants: AgentCollaborationResult["participants"];
  outputs: readonly WorkflowOutputEntry[];
};

export type DeliverableHandoffRecord = {
  handoffId: string;
  reviewId: string;
  collaborationId: string;
  payloadDigest: string;
  payloadJson: string;
  createdAt: number;
  actorId: string;
};

export type DeliverableHandoffAuditEvent = {
  eventId: string;
  handoffId: string;
  reviewId: string;
  collaborationId: string;
  eventType: "deliverable.handed_off";
  occurredAt: number;
  actorId: string;
  payloadDigest: string;
};

export interface DeliverableHandoffStore {
  create(record: DeliverableHandoffRecord, event: DeliverableHandoffAuditEvent): Promise<void>;
  get(handoffId: string): Promise<DeliverableHandoffRecord | undefined>;
  getByReviewId(reviewId: string): Promise<DeliverableHandoffRecord | undefined>;
  listAuditEvents(reviewId?: string): Promise<readonly DeliverableHandoffAuditEvent[]>;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function copyRecord(record: DeliverableHandoffRecord): DeliverableHandoffRecord {
  return { ...record };
}

function copyEvent(event: DeliverableHandoffAuditEvent): DeliverableHandoffAuditEvent {
  return { ...event };
}

export class InMemoryDeliverableHandoffStore implements DeliverableHandoffStore {
  private readonly records = new Map<string, DeliverableHandoffRecord>();
  private readonly reviewIndex = new Map<string, string>();
  private readonly events: DeliverableHandoffAuditEvent[] = [];

  async create(record: DeliverableHandoffRecord, event: DeliverableHandoffAuditEvent): Promise<void> {
    if (this.records.has(record.handoffId) || this.reviewIndex.has(record.reviewId)) {
      throw new Error("deliverable_handoff_already_exists");
    }
    this.records.set(record.handoffId, copyRecord(record));
    this.reviewIndex.set(record.reviewId, record.handoffId);
    this.events.push(copyEvent(event));
  }

  async get(handoffId: string): Promise<DeliverableHandoffRecord | undefined> {
    const record = this.records.get(handoffId);
    return record ? copyRecord(record) : undefined;
  }

  async getByReviewId(reviewId: string): Promise<DeliverableHandoffRecord | undefined> {
    const handoffId = this.reviewIndex.get(reviewId);
    return handoffId ? this.get(handoffId) : undefined;
  }

  async listAuditEvents(reviewId?: string): Promise<readonly DeliverableHandoffAuditEvent[]> {
    return this.events.filter(event => !reviewId || event.reviewId === reviewId).map(copyEvent);
  }
}

/** Durable local handoff storage. Payloads live separately from Founder review metadata. */
export class SqliteDeliverableHandoffStore implements DeliverableHandoffStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("deliverable_handoff_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_deliverable_handoffs (
        handoff_id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL UNIQUE,
        collaboration_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        actor_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ainun_deliverable_handoff_audit (
        event_id TEXT PRIMARY KEY,
        handoff_id TEXT NOT NULL,
        review_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type = 'deliverable.handed_off'),
        occurred_at INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ainun_deliverable_handoff_audit_review_idx
        ON ainun_deliverable_handoff_audit(review_id);
    `);
  }

  async create(record: DeliverableHandoffRecord, event: DeliverableHandoffAuditEvent): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO ainun_deliverable_handoffs
        (handoff_id, review_id, collaboration_id, payload_digest, payload_json, created_at, actor_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          record.handoffId, record.reviewId, record.collaborationId, record.payloadDigest,
          record.payloadJson, record.createdAt, record.actorId
        );
      this.db.prepare(`INSERT INTO ainun_deliverable_handoff_audit
        (event_id, handoff_id, review_id, collaboration_id, event_type, occurred_at, actor_id, payload_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          event.eventId, event.handoffId, event.reviewId, event.collaborationId,
          event.eventType, event.occurredAt, event.actorId, event.payloadDigest
        );
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
      throw new Error("deliverable_handoff_already_exists");
    }
  }

  private mapRow(row: Record<string, unknown> | undefined): DeliverableHandoffRecord | undefined {
    if (!row) return undefined;
    return {
      handoffId: String(row.handoff_id),
      reviewId: String(row.review_id),
      collaborationId: String(row.collaboration_id),
      payloadDigest: String(row.payload_digest),
      payloadJson: String(row.payload_json),
      createdAt: Number(row.created_at),
      actorId: String(row.actor_id)
    };
  }

  async get(handoffId: string): Promise<DeliverableHandoffRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM ainun_deliverable_handoffs WHERE handoff_id = ?")
      .get(handoffId) as Record<string, unknown> | undefined;
    return this.mapRow(row);
  }

  async getByReviewId(reviewId: string): Promise<DeliverableHandoffRecord | undefined> {
    const row = this.db.prepare("SELECT * FROM ainun_deliverable_handoffs WHERE review_id = ?")
      .get(reviewId) as Record<string, unknown> | undefined;
    return this.mapRow(row);
  }

  async listAuditEvents(reviewId?: string): Promise<readonly DeliverableHandoffAuditEvent[]> {
    const rows = (reviewId
      ? this.db.prepare("SELECT * FROM ainun_deliverable_handoff_audit WHERE review_id = ? ORDER BY occurred_at, event_id").all(reviewId)
      : this.db.prepare("SELECT * FROM ainun_deliverable_handoff_audit ORDER BY occurred_at, event_id").all()) as Record<string, unknown>[];
    return rows.map(row => ({
      eventId: String(row.event_id),
      handoffId: String(row.handoff_id),
      reviewId: String(row.review_id),
      collaborationId: String(row.collaboration_id),
      eventType: row.event_type as DeliverableHandoffAuditEvent["eventType"],
      occurredAt: Number(row.occurred_at),
      actorId: String(row.actor_id),
      payloadDigest: String(row.payload_digest)
    }));
  }

  close(): void {
    this.db.close();
  }
}

export class DeliverableHandoffService {
  private readonly reviews: Pick<FounderReviewService, "get" | "assertApproved">;
  private readonly store: DeliverableHandoffStore;
  private readonly now: () => number;

  constructor(
    reviews: Pick<FounderReviewService, "get" | "assertApproved">,
    store: DeliverableHandoffStore,
    now: () => number = Date.now
  ) {
    this.reviews = reviews;
    this.store = store;
    this.now = now;
  }

  async handoff(
    reviewId: string,
    result: AgentCollaborationResult,
    actorId: string
  ): Promise<DeliverableHandoffRecord> {
    if (!reviewId.trim() || !actorId.trim()) throw new Error("invalid_deliverable_handoff_request");
    const review = await this.reviews.get(reviewId);
    if (!review || review.status !== "approved" || review.collaborationId !== result.collaborationId ||
        !review.decidedBy || !Number.isFinite(review.decidedAt)) {
      throw new Error("founder_approval_required_for_handoff");
    }
    await this.reviews.assertApproved(reviewId, result);

    if (result.workflow.status !== "succeeded" ||
        result.workflow.aggregate.successfulStepCount !== result.workflow.aggregate.outputs.length ||
        result.workflow.aggregate.successfulStepCount === 0) {
      throw new Error("deliverable_requires_complete_collaboration");
    }

    const timestamp = this.now();
    if (!Number.isFinite(timestamp)) throw new Error("invalid_deliverable_handoff_time");
    const payload: ApprovedDeliverablePayload = {
      schemaVersion: 1,
      collaborationId: result.collaborationId,
      reviewId,
      approvedBy: review.decidedBy,
      approvedAt: review.decidedAt!,
      participants: result.participants,
      outputs: result.workflow.aggregate.outputs
    };
    let payloadJson: string;
    try {
      payloadJson = JSON.stringify(payload);
    } catch {
      throw new Error("invalid_deliverable_payload");
    }
    if (Buffer.byteLength(payloadJson, "utf8") > 1_048_576) {
      throw new Error("deliverable_payload_too_large");
    }

    const payloadDigest = digest(payloadJson);
    const existing = await this.store.getByReviewId(reviewId);
    if (existing) {
      if (existing.payloadDigest !== payloadDigest || existing.collaborationId !== result.collaborationId) {
        throw new Error("deliverable_handoff_conflict");
      }
      return copyRecord(existing);
    }

    const record: DeliverableHandoffRecord = {
      handoffId: randomUUID(),
      reviewId,
      collaborationId: result.collaborationId,
      payloadDigest,
      payloadJson,
      createdAt: timestamp,
      actorId
    };
    try {
      await this.store.create(record, {
        eventId: randomUUID(),
        handoffId: record.handoffId,
        reviewId,
        collaborationId: result.collaborationId,
        eventType: "deliverable.handed_off",
        occurredAt: timestamp,
        actorId,
        payloadDigest
      });
      return copyRecord(record);
    } catch {
      const raced = await this.store.getByReviewId(reviewId);
      if (raced?.payloadDigest === payloadDigest && raced.collaborationId === result.collaborationId) {
        return copyRecord(raced);
      }
      throw new Error("deliverable_handoff_conflict");
    }
  }

  async read(handoffId: string): Promise<ApprovedDeliverablePayload> {
    const record = await this.store.get(handoffId);
    if (!record || digest(record.payloadJson) !== record.payloadDigest) {
      throw new Error("deliverable_handoff_integrity_failed");
    }
    try {
      const payload = JSON.parse(record.payloadJson) as ApprovedDeliverablePayload;
      if (payload.schemaVersion !== 1 || payload.reviewId !== record.reviewId ||
          payload.collaborationId !== record.collaborationId) {
        throw new Error("deliverable_handoff_integrity_failed");
      }
      return payload;
    } catch {
      throw new Error("deliverable_handoff_integrity_failed");
    }
  }

  getByReviewId(reviewId: string): Promise<DeliverableHandoffRecord | undefined> {
    return this.store.getByReviewId(reviewId);
  }

  listAuditEvents(reviewId?: string): Promise<readonly DeliverableHandoffAuditEvent[]> {
    return this.store.listAuditEvents(reviewId);
  }
}
