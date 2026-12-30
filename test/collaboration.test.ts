import test from "node:test";
import assert from "node:assert/strict";
import { AgentCollaborationCoordinator, AgentCollaborationPlanError } from "../src/core/collaboration.ts";
import { AgentWorkflowCoordinator } from "../src/core/workflow.ts";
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
      resource: { ownerType: "platform", ownerId: "ainun-platform", moduleId: "research", sensitivity: "normal" }
    },
    requestId: `request-${taskId}`, objective: `Work on ${taskId}`, input: {}
  };
}

function run(taskId: string, agentId = "plato"): RunRecord {
  return {
    runId: `run-${taskId}`, taskId, idempotencyKey: `idem-${taskId}`,
    actorId: "ainun-core", action: "agent.assign", resource: "module:research",
    agentId, status: "succeeded", createdAt: 1, updatedAt: 2,
    result: { output: { taskId, accepted: true } }
  };
}

test("collaboration binds named participants to explicit registered-agent selections", async () => {
  const calls: string[] = [];
  const workflow = new AgentWorkflowCoordinator({
    async execute(value) {
      calls.push(`${value.task.taskId}:${value.agentId}`);
      return run(value.task.taskId, value.agentId);
    }
  });
  const coordinator = new AgentCollaborationCoordinator(workflow);
  const result = await coordinator.execute({
    collaborationId: "collab-research-review",
    participants: [
      { participantId: "researcher", agentId: "plato" },
      { participantId: "reviewer", agentId: "socrates" }
    ],
    tasks: [
      { taskId: "research", participantId: "researcher", request: request("research") },
      {
        taskId: "review", participantId: "reviewer", dependsOn: ["research"],
        inputFrom: [{ taskId: "research", outputKey: "taskId", inputKey: "sourceTask" }],
        request: request("review")
      }
    ]
  });
  assert.deepEqual(calls, ["research:plato", "review:socrates"]);
  assert.equal(result.workflow.status, "succeeded");
  assert.equal(result.workflow.aggregate.successfulStepCount, 2);
  assert.deepEqual(result.participants.map(value => value.taskIds), [["research"], ["review"]]);
});

test("collaboration delegates capability-selected participants to the existing router", async () => {
  const calls: string[] = [];
  const workflow = new AgentWorkflowCoordinator({
    async execute(value) {
      calls.push("default:" + value.task.taskId);
      return run(value.task.taskId);
    },
    async executeForCapability(capability, value) {
      calls.push(capability + ":" + value.task.taskId);
      return run(value.task.taskId, "robert");
    }
  });
  const coordinator = new AgentCollaborationCoordinator(workflow);
  const result = await coordinator.execute({
    collaborationId: "collab-capability",
    participants: [{ participantId: "analyst", capability: "research.analysis" }],
    tasks: [{ taskId: "analyze", participantId: "analyst", request: request("analyze") }]
  });
  assert.deepEqual(calls, ["research.analysis:analyze"]);
  assert.equal(result.workflow.status, "succeeded");
  assert.equal(result.workflow.steps[0].status, "succeeded");
  if (result.workflow.steps[0].status === "succeeded") {
    assert.equal(result.workflow.steps[0].run.agentId, "robert");
  }
});

test("collaboration rejects unknown and unused participants before workflow execution", async () => {
  let calls = 0;
  const coordinator = new AgentCollaborationCoordinator(new AgentWorkflowCoordinator({
    async execute(value) { calls += 1; return run(value.task.taskId); }
  }));
  await assert.rejects(coordinator.execute({
    collaborationId: "collab-unknown",
    participants: [{ participantId: "researcher", agentId: "plato" }],
    tasks: [{ taskId: "research", participantId: "missing", request: request("research") }]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "unknown_participant");

  await assert.rejects(coordinator.execute({
    collaborationId: "collab-unused",
    participants: [
      { participantId: "researcher", agentId: "plato" },
      { participantId: "reviewer", agentId: "socrates" }
    ],
    tasks: [{ taskId: "research", participantId: "researcher", request: request("research") }]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "unused_participant");
  assert.equal(calls, 0);
});

test("collaboration rejects duplicate identities, duplicate tasks and conflicting selections", async () => {
  let calls = 0;
  const coordinator = new AgentCollaborationCoordinator(new AgentWorkflowCoordinator({
    async execute(value) { calls += 1; return run(value.task.taskId); }
  }));
  const base = {
    collaborationId: "collab-invalid",
    participants: [{ participantId: "researcher", agentId: "plato" }],
    tasks: [{ taskId: "research", participantId: "researcher", request: request("research") }]
  } as const;

  await assert.rejects(coordinator.execute({
    ...base, participants: [...base.participants, ...base.participants]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "duplicate_participant");

  await assert.rejects(coordinator.execute({
    ...base, tasks: [...base.tasks, ...base.tasks]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "duplicate_task");

  await assert.rejects(coordinator.execute({
    ...base,
    tasks: [{ taskId: "research", participantId: "researcher", request: { ...request("research"), agentId: "socrates" } }]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "participant_selection_conflict");
  assert.equal(calls, 0);
});

test("collaboration rejects invalid participant selection and malformed capability", async () => {
  const coordinator = new AgentCollaborationCoordinator(new AgentWorkflowCoordinator({
    async execute(value) { return run(value.task.taskId); }
  }));
  await assert.rejects(coordinator.execute({
    collaborationId: "collab-invalid-selection",
    participants: [{ participantId: "researcher" }],
    tasks: [{ taskId: "research", participantId: "researcher", request: request("research") }]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "invalid_collaboration");

  await assert.rejects(coordinator.execute({
    collaborationId: "collab-invalid-capability",
    participants: [{ participantId: "researcher", capability: "Research Analysis" }],
    tasks: [{ taskId: "research", participantId: "researcher", request: request("research") }]
  }), (error: unknown) => error instanceof AgentCollaborationPlanError && error.code === "invalid_collaboration");
});
