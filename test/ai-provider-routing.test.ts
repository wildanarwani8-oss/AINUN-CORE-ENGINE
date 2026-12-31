import assert from "node:assert/strict";
import test from "node:test";
import {
  AiProviderAdapterRegistry,
  AiProviderRouter,
  ProviderRoutingError,
  planAiProviderRoute,
  type AiModelCapability,
  type ProviderRoutingAuditEvent
} from "../src/core/ai-provider-routing.ts";

const ready = {
  approved: true,
  runtimeEnabled: true,
  credentialsAvailable: true,
  permissionGranted: true,
  healthCheckPassed: true,
  contractTestsPassed: true
};

function candidate(overrides: Partial<AiModelCapability> = {}): AiModelCapability {
  return {
    providerId: "local-mock",
    modelId: "mock-small",
    capabilities: ["text.generation", "reasoning.basic"],
    qualityScore: 80,
    latencyMs: 250,
    availabilityScore: 95,
    costClass: "free",
    licenseDecision: "ALLOW",
    privacyDecision: "ALLOW",
    status: "approved",
    runtimeEnabled: true,
    readiness: { ...ready },
    ...overrides
  };
}

function adapter(providerId: string) {
  return {
    providerId,
    async invoke() {
      throw new Error("CP-42 must never invoke provider adapters");
    }
  };
}

function setupRegistry(...providerIds: string[]): AiProviderAdapterRegistry {
  const registry = new AiProviderAdapterRegistry();
  for (const providerId of providerIds) registry.register(adapter(providerId));
  return registry;
}

function request(requiredCapabilities = ["text.generation"]) {
  return {
    requestId: "cp42-request-001",
    taskId: "cp42-task-001",
    requiredCapabilities
  };
}

test("selects a fully ready free provider and returns no live invocation", () => {
  const registry = setupRegistry("local-mock");
  const plan = planAiProviderRoute([candidate()], request(), {}, registry, 1_000);
  assert.equal(plan.reason, "provider_selected");
  assert.equal(plan.selected?.providerId, "local-mock");
  assert.deepEqual(plan.fallbacks, []);
});

test("FREE-FIRST ranks an eligible free model before a higher-scoring paid model", () => {
  const registry = setupRegistry("free", "paid");
  const plan = planAiProviderRoute([
    candidate({ providerId: "paid", modelId: "paid-premium", costClass: "paid", qualityScore: 100 }),
    candidate({ providerId: "free", modelId: "free-standard", qualityScore: 70 })
  ], request(), {
    paidProviderApproval: { approvalId: "ceo-approval-cp42", expiresAt: 5_000 }
  }, registry, 1_000);
  assert.equal(plan.selected?.providerId, "free");
  assert.deepEqual(plan.fallbacks.map(item => item.providerId), ["paid"]);
});

test("paid providers are blocked unless trusted policy includes a valid approval", () => {
  const registry = setupRegistry("paid");
  const blocked = planAiProviderRoute([
    candidate({ providerId: "paid", costClass: "paid" })
  ], request(), {}, registry, 1_000);
  assert.equal(blocked.reason, "no_eligible_provider");
  assert.ok(blocked.evaluations[0].reasons.includes("paid_provider_not_approved"));

  const approved = planAiProviderRoute([
    candidate({ providerId: "paid", costClass: "paid" })
  ], request(), {
    paidProviderApproval: { approvalId: "ceo-approval", expiresAt: 5_000 }
  }, registry, 1_000);
  assert.equal(approved.selected?.providerId, "paid");

  const expired = planAiProviderRoute([
    candidate({ providerId: "paid", costClass: "paid" })
  ], request(), {
    paidProviderApproval: { approvalId: "expired-approval", expiresAt: 999 }
  }, registry, 1_000);
  assert.equal(expired.reason, "no_eligible_provider");
});

test("unknown cost class fails closed", () => {
  const registry = setupRegistry("unknown");
  const plan = planAiProviderRoute([
    candidate({ providerId: "unknown", costClass: "unknown" })
  ], request(), {}, registry, 1_000);
  assert.ok(plan.evaluations[0].reasons.includes("unknown_cost_class"));
  assert.equal(plan.selected, undefined);
});

