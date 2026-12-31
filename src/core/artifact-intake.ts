import { randomUUID } from "node:crypto";
import type { ArtifactAdmissionService, AdmittedArtifact } from "./artifact-admission.ts";
import type { ArtifactImportAdapter, VerifiedArtifactImport } from "./artifact-import.ts";
import { InMemoryArtifactIntakeStore } from "./artifact-intake-store.ts";
import type { ArtifactIntakeReceipt, ArtifactIntakeStore } from "./artifact-intake-store.ts";

export type AdmittedArtifactIntake = {
  admitted: AdmittedArtifact;
  fileDigest: string;
  byteLength: number;
  intakeId: string;
  replayed: boolean;
};

export class ArtifactIntakeService {
  private readonly importer: Pick<ArtifactImportAdapter, "importFile">;
  private readonly admission: Pick<ArtifactAdmissionService, "admit">;
  private readonly store: ArtifactIntakeStore;
  private readonly now: () => number;

  constructor(
    importer: Pick<ArtifactImportAdapter, "importFile">,
    admission: Pick<ArtifactAdmissionService, "admit">,
    store: ArtifactIntakeStore = new InMemoryArtifactIntakeStore(),
    now: () => number = Date.now
  ) {
    this.importer = importer;
    this.admission = admission;
    this.store = store;
    this.now = now;
  }

  private async reject(stage: "integrity_verification" | "trusted_admission",
    reasonCode: "integrity_verification_failed" | "trusted_admission_failed",
    imported?: VerifiedArtifactImport): Promise<never> {
    const occurredAt = this.now();
    if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
      throw new Error("artifact_intake_audit_unavailable");
    }
    try {
      await this.store.recordRejection({
        eventId: randomUUID(), eventType: "artifact.intake.rejected", occurredAt,
        stage, reasonCode,
        ...(imported ? {
          handoffId: imported.artifact.handoffId,
          reviewId: imported.artifact.payload.reviewId,
          collaborationId: imported.artifact.payload.collaborationId,
          fileDigest: imported.fileDigest, byteLength: imported.byteLength
        } : {})
      });
    } catch {
      throw new Error("artifact_intake_audit_unavailable");
    }
    throw new Error(stage === "integrity_verification"
      ? "artifact_intake_integrity_verification_failed"
      : "artifact_intake_trusted_admission_failed");
  }

  async admitFile(filePath: string): Promise<AdmittedArtifactIntake> {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new Error("artifact_intake_invalid_path");
    }
    let integrity: Awaited<ReturnType<ArtifactIntakeStore["verifyAuditChain"]>>;
    try {
      integrity = await this.store.verifyAuditChain();
    } catch {
      throw new Error("artifact_intake_audit_unavailable");
    }
    if (!integrity.valid) throw new Error("artifact_intake_audit_integrity_failed");

    let imported: VerifiedArtifactImport;
    try {
      imported = await this.importer.importFile(filePath);
    } catch {
      return this.reject("integrity_verification", "integrity_verification_failed");
    }
    let admitted: AdmittedArtifact;
    try {
      admitted = await this.admission.admit(imported);
    } catch {
      return this.reject("trusted_admission", "trusted_admission_failed", imported);
    }
    const admittedAt = this.now();
    if (!Number.isSafeInteger(admittedAt) || admittedAt < 0) {
      throw new Error("artifact_intake_invalid_time");
    }
    const receipt: ArtifactIntakeReceipt = {
      intakeId: randomUUID(), handoffId: imported.artifact.handoffId,
      reviewId: imported.artifact.payload.reviewId,
      collaborationId: imported.artifact.payload.collaborationId,
      fileDigest: imported.fileDigest, byteLength: imported.byteLength, admittedAt
    };
    let stored: { receipt: ArtifactIntakeReceipt; replayed: boolean };
    try {
      stored = await this.store.recordAdmission(receipt);
    } catch (error) {
      if (error instanceof Error && (error.message === "artifact_intake_idempotency_conflict" || error.message === "artifact_intake_audit_integrity_failed")) throw error;
      throw new Error("artifact_intake_audit_unavailable");
    }
    return {
      admitted: { ...admitted, admittedAt: stored.receipt.admittedAt },
      fileDigest: stored.receipt.fileDigest,
      byteLength: stored.receipt.byteLength,
      intakeId: stored.receipt.intakeId,
      replayed: stored.replayed
    };
  }
}
