import {
  AiProviderRouter,
  type ProviderRoutingRequest,
  type RankedProviderModel
} from "./ai-provider-routing.ts";
import {
  AiProviderAdapterRegistry,
  type ProviderInvocation
} from "./ai-provider-routing.ts";
import { ProviderCircuitBreaker } from "./provider-circuit-breaker.ts";
import { ProviderConcurrencyLimiter } from "./provider-concurrency-limiter.ts";
import { ProviderRuntimeDiagnostics } from "./provider-runtime-diagnostics.ts";
import { applyProviderRuntimePolicy, fingerprintProviderRuntimeRoute, type ProviderRuntimePolicy } from "./provider-runtime-policy.ts";
import {
  validateProviderResponse,
  type ProviderResponse
} from "./provider-response-contract.ts";

export type ProviderInvocationDecision =
  | { allowed: true }
  | { allowed: false; reason: "permission_missing" | "credentials_unavailable" | "runtime_disabled" | "approval_required" };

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

export type ProviderRuntimeRoutingDecision = {
  policyVersion: "cp49-v1";
  decisionFingerprint: string;
  selectedProviderId?: string;
  selectedModelId?: string;
  rankedCandidates: readonly {
    providerId: string;
    modelId: string;
    adjustedScore: number;
    utilization: number;
  }[];
  rejectedCandidates: readonly {
    providerId: string;
    modelId: string;
    reasons: readonly ("provider_runtime_unhealthy" | "provider_capacity_exhausted")[];
  }[];
};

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
  reason?: "permission_missing" | "credentials_unavailable" | "runtime_disabled" |
    "approval_required" | "authorization_unavailable" | "adapter_unavailable" |
    "adapter_failed" | "adapter_timeout" | "invalid_response" | "provider_circuit_open" | "provider_concurrency_limit" | "provider_runtime_unhealthy" | "provider_capacity_exhausted";
  /** Bounded, payload-free explanation of the runtime route decision. */
  routingDecision?: ProviderRuntimeRoutingDecision;
};

export interface ProviderInvocationAuditSink {
  append(event: ProviderInvocationAuditEvent): Promise<void>;
}

export type ProviderExecutionRequest = {
  route: ProviderRoutingRequest;
  capability: string;
  input: Readonly<Record<string, unknown>>;
  fallback: "disabled" | "eligible";
};

export type ProviderExecutionDiagnosticsSnapshot = {
  metrics: import("./provider-runtime-diagnostics.ts").ProviderRuntimeDiagnosticSnapshot;
  circuit: ReturnType<ProviderCircuitBreaker["getSnapshot"]>;
  concurrency: ReturnType<ProviderConcurrencyLimiter["getSnapshot"]>;
};

export type ProviderExecutionResult = {
  requestId: string;
  taskId: string;
  providerId: string;
  modelId: string;
  attempts: number;
  /** Normalized envelope; content remains untrusted provider data. */
  output: ProviderResponse;
};

export class ProviderExecutionError extends Error {
  readonly code:
    | "invalid_provider_execution_request"
    | "provider_route_unavailable"
    | "provider_invocation_denied"
    | "provider_execution_audit_unavailable"
    | "provider_adapter_unavailable"
    | "provider_response_invalid"
    | "provider_execution_timeout"
    | "provider_execution_failed"
    | "provider_circuit_open"
    | "provider_concurrency_limited"
    | "provider_runtime_unavailable";

  constructor(code: ProviderExecutionError["code"]) {
    super(code);
    this.name = "ProviderExecutionError";
    this.code = code;
  }
}

/** Controlled provider invocation with authorization, audit, and response validation. */
export class ProviderExecutionGateway {
  private readonly router: AiProviderRouter;
  private readonly adapters: AiProviderAdapterRegistry;
  private readonly authorizer: ProviderInvocationAuthorizer;
  private readonly audit: ProviderInvocationAuditSink;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly circuitBreaker: ProviderCircuitBreaker;
  private readonly concurrencyLimiter: ProviderConcurrencyLimiter;
  private readonly diagnostics: ProviderRuntimeDiagnostics;
  private readonly runtimePolicy: ProviderRuntimePolicy;

  constructor(options: {
    router: AiProviderRouter;
    adapters: AiProviderAdapterRegistry;
    authorizer: ProviderInvocationAuthorizer;
    audit: ProviderInvocationAuditSink;
    now?: () => number;
    /** Trusted runtime configuration, not caller-controlled task input. */
    timeoutMs?: number;
    /** Shared by gateways in one process; inject explicitly for shared lifecycle. */
    circuitBreaker?: ProviderCircuitBreaker;
    /** Process-local per-provider concurrency admission limit. */
    concurrencyLimiter?: ProviderConcurrencyLimiter;
    /** Process-local, privacy-minimizing operational diagnostics. */
    diagnostics?: ProviderRuntimeDiagnostics;
    /** Trusted runtime ranking and exclusion policy. */
    runtimePolicy?: ProviderRuntimePolicy;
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
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.circuitBreaker = options.circuitBreaker ?? new ProviderCircuitBreaker({ now: this.now });
    this.concurrencyLimiter = options.concurrencyLimiter ?? new ProviderConcurrencyLimiter();
    this.diagnostics = options.diagnostics ?? new ProviderRuntimeDiagnostics();
    this.runtimePolicy = options.runtimePolicy ?? {};
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) {
      throw new ProviderExecutionError("invalid_provider_execution_request");
    }
  }

