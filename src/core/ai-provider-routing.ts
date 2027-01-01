import type { } from "./contracts.ts";

export type ProviderCostClass = "free" | "paid" | "unknown";
export type ProviderReviewDecision = "ALLOW" | "DENY" | "REVIEW_REQUIRED";
export type ProviderLifecycleStatus = "catalog-only" | "approved";

export type ProviderReadiness = {
  /** Approval is supplied by trusted server configuration, not a model response. */
  approved: boolean;
  runtimeEnabled: boolean;
  credentialsAvailable: boolean;
  permissionGranted: boolean;
  healthCheckPassed: boolean;
  contractTestsPassed: boolean;
};

export type AiModelCapability = {
  providerId: string;
  modelId: string;
  capabilities: readonly string[];
  qualityScore: number;
  /** Expected end-to-end latency in milliseconds, measured by trusted evaluation. */
  latencyMs: number;
  availabilityScore: number;
  costClass: ProviderCostClass;
  licenseDecision: ProviderReviewDecision;
  privacyDecision: ProviderReviewDecision;
  status: ProviderLifecycleStatus;
  runtimeEnabled: boolean;
  readiness: ProviderReadiness;
};

export type ProviderInvocation = {
  requestId: string;
  taskId: string;
  modelId: string;
  capability: string;
  input: Readonly<Record<string, unknown>>;
  /** Cooperative cancellation signal; adapters must stop work when aborted. */
  signal: AbortSignal;
};

/**
 * Contract for a future provider adapter. Registering this interface does not
 * invoke it; CP-42 only plans routes and never sends network requests.
 */
export interface AiProviderAdapter {
  readonly providerId: string;
  invoke(invocation: ProviderInvocation): Promise<unknown>;
}

export class AiProviderAdapterRegistry {
  private readonly adapters = new Map<string, AiProviderAdapter>();

  register(adapter: AiProviderAdapter): void {
    if (!adapter || typeof adapter.providerId !== "string" || !adapter.providerId.trim()) {
      throw new Error("invalid_ai_provider_adapter");
    }
    if (this.adapters.has(adapter.providerId)) {
      throw new Error("ai_provider_adapter_already_registered");
    }
    this.adapters.set(adapter.providerId, adapter);
  }

  has(providerId: string): boolean {
    return this.adapters.has(providerId);
  }

  get(providerId: string): AiProviderAdapter | undefined {
    return this.adapters.get(providerId);
  }

  listProviderIds(): readonly string[] {
    return [...this.adapters.keys()].sort();
  }

  unregister(providerId: string): boolean {
    return this.adapters.delete(providerId);
  }
}

export type PaidProviderApproval = {
  /** Trusted server-side approval reference; never accept this from task input. */
  approvalId: string;
  expiresAt: number;
};

export type ProviderRoutingPolicy = {
  paidProviderApproval?: PaidProviderApproval;
  minimumQualityScore?: number;
  maximumLatencyMs?: number;
};

export type ProviderRoutingRequest = {
  requestId: string;
  taskId: string;
  requiredCapabilities: readonly string[];
};

export type ProviderRejectionReason =
  | "invalid_candidate"
  | "capability_mismatch"
  | "paid_provider_not_approved"
  | "unknown_cost_class"
  | "license_not_approved"
  | "privacy_not_approved"
  | "provider_not_approved"
  | "runtime_disabled"
  | "adapter_missing"
  | "credentials_unavailable"
  | "permission_missing"
  | "health_check_failed"
  | "contract_tests_missing"
  | "quality_below_minimum"
  | "latency_above_maximum";

export type ProviderCandidateEvaluation = {
  providerId: string;
  modelId: string;
  eligible: boolean;
  score?: number;
  reasons: readonly ProviderRejectionReason[];
};

export type RankedProviderModel = {
  providerId: string;
  modelId: string;
  costClass: ProviderCostClass;
  score: number;
  latencyMs: number;
  qualityScore: number;
  availabilityScore: number;
  capabilities: readonly string[];
};

export type ProviderRoutePlan = {
  requestId: string;
  taskId: string;
  selected?: RankedProviderModel;
  /** Ordered eligible alternatives. A consumer must record why it uses one. */
  fallbacks: readonly RankedProviderModel[];
  evaluations: readonly ProviderCandidateEvaluation[];
  reason: "provider_selected" | "no_eligible_provider";
};

export type ProviderRoutingAuditEvent = {
  eventType: "provider.route.selected" | "provider.route.unavailable";
  requestId: string;
  taskId: string;
  requiredCapabilities: readonly string[];
  selectedProviderId?: string;
  selectedModelId?: string;
  fallbackProviderIds: readonly string[];
  rejected: readonly {
    providerId: string;
    modelId: string;
    reasons: readonly ProviderRejectionReason[];
  }[];
  occurredAt: number;
};

