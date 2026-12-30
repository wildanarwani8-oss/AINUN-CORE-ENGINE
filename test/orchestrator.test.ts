import test from "node:test";
import assert from "node:assert/strict";
import { OrchestrationError, Orchestrator, InMemoryRunStore } from "../src/core/orchestrator.ts";
import { ApprovalService } from "../src/core/approval.ts";
import type { AgentInvocation, AgentRuntime, AgentRuntimeResult } from "../src/core/runtime.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";
import { AgentRuntimeRegistry } from "../src/core/runtime-registry.ts";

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


test("registry selects the explicitly requested living-agent runtime", async () => {
  const registry = new AgentRuntimeRegistry();
  const calls: string[] = [];
  const robert: AgentRuntime = {
    agentId: "robert",
    async execute(invocation) {
      calls.push(invocation.agentId);
      return { output: { selected: invocation.agentId }, metadata: { runtimeId: "robert-test" } };
    }
  };
  registry.register(robert);
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => ({ output: "wrong fallback" })),
    undefined, undefined, undefined, undefined, undefined, registry
  );
  const run = await orchestrator.execute({
    ...request(lowRiskTask("cp16-robert-idem")),
    agentId: "robert"
  });
  assert.equal(run.status, "succeeded");
  assert.equal(run.agentId, "robert");
  assert.deepEqual(run.result?.output, { selected: "robert" });
  assert.deepEqual(calls, ["robert"]);
});

test("registry-backed orchestration rejects an agent without a registered runtime", async () => {
  const registry = new AgentRuntimeRegistry();
  const orchestrator = new Orchestrator(
    fakeRuntime(async () => ({ output: "wrong fallback" })),
    undefined, undefined, undefined, undefined, undefined, registry
  );
  await assert.rejects(
    orchestrator.execute({
      ...request(lowRiskTask("cp16-unregistered-idem")),
      agentId: "angel"
    }),
    (error: unknown) => error instanceof OrchestrationError &&
      error.code === "agent_runtime_not_registered"
  );
});

test("legacy fixed-runtime orchestration rejects a mismatched requested identity", async () => {
  const orchestrator = new Orchestrator(fakeRuntime(async () => ({ output: "should not run" })));
  await assert.rejects(
    orchestrator.execute({
      ...request(lowRiskTask("cp16-mismatch-idem")),
      agentId: "robert"
    }),
    (error: unknown) => error instanceof OrchestrationError &&
      error.code === "agent_runtime_not_registered"
  );
});
