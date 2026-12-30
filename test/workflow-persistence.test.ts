import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentWorkflowCoordinator } from "../src/core/workflow.ts";
import { SqliteWorkflowStore } from "../src/core/sqlite-workflow-store.ts";
import { InMemoryRunStore, type OrchestrationRequest, type RunRecord } from "../src/core/orchestrator.ts";

function temporaryDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-workflow-resume-"));
  return { path: join(directory, "workflow.sqlite"), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function request(taskId = "research"): OrchestrationRequest {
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
      resource: { ownerType: "platform", ownerId: "ainun-platform", moduleId: "research", sensitivity: "normal" }
    },
    requestId: `request-${taskId}`, objective: `Work on ${taskId}`, input: {}, agentId: "plato"
  };
}

function record(status: RunRecord["status"] = "succeeded"): RunRecord {
  return {
    runId: "run-research", taskId: "research", idempotencyKey: "idem-research",
    actorId: "ainun-core", action: "agent.assign", resource: "module:research",
    agentId: "plato", status, createdAt: 1, updatedAt: 2,
    ...(status === "succeeded" ? { result: { output: {} } } : {})
  };
}

test("persistent coordinator records completed runs and actual selected agent identity", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  let calls = 0;
  const executor = {
    async execute(): Promise<RunRecord> {
      calls += 1;
      const value = record("accepted");
      await runs.create(value);
      await runs.transition(value.runId, "queued");
      await runs.transition(value.runId, "running");
      return runs.transition(value.runId, "succeeded", { result: { output: {} } });
    }
  };
  const coordinator = new AgentWorkflowCoordinator(executor, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-durable", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 1);
  assert.equal(result.status, "succeeded");
  assert.equal(workflows.get("wf-durable")?.status, "succeeded");
  assert.equal(workflows.get("wf-durable")?.steps[0].agentId, "plato");
  assert.equal(workflows.get("wf-durable")?.steps[0].runId, "run-research");
  workflows.close();
  temp.cleanup();
});

test("resume reconciles an in-flight linked run without executing a duplicate", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  workflows.create("wf-inflight", [{ stepId: "research", agentId: "plato" }]);
  workflows.updateStep("wf-inflight", "research", "running", "run-research", "plato");
  await runs.create(record("running"));
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute() { calls += 1; throw new Error("must-not-run"); }
  }, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-inflight", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 0);
  assert.equal(result.status, "interrupted");
  assert.deepEqual(result.steps[0], { stepId: "research", status: "interrupted", runId: "run-research" });
  assert.equal(workflows.get("wf-inflight")?.status, "interrupted");
  workflows.close();
  temp.cleanup();
});

test("resume recognizes a completed run after workflow metadata was interrupted", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  workflows.create("wf-reconcile-success", [{ stepId: "research", agentId: "plato" }]);
  workflows.updateStep("wf-reconcile-success", "research", "running", "run-research", "plato");
  workflows.recoverInterrupted();
  await runs.create(record("succeeded"));
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute() { calls += 1; throw new Error("must-not-run"); }
  }, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-reconcile-success", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 0);
  assert.equal(result.status, "succeeded");
  assert.equal(result.steps[0].status, "succeeded");
  assert.equal(workflows.get("wf-reconcile-success")?.status, "succeeded");
  workflows.close();
  temp.cleanup();
});

test("resume safely retries an interrupted step with no linked run using idempotency", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  workflows.create("wf-retry-safe", [{ stepId: "research", agentId: "plato" }]);
  workflows.recoverInterrupted();
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(): Promise<RunRecord> {
      calls += 1;
      const value = record("accepted");
      await runs.create(value);
      await runs.transition(value.runId, "queued");
      await runs.transition(value.runId, "running");
      return runs.transition(value.runId, "succeeded", { result: { output: {} } });
    }
  }, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-retry-safe", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 1);
  assert.equal(result.status, "succeeded");
  assert.equal(workflows.get("wf-retry-safe")?.steps[0].runId, "run-research");
  workflows.close();
  temp.cleanup();
});

test("executor error after run creation is reconciled instead of marked as a definite failure", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(): Promise<RunRecord> {
      calls += 1;
      await runs.create(record("running"));
      throw new Error("audit sink unavailable after run creation");
    }
  }, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-uncertain", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 1);
  assert.equal(result.status, "interrupted");
  assert.deepEqual(result.steps[0], { stepId: "research", status: "interrupted", runId: "run-research" });
  workflows.close();
  temp.cleanup();
});

