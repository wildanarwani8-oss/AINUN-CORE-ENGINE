import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeliverableHandoffService,
  InMemoryDeliverableHandoffStore,
  SqliteDeliverableHandoffStore
} from "../src/core/deliverable.ts";
import { FounderReviewService, InMemoryFounderReviewStore, SqliteFounderReviewStore } from "../src/core/review.ts";
import type { AgentCollaborationResult } from "../src/core/collaboration.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};

function result(): AgentCollaborationResult {
  return {
    collaborationId: "collab-video-001",
    participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
    workflow: {
      workflowId: "collab-video-001",
      status: "succeeded",
      steps: [{
        stepId: "script",
        status: "succeeded",
        run: {
          runId: "run-script", taskId: "script", idempotencyKey: "idem-script",
          actorId: "ainun-core", action: "agent.assign", resource: "module:video",
          agentId: "plato", status: "succeeded", createdAt: 1, updatedAt: 2,
          result: { output: { script: "approved content" } }
        }
      }],
      aggregate: {
        successfulStepCount: 1,
        outputs: [{
          stepId: "script", runId: "run-script", agentId: "plato",
          output: { script: "approved content" }
        }]
      }
    }
  };
}

async function setup(store = new InMemoryDeliverableHandoffStore()) {
  const reviewStore = new InMemoryFounderReviewStore();
  const reviews = new FounderReviewService({
    verifyFounderSession: async credential => credential === "valid-session" ? founder : null
  }, reviewStore, () => 10_000);
  const collaboration = result();
  const submitted = await reviews.submit(collaboration);
  const handoff = new DeliverableHandoffService(reviews, store, () => 20_000);
  return { reviews, collaboration, submitted, handoff, reviewStore };
}

test("handoff is blocked until the Founder has approved the exact collaboration result", async () => {
  const state = await setup();
  await assert.rejects(
    state.handoff.handoff(state.submitted.reviewId, state.collaboration, "ainun-core"),
    /founder_approval_required_for_handoff/
  );
  await state.reviews.decide(state.submitted.reviewId, "approved", "valid-session");
  const record = await state.handoff.handoff(state.submitted.reviewId, state.collaboration, "ainun-core");
  assert.equal(record.reviewId, state.submitted.reviewId);
  assert.equal(record.actorId, "ainun-core");
});

test("handoff payload contains approved outputs and a verifiable manifest", async () => {
  const state = await setup();
  await state.reviews.decide(state.submitted.reviewId, "approved", "valid-session");
  const record = await state.handoff.handoff(state.submitted.reviewId, state.collaboration, "ainun-core");
  const payload = await state.handoff.read(record.handoffId);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.approvedBy, "founder-001");
  assert.equal(payload.outputs[0].output.script, "approved content");
  assert.equal(payload.collaborationId, state.collaboration.collaborationId);
  assert.equal((await state.handoff.listAuditEvents(state.submitted.reviewId)).length, 1);
});

test("handoff rejects a result changed after Founder approval", async () => {
  const state = await setup();
  await state.reviews.decide(state.submitted.reviewId, "approved", "valid-session");
  const changed: AgentCollaborationResult = {
    ...state.collaboration,
    workflow: {
      ...state.collaboration.workflow,
      aggregate: {
        ...state.collaboration.workflow.aggregate,
        outputs: [{
          ...state.collaboration.workflow.aggregate.outputs[0],
          output: { script: "changed after approval" }
        }]
      }
    }
  };
  await assert.rejects(
    state.handoff.handoff(state.submitted.reviewId, changed, "ainun-core"),
    /founder_review_not_approved/
  );
});

test("repeated handoff is idempotent and does not duplicate audit events", async () => {
  const state = await setup();
  await state.reviews.decide(state.submitted.reviewId, "approved", "valid-session");
  const first = await state.handoff.handoff(state.submitted.reviewId, state.collaboration, "ainun-core");
  const second = await state.handoff.handoff(state.submitted.reviewId, state.collaboration, "ainun-core");
  assert.equal(second.handoffId, first.handoffId);
  assert.equal((await state.handoff.listAuditEvents(state.submitted.reviewId)).length, 1);
});

test("SQLite handoff payload and audit survive restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-handoff-"));
  const path = join(directory, "handoffs.sqlite");
  try {
    const reviewStore = new SqliteFounderReviewStore(join(directory, "reviews.sqlite"));
    const reviews = new FounderReviewService({
      verifyFounderSession: async credential => credential === "valid-session" ? founder : null
    }, reviewStore, () => 10_000);
    const collaboration = result();
    const submitted = await reviews.submit(collaboration);
    await reviews.decide(submitted.reviewId, "approved", "valid-session");
    const store = new SqliteDeliverableHandoffStore(path);
    const service = new DeliverableHandoffService(reviews, store, () => 20_000);
    const record = await service.handoff(submitted.reviewId, collaboration, "ainun-core");
    store.close();
    const reopened = new SqliteDeliverableHandoffStore(path);
    const resumed = new DeliverableHandoffService(reviews, reopened, () => 30_000);
    const durable = await resumed.getByReviewId(submitted.reviewId);
    assert.equal(durable?.handoffId, record.handoffId);
    assert.equal((await resumed.read(record.handoffId)).outputs[0].output.script, "approved content");
    assert.equal((await resumed.listAuditEvents(submitted.reviewId)).length, 1);
    reopened.close();
    reviewStore.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("handoff requires a complete successful result", async () => {
  const state = await setup();
  await state.reviews.decide(state.submitted.reviewId, "approved", "valid-session");
  const incomplete: AgentCollaborationResult = {
    ...state.collaboration,
    workflow: {
      ...state.collaboration.workflow,
      status: "partial"
    }
  };
  await assert.rejects(
    state.handoff.handoff(state.submitted.reviewId, incomplete, "ainun-core"),
    /founder_review_not_approved/
  );
});
