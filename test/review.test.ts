import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FounderReviewService, InMemoryFounderReviewStore, SqliteFounderReviewStore,
  type FounderReviewStore
} from "../src/core/review.ts";
import type { AgentCollaborationResult } from "../src/core/collaboration.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
function result(): AgentCollaborationResult {
  return {
    collaborationId: "collab-video-001",
    participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
    workflow: {
      workflowId: "collab-video-001", status: "succeeded",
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
function service(store: FounderReviewStore = new InMemoryFounderReviewStore(), identity: Principal | null = founder) {
  return new FounderReviewService({
    verifyFounderSession: async credential => credential === "valid-session" ? identity : null
  }, store, () => 10_000);
}

test("only a verified human Founder can approve a final collaboration result", async () => {
  const reviews = service(new InMemoryFounderReviewStore(), ceo);
  const submitted = await reviews.submit(result());
  await assert.rejects(reviews.decide(submitted.reviewId, "approved", "valid-session"), /founder_verification_failed/);
  const founderReviews = service(new InMemoryFounderReviewStore(), founder);
  const item = await founderReviews.submit(result());
  const decided = await founderReviews.decide(item.reviewId, "approved", "valid-session");
  assert.equal(decided.status, "approved");
  assert.equal(decided.decidedBy, "founder-001");
});

test("rejected, pending, and altered results cannot be treated as approved", async () => {
  const store = new InMemoryFounderReviewStore();
  const reviews = service(store);
  const item = await reviews.submit(result());
  await assert.rejects(reviews.assertApproved(item.reviewId, result()), /founder_review_not_approved/);
  await reviews.decide(item.reviewId, "rejected", "valid-session", "Needs revision");
  await assert.rejects(reviews.assertApproved(item.reviewId, result()), /founder_review_not_approved/);
  const second = await reviews.submit({ ...result(), collaborationId: "collab-video-002",
    workflow: { ...result().workflow, workflowId: "collab-video-002" } });
  await reviews.decide(second.reviewId, "approved", "valid-session");
  const original = result();
  const changed: AgentCollaborationResult = {
    ...original,
    workflow: {
      ...original.workflow,
      aggregate: {
        ...original.workflow.aggregate,
        outputs: [{ ...original.workflow.aggregate.outputs[0], output: { script: "changed after approval" } }]
      }
    }
  };
  await assert.rejects(reviews.assertApproved(second.reviewId, changed), /founder_review_not_approved/);
});

test("only successful complete collaboration results can be submitted", async () => {
  const reviews = service();
  await assert.rejects(reviews.submit({ ...result(), workflow: { ...result().workflow, status: "partial" } }),
    /review_requires_successful_collaboration/);
  await assert.rejects(reviews.submit({ ...result(), workflow: { ...result().workflow,
    aggregate: { successfulStepCount: 0, outputs: [] } } }), /review_requires_successful_collaboration/);
});

test("review decisions are single-use and recorded in audit", async () => {
  const store = new InMemoryFounderReviewStore();
  const reviews = service(store);
  const item = await reviews.submit(result());
  await reviews.decide(item.reviewId, "approved", "valid-session");
  await assert.rejects(reviews.decide(item.reviewId, "rejected", "valid-session"), /review_not_pending/);
  assert.deepEqual((await store.listAuditEvents(item.reviewId)).map(event => event.eventType).sort(),
    ["review.approved", "review.submitted"]);
});

test("SQLite review and audit survive restart; Founder decision is durable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-review-"));
  const path = join(directory, "reviews.sqlite");
  try {
    const store = new SqliteFounderReviewStore(path);
    const reviews = service(store);
    const item = await reviews.submit(result());
    await reviews.decide(item.reviewId, "approved", "valid-session");
    store.close();
    const reopened = new SqliteFounderReviewStore(path);
    const durable = await reopened.get(item.reviewId);
    assert.equal(durable?.status, "approved");
    assert.equal(durable?.decidedBy, "founder-001");
    assert.deepEqual((await reopened.listAuditEvents(item.reviewId)).map(event => event.eventType).sort(),
      ["review.approved", "review.submitted"]);
    reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite decision cannot be consumed twice", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-review-race-"));
  const path = join(directory, "reviews.sqlite");
  try {
    const store = new SqliteFounderReviewStore(path);
    const reviews = service(store);
    const item = await reviews.submit(result());
    const outcomes = await Promise.allSettled([
      reviews.decide(item.reviewId, "approved", "valid-session"),
      reviews.decide(item.reviewId, "rejected", "valid-session")
    ]);
    assert.equal(outcomes.filter(value => value.status === "fulfilled").length, 1);
    assert.equal((await store.listAuditEvents(item.reviewId)).length, 2);
    store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