test("license DENY and REVIEW_REQUIRED both block routing", () => {
  const registry = setupRegistry("denied", "review");
  const plan = planAiProviderRoute([
    candidate({ providerId: "denied", licenseDecision: "DENY" }),
    candidate({ providerId: "review", licenseDecision: "REVIEW_REQUIRED" })
  ], request(), {}, registry, 1_000);
  assert.equal(plan.reason, "no_eligible_provider");
  assert.ok(plan.evaluations.every(item => item.reasons.includes("license_not_approved")));
});

test("privacy DENY and REVIEW_REQUIRED both block routing", () => {
  const registry = setupRegistry("private-denied", "private-review");
  const plan = planAiProviderRoute([
    candidate({ providerId: "private-denied", privacyDecision: "DENY" }),
    candidate({ providerId: "private-review", privacyDecision: "REVIEW_REQUIRED" })
  ], request(), {}, registry, 1_000);
  assert.equal(plan.reason, "no_eligible_provider");
  assert.ok(plan.evaluations.every(item => item.reasons.includes("privacy_not_approved")));
});

test("catalog entries cannot route until provider approval and runtime enablement", () => {
  const registry = setupRegistry("catalog");
  const plan = planAiProviderRoute([
    candidate({
      providerId: "catalog",
      status: "catalog-only",
      runtimeEnabled: false,
      readiness: { ...ready, approved: false, runtimeEnabled: false }
    })
  ], request(), {}, registry, 1_000);
  assert.ok(plan.evaluations[0].reasons.includes("provider_not_approved"));
  assert.ok(plan.evaluations[0].reasons.includes("runtime_disabled"));
});

test("adapter, credentials, permission, health check and contract tests are independent gates", () => {
  const registry = setupRegistry("missing-credentials", "missing-permission", "bad-health", "missing-contract");
  const plan = planAiProviderRoute([
    candidate({ providerId: "missing-credentials", readiness: { ...ready, credentialsAvailable: false } }),
    candidate({ providerId: "missing-permission", readiness: { ...ready, permissionGranted: false } }),
    candidate({ providerId: "bad-health", readiness: { ...ready, healthCheckPassed: false } }),
    candidate({ providerId: "missing-contract", readiness: { ...ready, contractTestsPassed: false } }),
    candidate({ providerId: "no-adapter" })
  ], request(), {}, registry, 1_000);
  const reasons = plan.evaluations.flatMap(item => item.reasons);
  assert.ok(reasons.includes("credentials_unavailable"));
  assert.ok(reasons.includes("permission_missing"));
  assert.ok(reasons.includes("health_check_failed"));
  assert.ok(reasons.includes("contract_tests_missing"));
  assert.ok(reasons.includes("adapter_missing"));
  assert.equal(plan.selected, undefined);
});

test("capability mismatch, quality floor and latency ceiling are enforced", () => {
  const registry = setupRegistry("wrong-capability", "low-quality", "slow");
  const plan = planAiProviderRoute([
    candidate({ providerId: "wrong-capability", capabilities: ["image.generation"] }),
    candidate({ providerId: "low-quality", qualityScore: 50 }),
    candidate({ providerId: "slow", latencyMs: 2_000 })
  ], request(), { minimumQualityScore: 60, maximumLatencyMs: 1_000 }, registry, 1_000);
  assert.ok(plan.evaluations[0].reasons.includes("capability_mismatch"));
  assert.ok(plan.evaluations[1].reasons.includes("quality_below_minimum"));
  assert.ok(plan.evaluations[2].reasons.includes("latency_above_maximum"));
  assert.equal(plan.selected, undefined);
});

