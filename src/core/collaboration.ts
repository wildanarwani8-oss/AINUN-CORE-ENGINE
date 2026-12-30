import type { AgentWorkflowCoordinator, AgentWorkflowPlan, AgentWorkflowResult } from "./workflow.ts";
import type { OrchestrationRequest } from "./orchestrator.ts";

export type AgentCollaborationParticipant = {
  participantId: string;
  /** Explicit living-agent identity; resolved by the existing runtime registry. */
  agentId?: string;
  /** Capability-based selection; resolved by the existing task router. */
  capability?: string;
};

export type AgentCollaborationTask = {
  taskId: string;
  participantId: string;
  dependsOn?: readonly string[];
  inputFrom?: readonly { taskId: string; outputKey: string; inputKey: string }[];
  request: OrchestrationRequest;
};

export type AgentCollaborationPlan = {
  collaborationId: string;
  participants: readonly AgentCollaborationParticipant[];
  tasks: readonly AgentCollaborationTask[];
};

export type AgentCollaborationResult = {
  collaborationId: string;
  participants: readonly {
    participantId: string;
    agentId?: string;
    capability?: string;
    taskIds: readonly string[];
  }[];
  workflow: AgentWorkflowResult;
};

export class AgentCollaborationPlanError extends Error {
  readonly code:
    | "invalid_collaboration"
    | "duplicate_participant"
    | "duplicate_task"
    | "unknown_participant"
    | "unused_participant"
    | "participant_selection_conflict";

  constructor(code: AgentCollaborationPlanError["code"]) {
    super(code);
    this.name = "AgentCollaborationPlanError";
    this.code = code;
  }
}

type WorkflowCoordinator = Pick<AgentWorkflowCoordinator, "execute">;

/**
 * Converts an explicit collaboration roster into the existing dependency-aware
 * workflow pipeline. It does not create identities, grant capabilities, or
 * activate runtimes; the downstream registry/router remains authoritative.
 */
export class AgentCollaborationCoordinator {
  private readonly workflow: WorkflowCoordinator;

  constructor(workflow: WorkflowCoordinator) {
    this.workflow = workflow;
  }

  async execute(plan: AgentCollaborationPlan): Promise<AgentCollaborationResult> {
    if (!plan.collaborationId.trim() || plan.participants.length === 0 || plan.tasks.length === 0) {
      throw new AgentCollaborationPlanError("invalid_collaboration");
    }

    const participants = new Map<string, AgentCollaborationParticipant>();
    for (const participant of plan.participants) {
      if (!participant || typeof participant.participantId !== "string" || !participant.participantId.trim()) {
        throw new AgentCollaborationPlanError("invalid_collaboration");
      }
      if (participants.has(participant.participantId)) {
        throw new AgentCollaborationPlanError("duplicate_participant");
      }
      const hasAgent = typeof participant.agentId === "string" && participant.agentId.trim().length > 0;
      const hasCapability = typeof participant.capability === "string" && participant.capability.trim().length > 0;
      if (hasAgent === hasCapability ||
          (participant.agentId !== undefined && !hasAgent) ||
          (participant.capability !== undefined && (!hasCapability ||
            !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(participant.capability)))) {
        throw new AgentCollaborationPlanError("invalid_collaboration");
      }
      participants.set(participant.participantId, participant);
    }

    const taskIds = new Set<string>();
    const assigned = new Map<string, string[]>();
    const steps: AgentWorkflowPlan["steps"][number][] = [];
    for (const task of plan.tasks) {
      if (!task || typeof task.taskId !== "string" || !task.taskId.trim() || !task.request) {
        throw new AgentCollaborationPlanError("invalid_collaboration");
      }
      if (taskIds.has(task.taskId)) throw new AgentCollaborationPlanError("duplicate_task");
      taskIds.add(task.taskId);
      const participant = participants.get(task.participantId);
      if (!participant) throw new AgentCollaborationPlanError("unknown_participant");

      if (participant.agentId && task.request.agentId && task.request.agentId !== participant.agentId) {
        throw new AgentCollaborationPlanError("participant_selection_conflict");
      }
      if (participant.capability && task.request.agentId) {
        throw new AgentCollaborationPlanError("participant_selection_conflict");
      }

      const taskList = assigned.get(participant.participantId) ?? [];
      taskList.push(task.taskId);
      assigned.set(participant.participantId, taskList);

      steps.push({
        stepId: task.taskId,
        dependsOn: task.dependsOn,
        capability: participant.capability,
        inputFrom: task.inputFrom?.map(binding => ({
          stepId: binding.taskId,
          outputKey: binding.outputKey,
          inputKey: binding.inputKey
        })),
        request: participant.agentId
          ? { ...task.request, agentId: participant.agentId }
          : task.request
      });
    }

    if (assigned.size !== participants.size) {
      throw new AgentCollaborationPlanError("unused_participant");
    }

    const workflow = await this.workflow.execute({
      workflowId: plan.collaborationId,
      steps
    });
    return {
      collaborationId: plan.collaborationId,
      participants: plan.participants.map(participant => ({
        participantId: participant.participantId,
        ...(participant.agentId ? { agentId: participant.agentId } : {}),
        ...(participant.capability ? { capability: participant.capability } : {}),
        taskIds: assigned.get(participant.participantId)!
      })),
      workflow
    };
  }
}
