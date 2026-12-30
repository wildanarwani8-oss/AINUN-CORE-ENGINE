import test from "node:test";
import assert from "node:assert/strict";
import { OrchestrationError, Orchestrator, InMemoryRunStore } from "../src/core/orchestrator.ts";
import { ApprovalService } from "../src/core/approval.ts";
import type { AgentInvocation, AgentRuntime, AgentRuntimeResult } from "../src/core/runtime.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";
import { TrustedIdentityAdapter } from "../src/core/trusted-identity-adapter.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};

function request(task: TaskRequest, principal: Principal = ceo) {
  return {
    task,
    principal,
    authorization: {
      permission: "agent:assign",
      resource: {
        ownerType: "platform" as const,
        ownerId: "ainun-platform",
        moduleId: "research",
        sensitivity: "normal" as const
      }
    },
    requestId: "cp05-request-001",
    objective: "Prepare a bounded research assignment",
    input: { topic: "orchestration architecture" }
  };
}

function lowRiskTask(idempotencyKey = "cp05-idem-001"): TaskRequest {
  return {
    taskId: "cp05-task-001",
    actor: { id: "ainun-core", kind: "agent" },
    action: "agent.assign",
    resource: "module:research",
    idempotencyKey,
    risk: "low"
  };
}

function fakeRuntime(
  execute: (invocation: AgentInvocation) => Promise<AgentRuntimeResult>
): AgentRuntime {
  return { agentId: "plato", execute };
}

