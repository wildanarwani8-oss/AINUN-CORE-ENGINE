import type { VerifiedArtifactImport } from "./artifact-import.ts";
import type { DeliverableHandoffService, ApprovedDeliverablePayload } from "./deliverable.ts";
import type { FounderReviewRecord, FounderReviewService } from "./review.ts";

export type AdmittedArtifact = {
  artifact: VerifiedArtifactImport["artifact"];
  admittedAt: number;
  trust: "trusted_local_handoff_match";
};

/**
 * Promotes an integrity-checked artifact only when it exactly matches a
 * canonical handoff in the trusted local store and its Founder review remains
 * approved. This does not execute the artifact or grant capabilities.
 */
export class ArtifactAdmissionService {
  private readonly handoffs: Pick<DeliverableHandoffService, "read">;
  private readonly reviews: Pick<FounderReviewService, "get">;
  private readonly now: () => number;

  constructor(
    handoffs: Pick<DeliverableHandoffService, "read">,
    reviews: Pick<FounderReviewService, "get">,
    now: () => number = Date.now
  ) {
    this.handoffs = handoffs;
    this.reviews = reviews;
    this.now = now;
  }

  async admit(imported: VerifiedArtifactImport): Promise<AdmittedArtifact> {
    if (!imported || imported.trust !== "integrity_verified_untrusted" ||
        !imported.artifact || !/^[a-zA-Z0-9_-]{1,128}$/.test(imported.artifact.handoffId)) {
      throw new Error("artifact_admission_invalid_import");
    }

    let canonical: ApprovedDeliverablePayload;
    try {
      canonical = await this.handoffs.read(imported.artifact.handoffId);
    } catch {
      throw new Error("artifact_admission_canonical_handoff_unavailable");
    }

    // Exact serialized comparison also detects reordered or substituted payload data.
    if (JSON.stringify(canonical) !== JSON.stringify(imported.artifact.payload) ||
        canonical.reviewId !== imported.artifact.payload.reviewId ||
        canonical.collaborationId !== imported.artifact.payload.collaborationId) {
      throw new Error("artifact_admission_handoff_mismatch");
    }

    let review: FounderReviewRecord | undefined;
    try {
      review = await this.reviews.get(canonical.reviewId);
    } catch {
      throw new Error("artifact_admission_review_unavailable");
    }
    if (!review || review.status !== "approved" ||
        review.reviewId !== canonical.reviewId ||
        review.collaborationId !== canonical.collaborationId ||
        review.decidedBy !== canonical.approvedBy ||
        review.decidedAt !== canonical.approvedAt) {
      throw new Error("artifact_admission_founder_approval_required");
    }

    const admittedAt = this.now();
    if (!Number.isSafeInteger(admittedAt) || admittedAt < 0) {
      throw new Error("artifact_admission_invalid_time");
    }

    return {
      artifact: imported.artifact,
      admittedAt,
      trust: "trusted_local_handoff_match"
    };
  }
}
