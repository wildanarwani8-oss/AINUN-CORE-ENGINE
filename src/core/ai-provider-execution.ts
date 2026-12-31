import {
  AiProviderRouter,
  type ProviderRoutingRequest,
  type RankedProviderModel
} from "./ai-provider-routing.ts";
import {
  AiProviderAdapterRegistry,
  type ProviderInvocation
} from "./ai-provider-routing.ts";

export type ProviderInvocationDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: "permission_missing" | "credentials_unavailable" | "runtime_disabled" | "approval_required";
    };

/**
 * Must be implemented by trusted server composition. It re-checks current
 * invocation permission immediately before each adapter call; task input
 * cannot supply or replace this authority.
 */
export interface ProviderInvocationAuthorizer {
  authorize(input: {
    requestId: string;
    taskId: string;
    providerId: string;
    modelId: string;
    costClass: RankedProviderModel["costClass"];
    capability: string;
  }): Promise<ProviderInvocationDecision>;
}

export type ProviderInvocationAuditEvent = {
  eventType: "provider.invoke.started" | "provider.invoke.succeeded" |
    "provider.invoke.failed" | "provider.invoke.blocked";
  requestId: string;
  taskId: string;
  providerId: string;
  modelId: string;
  capability: string;
  attempt: number;
  occurredAt: number;
  reason?: "permission_missing" | "credentials_unavailable" |
    "runtime_disabled" | "approval_required" | "authorization_unavailable" | "adapter_unavailable" | "adapter_failed";
};

export interface ProviderInvocationAuditSink {
  append(event: ProviderInvocationAuditEvent): Promise<void>;
}

export type ProviderExecutionRequest = {
  route: ProviderRoutingRequest;
  /** Must be one of route.requiredCapabilities. */
  capability: string;
  input: Readonly<Record<string, unknown>>;
  /** Fallback is opt-in. Only CP-42 eligible candidates are ever considered. */
  fallback: "disabled" | "eligible";
};

export type ProviderExecutionResult = {
  requestId: string;
  taskId: string;
  providerId: string;
  modelId: string;
  attempts: number;
  output: unknown;
};

export class ProviderExecutionError extends Error {
  readonly code:
    | "invalid_provider_execution_request"
    | "provider_route_unavailable"
    | "provider_invocation_denied"
    | "provider_execution_audit_unavailable"
    | "provider_adapter_unavailable"
    | "provider_execution_failed";

  constructor(code: ProviderExecutionError["code"]) {
    super(code);
    this.name = "ProviderExecutionError";
    this.code = code;
  }
}

/**
 * Controlled provider invocation boundary.
 *
 * CP-42 still owns route eligibility and FREE-FIRST ranking. This gateway
 * rechecks server permission, persists an audit intent before every call,
 * and invokes only a registered adapter. Fallback is explicit and limited
 * to the eligible candidates already returned by CP-42.
 *
 * Audit records contain identifiers and reason codes only. Prompts, raw
 * inputs, credentials, provider output and internal exception text are
 * never written to the audit sink. Adapter output remains untrusted data.
 */
export class ProviderExecutionGateway {
  private readonly router: AiProviderRouter;
  private readonly adapters: AiProviderAdapterRegistry;
  private readonly authorizer: ProviderInvocationAuthorizer;
  private readonly audit: ProviderInvocationAuditSink;
  private readonly now: () => number;

  constructor(options: {
    router: AiProviderRouter;
    adapters: AiProviderAdapterRegistry;
    authorizer: ProviderInvocationAuthorizer;
    audit: ProviderInvocationAuditSink;
    now?: () => number;
  }) {
    if (!options.router || !options.adapters ||
        !options.authorizer || typeof options.authorizer.authorize !== "function" ||
        !options.audit || typeof options.audit.append !== "function") {
      throw new ProviderExecutionError("provider_invocation_denied");
    }
    if (!options.router.usesAdapterRegistry(options.adapters)) {
      throw new ProviderExecutionError("provider_adapter_unavailable");
    }
    this.router = options.router;
    this.adapters = options.adapters;
    this.authorizer = options.authorizer;
    this.audit = options.audit;
    this.now = options.now ?? Date.now;
  }

