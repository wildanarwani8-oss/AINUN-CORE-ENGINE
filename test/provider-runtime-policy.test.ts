import assert from "node:assert/strict";
import test from "node:test";
import { applyProviderRuntimePolicy, fingerprintProviderRuntimeRoute, verifyProviderRuntimeRouteFingerprint, type ProviderRuntimeState } from "../src/core/provider-runtime-policy.ts";
import type { RankedProviderModel } from "../src/core/ai-provider-routing.ts";

function candidate(providerId: string, overrides: Partial<RankedProviderModel> = {}): RankedProviderModel {
  return { providerId, modelId: providerId + "-model", costClass: "free", score: 90,
    latencyMs: 200, qualityScore: 90, availabilityScore: 90,
    capabilities: ["text.generation"], ...overrides };
}
function state(providerId: string, overrides: Partial<ProviderRuntimeState> = {}): ProviderRuntimeState {
  return { providerId, circuit: { state: "closed", probeInFlight: false },
    concurrency: { inFlight: 0, limit: 4 }, history: { attemptsSucceeded: 10, attemptsFailed: 0 },
    ...overrides };
}

test("rejects providers with open circuits and saturated capacity", () => {
  const result = applyProviderRuntimePolicy(
    [candidate("open"), candidate("full"), candidate("healthy")],
    [state("open", { circuit: { state: "open", nextProbeAt: 2_000, probeInFlight: false } }),
      state("full", { concurrency: { inFlight: 4, limit: 4 } }), state("healthy")],
    {}, 1_000
  );
  assert.deepEqual(result.candidates.map(item => item.providerId), ["healthy"]);
  assert.deepEqual(result.evaluations.find(item => item.providerId === "open")?.reasons,
    ["provider_runtime_unhealthy"]);
  assert.deepEqual(result.evaluations.find(item => item.providerId === "full")?.reasons,
    ["provider_capacity_exhausted"]);
});

test("allows a cooled-down circuit as a single-probe candidate", () => {
  const result = applyProviderRuntimePolicy([candidate("probe")],
    [state("probe", { circuit: { state: "open", nextProbeAt: 1_000, probeInFlight: false } })],
    {}, 1_000);
  assert.equal(result.candidates[0]?.providerId, "probe");
});

test("adapts ranking using current load and observed failure ratio", () => {
  const result = applyProviderRuntimePolicy([candidate("busy"), candidate("steady")], [
    state("busy", { concurrency: { inFlight: 3, limit: 4 },
      history: { attemptsSucceeded: 2, attemptsFailed: 8 } }),
    state("steady", { concurrency: { inFlight: 0, limit: 4 },
      history: { attemptsSucceeded: 10, attemptsFailed: 0 } })
  ]);
  assert.deepEqual(result.candidates.map(item => item.providerId), ["steady", "busy"]);
  assert.ok(result.candidates[0]!.score > result.candidates[1]!.score);
});

test("keeps FREE-FIRST as a hard ordering rule after runtime scoring", () => {
  const result = applyProviderRuntimePolicy([
    candidate("free", { score: 1 }), candidate("paid", { costClass: "paid", score: 100 })
  ], []);
  assert.equal(result.candidates[0]?.providerId, "free");
});

test("fails closed on invalid runtime policy and snapshots", () => {
  assert.throws(() => applyProviderRuntimePolicy([candidate("a")], [], { maxConcurrencyUtilization: 0 }));
  assert.throws(() => applyProviderRuntimePolicy([candidate("a")], [], { loadPenaltyWeight: 101 }));
  assert.throws(() => applyProviderRuntimePolicy([candidate("a")], [
    state("a", { concurrency: { inFlight: -1, limit: 4 } })
  ]));
});


test("routing decision fingerprint is deterministic and changes with decision evidence", () => {
  const first = applyProviderRuntimePolicy([candidate("alpha"), candidate("beta", { score: 70 })], []);
  const repeat = applyProviderRuntimePolicy([candidate("alpha"), candidate("beta", { score: 70 })], []);
  const changed = applyProviderRuntimePolicy([candidate("alpha"), candidate("beta", { score: 69 })], []);
  const fingerprint = fingerprintProviderRuntimeRoute(first);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fingerprintProviderRuntimeRoute(repeat), fingerprint);
  assert.notEqual(fingerprintProviderRuntimeRoute(changed), fingerprint);
});

test("routing decision fingerprint rejects malformed route evidence", () => {
  assert.throws(() => fingerprintProviderRuntimeRoute(null as never));
  assert.throws(() => fingerprintProviderRuntimeRoute({ candidates: [], evaluations: [] }, ""));
});


test("verifies matching routing fingerprints and rejects altered evidence", () => {
  const route = applyProviderRuntimePolicy([candidate("alpha"), candidate("beta", { score: 70 })], []);
  const fingerprint = fingerprintProviderRuntimeRoute(route);
  assert.equal(verifyProviderRuntimeRouteFingerprint(route, fingerprint), true);
  assert.equal(verifyProviderRuntimeRouteFingerprint(
    applyProviderRuntimePolicy([candidate("alpha"), candidate("beta", { score: 71 })], []),
    fingerprint
  ), false);
  assert.equal(verifyProviderRuntimeRouteFingerprint(route, "not-a-fingerprint"), false);
});

test("rejects oversized, duplicate, and malformed fingerprint evidence", () => {
  const tooMany = Array.from({ length: 129 }, (_, index) => candidate("provider-" + index));
  assert.throws(() => fingerprintProviderRuntimeRoute({ candidates: tooMany, evaluations: [] }));
  assert.throws(() => fingerprintProviderRuntimeRoute({
    candidates: [candidate("same"), candidate("same")], evaluations: []
  }));
  assert.throws(() => fingerprintProviderRuntimeRoute({
    candidates: [candidate("bad", { latencyMs: Number.POSITIVE_INFINITY })], evaluations: []
  }));
  assert.throws(() => fingerprintProviderRuntimeRoute({
    candidates: [], evaluations: Array.from({ length: 129 }, () => ({
      providerId: "p", modelId: "m", eligible: false,
      reasons: ["provider_runtime_unhealthy" as const]
    }))
  }));
});