export interface ProviderRoutingAuditSink {
  append(event: ProviderRoutingAuditEvent): Promise<void>;
}

export class ProviderRoutingError extends Error {
  readonly code: "invalid_provider_routing_request" | "provider_route_audit_unavailable";
  constructor(code: ProviderRoutingError["code"]) {
    super(code);
    this.name = "ProviderRoutingError";
    this.code = code;
  }
}

const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;
const scoreInRange = (value: number): boolean =>
  Number.isFinite(value) && value >= 0 && value <= 100;

function validateCandidate(candidate: AiModelCapability): boolean {
  return Boolean(
    candidate &&
    validText(candidate.providerId) &&
    validText(candidate.modelId) &&
    Array.isArray(candidate.capabilities) &&
    candidate.capabilities.length > 0 &&
    candidate.capabilities.every(validText) &&
    new Set(candidate.capabilities).size === candidate.capabilities.length &&
    scoreInRange(candidate.qualityScore) &&
    scoreInRange(candidate.availabilityScore) &&
    Number.isFinite(candidate.latencyMs) &&
    candidate.latencyMs > 0 &&
    ["free", "paid", "unknown"].includes(candidate.costClass) &&
    ["ALLOW", "DENY", "REVIEW_REQUIRED"].includes(candidate.licenseDecision) &&
    ["ALLOW", "DENY", "REVIEW_REQUIRED"].includes(candidate.privacyDecision) &&
    ["catalog-only", "approved"].includes(candidate.status) &&
    typeof candidate.runtimeEnabled === "boolean" &&
    candidate.readiness !== undefined
  );
}

function calculateScore(candidate: AiModelCapability): number {
  const latencyScore = Math.max(0, 100 - Math.min(candidate.latencyMs, 10_000) / 100);
  const costScore = candidate.costClass === "free" ? 100 : 0;
  return Math.round(
    candidate.qualityScore * 0.4 +
    candidate.availabilityScore * 0.25 +
    latencyScore * 0.2 +
    costScore * 0.15
  );
}

function compareRanked(a: RankedProviderModel, b: RankedProviderModel): number {
  // FREE-FIRST is a hard ordering preference; quality/latency/availability
  // determine ranking within each cost tier.
  const costOrder = (a.costClass === "free" ? 0 : 1) - (b.costClass === "free" ? 0 : 1);
  return costOrder || b.score - a.score ||
    a.latencyMs - b.latencyMs ||
    a.providerId.localeCompare(b.providerId) ||
    a.modelId.localeCompare(b.modelId);
}