  private async record(event: ProviderInvocationAuditEvent): Promise<void> {
    try {
      await this.audit.append(event);
    } catch {
      throw new ProviderExecutionError("provider_execution_audit_unavailable");
    }
  }

  async execute(request: ProviderExecutionRequest): Promise<ProviderExecutionResult> {
    const now = this.now();
    if (!request || !request.route ||
        !Array.isArray(request.route.requiredCapabilities) ||
        request.route.requiredCapabilities.length === 0 ||
        typeof request.capability !== "string" || !request.capability.trim() ||
        !request.route.requiredCapabilities.includes(request.capability) ||
        !request.input || typeof request.input !== "object" || Array.isArray(request.input) ||
        (request.fallback !== "disabled" && request.fallback !== "eligible") ||
        !Number.isFinite(now)) {
      throw new ProviderExecutionError("invalid_provider_execution_request");
    }

    const plan = await this.router.plan(request.route);
    if (!plan.selected) {
      throw new ProviderExecutionError("provider_route_unavailable");
    }

    const candidates = [plan.selected, ...(request.fallback === "eligible" ? plan.fallbacks : [])];
    let attempts = 0;

    for (const candidate of candidates) {
      attempts += 1;
      const adapter = this.adapters.get(candidate.providerId);
      if (!adapter || adapter.providerId !== candidate.providerId ||
          typeof adapter.invoke !== "function") {
        await this.record({
          eventType: "provider.invoke.blocked",
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          capability: request.capability,
          attempt: attempts,
          occurredAt: this.now(),
          reason: "adapter_unavailable"
        });
        throw new ProviderExecutionError("provider_adapter_unavailable");
      }

      // Persist intent first, then revalidate permission as the final awaited
      // gate before invoking the adapter. No audit/network await sits between
      // successful authorization and adapter invocation.
      await this.record({
        eventType: "provider.invoke.started",
        requestId: plan.requestId,
        taskId: plan.taskId,
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        capability: request.capability,
        attempt: attempts,
        occurredAt: this.now()
      });

      let decision: ProviderInvocationDecision;
      try {
        decision = await this.authorizer.authorize({
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          costClass: candidate.costClass,
          capability: request.capability
        });
      } catch {
        await this.record({
          eventType: "provider.invoke.blocked",
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          capability: request.capability,
          attempt: attempts,
          occurredAt: this.now(),
          reason: "authorization_unavailable"
        });
        throw new ProviderExecutionError("provider_invocation_denied");
      }

      if (!decision || decision.allowed !== true) {
        const reason = decision && "reason" in decision ? decision.reason : "permission_missing";
        await this.record({
          eventType: "provider.invoke.blocked",
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          capability: request.capability,
          attempt: attempts,
          occurredAt: this.now(),
          reason
        });
        throw new ProviderExecutionError("provider_invocation_denied");
      }

      const invocation: ProviderInvocation = {
        requestId: plan.requestId,
        taskId: plan.taskId,
        modelId: candidate.modelId,
        capability: request.capability,
        input: Object.freeze({ ...request.input })
      };

      try {
        const output = await adapter.invoke(invocation);
        await this.record({
          eventType: "provider.invoke.succeeded",
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          capability: request.capability,
          attempt: attempts,
          occurredAt: this.now()
        });
        return {
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          attempts,
          output
        };
      } catch (error) {
        if (error instanceof ProviderExecutionError &&
            error.code === "provider_execution_audit_unavailable") throw error;
        await this.record({
          eventType: "provider.invoke.failed",
          requestId: plan.requestId,
          taskId: plan.taskId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          capability: request.capability,
          attempt: attempts,
          occurredAt: this.now(),
          reason: "adapter_failed"
        });
        if (request.fallback === "eligible" && attempts < candidates.length) continue;
        throw new ProviderExecutionError("provider_execution_failed");
      }
    }

    throw new ProviderExecutionError("provider_execution_failed");
  }
}
