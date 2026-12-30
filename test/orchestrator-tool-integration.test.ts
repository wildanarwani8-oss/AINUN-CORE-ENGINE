import test from "node:test";
import assert from "node:assert/strict";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { ToolExecutionGateway } from "../src/core/tool-gateway.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";
import type { AgentRuntime } from "../src/core/runtime.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";

const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
const grant: CapabilityGrant = {
  grantId: "cp13-grant-001", agentId: "ainun-core", toolId: "notes.read",
  action: "read", resource: "workspace:project", expiresAt: 9_000
};
function task(risk: TaskRequest["risk"] = "low", idempotencyKey = "cp13-idem-001"): TaskRequest {
  return {
    taskId: "cp13-task-001", actor: { id: "ainun-core", kind: "agent" },
    action: "read", resource: "workspace:project", idempotencyKey, risk
  };
}
function request(risk: TaskRequest["risk"] = "low", idempotencyKey?: string) {
  return {
    task: task(risk, idempotencyKey),
    principal: ceo,
    authorization: {
      permission: "agent:assign",
      resource: {
        ownerType: "platform" as const, ownerId: "ainun-platform",
        moduleId: "research", sensitivity: "normal" as const
      }
    },
    requestId: "cp13-request-001",
    objective: "Read project notes",
    input: {},
    tool: { toolId: "notes.read", input: { title: "Architecture" } }
  };
}
const unusedRuntime: AgentRuntime = {
  agentId: "ainun-core",
  execute: async () => { throw new Error("runtime must not be called for tool tasks"); }
};

test("orchestrator routes authorized tool requests through the capability gateway", async () => {
  const gateway = new ToolExecutionGateway([grant], () => 1_000);
  let calls = 0;
  gateway.register({ id: "notes.read", execute: async (input) => {
    calls += 1;
    return { title: input.title, source: "local-tool" };
  } });
  const orchestrator = new Orchestrator(unusedRuntime, undefined, undefined, () => 1_000, undefined, gateway);
  const run = await orchestrator.execute(request());

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.result?.output, { title: "Architecture", source: "local-tool" });
  assert.equal(run.result?.metadata?.runtimeId, "capability-gated-tool-gateway");
  assert.equal(calls, 1);
});

test("orchestrator records a failed run and never calls tool without exact capability", async () => {
  const gateway = new ToolExecutionGateway([], () => 1_000);
  let calls = 0;
  gateway.register({ id: "notes.read", execute: async () => { calls += 1; } });
  const orchestrator = new Orchestrator(unusedRuntime, undefined, undefined, () => 1_000, undefined, gateway);
  const run = await orchestrator.execute(request());

  assert.equal(run.status, "failed");
  assert.deepEqual(run.failure, {
    code: "tool_execution_failed", message: "Tool execution failed."
  });
  assert.equal(calls, 0);
});

test("Founder approval policy blocks elevated tool execution before gateway access", async () => {
  const gateway = new ToolExecutionGateway([grant], () => 1_000);
  let calls = 0;
  gateway.register({ id: "notes.read", execute: async () => { calls += 1; return "secret"; } });
  const orchestrator = new Orchestrator(unusedRuntime, undefined, undefined, () => 1_000, undefined, gateway);

  await assert.rejects(orchestrator.execute(request("elevated", "cp13-elevated-idem")), /policy_approval_required/);
  assert.equal(calls, 0);
});


test("orchestrator contains an unexpected gateway adapter exception and closes the run", async () => {
  const throwingGateway = {
    execute: async () => { throw new Error("private adapter details must not escape"); }
  } as unknown as ToolExecutionGateway;
  const orchestrator = new Orchestrator(
    unusedRuntime, undefined, undefined, () => 1_000, undefined, throwingGateway
  );

  const run = await orchestrator.execute(request());
  assert.equal(run.status, "failed");
  assert.deepEqual(run.failure, {
    code: "tool_execution_failed", message: "Tool execution failed."
  });
  assert.equal(JSON.stringify(run).includes("private adapter details"), false);
});
