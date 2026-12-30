import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AdmittedArtifact } from "./artifact-admission.ts";

export type ArtifactIntakeReceipt = {
  intakeId: string;
  handoffId: string;
  reviewId: string;
  collaborationId: string;
  fileDigest: string;
  byteLength: number;
  admittedAt: number;
};

export type ArtifactIntakeAuditEvent = {
  eventId: string;
  eventType: "artifact.intake.admitted" | "artifact.intake.replayed" | "artifact.intake.rejected";
  occurredAt: number;
  stage: "integrity_verification" | "trusted_admission" | "completed";
  reasonCode?: "integrity_verification_failed" | "trusted_admission_failed";
  handoffId?: string;
  reviewId?: string;
  collaborationId?: string;
  fileDigest?: string;
  byteLength?: number;
  intakeId?: string;
};

export interface ArtifactIntakeStore {
  recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }>;
  recordRejection(event: ArtifactIntakeAuditEvent): Promise<void>;
  getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined>;
  listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]>;
}

function copyReceipt(value: ArtifactIntakeReceipt): ArtifactIntakeReceipt {
  return { ...value };
}
function copyEvent(value: ArtifactIntakeAuditEvent): ArtifactIntakeAuditEvent {
  return { ...value };
}

export class InMemoryArtifactIntakeStore implements ArtifactIntakeStore {
  private readonly receipts = new Map<string, ArtifactIntakeReceipt>();
  private readonly digestIndex = new Map<string, string>();
  private readonly events: ArtifactIntakeAuditEvent[] = [];

  async recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }> {
    const byHandoff = this.receipts.get(receipt.handoffId);
    const digestHandoff = this.digestIndex.get(receipt.fileDigest);
    if (byHandoff || digestHandoff) {
      if (!byHandoff || digestHandoff !== receipt.handoffId || byHandoff.fileDigest !== receipt.fileDigest) {
        throw new Error("artifact_intake_idempotency_conflict");
      }
      this.events.push({
        eventId: randomUUID(), eventType: "artifact.intake.replayed", occurredAt: receipt.admittedAt,
        stage: "completed", handoffId: receipt.handoffId, reviewId: receipt.reviewId,
        collaborationId: receipt.collaborationId, fileDigest: receipt.fileDigest,
        byteLength: receipt.byteLength, intakeId: byHandoff.intakeId
      });
      return { receipt: copyReceipt(byHandoff), replayed: true };
    }
    this.receipts.set(receipt.handoffId, copyReceipt(receipt));
    this.digestIndex.set(receipt.fileDigest, receipt.handoffId);
    this.events.push({
      eventId: randomUUID(), eventType: "artifact.intake.admitted", occurredAt: receipt.admittedAt,
      stage: "completed", handoffId: receipt.handoffId, reviewId: receipt.reviewId,
      collaborationId: receipt.collaborationId, fileDigest: receipt.fileDigest,
      byteLength: receipt.byteLength, intakeId: receipt.intakeId
    });
    return { receipt: copyReceipt(receipt), replayed: false };
  }

  async recordRejection(event: ArtifactIntakeAuditEvent): Promise<void> {
    this.events.push(copyEvent(event));
  }
  async getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined> {
    const value = this.receipts.get(handoffId);
    return value ? copyReceipt(value) : undefined;
  }
  async listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]> {
    return this.events.filter(event => !handoffId || event.handoffId === handoffId).map(copyEvent);
  }
}