export function planAiProviderRoute(
  candidates: readonly AiModelCapability[],
  request: ProviderRoutingRequest,
  policy: ProviderRoutingPolicy = {},
  adapters: AiProviderAdapterRegistry,
  now = Date.now()
): ProviderRoutePlan {
  if (
    !request ||
    !validText(request.requestId) ||
    !validText(request.taskId) ||
    !Array.isArray(request.requiredCapabilities) ||
    request.requiredCapabilities.length === 0 ||
    !request.requiredCapabilities.every(validText) ||
    !Number.isFinite(now) ||
    !adapters
  ) {
    throw new ProviderRoutingError("invalid_provider_routing_request");
  }

  const paidApprovalValid = Boolean(
    policy.paidProviderApproval &&
    validText(policy.paidProviderApproval.approvalId) &&
    Number.isFinite(policy.paidProviderApproval.expiresAt) &&
    policy.paidProviderApproval.expiresAt > now
  );
  const evaluations: ProviderCandidateEvaluation[] = [];
  const eligible: RankedProviderModel[] = [];

  for (const candidate of candidates) {
    const reasons: ProviderRejectionReason[] = [];
    if (!validateCandidate(candidate)) {
      evaluations.push({
        providerId: candidate?.providerId ?? "unknown",
        modelId: candidate?.modelId ?? "unknown",
        eligible: false,
        reasons: ["invalid_candidate"]
      });
      continue;
    }

    if (!request.requiredCapabilities.every(capability => candidate.capabilities.includes(capability))) {
      reasons.push("capability_mismatch");
    }
    if (candidate.costClass === "paid" && !paidApprovalValid) {
      reasons.push("paid_provider_not_approved");
    }
    if (candidate.costClass === "unknown") reasons.push("unknown_cost_class");
    if (candidate.licenseDecision !== "ALLOW") reasons.push("license_not_approved");
    if (candidate.privacyDecision !== "ALLOW") reasons.push("privacy_not_approved");
    if (candidate.status !== "approved" || !candidate.readiness.approved) {
      reasons.push("provider_not_approved");
    }
    if (!candidate.runtimeEnabled || !candidate.readiness.runtimeEnabled) {
      reasons.push("runtime_disabled");
    }
    if (!adapters.has(candidate.providerId)) reasons.push("adapter_missing");
    if (!candidate.readiness.credentialsAvailable) reasons.push("credentials_unavailable");
    if (!candidate.readiness.permissionGranted) reasons.push("permission_missing");
    if (!candidate.readiness.healthCheckPassed) reasons.push("health_check_failed");
    if (!candidate.readiness.contractTestsPassed) reasons.push("contract_tests_missing");
    if (policy.minimumQualityScore !== undefined &&
      (!scoreInRange(policy.minimumQualityScore) || candidate.qualityScore < policy.minimumQualityScore)) {
      reasons.push("quality_below_minimum");
    }
    if (policy.maximumLatencyMs !== undefined &&
      (!Number.isFinite(policy.maximumLatencyMs) || policy.maximumLatencyMs <= 0 ||
        candidate.latencyMs > policy.maximumLatencyMs)) {
      reasons.push("latency_above_maximum");
    }

    if (reasons.length > 0) {
      evaluations.push({
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        eligible: false,
        reasons
      });
      continue;
    }

    const ranked: RankedProviderModel = {
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      costClass: candidate.costClass,
      score: calculateScore(candidate),
      latencyMs: candidate.latencyMs,
      qualityScore: candidate.qualityScore,
      availabilityScore: candidate.availabilityScore,
      capabilities: [...candidate.capabilities].sort()
    };
    eligible.push(ranked);
    evaluations.push({
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      eligible: true,
      score: ranked.score,
      reasons: []
    });
  }

  eligible.sort(compareRanked);
  const [selected, ...fallbacks] = eligible;
  return {
    requestId: request.requestId,
    taskId: request.taskId,
    ...(selected ? { selected } : {}),
    fallbacks,
    evaluations,
    reason: selected ? "provider_selected" : "no_eligible_provider"
  };
}

/**
 * Audited, provider-neutral route planning. The audit event contains identifiers
 * and reason codes only; it never stores prompts, model output, credentials or
 * raw user data. Audit failure blocks returning a route plan.
 */
export class AiProviderRouter {
  private readonly candidates: readonly AiModelCapability[];
  private readonly adapters: AiProviderAdapterRegistry;
  private readonly policy: ProviderRoutingPolicy;
  private readonly audit: ProviderRoutingAuditSink;
  private readonly now: () => number;

  constructor(options: {
    candidates: readonly AiModelCapability[];
    adapters: AiProviderAdapterRegistry;
    policy?: ProviderRoutingPolicy;
    audit: ProviderRoutingAuditSink;
    now?: () => number;
  }) {
    if (!options.audit || typeof options.audit.append !== "function") {
      throw new ProviderRoutingError("provider_route_audit_unavailable");
    }
    this.candidates = options.candidates.map(candidate => ({
      ...candidate,
      capabilities: [...candidate.capabilities],
      readiness: { ...candidate.readiness }
    }));
    this.adapters = options.adapters;
    this.policy = options.policy ?? {};
    this.audit = options.audit;
    this.now = options.now ?? Date.now;
  }

  /** Prevent execution composition from pairing this router with another registry. */
  usesAdapterRegistry(registry: AiProviderAdapterRegistry): boolean {
    return this.adapters === registry;
  }

  async plan(request: ProviderRoutingRequest): Promise<ProviderRoutePlan> {
    const plan = planAiProviderRoute(
      this.candidates,
      request,
      this.policy,
      this.adapters,
      this.now()
    );
    try {
        await this.audit.append({
          eventType: plan.selected ? "provider.route.selected" : "provider.route.unavailable",
          requestId: plan.requestId,
          taskId: plan.taskId,
          requiredCapabilities: [...request.requiredCapabilities],
          ...(plan.selected ? {
            selectedProviderId: plan.selected.providerId,
            selectedModelId: plan.selected.modelId
          } : {}),
          fallbackProviderIds: plan.fallbacks.map(candidate => candidate.providerId),
          rejected: plan.evaluations
            .filter(evaluation => !evaluation.eligible)
            .map(evaluation => ({
              providerId: evaluation.providerId,
              modelId: evaluation.modelId,
              reasons: [...evaluation.reasons]
            })),
          occurredAt: this.now()
        });
    } catch {
      throw new ProviderRoutingError("provider_route_audit_unavailable");
    }
    return plan;
  }
}
