import test from "node:test";
import assert from "node:assert/strict";
import { AgentWorkflowCoordinator, WorkflowPlanError } from "../src/core/workflow.ts";
import type { OrchestrationRequest, RunRecord } from "../src/core/orchestrator.ts";

function request(taskId: string): OrchestrationRequest {
  return {
    task: {
      taskId, actor: { id: "ainun-core", kind: "agent" }, action: "agent.assign",
      resource: "module:research", idempotencyKey: `idem-${taskId}`, risk: "low"
    },
    principal: {
      subject: "ainun-core", kind: "agent", roles: ["ceo"],
      status: "active", issuer: "trusted-agent-registry"
    },
    authorization: {
      permission: "agent:assign",
      resource: {
        ownerType: "platform", ownerId: "ainun-platform",
        moduleId: "research", sensitivity: "normal"
      }
    },
    requestId: `request-${taskId}`, objective: `Work on ${taskId}`, input: {}
  };
}

function run(taskId: string, status: RunRecord["status"] = "succeeded"): RunRecord {
  return {
    runId: `run-${taskId}`, taskId, idempotencyKey: `idem-${taskId}`,
    actorId: "ainun-core", action: "agent.assign", resource: "module:research",
    agentId: "plato", status, createdAt: 1, updatedAt: 2,
    ...(status === "succeeded" ? { result: { output: {} } } : {})
  };
}

test("workflow executes dependencies in order even when declared out of order", async () => {
  const calls: string[] = [];
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) { calls.push(value.task.taskId); return run(value.task.taskId); }
  });
  const result = await coordinator.execute({
    workflowId: "wf-order",
    steps: [
      { stepId: "review", dependsOn: ["research"], request: request("review") },
      { stepId: "research", request: request("research") }
    ]
  });
  assert.deepEqual(calls, ["research", "review"]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map(step => step.status), ["succeeded", "succeeded"]);
});

test("failed dependencies block downstream steps while independent work continues", async () => {
  const calls: string[] = [];
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      calls.push(value.task.taskId);
      if (value.task.taskId === "research") throw new Error("private adapter detail");
      return run(value.task.taskId);
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-partial",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], request: request("review") },
      { stepId: "independent", request: request("independent") }
    ]
  });
  assert.deepEqual(calls, ["research", "independent"]);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.steps.map(step => step.status), ["failed", "blocked", "succeeded"]);
  assert.deepEqual(result.steps[1], { stepId: "review", status: "blocked", blockedBy: ["research"] });
  assert.equal(JSON.stringify(result).includes("private adapter detail"), false);
});

test("workflow rejects unknown dependencies and cycles before execution", async () => {
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) { calls += 1; return run(value.task.taskId); }
  });
  await assert.rejects(
    coordinator.execute({
      workflowId: "wf-unknown",
      steps: [{ stepId: "a", dependsOn: ["missing"], request: request("a") }]
    }),
    (error: unknown) => error instanceof WorkflowPlanError && error.code === "unknown_dependency"
  );
  await assert.rejects(
    coordinator.execute({
      workflowId: "wf-cycle",
      steps: [
        { stepId: "a", dependsOn: ["b"], request: request("a") },
        { stepId: "b", dependsOn: ["a"], request: request("b") }
      ]
    }),
    (error: unknown) => error instanceof WorkflowPlanError && error.code === "workflow_cycle"
  );
  assert.equal(calls, 0);
});

test("workflow rejects duplicate step identifiers before execution", async () => {
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) { return run(value.task.taskId); }
  });
  await assert.rejects(
    coordinator.execute({
      workflowId: "wf-duplicate",
      steps: [
        { stepId: "same", request: request("a") },
        { stepId: "same", request: request("b") }
      ]
    }),
    (error: unknown) => error instanceof WorkflowPlanError && error.code === "invalid_workflow"
  );
});


test("workflow routes capability-tagged steps through the capability executor", async () => {
  const calls: string[] = [];
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      calls.push("default:" + value.task.taskId);
      return run(value.task.taskId);
    },
    async executeForCapability(capability, value) {
      calls.push(capability + ":" + value.task.taskId);
      return { ...run(value.task.taskId), agentId: "robert" };
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-capability",
    steps: [
      { stepId: "research", capability: "research.analysis", request: request("research") },
      { stepId: "review", dependsOn: ["research"], request: request("review") }
    ]
  });
  assert.deepEqual(calls, ["research.analysis:research", "default:review"]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.steps[0].status, "succeeded");
  if (result.steps[0].status === "succeeded") assert.equal(result.steps[0].run.agentId, "robert");
});

