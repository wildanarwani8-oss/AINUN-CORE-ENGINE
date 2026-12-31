import test from "node:test";
import assert from "node:assert/strict";
import { AgentTaskRouter, AgentRoutingError } from "../src/core/task-router.ts";
import { AgentRuntimeRegistry } from "../src/core/runtime-registry.ts";
import { Orchestrator, InMemoryRunStore } from "../src/core/orchestrator.ts";
import type { AgentRuntime } from "../src/core/runtime.ts";
import type { Principal } from "../src/core/identity.ts";
import type { OrchestrationRequest } from "../src/core/orchestrator.ts";

const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};

function request(idempotencyKey: string, agentId?: string): OrchestrationRequest {
  return {
    task: {
      taskId: "cp19-task", actor: { id: "ainun-core", kind: "agent" },
      action: "agent.assign", resource: "module:research", idempotencyKey, risk: "low"
    },
    principal: ceo,
    authorization: {
      permission: "agent:assign",
      resource: { ownerType: "platform", ownerId: "ainun-platform", moduleId: "research", sensitivity: "normal" }
    },
    requestId: "cp19-request", objective: "Prepare a bounded research assignment", input: { topic: "routing" },
    ...(agentId ? { agentId } : {})
  };
}

function runtime(agentId: string, execute: AgentRuntime["execute"]): AgentRuntime {
  return { agentId, execute };
}

function setup(registry: AgentRuntimeRegistry) {
  const fallback = runtime("plato", async () => ({ output: "fallback" }));
  const orchestrator = new Orchestrator(fallback, undefined, new InMemoryRunStore(),
    Date.now, undefined, undefined, registry);
  return new AgentTaskRouter(orchestrator, registry);
}

test("routes to the sole explicitly declared capability owner", async () => {
  const registry = new AgentRuntimeRegistry();
  const invoked: string[] = [];
  registry.register(runtime("robert", async invocation => {
    invoked.push(invocation.agentId);
    return { output: { handledBy: invocation.agentId } };
  }), ["software.delivery"]);
  registry.register(runtime("plato", async () => ({ output: "not-selected" })), ["research.analysis"]);
  const router = setup(registry);
  const run = await router.execute("software.delivery", request("cp19-route-robert"));
  assert.equal(run.status, "succeeded");
  assert.equal(run.agentId, "robert");
  assert.deepEqual(run.result?.output, { handledBy: "robert" });
  assert.deepEqual(invoked, ["robert"]);
});

test("rejects a capability with no registered runtime without executing an agent", async () => {
  const registry = new AgentRuntimeRegistry();
  let calls = 0;
  registry.register(runtime("plato", async () => { calls += 1; return { output: "no" }; }), ["research.analysis"]);
  const router = setup(registry);
  await assert.rejects(router.execute("software.delivery", request("cp19-unavailable")),
    (error: unknown) => error instanceof AgentRoutingError && error.code === "agent_runtime_capability_unavailable");
  assert.equal(calls, 0);
});

test("rejects ambiguous capability ownership instead of choosing arbitrarily", async () => {
  const registry = new AgentRuntimeRegistry();
  registry.register(runtime("robert", async () => ({ output: "robert" })), ["content.review"]);
  registry.register(runtime("achilles", async () => ({ output: "achilles" })), ["content.review"]);
  const router = setup(registry);
  await assert.rejects(router.execute("content.review", request("cp19-ambiguous")),
    (error: unknown) => error instanceof AgentRoutingError && error.code === "agent_runtime_capability_ambiguous");
});

test("explicit agent selection must possess the requested capability", async () => {
  const registry = new AgentRuntimeRegistry();
  let calls = 0;
  registry.register(runtime("plato", async () => { calls += 1; return { output: "no" }; }), ["research.analysis"]);
  const router = setup(registry);
  await assert.rejects(router.execute("software.delivery", request("cp19-mismatch", "plato")),
    (error: unknown) => error instanceof AgentRoutingError && error.code === "agent_runtime_capability_mismatch");
  assert.equal(calls, 0);
});

test("capabilities must be explicitly declared and valid", () => {
  const registry = new AgentRuntimeRegistry();
  const adapter = runtime("robert", async () => ({ output: "unused" }));
  assert.throws(() => registry.register(adapter, ["Software Delivery"]), /invalid_agent_runtime_capabilities/);
  assert.throws(() => registry.register(adapter, ["research.analysis", "research.analysis"]), /invalid_agent_runtime_capabilities/);
  assert.deepEqual(registry.listRegisteredAgentIds(), []);
});

test("physical characters and governance identities cannot receive routed runtimes", () => {
  const registry = new AgentRuntimeRegistry();
  assert.throws(() => registry.register(runtime("founder", async () => ({ output: null })), ["governance.approval"]),
    /agent_runtime_identity_not_allowed/);
  assert.throws(() => registry.register(runtime("pak-guru-aidan", async () => ({ output: null })), ["education.host"]),
    /agent_runtime_identity_not_allowed/);
});
