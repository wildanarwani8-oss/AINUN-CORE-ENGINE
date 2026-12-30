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
const approval: ApprovalGrant = {
  approvalId: "approval-001", status: "approved",
  actorId: "ainun-core", approvedBy: "founder-001", approverRole: "founder",
  taskId: "task-001", action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  requestId: "request-001", expiresAt: 2_000
};

test("denies elevated action without Founder approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base, undefined, 1_000), {
    allowed: false, reason: "approval_required"
  });
});
test("allows exact, unexpired Founder approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base, approval, 1_000), {
    allowed: true, reason: "valid_founder_approval"
  });
});
test("denies approval bound to a different resource", () => {
  assert.deepEqual(evaluateTaskPolicy(base, { ...approval, resource: "repo:other" }, 1_000), {
    allowed: false, reason: "approval_mismatch"
  });
});
test("denies approval that claims CEO instead of Founder", () => {
  assert.deepEqual(evaluateTaskPolicy(base, { ...approval, approverRole: "founder", approvedBy: "" }, 1_000), {
    allowed: false, reason: "approval_mismatch"
  });
});
test("denies expired approval", () => {
  assert.deepEqual(evaluateTaskPolicy(base, approval, 2_000), {
    allowed: false, reason: "approval_expired"
  });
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
