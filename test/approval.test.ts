import test from "node:test";
import assert from "node:assert/strict";
import {
  ApprovalService,
  InMemoryApprovalAuditSink
} from "../src/core/approval.ts";
import { evaluateTaskPolicy } from "../src/core/policy.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
const task: TaskRequest = {
  taskId: "task-001",
  actor: { id: "ainun-core", kind: "agent" },
  action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  idempotencyKey: "idem-001",
  risk: "elevated"
};

function serviceFor(
  identity: Principal | null,
  clock: { now: number },
  audit = new InMemoryApprovalAuditSink()
) {
  return {
    audit,
    service: new ApprovalService(
      { verifyFounderSession: async () => identity },
      undefined,
      () => clock.now,
      audit
    )
  };
}

test("only a verified human Founder can issue an approval", async () => {
  await assert.rejects(
    serviceFor(ceo, { now: 1_000 }).service.issue(
      { task, requestId: "request-001" }, "session"
    ),
    /founder_verification_failed/
  );
  await assert.rejects(
    serviceFor({ ...founder, status: "suspended" }, { now: 1_000 }).service.issue(
      { task, requestId: "request-001" }, "session"
    ),
    /founder_verification_failed/
  );
  const issued = await serviceFor(founder, { now: 1_000 }).service.issue(
    { task, requestId: "request-001" }, "session"
  );
  assert.ok(issued.approvalId);
});

test("verified approval is bound to exact task and request", async () => {
  const { service } = serviceFor(founder, { now: 1_000 });
  const issued = await service.issue({ task, requestId: "request-001" }, "session");
  const grant = await service.consume(issued.approvalId, task, "request-001");
  assert.ok(grant);
  assert.deepEqual(evaluateTaskPolicy(task, grant, {
    requestId: "request-001", now: 1_000
  }), { allowed: true, reason: "valid_founder_approval" });
});

test("approval cannot be consumed for a different resource", async () => {
  const { service } = serviceFor(founder, { now: 1_000 });
  const issued = await service.issue({ task, requestId: "request-001" }, "session");
  const wrongTask = { ...task, resource: "repo:other" };
  assert.equal(await service.consume(issued.approvalId, wrongTask, "request-001"), undefined);
  assert.equal(await service.consume(issued.approvalId, task, "request-001"), undefined);
});

test("approval is single-use", async () => {
  const { service } = serviceFor(founder, { now: 1_000 });
  const issued = await service.issue({ task, requestId: "request-001" }, "session");
  assert.ok(await service.consume(issued.approvalId, task, "request-001"));
  assert.equal(await service.consume(issued.approvalId, task, "request-001"), undefined);
});

test("expired approval is rejected at consumption time", async () => {
  const clock = { now: 1_000 };
  const { service } = serviceFor(founder, clock);
  const issued = await service.issue(
    { task, requestId: "request-001", ttlMs: 1_000 }, "session"
  );
  clock.now = issued.expiresAt;
  assert.equal(await service.consume(issued.approvalId, task, "request-001"), undefined);
});

test("approval is bound to the exact actor and action", async () => {
  const { service } = serviceFor(founder, { now: 1_000 });
  const issued = await service.issue({ task, requestId: "request-001" }, "session");
  assert.equal(
    await service.consume(
      issued.approvalId,
      { ...task, actor: { id: "other-agent", kind: "agent" } },
      "request-001"
    ),
    undefined
  );
});

test("approval issue and consumption append audit events", async () => {
  const { service, audit } = serviceFor(founder, { now: 1_000 });
  const issued = await service.issue({ task, requestId: "request-001" }, "session");
  await service.consume(issued.approvalId, task, "request-001");
  assert.deepEqual(audit.snapshot().map((event) => event.eventType), [
    "approval.issued",
    "approval.consumed"
  ]);
});
