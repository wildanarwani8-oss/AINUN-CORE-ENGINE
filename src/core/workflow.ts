import type { OrchestrationRequest, RunRecord, RunStore } from "./orchestrator.ts";
import type { SqliteWorkflowStore } from "./sqlite-workflow-store.ts";

export type AgentWorkflowStep = {
  stepId: string;
  dependsOn?: readonly string[];
  capability?: string;
  inputFrom?: readonly { stepId: string; outputKey: string; inputKey: string }[];
  request: OrchestrationRequest;
};

export type AgentWorkflowPlan = {
  workflowId: string;
  steps: readonly AgentWorkflowStep[];
};

export type WorkflowStepResult =
  | { stepId: string; status: "succeeded"; run: RunRecord }
  | { stepId: string; status: "failed"; code: "orchestration_failed" | "invalid_output" }
  | { stepId: string; status: "blocked"; blockedBy: readonly string[] }
  | { stepId: string; status: "interrupted"; runId?: string };

export type WorkflowOutputEntry = {
  stepId: string;
  runId: string;
  agentId: string;
  output: Readonly<Record<string, unknown>>;
};

export type AgentWorkflowResult = {
  workflowId: string;
  status: "succeeded" | "failed" | "partial" | "interrupted";
  steps: readonly WorkflowStepResult[];
  aggregate: {
    successfulStepCount: number;
    outputs: readonly WorkflowOutputEntry[];
  };
};

export class WorkflowOutputError extends Error {
  constructor() {
    super("invalid_workflow_output");
    this.name = "WorkflowOutputError";
  }
}

/** Accept only bounded, plain JSON objects so handoffs and aggregate output are deterministic. */
function validateWorkflowOutput(value: unknown): Readonly<Record<string, unknown>> {
  const seen = new Set<object>();
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > 10000 || depth > 16) throw new WorkflowOutputError();
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new WorkflowOutputError();
      return;
    }
    if (typeof item !== "object") throw new WorkflowOutputError();
    if (seen.has(item)) throw new WorkflowOutputError();
    seen.add(item);
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry, depth + 1);
      seen.delete(item);
      return;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new WorkflowOutputError();
    for (const key of Object.keys(item)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) throw new WorkflowOutputError();
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw new WorkflowOutputError();
      visit(descriptor.value, depth + 1);
    }
    seen.delete(item);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WorkflowOutputError();
  visit(value, 0);
  let serialized: string;
  try { serialized = JSON.stringify(value); } catch { throw new WorkflowOutputError(); }
  if (Buffer.byteLength(serialized, "utf8") > 65536) throw new WorkflowOutputError();
  return value as Readonly<Record<string, unknown>>;
}

function aggregateWorkflowOutputs(steps: readonly WorkflowStepResult[]): {
  successfulStepCount: number;
  outputs: readonly WorkflowOutputEntry[];
} {
  const outputs: WorkflowOutputEntry[] = [];
  for (const step of steps) {
    if (step.status !== "succeeded") continue;
    const output = validateWorkflowOutput(step.run.result?.output);
    outputs.push({ stepId: step.stepId, runId: step.run.runId, agentId: step.run.agentId, output });
  }
  return { successfulStepCount: outputs.length, outputs };
}

export interface WorkflowExecutor {
  execute(request: OrchestrationRequest): Promise<RunRecord>;
  executeForCapability?(capability: string, request: OrchestrationRequest): Promise<RunRecord>;
  canResumeCapability?(capability: string, agentId: string): boolean;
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
 * Runs dependency-aware workflows through the existing Orchestrator. Optional
 * SQLite persistence records metadata only; task inputs are always supplied
 * again by the caller. Resume reconciliation never replays a known in-flight run.
 */
export class AgentWorkflowCoordinator {
  private readonly executor: WorkflowExecutor;
  private readonly workflowStore?: SqliteWorkflowStore;
  private readonly runStore?: RunStore;

  constructor(executor: WorkflowExecutor, workflowStore?: SqliteWorkflowStore, runStore?: RunStore) {
    if (workflowStore && !runStore) throw new Error("workflow_run_store_required");
    this.executor = executor;
    this.workflowStore = workflowStore;
    this.runStore = runStore;
  }

