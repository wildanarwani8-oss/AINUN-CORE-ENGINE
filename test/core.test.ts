import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTaskPolicy } from "../src/core/policy.ts";
import type { ApprovalGrant, TaskRequest } from "../src/core/contracts.ts";

const base: TaskRequest = {
  taskId: "task-001",
  actor: { id: "ceo-001", kind: "human" },
  action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  idempotencyKey: "idem-001",
  risk: "elevated"
};

const approval: ApprovalGrant = {
  approvalId: "approval-001",
  status: "approved",
  actorId: "ceo-001",
  taskId: "task-001",
  action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  requestId: "request-001",
  expiresAt: 2_000
};

test("denies elevated action without explicit approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base, undefined, 1_000), {
    allowed: false,
    reason: "approval_required"
  });
});

test("allows an elevated action with exact, unexpired approval binding", () => {
  assert.deepEqual(evaluateTaskPolicy(base, approval, 1_000), {
    allowed: true,
    reason: "valid_ceo_approval"
  });
});

test("denies approval bound to a different resource", () => {
  assert.deepEqual(
    evaluateTaskPolicy(base, { ...approval, resource: "repo:other" }, 1_000),
    { allowed: false, reason: "approval_mismatch" }
  );
});

test("denies expired approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base, approval, 2_000), {
    allowed: false,
    reason: "approval_expired"
  });
});

test("allows low-risk task under the baseline policy", () => {
  assert.deepEqual(evaluateTaskPolicy({ ...base, risk: "low" }), {
    allowed: true,
    reason: "policy_allow"
  });
});

test("fails closed on malformed request", () => {
  assert.deepEqual(evaluateTaskPolicy({ ...base, action: " " }), {
    allowed: false,
    reason: "invalid_request"
  });
});