test("workflow fails closed when a capability step has no capability router", async () => {
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) { calls += 1; return run(value.task.taskId); }
  });
  const result = await coordinator.execute({
    workflowId: "wf-no-capability-router",
    steps: [{ stepId: "research", capability: "research.analysis", request: request("research") }]
  });
  assert.equal(calls, 0);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.steps.map(step => step.status), ["failed"]);
});

test("workflow rejects malformed capability declarations before execution", async () => {
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) { calls += 1; return run(value.task.taskId); }
  });
  await assert.rejects(
    coordinator.execute({
      workflowId: "wf-invalid-capability",
      steps: [{ stepId: "research", capability: "Research Analysis", request: request("research") }]
    }),
    (error: unknown) => error instanceof WorkflowPlanError && error.code === "invalid_workflow"
  );
  assert.equal(calls, 0);
});


test("workflow passes explicitly bound dependency output into the next agent input", async () => {
  const received: unknown[] = [];
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      if (value.task.taskId === "research") {
        return { ...run("research"), result: { output: { findings: ["source-a", "source-b"], ignored: "not forwarded" } } };
      }
      received.push(value.input);
      return run("review");
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-result-handoff",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], inputFrom: [
        { stepId: "research", outputKey: "findings", inputKey: "researchFindings" }
      ], request: request("review") }
    ]
  });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(received, [{ researchFindings: ["source-a", "source-b"] }]);
});

test("workflow rejects output bindings that are not declared dependencies", async () => {
  const coordinator = new AgentWorkflowCoordinator({ async execute(value) { return run(value.task.taskId); } });
  await assert.rejects(coordinator.execute({
    workflowId: "wf-invalid-handoff",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", inputFrom: [{ stepId: "research", outputKey: "findings", inputKey: "findings" }], request: request("review") }
    ]
  }), (error: unknown) => error instanceof WorkflowPlanError && error.code === "invalid_workflow");
});

test("workflow refuses to overwrite caller-provided input with dependency output", async () => {
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({ async execute(value) {
    calls += 1;
    if (value.task.taskId === "research") return { ...run("research"), result: { output: { findings: "safe" } } };
    return run("review");
  }});
  const result = await coordinator.execute({
    workflowId: "wf-handoff-conflict",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], inputFrom: [{ stepId: "research", outputKey: "findings", inputKey: "context" }],
        request: { ...request("review"), input: { context: "caller-value" } } }
    ]
  });
  assert.equal(calls, 1);
  assert.equal(result.steps[1].status, "failed");
});


test("workflow aggregates validated successful outputs in declared plan order", async () => {
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      return { ...run(value.task.taskId), result: { output: { task: value.task.taskId, accepted: true } } };
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-aggregate-order",
    steps: [
      { stepId: "second", request: request("second") },
      { stepId: "first", request: request("first") }
    ]
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.aggregate.successfulStepCount, 2);
  assert.deepEqual(result.aggregate.outputs.map(entry => entry.stepId), ["second", "first"]);
  assert.deepEqual(result.aggregate.outputs.map(entry => entry.output.task), ["second", "first"]);
});

test("workflow rejects non-object, non-JSON and oversized outputs from the aggregate", async () => {
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      if (value.task.taskId === "primitive") {
        return { ...run("primitive"), result: { output: "not-an-object" } };
      }
      return { ...run(value.task.taskId), result: { output: { large: "x".repeat(65537) } } };
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-invalid-outputs",
    steps: [
      { stepId: "primitive", request: request("primitive") },
      { stepId: "oversized", request: request("oversized") }
    ]
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.steps.map(step => step.status === "failed" ? step.code : step.status),
    ["invalid_output", "invalid_output"]);
  assert.equal(result.aggregate.successfulStepCount, 0);
  assert.deepEqual(result.aggregate.outputs, []);
});

test("workflow rejects unsafe nested output values before forwarding them", async () => {
  let downstreamCalls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value) {
      if (value.task.taskId === "research") {
        return { ...run("research"), result: { output: { findings: { constructor: "unsafe" } } } };
      }
      downstreamCalls += 1;
      return run("review");
    }
  });
  const result = await coordinator.execute({
    workflowId: "wf-unsafe-output",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], inputFrom: [
        { stepId: "research", outputKey: "findings", inputKey: "findings" }
      ], request: request("review") }
    ]
  });
  assert.equal(downstreamCalls, 0);
  assert.equal(result.steps[1].status, "failed");
});