/** Durable append-only intake audit and idempotency ledger. */
export class SqliteArtifactIntakeStore implements ArtifactIntakeStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("artifact_intake_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_artifact_intake_receipts (
        intake_id TEXT PRIMARY KEY,
        handoff_id TEXT NOT NULL UNIQUE,
        review_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL,
        file_digest TEXT NOT NULL UNIQUE,
        byte_length INTEGER NOT NULL CHECK (byte_length > 0),
        admitted_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ainun_artifact_intake_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'artifact.intake.admitted','artifact.intake.replayed','artifact.intake.rejected'
        )),
        occurred_at INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('integrity_verification','trusted_admission','completed')),
        reason_code TEXT,
        handoff_id TEXT,
        review_id TEXT,
        collaboration_id TEXT,
        file_digest TEXT,
        byte_length INTEGER,
        intake_id TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_artifact_intake_audit_handoff_idx
        ON ainun_artifact_intake_audit(handoff_id);
    `);
  }

  private mapReceipt(row: Record<string, unknown> | undefined): ArtifactIntakeReceipt | undefined {
    if (!row) return undefined;
    return {
      intakeId: String(row.intake_id), handoffId: String(row.handoff_id),
      reviewId: String(row.review_id), collaborationId: String(row.collaboration_id),
      fileDigest: String(row.file_digest), byteLength: Number(row.byte_length),
      admittedAt: Number(row.admitted_at)
    };
  }
  private findByHandoff(handoffId: string): ArtifactIntakeReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM ainun_artifact_intake_receipts WHERE handoff_id = ?")
      .get(handoffId) as Record<string, unknown> | undefined;
    return this.mapReceipt(row);
  }
  private findByDigest(fileDigest: string): ArtifactIntakeReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM ainun_artifact_intake_receipts WHERE file_digest = ?")
      .get(fileDigest) as Record<string, unknown> | undefined;
    return this.mapReceipt(row);
  }
  private insertEvent(event: ArtifactIntakeAuditEvent): void {
    this.db.prepare(`INSERT INTO ainun_artifact_intake_audit
      (event_id,event_type,occurred_at,stage,reason_code,handoff_id,review_id,collaboration_id,file_digest,byte_length,intake_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        event.eventId,event.eventType,event.occurredAt,event.stage,event.reasonCode ?? null,
        event.handoffId ?? null,event.reviewId ?? null,event.collaborationId ?? null,
        event.fileDigest ?? null,event.byteLength ?? null,event.intakeId ?? null
      );
  }

  async recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const byHandoff = this.findByHandoff(receipt.handoffId);
      const byDigest = this.findByDigest(receipt.fileDigest);
      if (byHandoff || byDigest) {
        if (!byHandoff || !byDigest || byHandoff.intakeId !== byDigest.intakeId ||
            byHandoff.fileDigest !== receipt.fileDigest || byDigest.handoffId !== receipt.handoffId) {
          throw new Error("artifact_intake_idempotency_conflict");
        }
        this.insertEvent({
          eventId: randomUUID(), eventType: "artifact.intake.replayed", occurredAt: receipt.admittedAt,
          stage: "completed", handoffId: byHandoff.handoffId, reviewId: byHandoff.reviewId,
          collaborationId: byHandoff.collaborationId, fileDigest: byHandoff.fileDigest,
          byteLength: byHandoff.byteLength, intakeId: byHandoff.intakeId
        });
        this.db.exec("COMMIT");
        return { receipt: copyReceipt(byHandoff), replayed: true };
      }
      this.db.prepare(`INSERT INTO ainun_artifact_intake_receipts
        (intake_id,handoff_id,review_id,collaboration_id,file_digest,byte_length,admitted_at)
        VALUES (?,?,?,?,?,?,?)`).run(
          receipt.intakeId,receipt.handoffId,receipt.reviewId,receipt.collaborationId,
          receipt.fileDigest,receipt.byteLength,receipt.admittedAt
        );
      this.insertEvent({
        eventId: randomUUID(), eventType: "artifact.intake.admitted", occurredAt: receipt.admittedAt,
        stage: "completed", handoffId: receipt.handoffId, reviewId: receipt.reviewId,
        collaborationId: receipt.collaborationId, fileDigest: receipt.fileDigest,
        byteLength: receipt.byteLength, intakeId: receipt.intakeId
      });
      this.db.exec("COMMIT");
      return { receipt: copyReceipt(receipt), replayed: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "artifact_intake_idempotency_conflict") throw error;
      throw new Error("artifact_intake_ledger_write_failed");
    }
  }

  async recordRejection(event: ArtifactIntakeAuditEvent): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.insertEvent(event);
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
      throw new Error("artifact_intake_ledger_write_failed");
    }
  }

  async getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined> {
    return this.findByHandoff(handoffId);
  }
  async listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]> {
    const rows = (handoffId
      ? this.db.prepare("SELECT * FROM ainun_artifact_intake_audit WHERE handoff_id = ? ORDER BY occurred_at,event_id").all(handoffId)
      : this.db.prepare("SELECT * FROM ainun_artifact_intake_audit ORDER BY occurred_at,event_id").all()) as Record<string, unknown>[];
    return rows.map(row => ({
      eventId: String(row.event_id),
      eventType: row.event_type as ArtifactIntakeAuditEvent["eventType"],
      occurredAt: Number(row.occurred_at),
      stage: row.stage as ArtifactIntakeAuditEvent["stage"],
      ...(row.reason_code === null ? {} : { reasonCode: String(row.reason_code) as ArtifactIntakeAuditEvent["reasonCode"] }),
      ...(row.handoff_id === null ? {} : { handoffId: String(row.handoff_id) }),
      ...(row.review_id === null ? {} : { reviewId: String(row.review_id) }),
      ...(row.collaboration_id === null ? {} : { collaborationId: String(row.collaboration_id) }),
      ...(row.file_digest === null ? {} : { fileDigest: String(row.file_digest) }),
      ...(row.byte_length === null ? {} : { byteLength: Number(row.byte_length) }),
      ...(row.intake_id === null ? {} : { intakeId: String(row.intake_id) })
    }));
  }
  close(): void { this.db.close(); }
}