test("Orchestrator completes an authorized task through the runtime contract", async () => {
  const calls: AgentInvocation[] = [];
  const orchestrator = new Orchestrator(fakeRuntime(async (invocation) => {
    calls.push(invocation);
    return { output: { accepted: true }, metadata: { runtimeId: "test-runtime" } };
  }));
  const run = await orchestrator.execute(request(lowRiskTask()));

  assert.equal(run.status, "succeeded");
  assert.equal(run.agentId, "plato");
  assert.deepEqual(run.result?.output, { accepted: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runId, run.runId);
  assert.equal(calls[0].requestId, "cp05-request-001");
});

test("idempotency returns the original run without executing twice", async () => {
  let calls = 0;
  const orchestrator = new Orchestrator(fakeRuntime(async () => {
    calls += 1;
    return { output: "done" };
  }));
  const first = await orchestrator.execute(request(lowRiskTask()));
  const second = await orchestrator.execute(request(lowRiskTask()));

  assert.equal(second.runId, first.runId);
  assert.equal(calls, 1);
});

test("idempotency key cannot be reused for a different task", async () => {
  const orchestrator = new Orchestrator(fakeRuntime(async () => ({ output: "done" })));
  await orchestrator.execute(request(lowRiskTask()));
  const conflicting = { ...lowRiskTask(), taskId: "different-task" };
  await assert.rejects(
    orchestrator.execute(request(conflicting)),
    (error: unknown) => error instanceof OrchestrationError && error.code === "idempotency_conflict"
  );
});

test("unverified actor mismatch is rejected before runtime execution", async () => {
  let calls = 0;
  const orchestrator = new Orchestrator(fakeRuntime(async () => {
    calls += 1;
    return { output: "should not run" };
  }));
  await assert.rejects(
    orchestrator.execute(request(lowRiskTask(), { ...ceo, subject: "different-agent" })),
    (error: unknown) => error instanceof OrchestrationError && error.code === "invalid_or_unverified_actor"
  );
  assert.equal(calls, 0);
});

test("elevated task requires a trusted single-use Founder approval", async () => {
  const task: TaskRequest = { ...lowRiskTask("cp05-elevated-idem"), risk: "elevated" };
  let calls = 0;
  const approvalService = new ApprovalService({
    verifyFounderSession: async (credential) => credential === "founder-session" ? founder : null
  }, undefined, () => 1_000);
  const orchestrator = new Orchestrator(fakeRuntime(async () => {
    calls += 1;
    return { output: "approved" };
  }), approvalService, new InMemoryRunStore(), () => 1_000);

  await assert.rejects(
    orchestrator.execute(request(task)),
    (error: unknown) => error instanceof OrchestrationError && error.code === "policy_approval_required"
  );
  const issued = await approvalService.issue({ task, requestId: "cp05-request-001" }, "founder-session");
  const approvedRun = await orchestrator.execute({
    ...request(task),
    approvalId: issued.approvalId
  });

  assert.equal(approvedRun.status, "succeeded");
  assert.equal(calls, 1);
});

test("runtime exceptions become a bounded failed run without leaking exception text", async () => {
  const orchestrator = new Orchestrator(fakeRuntime(async () => {
    throw new Error("private provider credential detail");
  }));
  const run = await orchestrator.execute(request(lowRiskTask("cp05-failure-idem")));

  assert.equal(run.status, "failed");
  assert.deepEqual(run.failure, {
    code: "runtime_execution_failed",
    message: "Agent runtime execution failed."
  });
  assert.equal(JSON.stringify(run).includes("private provider credential detail"), false);
});

test("run store rejects illegal lifecycle transitions", async () => {
  const store = new InMemoryRunStore();
  await store.create({
    runId: "run-001", taskId: "task-001", idempotencyKey: "idem-001",
    actorId: "ainun-core", action: "agent.assign", resource: "module:research",
    agentId: "plato", status: "accepted", createdAt: 1, updatedAt: 1
  });
  await assert.rejects(store.transition("run-001", "succeeded"), /invalid_run_transition/);
});


import { PrincipalAuthorizationService } from "../src/core/principal-authorization.ts";

async function trustedRequest(task: TaskRequest, principal: Principal = ceo) {
  const adapter = new TrustedIdentityAdapter({
    async verifySession(credential) { return credential === "valid-server-session" ? principal : null; }
  });
  const verifiedIdentity = await adapter.authenticate("valid-server-session");
  if (!verifiedIdentity) throw new Error("test_identity_setup_failed");
  return {
    task,
    verifiedIdentity,
    authorization: {
      permission: "agent:assign",
      resource: {
        ownerType: "platform" as const,
        ownerId: "ainun-platform",
        moduleId: "research",
        sensitivity: "normal" as const
      }
    },
    requestId: "cp16-trusted-request-001",
    objective: "Execute through persistent trusted identity",
    input: { scope: "assigned" }
  };
}

test("CP-16 orchestrator resolves and authorizes principal from trusted storage", async () => {
  let calls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({
    async get(subject) { return subject === ceo.subject ? ceo : undefined; }
  });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { calls += 1; return { output: "authorized" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  const run = await orchestrator.execute(await trustedRequest(lowRiskTask("cp16-trusted-idem")));
  assert.equal(run.status, "succeeded");
  assert.equal(calls, 1);
});

test("CP-16 denies unknown trusted subjects before runtime execution", async () => {
  let calls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({ async get() { return undefined; } });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { calls += 1; return { output: "must not execute" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  await assert.rejects(
    orchestrator.execute(await trustedRequest({ ...lowRiskTask("cp16-unknown-idem"), actor: { id: "unknown-subject", kind: "agent" } }, { ...ceo, subject: "unknown-subject" })),
    (error: unknown) => error instanceof OrchestrationError && error.code === "authorization_principal_not_found"
  );
  assert.equal(calls, 0);
});

test("CP-16 trusted CEO identity cannot claim Founder-only permissions", async () => {
  let calls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({
    async get(subject) { return subject === ceo.subject ? ceo : undefined; }
  });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { calls += 1; return { output: "must not execute" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  const req = await trustedRequest(lowRiskTask("cp16-ceo-denied"));
  req.authorization.permission = "repository:write";
  await assert.rejects(
    orchestrator.execute(req),
    (error: unknown) => error instanceof OrchestrationError && error.code === "authorization_founder_authority_required"
  );
  assert.equal(calls, 0);
});

test("CP-16 rejects a task actor that differs from the trusted subject", async () => {
  let calls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({
    async get(subject) { return subject === ceo.subject ? ceo : undefined; }
  });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { calls += 1; return { output: "must not execute" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  await assert.rejects(
    orchestrator.execute(await trustedRequest({ ...lowRiskTask("cp16-subject-mismatch"), actor: { id: founder.subject, kind: "human" } })),
    (error: unknown) => error instanceof OrchestrationError && error.code === "invalid_or_unverified_actor"
  );
  assert.equal(calls, 0);
});


test("CP-17 reauthorizes a trusted principal before returning an idempotent replay", async () => {
  let lookups = 0;
  let runtimeCalls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({
    async get(subject) {
      lookups += 1;
      return lookups === 1 && subject === ceo.subject ? ceo : undefined;
    }
  });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { runtimeCalls += 1; return { output: "private prior result" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  const req = await trustedRequest(lowRiskTask("cp17-replay-authorization"));
  const first = await orchestrator.execute(req);
  assert.equal(first.status, "succeeded");

  await assert.rejects(
    orchestrator.execute(req),
    (error: unknown) => error instanceof OrchestrationError &&
      error.code === "authorization_principal_not_found"
  );
  assert.equal(lookups, 2);
  assert.equal(runtimeCalls, 1);
});


test("CP-18 rejects a structurally forged identity context", async () => {
  let calls = 0;
  const principalAuthorization = new PrincipalAuthorizationService({
    async get(subject) { return subject === ceo.subject ? ceo : undefined; }
  });
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => { calls += 1; return { output: "must not execute" }; }),
    undefined, new InMemoryRunStore(), Date.now, undefined, principalAuthorization
  );
  const forged = Object.freeze({}) as import("../src/core/trusted-identity-adapter.ts").VerifiedIdentityContext;
  await assert.rejects(
    orchestrator.execute({
      ...await trustedRequest(lowRiskTask("cp18-forged-context")),
      verifiedIdentity: forged
    }),
    (error: unknown) => error instanceof OrchestrationError && error.code === "invalid_or_unverified_actor"
  );
  assert.equal(calls, 0);
});