  private order(plan: AgentWorkflowPlan): AgentWorkflowStep[] {
    if (!plan.workflowId.trim() || plan.steps.length === 0) {
      throw new WorkflowPlanError("invalid_workflow");
    }
    const byId = new Map<string, AgentWorkflowStep>();
    for (const step of plan.steps) {
      if (!step.stepId.trim() || byId.has(step.stepId) || !step.request ||
          (step.capability !== undefined && (typeof step.capability !== "string" ||
            !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(step.capability)))) {
        throw new WorkflowPlanError("invalid_workflow");
      }
      const bindings = step.inputFrom ?? [];
      const targetKeys = new Set<string>();
      for (const binding of bindings) {
        if (!binding || typeof binding.stepId !== "string" || !binding.stepId.trim() ||
            typeof binding.outputKey !== "string" || !binding.outputKey.trim() ||
            typeof binding.inputKey !== "string" || !binding.inputKey.trim() ||
            ["__proto__", "prototype", "constructor"].includes(binding.inputKey) || targetKeys.has(binding.inputKey)) {
          throw new WorkflowPlanError("invalid_workflow");
        }
        targetKeys.add(binding.inputKey);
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
      for (const binding of step.inputFrom ?? []) {
        if (!dependencies.includes(binding.stepId)) throw new WorkflowPlanError("invalid_workflow");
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

  private requestWithInputs(step: AgentWorkflowStep, results: ReadonlyMap<string, WorkflowStepResult>): OrchestrationRequest {
    const input: Record<string, unknown> = { ...step.request.input };
    for (const binding of step.inputFrom ?? []) {
      if (Object.prototype.hasOwnProperty.call(input, binding.inputKey)) throw new Error("workflow_input_binding_conflict");
      const dependency = results.get(binding.stepId);
      if (!dependency || dependency.status !== "succeeded") throw new Error("workflow_input_source_unavailable");
      const output = validateWorkflowOutput(dependency.run.result?.output);
      if (!Object.prototype.hasOwnProperty.call(output, binding.outputKey)) {
        throw new Error("workflow_output_binding_unavailable");
      }
      const value = output[binding.outputKey];
      if (value === undefined) throw new Error("workflow_output_binding_unavailable");
      input[binding.inputKey] = value;
    }
    return { ...step.request, input };
  }

  private executeStep(step: AgentWorkflowStep, request: OrchestrationRequest): Promise<RunRecord> {
    if (step.capability !== undefined) {
      if (!this.executor.executeForCapability) {
        throw new Error("workflow_capability_router_required");
      }
      return this.executor.executeForCapability(step.capability, request);
    }
    return this.executor.execute(request);
  }

  private matchesCapability(step: AgentWorkflowStep, run: RunRecord): boolean {
    if (step.capability === undefined) return true;
    return this.executor.canResumeCapability?.(step.capability, run.agentId) ?? false;
  }

  private matchesRequest(request: OrchestrationRequest, run: RunRecord): boolean {
    return run.idempotencyKey === request.task.idempotencyKey &&
      run.taskId === request.task.taskId &&
      run.actorId === request.task.actor.id &&
      run.action === request.task.action &&
      run.resource === request.task.resource &&
      (!request.agentId || run.agentId === request.agentId);
  }

  async execute(plan: AgentWorkflowPlan): Promise<AgentWorkflowResult> {
    const ordered = this.order(plan);
    if (!this.workflowStore || !this.runStore) return this.executeVolatile(plan, ordered);

    let stored = this.workflowStore.get(plan.workflowId);
    if (!stored) {
      stored = this.workflowStore.create(plan.workflowId, ordered.map(step => ({
        stepId: step.stepId,
        dependsOn: step.dependsOn,
        // This is explicitly a marker, not a claim about the runtime selected.
        agentId: step.request.agentId ?? (step.capability ? "capability-router" : "runtime-default"),
        capability: step.capability,
        inputFrom: step.inputFrom
      })));
    } else {
      const storedById = new Map(stored.steps.map(step => [step.stepId, step]));
      if (stored.steps.length !== ordered.length || ordered.some(step =>
        !storedById.has(step.stepId) || storedById.get(step.stepId)!.capability !== step.capability ||
        JSON.stringify(storedById.get(step.stepId)!.dependsOn) !== JSON.stringify(step.dependsOn ?? []) ||
        JSON.stringify(storedById.get(step.stepId)!.inputFrom ?? []) !== JSON.stringify(step.inputFrom ?? [])
      )) throw new Error("workflow_capability_binding_mismatch");
    }
    if (stored.status === "succeeded" || stored.status === "failed" || stored.status === "partial") {
      throw new Error("workflow_already_terminal");
    }

    const results = new Map<string, WorkflowStepResult>();
    for (const step of ordered) {
      let persisted = this.workflowStore.get(plan.workflowId)!.steps.find(item => item.stepId === step.stepId)!;
      const blockedBy = (step.dependsOn ?? []).filter(dependency =>
        results.get(dependency)?.status !== "succeeded" &&
        this.workflowStore!.get(plan.workflowId)!.steps.find(item => item.stepId === dependency)?.status !== "succeeded"
      );
      if (blockedBy.length > 0) {
        if (persisted.status === "pending") this.workflowStore.updateStep(plan.workflowId, step.stepId, "blocked");
        results.set(step.stepId, { stepId: step.stepId, status: "blocked", blockedBy });
        continue;
      }

      let request: OrchestrationRequest;
      try { request = this.requestWithInputs(step, results); }
      catch {
        results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        if (persisted.status === "pending" || persisted.status === "interrupted" || persisted.status === "blocked") {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "running");
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "failed");
        }
        continue;
      }

      if (persisted.status === "succeeded") {
        const prior = persisted.runId ? await this.runStore.get(persisted.runId) : undefined;
        if (!prior || prior.status !== "succeeded") {
          results.set(step.stepId, { stepId: step.stepId, status: "interrupted", ...(persisted.runId ? { runId: persisted.runId } : {}) });
        } else {
          results.set(step.stepId, { stepId: step.stepId, status: "succeeded", run: prior });
        }
        continue;
      }
      if (persisted.status === "failed") {
        results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        continue;
      }

      // A linked run is authoritative. Never execute a second copy while it is in flight.
      let prior = persisted.runId
        ? await this.runStore.get(persisted.runId)
        : await this.runStore.findByIdempotencyKey(request.task.idempotencyKey);
      if (persisted.runId && !prior) {
        if (persisted.status === "running") this.workflowStore.updateStep(plan.workflowId, step.stepId, "interrupted", persisted.runId);
        results.set(step.stepId, { stepId: step.stepId, status: "interrupted", runId: persisted.runId });
        continue;
      }
      if (prior && (!this.matchesRequest(request, prior) || !this.matchesCapability(step, prior))) {
        if (persisted.status === "pending" || persisted.status === "interrupted" || persisted.status === "blocked") {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "running");
        }
        this.workflowStore.updateStep(plan.workflowId, step.stepId, "failed");
        results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        continue;
      }
      if (prior) {
        if (persisted.status === "pending" || persisted.status === "interrupted" || persisted.status === "blocked") {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "running", prior.runId, prior.agentId);
        } else if (!persisted.runId) {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "running", prior.runId, prior.agentId);
        }
        if (prior.status === "succeeded") {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "succeeded", prior.runId, prior.agentId);
          results.set(step.stepId, { stepId: step.stepId, status: "succeeded", run: prior });
        } else if (prior.status === "failed" || prior.status === "cancelled") {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "failed", prior.runId, prior.agentId);
          results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        } else {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "interrupted", prior.runId, prior.agentId);
          results.set(step.stepId, { stepId: step.stepId, status: "interrupted", runId: prior.runId });
        }
        continue;
      }

      if (persisted.status === "running" && persisted.runId) {
        // A referenced run disappeared from durable storage. Fail closed.
        this.workflowStore.updateStep(plan.workflowId, step.stepId, "interrupted", persisted.runId);
        results.set(step.stepId, { stepId: step.stepId, status: "interrupted", runId: persisted.runId });
        continue;
      }

      if (persisted.status === "pending" || persisted.status === "interrupted" || persisted.status === "blocked") {
        this.workflowStore.updateStep(plan.workflowId, step.stepId, "running");
      }
      try {
        const run = await this.executeStep(step, request);
        this.workflowStore.updateStep(plan.workflowId, step.stepId,
          run.status === "succeeded" ? "succeeded" :
          run.status === "failed" || run.status === "cancelled" ? "failed" : "interrupted",
          run.runId, run.agentId);
        if (run.status === "succeeded") results.set(step.stepId, { stepId: step.stepId, status: "succeeded", run });
        else if (run.status === "failed" || run.status === "cancelled") {
          results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        } else results.set(step.stepId, { stepId: step.stepId, status: "interrupted", runId: run.runId });
      } catch {
        // The Orchestrator may have durably created a run before a later audit
        // or adapter error. Reconcile by idempotency key before deciding failure.
        const uncertain = await this.runStore.findByIdempotencyKey(step.request.task.idempotencyKey);
        if (uncertain && this.matchesRequest(request, uncertain) && this.matchesCapability(step, uncertain)) {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "running", uncertain.runId, uncertain.agentId);
          if (uncertain.status === "succeeded") {
            this.workflowStore.updateStep(plan.workflowId, step.stepId, "succeeded", uncertain.runId, uncertain.agentId);
            results.set(step.stepId, { stepId: step.stepId, status: "succeeded", run: uncertain });
          } else if (uncertain.status === "failed" || uncertain.status === "cancelled") {
            this.workflowStore.updateStep(plan.workflowId, step.stepId, "failed", uncertain.runId, uncertain.agentId);
            results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
          } else {
            this.workflowStore.updateStep(plan.workflowId, step.stepId, "interrupted", uncertain.runId, uncertain.agentId);
            results.set(step.stepId, { stepId: step.stepId, status: "interrupted", runId: uncertain.runId });
          }
        } else {
          this.workflowStore.updateStep(plan.workflowId, step.stepId, "failed");
          results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
        }
      }
    }

    const stepResults = plan.steps.map(step => results.get(step.stepId) ??
      ({ stepId: step.stepId, status: "interrupted" } as const));
    const validatedSteps = stepResults.map(result => {
      if (result.status !== "succeeded") return result;
      try { validateWorkflowOutput(result.run.result?.output); return result; }
      catch { return { stepId: result.stepId, status: "failed", code: "invalid_output" } as const; }
    });
    const interrupted = validatedSteps.some(result => result.status === "interrupted");
    const succeeded = validatedSteps.filter(result => result.status === "succeeded").length;
    const failedOrBlocked = validatedSteps.filter(result => result.status === "failed" || result.status === "blocked").length;
    const status = interrupted ? "interrupted" :
      failedOrBlocked === 0 ? "succeeded" : succeeded === 0 ? "failed" : "partial";
    const aggregate = aggregateWorkflowOutputs(validatedSteps);
    this.workflowStore.finish(plan.workflowId, status);
    return { workflowId: plan.workflowId, status, steps: validatedSteps, aggregate };
  }

  private async executeVolatile(plan: AgentWorkflowPlan, ordered: readonly AgentWorkflowStep[]): Promise<AgentWorkflowResult> {
    const results = new Map<string, WorkflowStepResult>();
    for (const step of ordered) {
      const blockedBy = (step.dependsOn ?? []).filter(dependency => results.get(dependency)?.status !== "succeeded");
      if (blockedBy.length > 0) {
        results.set(step.stepId, { stepId: step.stepId, status: "blocked", blockedBy });
        continue;
      }
      try {
        const request = this.requestWithInputs(step, results);
        const run = await this.executeStep(step, request);
        results.set(step.stepId, run.status === "succeeded"
          ? { stepId: step.stepId, status: "succeeded", run }
          : run.status === "failed" || run.status === "cancelled"
            ? { stepId: step.stepId, status: "failed", code: "orchestration_failed" }
            : { stepId: step.stepId, status: "interrupted", runId: run.runId });
      } catch {
        results.set(step.stepId, { stepId: step.stepId, status: "failed", code: "orchestration_failed" });
      }
    }
    const stepResults = plan.steps.map(step => results.get(step.stepId)!);
    const validatedSteps = stepResults.map(result => {
      if (result.status !== "succeeded") return result;
      try { validateWorkflowOutput(result.run.result?.output); return result; }
      catch { return { stepId: result.stepId, status: "failed", code: "invalid_output" } as const; }
    });
    const interrupted = validatedSteps.some(result => result.status === "interrupted");
    const succeeded = validatedSteps.filter(result => result.status === "succeeded").length;
    const failedOrBlocked = validatedSteps.filter(result => result.status === "failed" || result.status === "blocked").length;
    const status = interrupted ? "interrupted" :
      failedOrBlocked === 0 ? "succeeded" : succeeded === 0 ? "failed" : "partial";
    const aggregate = aggregateWorkflowOutputs(validatedSteps);
    return { workflowId: plan.workflowId, status, steps: validatedSteps, aggregate };
  }
}