  private async record(event: ProviderInvocationAuditEvent): Promise<void> {
    try {
      await this.audit.append(event);
      this.diagnostics.record(event);
    } catch {
      throw new ProviderExecutionError("provider_execution_audit_unavailable");
    }
  }

  /** Returns process-local counters and live admission/circuit state only. */
  getDiagnostics(): ProviderExecutionDiagnosticsSnapshot[] {
    return this.diagnostics.listSnapshots().map(metrics => ({
      metrics,
      circuit: this.circuitBreaker.getSnapshot(metrics.providerId),
      concurrency: this.concurrencyLimiter.getSnapshot(metrics.providerId)
    }));
  }

  async execute(request: ProviderExecutionRequest): Promise<ProviderExecutionResult> {
    const now = this.now();
    if (!request || !request.route || !Array.isArray(request.route.requiredCapabilities) ||
        request.route.requiredCapabilities.length === 0 ||
        typeof request.capability !== "string" || !request.capability.trim() ||
        !request.route.requiredCapabilities.includes(request.capability) ||
        !request.input || typeof request.input !== "object" || Array.isArray(request.input) ||
        (request.fallback !== "disabled" && request.fallback !== "eligible") || !Number.isFinite(now)) {
      throw new ProviderExecutionError("invalid_provider_execution_request");
    }

    const plan = await this.router.plan(request.route);
    if (!plan.selected) throw new ProviderExecutionError("provider_route_unavailable");
    const routeCandidates = [plan.selected, ...(request.fallback === "eligible" ? plan.fallbacks : [])];
    const runtimeRoute = applyProviderRuntimePolicy(
      routeCandidates,
      routeCandidates.map(candidate => {
        const metrics = this.diagnostics.getSnapshot(candidate.providerId);
        return {
          providerId: candidate.providerId,
          circuit: this.circuitBreaker.getSnapshot(candidate.providerId),
          concurrency: this.concurrencyLimiter.getSnapshot(candidate.providerId),
          history: {
            attemptsSucceeded: metrics.attemptsSucceeded,
            attemptsFailed: metrics.attemptsFailed
          }
        };
      }),
      this.runtimePolicy,
      this.now()
    );
    const routingDecision = {
      policyVersion: "cp49-v1" as const,
      decisionFingerprint: fingerprintProviderRuntimeRoute(runtimeRoute, "cp49-v1"),
      ...(runtimeRoute.candidates[0] ? {
        selectedProviderId: runtimeRoute.candidates[0].providerId,
        selectedModelId: runtimeRoute.candidates[0].modelId
      } : {}),
      rankedCandidates: runtimeRoute.candidates.slice(0, 128).map(candidate => {
        const evaluation = runtimeRoute.evaluations.find(item =>
          item.providerId === candidate.providerId && item.modelId === candidate.modelId);
        return {
          providerId: candidate.providerId, modelId: candidate.modelId,
          adjustedScore: candidate.score, utilization: evaluation?.utilization ?? 0
        };
      }),
      rejectedCandidates: runtimeRoute.evaluations.filter(item => !item.eligible).slice(0, 128)
        .map(item => ({ providerId: item.providerId, modelId: item.modelId, reasons: [...item.reasons] }))
    };
    let routingDecisionAttached = false;
    let attempts = 0;
    const totalCandidates = routeCandidates.length;
    for (const evaluation of runtimeRoute.evaluations.filter(item => !item.eligible)) {
      attempts += 1;
      const reason = evaluation.reasons.includes("provider_runtime_unhealthy")
        ? "provider_circuit_open" : "provider_concurrency_limit";
      await this.record({
        eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
        providerId: evaluation.providerId, modelId: evaluation.modelId, capability: request.capability,
        attempt: attempts, occurredAt: this.now(), reason,
        ...(!routingDecisionAttached ? { routingDecision } : {})
      });
      routingDecisionAttached = true;
    }
    if (runtimeRoute.candidates.length === 0) {
      const capacityBlocked = runtimeRoute.evaluations.some(item =>
        item.reasons.includes("provider_capacity_exhausted"));
      throw new ProviderExecutionError(capacityBlocked
        ? "provider_concurrency_limited" : "provider_circuit_open");
    }

    for (const candidate of runtimeRoute.candidates) {
      attempts += 1;
      if (!this.circuitBreaker.tryAcquire(candidate.providerId)) {
        await this.record({
          eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: "provider_circuit_open"
        });
        if (request.fallback === "eligible" && attempts < totalCandidates) continue;
        throw new ProviderExecutionError("provider_circuit_open");
      }
      const adapter = this.adapters.get(candidate.providerId);
      if (!adapter || adapter.providerId !== candidate.providerId || typeof adapter.invoke !== "function") {
        this.circuitBreaker.release(candidate.providerId);
        await this.record({
          eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: "adapter_unavailable"
        });
        throw new ProviderExecutionError("provider_adapter_unavailable");
      }

      try {
        await this.record({
        eventType: "provider.invoke.started", requestId: plan.requestId, taskId: plan.taskId,
        providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
        attempt: attempts, occurredAt: this.now(),
        ...(!routingDecisionAttached ? { routingDecision } : {})
        });
        routingDecisionAttached = true;
      } catch (error) {
        this.circuitBreaker.release(candidate.providerId);
        throw error;
      }

      let decision: ProviderInvocationDecision;
      try {
        decision = await this.authorizer.authorize({
          requestId: plan.requestId, taskId: plan.taskId, providerId: candidate.providerId,
          modelId: candidate.modelId, costClass: candidate.costClass, capability: request.capability
        });
      } catch {
        this.circuitBreaker.release(candidate.providerId);
        await this.record({
          eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: "authorization_unavailable"
        });
        throw new ProviderExecutionError("provider_invocation_denied");
      }

      if (!decision || decision.allowed !== true) {
        this.circuitBreaker.release(candidate.providerId);
        const reason = decision && "reason" in decision ? decision.reason : "permission_missing";
        await this.record({
          eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason
        });
        throw new ProviderExecutionError("provider_invocation_denied");
      }

      const releaseConcurrency = this.concurrencyLimiter.tryAcquire(candidate.providerId);
      if (!releaseConcurrency) {
        this.circuitBreaker.release(candidate.providerId);
        await this.record({
          eventType: "provider.invoke.blocked", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: "provider_concurrency_limit"
        });
        if (request.fallback === "eligible" && attempts < totalCandidates) continue;
        throw new ProviderExecutionError("provider_concurrency_limited");
      }

      const controller = new AbortController();
      const invocation: ProviderInvocation = {
        requestId: plan.requestId, taskId: plan.taskId, modelId: candidate.modelId,
        capability: request.capability, input: Object.freeze({ ...request.input }),
        signal: controller.signal
      };

      let rawOutput: unknown;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const adapterPromise = Promise.resolve().then(() => adapter.invoke(invocation));
        // Keep the admission slot until real adapter work settles. A timeout
        // only bounds gateway waiting; it cannot forcibly stop a non-cooperative adapter.
        void adapterPromise.then(releaseConcurrency, releaseConcurrency);
        rawOutput = await Promise.race([
          adapterPromise,
          new Promise<never>((_resolve, reject) => {
            timeoutHandle = setTimeout(() => {
              timedOut = true;
              controller.abort();
              reject(new Error("provider_invocation_timeout"));
            }, this.timeoutMs);
          })
        ]);
      } catch {
        // The adapter promise owns lease release on either settlement path.
        // On timeout it remains occupied until cooperative cancellation completes.
        this.circuitBreaker.recordFailure(candidate.providerId);
        await this.record({
          eventType: "provider.invoke.failed", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: timedOut ? "adapter_timeout" : "adapter_failed"
        });
        if (request.fallback === "eligible" && attempts < totalCandidates) continue;
        throw new ProviderExecutionError(timedOut ? "provider_execution_timeout" : "provider_execution_failed");
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }

      let output: ProviderResponse;
      try {
        output = validateProviderResponse(rawOutput);
      } catch {
        this.circuitBreaker.recordFailure(candidate.providerId);
        await this.record({
          eventType: "provider.invoke.failed", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now(), reason: "invalid_response"
        });
        if (request.fallback === "eligible" && attempts < totalCandidates) continue;
        throw new ProviderExecutionError("provider_response_invalid");
      }

      try {
        await this.record({
          eventType: "provider.invoke.succeeded", requestId: plan.requestId, taskId: plan.taskId,
          providerId: candidate.providerId, modelId: candidate.modelId, capability: request.capability,
          attempt: attempts, occurredAt: this.now()
        });
      } catch (error) {
        this.circuitBreaker.release(candidate.providerId);
        throw error;
      }
      this.circuitBreaker.recordSuccess(candidate.providerId);
      return {
        requestId: plan.requestId, taskId: plan.taskId, providerId: candidate.providerId,
        modelId: candidate.modelId, attempts, output
      };
    }
    throw new ProviderExecutionError("provider_execution_failed");
  }
}
