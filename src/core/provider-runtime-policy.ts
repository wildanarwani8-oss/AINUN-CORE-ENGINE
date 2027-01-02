import { createHash, timingSafeEqual } from "node:crypto";
import type { RankedProviderModel } from "./ai-provider-routing.ts";

export type ProviderRuntimeState = {
  providerId: string;
  circuit: {
    state: "closed" | "open" | "half_open";
    nextProbeAt?: number;
    probeInFlight: boolean;
  };
  concurrency: { inFlight: number; limit: number };
  history: { attemptsSucceeded: number; attemptsFailed: number };
};

export type ProviderRuntimePolicy = {
  /** Maximum accepted in-flight/limit ratio. 1 means reject only a saturated provider. */
  maxConcurrencyUtilization?: number;
  /** Score penalty at full utilization. */
  loadPenaltyWeight?: number;
  /** Score penalty at a 100% observed failure ratio. */
  failurePenaltyWeight?: number;
};

export type ProviderRuntimeRejectionReason =
  | "provider_runtime_unhealthy"
  | "provider_capacity_exhausted";

export type ProviderRuntimeEvaluation = {
  providerId: string;
  modelId: string;
  eligible: boolean;
  adjustedScore?: number;
  utilization?: number;
  reasons: readonly ProviderRuntimeRejectionReason[];
};

export type ProviderRuntimeRoute = {
  candidates: readonly RankedProviderModel[];
  evaluations: readonly ProviderRuntimeEvaluation[];
};

