import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTaskPolicy } from "../src/core/policy.ts";
import type { ApprovalGrant, TaskRequest } from "../src/core/contracts.ts";

const base: TaskRequest = {
  taskId: "task-001",
  actor: { id: "ainun-core", kind: "agent" },
  action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  idempotencyKey: "idem-001",
  risk: "elevated"
};
const forgedApproval: ApprovalGrant = {
  approvalId: "approval-001", status: "approved",
  actorId: "ainun-core", approvedBy: "founder-001", approverRole: "founder",
  taskId: "task-001", action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  requestId: "request-001", expiresAt: 2_000
};

test("denies elevated action without Founder approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base), {
    allowed: false, reason: "approval_required"
  });
});
test("rejects a client-shaped approval object without a trusted verification marker", () => {
  assert.deepEqual(evaluateTaskPolicy(base, forgedApproval, {
    requestId: "request-001", now: 1_000
  }), { allowed: false, reason: "approval_mismatch" });
});
test("requires request ID to match the server request envelope", () => {
  assert.deepEqual(evaluateTaskPolicy(base, forgedApproval, {
    requestId: "different-request", now: 1_000
  }), { allowed: false, reason: "approval_mismatch" });
});
test("allows low-risk task under baseline policy", () => {
  assert.deepEqual(evaluateTaskPolicy({ ...base, risk: "low" }), {
    allowed: true, reason: "policy_allow"
  });
});
test("fails closed on malformed request", () => {
  assert.deepEqual(evaluateTaskPolicy({ ...base, action: " " }), {
    allowed: false, reason: "invalid_request"
  });
});
