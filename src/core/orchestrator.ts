import { randomUUID } from "node:crypto";
import type { ApprovalGrant, RunStatus, TaskRequest } from "./contracts.ts";
import type { AuthorizationRequest, Principal } from "./identity.ts";
import { authorize } from "./authorization.ts";
import { evaluateTaskPolicy } from "./policy.ts";
import type { AgentInvocation, AgentRuntime, AgentRuntimeResult } from "./runtime.ts";

export type RunFailure = {
  code: "runtime_execution_failed";
  message: "Agent runtime execution failed.";
};

export type RunRecord = {
  runId: string;
  taskId: string;
  idempotencyKey: string;
  actorId: string;
  action: string;
  resource: string;
  agentId: string;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  result?: AgentRuntimeResult;
  failure?: RunFailure;
};

export type RunTransitionPatch = {
  result?: AgentRuntimeResult;
  failure?: RunFailure;
};

export interface RunStore {
  get(runId: string): Promise<RunRecord | undefined>;
  findByIdempotencyKey(key: string): Promise<RunRecord | undefined>;
  create(record: RunRecord): Promise<void>;
  transition(runId: string, next: RunStatus, patch?: RunTransitionPatch): Promise<RunRecord>;
}

const transitions: Record<RunStatus, readonly RunStatus[]> = {
  accepted: ["queued", "failed", "cancelled"],
  queued: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: []
};

const validText = (value: string): boolean => value.trim().length > 0;

function copyRun(record: RunRecord): RunRecord {
  return { ...record };
}

/** In-memory MVP store. It is process-local and is not durable across restarts. */
export class InMemoryRunStore implements RunStore {
  private readonly records = new Map<string, RunRecord>();
  private readonly idempotency = new Map<string, string>();

  async get(runId: string): Promise<RunRecord | undefined> {
    const record = this.records.get(runId);
    return record ? copyRun(record) : undefined;
  }

  async findByIdempotencyKey(key: string): Promise<RunRecord | undefined> {
    const runId = this.idempotency.get(key);
    return runId ? this.get(runId) : undefined;
  }

  async create(record: RunRecord): Promise<void> {
    if (this.records.has(record.runId) || this.idempotency.has(record.idempotencyKey)) {
      throw new Error("run_or_idempotency_conflict");
    }
    this.records.set(record.runId, copyRun(record));
    this.idempotency.set(record.idempotencyKey, record.runId);
  }

  async transition(
    runId: string,
    next: RunStatus,
    patch: RunTransitionPatch = {}
  ): Promise<RunRecord> {
    const current = this.records.get(runId);
    if (!current) throw new Error("run_not_found");
    if (!transitions[current.status].includes(next)) {
      throw new Error("invalid_run_transition");
    }
    const updated: RunRecord = {
      ...current,
      ...patch,
      status: next,
      updatedAt: Date.now()
    };
    this.records.set(runId, updated);
    return copyRun(updated);
  }
}

export interface ApprovalConsumer {
  consume(
    approvalId: string,
    task: TaskRequest,
    requestId: string
  ): Promise<ApprovalGrant | undefined>;
}

export type OrchestrationRequest = {
  task: TaskRequest;
  principal: Principal;
  authorization: AuthorizationRequest;
  requestId: string;
  objective: string;
  input: Readonly<Record<string, unknown>>;
  approvalId?: string;
};

export class OrchestrationError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "OrchestrationError";
    this.code = code;
  }
}

/**
 * Coordinates one bounded task through authorization, approval, and an injected
 * provider-neutral runtime. No provider, shell, repository, or network tool is
 * activated by this class.
 */
export class Orchestrator {
  private readonly runtime: AgentRuntime;
  private readonly approvals?: ApprovalConsumer;
  private readonly store: RunStore;
  private readonly now: () => number;

  constructor(
    runtime: AgentRuntime,
    approvals?: ApprovalConsumer,
    store: RunStore = new InMemoryRunStore(),
    now: () => number = Date.now
  ) {
    this.runtime = runtime;
    this.approvals = approvals;
    this.store = store;
    this.now = now;
  }

  async execute(request: OrchestrationRequest): Promise<RunRecord> {
    const { task, principal, authorization, requestId, objective, input } = request;
    if (
      !validText(requestId) ||
      !validText(objective) ||
      !validText(this.runtime.agentId) ||
      !validText(task.taskId) ||
      !validText(task.idempotencyKey) ||
      principal.subject !== task.actor.id ||
      principal.kind !== task.actor.kind
    ) {
      throw new OrchestrationError("invalid_or_unverified_actor");
    }

    const existing = await this.store.findByIdempotencyKey(task.idempotencyKey);
    if (existing) {
      if (
        existing.taskId !== task.taskId ||
        existing.actorId !== task.actor.id ||
        existing.action !== task.action ||
        existing.resource !== task.resource ||
        existing.agentId !== this.runtime.agentId
      ) {
        throw new OrchestrationError("idempotency_conflict");
      }
      return existing;
    }

    const authorizationDecision = authorize(principal, authorization);
    if (!authorizationDecision.allowed) {
      throw new OrchestrationError(`authorization_${authorizationDecision.reason}`);
    }

    let approval: ApprovalGrant | undefined;
    if (request.approvalId && this.approvals) {
      approval = await this.approvals.consume(request.approvalId, task, requestId);
    }
    const policyDecision = evaluateTaskPolicy(task, approval, {
      requestId,
      now: this.now()
    });
    if (!policyDecision.allowed) {
      throw new OrchestrationError(`policy_${policyDecision.reason}`);
    }

    const createdAt = this.now();
    const run: RunRecord = {
      runId: randomUUID(),
      taskId: task.taskId,
      idempotencyKey: task.idempotencyKey,
      actorId: task.actor.id,
      action: task.action,
      resource: task.resource,
      agentId: this.runtime.agentId,
      status: "accepted",
      createdAt,
      updatedAt: createdAt
    };

    try {
      await this.store.create(run);
    } catch (error) {
      const raced = await this.store.findByIdempotencyKey(task.idempotencyKey);
      if (
        raced &&
        raced.taskId === task.taskId &&
        raced.actorId === task.actor.id &&
        raced.action === task.action &&
        raced.resource === task.resource &&
        raced.agentId === this.runtime.agentId
      ) {
        return raced;
      }
      throw new OrchestrationError("idempotency_conflict");
    }

    await this.store.transition(run.runId, "queued");
    await this.store.transition(run.runId, "running");

    const invocation: AgentInvocation = {
      taskId: task.taskId,
      runId: run.runId,
      requestId,
      agentId: this.runtime.agentId,
      objective,
      input
    };

    try {
      const result = await this.runtime.execute(invocation);
      return await this.store.transition(run.runId, "succeeded", { result });
    } catch {
      return this.store.transition(run.runId, "failed", {
        failure: {
          code: "runtime_execution_failed",
          message: "Agent runtime execution failed."
        }
      });
    }
  }
}
