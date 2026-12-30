import type { OrchestrationRequest, RunRecord } from "./orchestrator.ts";

export type AgentWorkflowStep = {
  stepId: string;
  dependsOn?: readonly string[];
  request: OrchestrationRequest;
};

export type AgentWorkflowPlan = {
  workflowId: string;
  steps: readonly AgentWorkflowStep[];
};

export type WorkflowStepResult =
  | { stepId: string; status: "succeeded"; run: RunRecord }
  | { stepId: string; status: "failed"; code: "orchestration_failed" }
  | { stepId: string; status: "blocked"; blockedBy: readonly string[] };

export type AgentWorkflowResult = {
  workflowId: string;
  status: "succeeded" | "failed" | "partial";
  steps: readonly WorkflowStepResult[];
};

export interface WorkflowExecutor {
  execute(request: OrchestrationRequest): Promise<RunRecord>;
}

export class WorkflowPlanError extends Error {
  readonly code: "invalid_workflow" | "unknown_dependency" | "workflow_cycle";
  constructor(code: WorkflowPlanError["code"]) {
    super(code);
    this.name = "WorkflowPlanError";
    this.code = code;
  }
}

/**
 * Runs a dependency-aware, sequential agent workflow through the existing
 * Orchestrator. Each step retains its own authorization, policy, approval,
 * idempotency, audit, and capability checks. This coordinator grants no
 * permissions and never invokes a runtime or tool directly.
 */
export class AgentWorkflowCoordinator {
  private readonly executor: WorkflowExecutor;

  constructor(executor: WorkflowExecutor) {
    this.executor = executor;
  }

  private order(plan: AgentWorkflowPlan): AgentWorkflowStep[] {
    if (!plan.workflowId.trim() || plan.steps.length === 0) {
      throw new WorkflowPlanError("invalid_workflow");
    }
    const byId = new Map<string, AgentWorkflowStep>();
    for (const step of plan.steps) {
      if (!step.stepId.trim() || byId.has(step.stepId) || !step.request) {
        throw new WorkflowPlanError("invalid_workflow");
      }
      byId.set(step.stepId, step);
    }
    for (const step of plan.steps) {
      const dependencies = step.dependsOn ?? [];
      if (new Set(dependencies).size !== dependencies.length || dependencies.includes(step.stepId)) {
        throw new WorkflowPlanError("invalid_workflow");
      }
      for (const dependency of dependencies) {
        if (!byId.has(dependency)) throw new WorkflowPlanError("unknown_dependency");
      }
    }

    const ordered: AgentWorkflowStep[] = [];
    const completed = new Set<string>();
    while (ordered.length < plan.steps.length) {
      const next = plan.steps.find(step =>
        !completed.has(step.stepId) &&
        (step.dependsOn ?? []).every(dependency => completed.has(dependency))
      );
      if (!next) throw new WorkflowPlanError("workflow_cycle");
      ordered.push(next);
      completed.add(next.stepId);
    }
    return ordered;
  }

  async execute(plan: AgentWorkflowPlan): Promise<AgentWorkflowResult> {
    const ordered = this.order(plan);
    const results = new Map<string, WorkflowStepResult>();

    for (const step of ordered) {
      const blockedBy = (step.dependsOn ?? []).filter(dependency =>
        results.get(dependency)?.status !== "succeeded"
      );
      if (blockedBy.length > 0) {
        results.set(step.stepId, { stepId: step.stepId, status: "blocked", blockedBy });
        continue;
      }
      try {
        const run = await this.executor.execute(step.request);
        if (run.status === "succeeded") {
          results.set(step.stepId, { stepId: step.stepId, status: "succeeded", run });
        } else {
          results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        }
      } catch {
        // Keep internal errors and provider details out of workflow results.
        results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
      }
    }

    const stepResults = plan.steps.map(step => results.get(step.stepId)!);
    const succeeded = stepResults.filter(result => result.status === "succeeded").length;
    const failed = stepResults.filter(result => result.status === "failed").length;
    const blocked = stepResults.filter(result => result.status === "blocked").length;
    const status = failed + blocked === 0 ? "succeeded"
      : succeeded === 0 ? "failed" : "partial";
    return { workflowId: plan.workflowId, status, steps: stepResults };
  }
}
