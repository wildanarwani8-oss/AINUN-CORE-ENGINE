import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ArtifactExportAdapter } from "../src/core/artifact-export.ts";
import { DeliverableHandoffService, InMemoryDeliverableHandoffStore } from "../src/core/deliverable.ts";
import { FounderReviewService, InMemoryFounderReviewStore } from "../src/core/review.ts";
import type { AgentCollaborationResult } from "../src/core/collaboration.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};

function collaboration(): AgentCollaborationResult {
  return {
    collaborationId: "collab-export-001",
    participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
    workflow: {
      workflowId: "collab-export-001", status: "succeeded",
      steps: [{
        stepId: "script", status: "succeeded",
        run: {
          runId: "run-script", taskId: "script", idempotencyKey: "idem-script",
          actorId: "ainun-core", action: "agent.assign", resource: "module:video",
          agentId: "plato", status: "succeeded", createdAt: 1, updatedAt: 2,
          result: { output: { script: "approved content" } }
        }
      }],
      aggregate: {
        successfulStepCount: 1,
        outputs: [{ stepId: "script", runId: "run-script", agentId: "plato", output: { script: "approved content" } }]
      }
    }
  };
}

async function approvedHandoff() {
  const reviewStore = new InMemoryFounderReviewStore();
  const reviews = new FounderReviewService({
    verifyFounderSession: async credential => credential === "founder-session" ? founder : null
  }, reviewStore, () => 10_000);
  const result = collaboration();
  const submitted = await reviews.submit(result);
  await reviews.decide(submitted.reviewId, "approved", "founder-session");
  const handoffs = new DeliverableHandoffService(reviews, new InMemoryDeliverableHandoffStore(), () => 20_000);
  const record = await handoffs.handoff(submitted.reviewId, result, "ainun-core");
  return { handoffs, record };
}

test("exports verified handoff as a local JSON artifact with digest receipt", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-export-"));
  try {
    const { handoffs, record } = await approvedHandoff();
    const adapter = new ArtifactExportAdapter(handoffs, () => 30_000);
    const receipt = await adapter.export(record.handoffId, directory);
    const bytes = readFileSync(receipt.filePath);
    const artifact = JSON.parse(bytes.toString("utf8"));
    assert.equal(artifact.artifactType, "ainun.approved-deliverable");
    assert.equal(artifact.handoffId, record.handoffId);
    assert.equal(artifact.payload.outputs[0].output.script, "approved content");
    assert.equal(receipt.artifactDigest, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(receipt.reused, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("repeated identical export reuses the existing artifact without overwriting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-export-"));
  try {
    const { handoffs, record } = await approvedHandoff();
    const adapter = new ArtifactExportAdapter(handoffs, () => 30_000);
    const first = await adapter.export(record.handoffId, directory);
    const second = await adapter.export(record.handoffId, directory);
    assert.equal(second.filePath, first.filePath);
    assert.equal(second.artifactDigest, first.artifactDigest);
    assert.equal(second.reused, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("export rejects a conflicting pre-existing file and unsafe handoff IDs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-export-"));
  try {
    const { handoffs, record } = await approvedHandoff();
    const path = join(directory, `${record.handoffId}.ainun.json`);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, "not the approved artifact");
    const adapter = new ArtifactExportAdapter(handoffs, () => 30_000);
    await assert.rejects(adapter.export(record.handoffId, directory), /artifact_export_conflict/);
    await assert.rejects(adapter.export("../escape", directory), /invalid_artifact_export_request/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("export rejects unknown handoffs and invalid timestamps", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-export-"));
  try {
    const adapter = new ArtifactExportAdapter({ read: async () => { throw new Error("deliverable_handoff_integrity_failed"); } }, () => 1);
    await assert.rejects(adapter.export("missing-handoff", directory), /deliverable_handoff_integrity_failed/);
    const invalidClock = new ArtifactExportAdapter({ read: async () => ({}) as never }, () => Number.NaN);
    await assert.rejects(invalidClock.export("valid-id", directory), /invalid_artifact_export_time/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