function validWeight(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

/**
 * Re-ranks already-approved route candidates against current process-local
 * circuit, concurrency and privacy-minimizing historical diagnostics.
 * This is advisory: the execution gateway must still acquire atomic leases.
 */
export function applyProviderRuntimePolicy(
  candidates: readonly RankedProviderModel[],
  states: readonly ProviderRuntimeState[],
  policy: ProviderRuntimePolicy = {},
  now = Date.now()
): ProviderRuntimeRoute {
  const maxUtilization = policy.maxConcurrencyUtilization ?? 1;
  const loadWeight = policy.loadPenaltyWeight ?? 20;
  const failureWeight = policy.failurePenaltyWeight ?? 10;
  if (!Array.isArray(candidates) || !Array.isArray(states) || !Number.isFinite(now) ||
      !Number.isFinite(maxUtilization) || maxUtilization <= 0 || maxUtilization > 1 ||
      !validWeight(loadWeight) || !validWeight(failureWeight)) {
    throw new Error("invalid_provider_runtime_policy");
  }

  const stateByProvider = new Map<string, ProviderRuntimeState>();
  for (const state of states) {
    if (!state || typeof state.providerId !== "string" || !state.providerId.trim() ||
        !state.circuit || !["closed", "open", "half_open"].includes(state.circuit.state) ||
        typeof state.circuit.probeInFlight !== "boolean" ||
        !state.concurrency || !Number.isSafeInteger(state.concurrency.inFlight) ||
        state.concurrency.inFlight < 0 || !Number.isSafeInteger(state.concurrency.limit) ||
        state.concurrency.limit < 1 ||
        (state.history && (!Number.isSafeInteger(state.history.attemptsSucceeded) ||
          state.history.attemptsSucceeded < 0 || !Number.isSafeInteger(state.history.attemptsFailed) ||
          state.history.attemptsFailed < 0))) {
      throw new Error("invalid_provider_runtime_state");
    }
    stateByProvider.set(state.providerId, state);
  }

  const eligible: Array<{ candidate: RankedProviderModel; score: number; utilization: number }> = [];
  const evaluations: ProviderRuntimeEvaluation[] = [];

  for (const candidate of candidates) {
    const state = stateByProvider.get(candidate.providerId);
    const reasons: ProviderRuntimeRejectionReason[] = [];
    const utilization = state ? state.concurrency.inFlight / state.concurrency.limit : 0;
    if (state?.circuit.state === "open" &&
        (state.circuit.probeInFlight || state.circuit.nextProbeAt === undefined ||
          now < state.circuit.nextProbeAt)) {
      reasons.push("provider_runtime_unhealthy");
    }
    if (state && utilization >= maxUtilization) reasons.push("provider_capacity_exhausted");

    if (reasons.length) {
      evaluations.push({ providerId: candidate.providerId, modelId: candidate.modelId,
        eligible: false, utilization, reasons });
      continue;
    }

    const observed = state ? state.history.attemptsSucceeded + state.history.attemptsFailed : 0;
    const failureRate = observed > 0 ? state!.history!.attemptsFailed / observed : 0;
    const adjustedScore = Math.max(0, Math.round(
      candidate.score - utilization * loadWeight - failureRate * failureWeight
    ));
    eligible.push({ candidate, score: adjustedScore, utilization });
    evaluations.push({ providerId: candidate.providerId, modelId: candidate.modelId,
      eligible: true, adjustedScore, utilization, reasons: [] });
  }

  eligible.sort((a, b) =>
    (a.candidate.costClass === "free" ? 0 : 1) -
      (b.candidate.costClass === "free" ? 0 : 1) ||
    b.score - a.score ||
    a.candidate.latencyMs - b.candidate.latencyMs ||
    a.candidate.providerId.localeCompare(b.candidate.providerId) ||
    a.candidate.modelId.localeCompare(b.candidate.modelId)
  );

  return {
    candidates: eligible.map(item => ({ ...item.candidate, score: item.score })),
    evaluations
  };
}


/**
 * Produces a deterministic SHA-256 fingerprint for a bounded routing decision.
 * This is an audit correlation checksum, not an authorization or signature.
 */
export function fingerprintProviderRuntimeRoute(
  route: ProviderRuntimeRoute,
  policyVersion = "cp49-v1"
): string {
  if (!route || !Array.isArray(route.candidates) || !Array.isArray(route.evaluations) ||
      route.candidates.length > 128 || route.evaluations.length > 128 ||
      typeof policyVersion !== "string" || !policyVersion.trim() || policyVersion.length > 64) {
    throw new Error("invalid_provider_runtime_route");
  }
  const seenCandidates = new Set<string>();
  for (const candidate of route.candidates) {
    if (!candidate || typeof candidate.providerId !== "string" || !candidate.providerId.trim() ||
        candidate.providerId.length > 128 || typeof candidate.modelId !== "string" ||
        !candidate.modelId.trim() || candidate.modelId.length > 128 ||
        !["free", "paid", "unknown"].includes(candidate.costClass) ||
        !Number.isSafeInteger(candidate.score) || candidate.score < 0 ||
        !Number.isFinite(candidate.latencyMs) || candidate.latencyMs < 0) {
      throw new Error("invalid_provider_runtime_route");
    }
    const key = candidate.providerId + "\\0" + candidate.modelId;
    if (seenCandidates.has(key)) throw new Error("invalid_provider_runtime_route");
    seenCandidates.add(key);
  }
  for (const item of route.evaluations) {
    if (!item || typeof item.providerId !== "string" || !item.providerId.trim() ||
        item.providerId.length > 128 || typeof item.modelId !== "string" ||
        !item.modelId.trim() || item.modelId.length > 128 || typeof item.eligible !== "boolean" ||
        !Array.isArray(item.reasons) || item.reasons.length > 2 ||
        item.reasons.some((reason: ProviderRuntimeRejectionReason) => !["provider_runtime_unhealthy", "provider_capacity_exhausted"].includes(reason)) ||
        (item.adjustedScore !== undefined && (!Number.isSafeInteger(item.adjustedScore) || item.adjustedScore < 0)) ||
        (item.utilization !== undefined && (!Number.isFinite(item.utilization) || item.utilization < 0 || item.utilization > 1))) {
      throw new Error("invalid_provider_runtime_route");
    }
  }
  const canonical = {
    policyVersion,
    rankedCandidates: route.candidates.map(candidate => ({
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      costClass: candidate.costClass,
      score: candidate.score,
      latencyMs: candidate.latencyMs
    })),
    evaluations: route.evaluations.map(item => ({
      providerId: item.providerId,
      modelId: item.modelId,
      eligible: item.eligible,
      adjustedScore: item.adjustedScore ?? null,
      utilization: item.utilization ?? null,
      reasons: [...item.reasons]
    }))
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}


/**
 * Verifies a persisted routing fingerprint against complete canonical evidence.
 * Returns false for malformed or mismatched fingerprints; never authorizes execution.
 */
export function verifyProviderRuntimeRouteFingerprint(
  route: ProviderRuntimeRoute,
  fingerprint: string,
  policyVersion = "cp49-v1"
): boolean {
  if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) return false;
  try {
    const expected = Buffer.from(fingerprintProviderRuntimeRoute(route, policyVersion), "hex");
    const supplied = Buffer.from(fingerprint, "hex");
    return timingSafeEqual(expected, supplied);
  } catch {
    return false;
  }
}
