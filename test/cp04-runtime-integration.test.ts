import test from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../src/core/authorization.ts";
import { ApprovalService, InMemoryApprovalAuditSink } from "../src/core/approval.ts";
import { evaluateTaskPolicy } from "../src/core/policy.ts";
import { CHARACTER_MASTER_REGISTRY, findCharacterMasterEntry } from "../src/registry/index.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";

test("CP-04 integrates registry, CEO scope, Founder approval, and fail-closed policy", async () => {
  const founder: Principal = {
    subject: "founder-001",
    kind: "human",
    roles: ["founder"],
    status: "active",
    issuer: "trusted-session-adapter"
  };
  const ceo: Principal = {
    subject: "ainun-core",
    kind: "agent",
    roles: ["ceo"],
    status: "active",
    issuer: "trusted-agent-registry"
  };
  const task: TaskRequest = {
    taskId: "cp04-task-001",
    actor: { id: "ainun-core", kind: "agent" },
    action: "agent.assign",
    resource: "module:research",
    idempotencyKey: "cp04-idem-001",
    risk: "elevated"
  };
  const requestId = "cp04-request-001";
  const audit = new InMemoryApprovalAuditSink();
  const approvals = new ApprovalService(
    {
      verifyFounderSession: async (credential) =>
        credential === "founder-session" ? founder : null
    },
    undefined,
    () => 1_000,
    audit
  );

  assert.equal(CHARACTER_MASTER_REGISTRY.length, 21);
  assert.equal(findCharacterMasterEntry("ainun-core")?.title, "CEO — koordinasi operasional");
  assert.equal(findCharacterMasterEntry("founder")?.kind, "governance");
  assert.equal(findCharacterMasterEntry("pak-guru-aidan")?.runtimeStatus, "not_an_ai_agent");

  const assignment = authorize(ceo, {
    permission: "agent:assign",
    resource: {
      ownerType: "platform",
      ownerId: "ainun-platform",
      moduleId: "research",
      sensitivity: "normal"
    }
  });
  assert.equal(assignment.allowed, true);

  const founderOnlyWrite = authorize(ceo, {
    permission: "repository:write",
    resource: {
      ownerType: "platform",
      ownerId: "ainun-platform",
      moduleId: "repository",
      sensitivity: "normal"
    }
  });
  assert.deepEqual(founderOnlyWrite, {
    allowed: false,
    reason: "founder_authority_required"
  });

  assert.deepEqual(evaluateTaskPolicy(task), {
    allowed: false,
    reason: "approval_required"
  });

  const issued = await approvals.issue({ task, requestId }, "founder-session");
  const grant = await approvals.consume(issued.approvalId, task, requestId);
  assert.ok(grant);
  assert.deepEqual(evaluateTaskPolicy(task, grant, {
    requestId,
    now: 1_000
  }), {
    allowed: true,
    reason: "valid_founder_approval"
  });

  assert.equal(
    await approvals.consume(issued.approvalId, task, requestId),
    undefined,
    "Founder approval must be single-use"
  );
  assert.deepEqual(
    audit.snapshot().map((event) => event.eventType),
    ["approval.issued", "approval.consumed"]
  );
});