test("resume releases a blocked dependent step after its interrupted dependency succeeds", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  workflows.create("wf-unblock", [
    { stepId: "research", agentId: "plato" },
    { stepId: "review", dependsOn: ["research"], agentId: "socrates" }
  ]);
  workflows.updateStep("wf-unblock", "research", "running", "run-research", "plato");
  workflows.updateStep("wf-unblock", "research", "interrupted", "run-research", "plato");
  workflows.updateStep("wf-unblock", "review", "blocked");
  workflows.finish("wf-unblock", "interrupted");
  await runs.create(record("succeeded"));
  let reviewCalls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute(value): Promise<RunRecord> {
      if (value.task.taskId === "review") reviewCalls += 1;
      const next = {
        ...record("accepted"),
        runId: "run-review",
        taskId: "review",
        idempotencyKey: "idem-review",
        agentId: "socrates"
      };
      await runs.create(next);
      await runs.transition(next.runId, "queued");
      await runs.transition(next.runId, "running");
      return runs.transition(next.runId, "succeeded", { result: { output: {} } });
    }
  }, workflows, runs);
  const result = await coordinator.execute({
    workflowId: "wf-unblock",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], request: request("review") }
    ]
  });
  assert.equal(reviewCalls, 1);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.steps.map(step => step.status), ["succeeded", "succeeded"]);
  workflows.close();
  temp.cleanup();
});

test("idempotency collision with a different task is never reconciled as this step", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  await runs.create({ ...record("succeeded"), taskId: "different-task" });
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute() { calls += 1; throw new Error("must-not-run-on-conflict"); }
  }, workflows, runs);
  const result = await coordinator.execute({ workflowId: "wf-idem-collision", steps: [{ stepId: "research", request: request() }] });
  assert.equal(calls, 0);
  assert.equal(result.status, "failed");
  assert.equal(result.steps[0].status, "failed");
  workflows.close();
  temp.cleanup();
});


test("persistent capability binding is stored and checked on resume", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  const routedRequest = { ...request(), agentId: undefined };
  const selected = { ...record("succeeded"), agentId: "plato" };
  workflows.create("wf-capability-binding", [
    { stepId: "research", agentId: "capability-router", capability: "research.analysis" }
  ]);
  await runs.create(selected);
  let calls = 0;
  const coordinator = new AgentWorkflowCoordinator({
    async execute() { calls += 1; return selected; },
    async executeForCapability() { calls += 1; return selected; },
    canResumeCapability(capability, agentId) {
      return capability === "research.analysis" && agentId === "plato";
    }
  }, workflows, runs);
  const result = await coordinator.execute({
    workflowId: "wf-capability-binding",
    steps: [{ stepId: "research", capability: "research.analysis", request: routedRequest }]
  });
  assert.equal(calls, 0);
  assert.equal(result.status, "succeeded");
  assert.equal(workflows.get("wf-capability-binding")?.steps[0].capability, "research.analysis");
  workflows.close();
  temp.cleanup();
});

test("persistent capability binding rejects a changed capability on resume", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  workflows.create("wf-capability-changed", [
    { stepId: "research", agentId: "capability-router", capability: "research.analysis" }
  ]);
  const coordinator = new AgentWorkflowCoordinator({
    async execute() { return record(); },
    async executeForCapability() { return record(); },
    canResumeCapability() { return true; }
  }, workflows, runs);
  await assert.rejects(
    coordinator.execute({
      workflowId: "wf-capability-changed",
      steps: [{ stepId: "research", capability: "research.review", request: { ...request(), agentId: undefined } }]
    }),
    /workflow_capability_binding_mismatch/
  );
  workflows.close();
  temp.cleanup();
});


test("persistent workflow stores input binding contract and rejects changes on resume", async () => {
  const temp = temporaryDatabase();
  const workflows = new SqliteWorkflowStore(temp.path);
  const runs = new InMemoryRunStore();
  const bindings = [{ stepId: "research", outputKey: "summary", inputKey: "sourceSummary" }];
  workflows.create("wf-persisted-handoff", [
    { stepId: "research", agentId: "plato" },
    { stepId: "review", agentId: "socrates", dependsOn: ["research"], inputFrom: bindings }
  ]);
  const coordinator = new AgentWorkflowCoordinator({ async execute() { return record(); } }, workflows, runs);
  await assert.rejects(coordinator.execute({
    workflowId: "wf-persisted-handoff",
    steps: [
      { stepId: "research", request: request("research") },
      { stepId: "review", dependsOn: ["research"], inputFrom: [{ ...bindings[0], outputKey: "other" }], request: request("review") }
    ]
  }), /workflow_capability_binding_mismatch/);
  assert.deepEqual(workflows.get("wf-persisted-handoff")?.steps[1].inputFrom, bindings);
  workflows.close();
  temp.cleanup();
});
