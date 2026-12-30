import test from "node:test";
import assert from "node:assert/strict";
import { ArtifactAdmissionService } from "../src/core/artifact-admission.ts";
import type { VerifiedArtifactImport } from "../src/core/artifact-import.ts";
import type { ApprovedDeliverablePayload } from "../src/core/deliverable.ts";
import type { FounderReviewRecord } from "../src/core/review.ts";

const payload: ApprovedDeliverablePayload = {
  schemaVersion: 1,
  collaborationId: "collab-001",
  reviewId: "review-001",
  approvedBy: "founder-001",
  approvedAt: 200,
  participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
  outputs: [{ stepId: "script", runId: "run-001", agentId: "plato", output: { script: "hello" } }]
};

const review: FounderReviewRecord = {
  reviewId: "review-001",
  collaborationId: "collab-001",
  resultDigest: "a".repeat(64),
  status: "approved",
  requestedAt: 100,
  decidedAt: 200,
  decidedBy: "founder-001"
};

function imported(): VerifiedArtifactImport {
  return {
    artifact: {
      schemaVersion: 1,
      artifactType: "ainun.approved-deliverable",
      handoffId: "handoff-001",
      payloadDigest: "b".repeat(64),
      exportedAt: 300,
      payload
    },
    fileDigest: "c".repeat(64),
    byteLength: 512,
    trust: "integrity_verified_untrusted"
  };
}

test("admits only an exact canonical handoff with matching approved Founder review", async () => {
  const service = new ArtifactAdmissionService(
    { read: async () => structuredClone(payload) },
    { get: async () => ({ ...review }) },
    () => 400
  );
  const result = await service.admit(imported());
  assert.equal(result.trust, "trusted_local_handoff_match");
  assert.equal(result.admittedAt, 400);
  assert.equal(result.artifact.handoffId, "handoff-001");
});

test("rejects an artifact that does not match the canonical local handoff", async () => {
  const changed = structuredClone(payload);
  changed.outputs = changed.outputs.map((entry, index) => index === 0\n    ? { ...entry, output: { ...entry.output, script: "tampered" } }\n    : entry);
  const service = new ArtifactAdmissionService(
    { read: async () => changed },
    { get: async () => ({ ...review }) },
    () => 400
  );
  await assert.rejects(service.admit(imported()), /artifact_admission_handoff_mismatch/);
});

test("rejects missing, pending, rejected, or mismatched Founder approval", async () => {
  const cases: Array<FounderReviewRecord | undefined> = [
    undefined,
    { ...review, status: "pending", decidedAt: undefined, decidedBy: undefined },
    { ...review, status: "rejected" },
    { ...review, decidedBy: "not-the-approver" },
    { ...review, collaborationId: "different-collaboration" }
  ];
  for (const record of cases) {
    const service = new ArtifactAdmissionService(
      { read: async () => structuredClone(payload) },
      { get: async () => record ? { ...record } : undefined },
      () => 400
    );
    await assert.rejects(service.admit(imported()), /artifact_admission_founder_approval_required/);
  }
});

test("fails closed when canonical handoff or review storage is unavailable", async () => {
  const noHandoff = new ArtifactAdmissionService(
    { read: async () => { throw new Error("private storage detail"); } },
    { get: async () => ({ ...review }) },
    () => 400
  );
  await assert.rejects(noHandoff.admit(imported()), /artifact_admission_canonical_handoff_unavailable/);

  const noReview = new ArtifactAdmissionService(
    { read: async () => structuredClone(payload) },
    { get: async () => { throw new Error("private storage detail"); } },
    () => 400
  );
  await assert.rejects(noReview.admit(imported()), /artifact_admission_review_unavailable/);
});

test("rejects invalid import trust and invalid admission timestamps", async () => {
  const service = new ArtifactAdmissionService(
    { read: async () => structuredClone(payload) },
    { get: async () => ({ ...review }) },
    () => -1
  );
  await assert.rejects(service.admit({ ...imported(), trust: "trusted_local_handoff_match" as never }),
    /artifact_admission_invalid_import/);
  await assert.rejects(service.admit(imported()), /artifact_admission_invalid_time/);
});