test("eligible candidates rank deterministically by cost, score, latency and identifiers", () => {
  const registry = setupRegistry("free-z", "free-a", "paid");
  const candidates = [
    candidate({ providerId: "free-z", qualityScore: 80 }),
    candidate({ providerId: "free-a", qualityScore: 80 }),
    candidate({ providerId: "paid", costClass: "paid", qualityScore: 100 })
  ];
  const first = planAiProviderRoute(candidates, request(), {
    paidProviderApproval: { approvalId: "approved", expiresAt: 9_000 }
  }, registry, 1_000);
  const second = planAiProviderRoute([...candidates].reverse(), request(), {
    paidProviderApproval: { approvalId: "approved", expiresAt: 9_000 }
  }, registry, 1_000);
  assert.deepEqual(
    [first.selected?.providerId, ...first.fallbacks.map(item => item.providerId)],
    [second.selected?.providerId, ...second.fallbacks.map(item => item.providerId)]
  );
  assert.equal(first.selected?.providerId, "free-a");
});

test("malformed request and candidate fail closed", () => {
  const registry = setupRegistry("local-mock");
  assert.throws(
    () => planAiProviderRoute([candidate()], { ...request(), requiredCapabilities: [] }, {}, registry),
    (error: unknown) => error instanceof ProviderRoutingError && error.code === "invalid_provider_routing_request"
  );
  const plan = planAiProviderRoute([
    candidate({ qualityScore: 101 })
  ], request(), {}, registry);
  assert.deepEqual(plan.evaluations[0].reasons, ["invalid_candidate"]);
  assert.equal(plan.selected, undefined);
});

test("router audits selected provider, explicit fallback list and rejected candidates without raw input", async () => {
  const events: ProviderRoutingAuditEvent[] = [];
  const registry = setupRegistry("selected", "fallback", "blocked");
  const router = new AiProviderRouter({
    candidates: [
      candidate({ providerId: "selected", modelId: "model-a" }),
      candidate({ providerId: "fallback", modelId: "model-b", qualityScore: 70 }),
      candidate({ providerId: "blocked", modelId: "model-c", privacyDecision: "REVIEW_REQUIRED" })
    ],
    adapters: registry,
    audit: { async append(event) { events.push(event); } },
    now: () => 2_000
  });
  const plan = await router.plan(request());
  assert.equal(plan.selected?.providerId, "selected");
  assert.deepEqual(plan.fallbacks.map(item => item.providerId), ["fallback"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].selectedProviderId, "selected");
  assert.deepEqual(events[0].fallbackProviderIds, ["fallback"]);
  assert.ok(events[0].rejected[0].reasons.includes("privacy_not_approved"));
  assert.equal(JSON.stringify(events).includes("raw prompt"), false);
});

test("audit failure blocks returning a provider route", async () => {
  const router = new AiProviderRouter({
    candidates: [candidate()],
    adapters: setupRegistry("local-mock"),
    audit: { async append() { throw new Error("private audit backend detail"); } }
  });
  await assert.rejects(
    router.plan(request()),
    (error: unknown) => error instanceof ProviderRoutingError &&
      error.code === "provider_route_audit_unavailable" &&
      !error.message.includes("private audit backend detail")
  );
});

test("router refuses construction without a mandatory audit sink", () => {
  assert.throws(
    () => new AiProviderRouter({
      candidates: [candidate()],
      adapters: setupRegistry("local-mock")
    } as never),
    (error: unknown) => error instanceof ProviderRoutingError &&
      error.code === "provider_route_audit_unavailable"
  );
});

test("router does not invoke registered adapters while planning", async () => {
  let invocations = 0;
  const registry = new AiProviderAdapterRegistry();
  registry.register({
    providerId: "mock-only",
    async invoke() { invocations += 1; return "should-not-run"; }
  });
  const router = new AiProviderRouter({
    candidates: [candidate({ providerId: "mock-only" })],
    adapters: registry,
    audit: { async append() {} }
  });
  const plan = await router.plan(request());
  assert.equal(plan.selected?.providerId, "mock-only");
  assert.equal(invocations, 0);
});

test("adapter registry rejects duplicates and supports explicit removal", () => {
  const registry = setupRegistry("local-mock");
  assert.throws(() => registry.register(adapter("local-mock")), /ai_provider_adapter_already_registered/);
  assert.equal(registry.unregister("local-mock"), true);
  assert.equal(registry.has("local-mock"), false);
});
