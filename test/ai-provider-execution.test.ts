import assert from "node:assert/strict";
import test from "node:test";
import {
  AiProviderAdapterRegistry,
  AiProviderRouter,
  type AiModelCapability
} from "../src/core/ai-provider-routing.ts";
import {
  ProviderExecutionError,
  ProviderExecutionGateway,
  type ProviderInvocationAuditEvent
} from "../src/core/ai-provider-execution.ts";
import type { ProviderResponse } from "../src/core/provider-response-contract.ts";
import { ProviderCircuitBreaker } from "../src/core/provider-circuit-breaker.ts";
import { ProviderConcurrencyLimiter } from "../src/core/provider-concurrency-limiter.ts";

const ready = {
  approved: true, runtimeEnabled: true, credentialsAvailable: true,
  permissionGranted: true, healthCheckPassed: true, contractTestsPassed: true
};

function response(content: unknown = "mock response"): ProviderResponse {
  return { status: "success", content: content as never };
}

function candidate(providerId: string, overrides: Partial<AiModelCapability> = {}): AiModelCapability {
  return {
    providerId, modelId: providerId + "-model",
    capabilities: ["text.generation"], qualityScore: 80, latencyMs: 200,
    availabilityScore: 95, costClass: "free", licenseDecision: "ALLOW",
    privacyDecision: "ALLOW", status: "approved", runtimeEnabled: true,
    readiness: { ...ready }, ...overrides
  };
}

function routeRequest() {
  return { requestId: "cp44-request-1", taskId: "cp44-task-1", requiredCapabilities: ["text.generation"] };
}

function setup(options: {
  candidates?: AiModelCapability[];
  invoke?: (providerId: string) => (input: unknown) => Promise<unknown>;
  authorize?: () => Promise<{ allowed: true } | { allowed: false; reason: "permission_missing" }>;
  audit?: (event: ProviderInvocationAuditEvent) => Promise<void>;
  timeoutMs?: number;
  circuitBreaker?: ProviderCircuitBreaker;
  concurrencyLimiter?: ProviderConcurrencyLimiter;
} = {}) {
  const registry = new AiProviderAdapterRegistry();
  for (const item of options.candidates ?? [candidate("local")]) {
    registry.register({
      providerId: item.providerId,
      async invoke(input) {
        return options.invoke ? options.invoke(item.providerId)(input) : response();
      }
    });
  }
  const router = new AiProviderRouter({
    candidates: options.candidates ?? [candidate("local")], adapters: registry,
    audit: { async append() {} }, now: () => 1_000
  });
  const events: ProviderInvocationAuditEvent[] = [];
  const gateway = new ProviderExecutionGateway({
    router, adapters: registry,
    authorizer: { async authorize() {
      return options.authorize ? options.authorize() : { allowed: true };
    } },
    audit: { async append(event) {
      if (options.audit) await options.audit(event);
      events.push(event);
    } },
    now: () => 1_000,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
    ...(options.concurrencyLimiter ? { concurrencyLimiter: options.concurrencyLimiter } : {})
  });
  return { gateway, events, registry };
}

const request = {
  route: routeRequest(), capability: "text.generation",
  input: { prompt: "hello" }, fallback: "disabled" as const
};

test("invokes only the selected registered adapter after permission and audit intent", async () => {
  const order: string[] = [];
  const { gateway, events } = setup({
    invoke: () => async () => { order.push("invoke"); return response("result"); },
    authorize: async () => { order.push("authorize"); return { allowed: true }; },
    audit: async event => { if (event.eventType === "provider.invoke.started") order.push("audit"); }
  });
  const result = await gateway.execute(request);
  assert.deepEqual(result.output, response("result"));
  assert.equal(result.providerId, "local");
  assert.deepEqual(order, ["audit", "authorize", "invoke"]);
  assert.deepEqual(events.map(event => event.eventType), ["provider.invoke.started", "provider.invoke.succeeded"]);
});

test("does not invoke when the trusted authorizer denies permission", async () => {
  let invoked = false;
  const { gateway, events } = setup({
    invoke: () => async () => { invoked = true; return response("no"); },
    authorize: async () => ({ allowed: false, reason: "permission_missing" })
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_invocation_denied");
  assert.equal(invoked, false);
  assert.deepEqual(events.map(event => event.eventType), ["provider.invoke.started", "provider.invoke.blocked"]);
});

test("records an authorization service error as blocked and never invokes", async () => {
  let invoked = false;
  const { gateway, events } = setup({
    authorize: async () => { throw new Error("private authorization service detail"); },
    invoke: () => async () => { invoked = true; return response("no"); }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_invocation_denied");
  assert.equal(invoked, false);
  assert.deepEqual(events.map(event => event.eventType), ["provider.invoke.started", "provider.invoke.blocked"]);
  assert.equal(events[1]?.reason, "authorization_unavailable");
  assert.ok(events.every(event => !("input" in event) && !("output" in event)));
});

test("does not invoke when the pre-invocation audit cannot be persisted", async () => {
  let invoked = false;
  const { gateway } = setup({
    invoke: () => async () => { invoked = true; return response("no"); },
    audit: async event => { if (event.eventType === "provider.invoke.started") throw new Error("audit offline"); }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_audit_unavailable");
  assert.equal(invoked, false);
});

test("fails closed when no eligible route exists", async () => {
  const { gateway } = setup({ candidates: [candidate("blocked", { costClass: "unknown" })] });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_route_unavailable");
});

test("fallback is never attempted unless explicitly enabled", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  let calls = 0;
  const { gateway, events } = setup({
    candidates, invoke: () => async () => { calls += 1; throw new Error("provider failed"); }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_failed");
  assert.equal(calls, 1);
  assert.deepEqual(events.map(event => event.providerId), ["first", "first"]);
});

test("explicit eligible fallback is audited and used after adapter failure", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  const { gateway, events } = setup({
    candidates, invoke: providerId => async () => {
      if (providerId === "first") throw new Error("private provider detail");
      return response("fallback-result");
    }
  });
  const result = await gateway.execute({ ...request, fallback: "eligible" });
  assert.equal(result.providerId, "second");
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.output, response("fallback-result"));
  assert.deepEqual(events.map(event => event.eventType), [
    "provider.invoke.started", "provider.invoke.failed", "provider.invoke.started", "provider.invoke.succeeded"
  ]);
  assert.ok(events.every(event => !("input" in event) && !("output" in event)));
});
test("times out a stalled adapter, aborts its signal, and records a safe timeout reason", async () => {
  let aborted = false;
  const { gateway, events } = setup({
    timeoutMs: 5,
    invoke: () => async input => {
      const signal = (input as { signal: AbortSignal }).signal;
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      return new Promise(() => {});
    }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_timeout");
  assert.equal(aborted, true);
  assert.deepEqual(events.map(event => event.eventType), ["provider.invoke.started", "provider.invoke.failed"]);
  assert.equal(events[1]?.reason, "adapter_timeout");
});

test("uses only an explicitly eligible fallback after a provider timeout", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  const { gateway, events } = setup({
    candidates, timeoutMs: 5,
    invoke: providerId => async () => providerId === "first"
      ? new Promise(() => {}) : response("recovered")
  });
  const result = await gateway.execute({ ...request, fallback: "eligible" });
  assert.equal(result.providerId, "second");
  assert.equal(result.attempts, 2);
  assert.equal(result.output.status, "success");
  assert.equal(events[1]?.reason, "adapter_timeout");
});


test("does not bypass a denied permission by trying a fallback", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  let calls = 0;
  const { gateway } = setup({
    candidates, authorize: async () => ({ allowed: false, reason: "permission_missing" }),
    invoke: () => async () => { calls += 1; return response("no"); }
  });
  await assert.rejects(gateway.execute({ ...request, fallback: "eligible" }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_invocation_denied");
  assert.equal(calls, 0);
});

test("does not return provider output when the completion audit fails", async () => {
  const { gateway } = setup({
    audit: async event => { if (event.eventType === "provider.invoke.succeeded") throw new Error("audit offline"); }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_audit_unavailable");
});

test("rejects malformed adapter output and records only a safe failure reason", async () => {
  const { gateway, events } = setup({
    invoke: () => async () => ({ status: "success", content: "ok", secret: "must-not-leak" })
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_response_invalid");
  assert.deepEqual(events.map(event => event.eventType), ["provider.invoke.started", "provider.invoke.failed"]);
  assert.equal(events[1]?.reason, "invalid_response");
  assert.ok(events.every(event => !("output" in event) && !("secret" in event)));
});

test("tries an eligible fallback after an invalid provider response", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  const { gateway } = setup({
    candidates,
    invoke: providerId => async () => providerId === "first"
      ? { status: "unknown", content: "bad" } : response("valid fallback")
  });
  const result = await gateway.execute({ ...request, fallback: "eligible" });
  assert.equal(result.providerId, "second");
  assert.equal(result.output.status, "success");
});

test("validates capability, input and fallback mode before route planning", async () => {
  const { gateway } = setup();
  await assert.rejects(gateway.execute({ ...request, capability: "image.generation" }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "invalid_provider_execution_request");
  await assert.rejects(gateway.execute({ ...request, input: [] as unknown as Record<string, unknown> }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "invalid_provider_execution_request");
  await assert.rejects(gateway.execute({ ...request, fallback: "automatic" as "disabled" }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "invalid_provider_execution_request");
});

test("requires trusted authorizer and mandatory audit sink", () => {
  const registry = new AiProviderAdapterRegistry();
  assert.throws(() => new ProviderExecutionGateway({
    router: new AiProviderRouter({ candidates: [], adapters: registry, audit: { async append() {} } }),
    adapters: registry, authorizer: undefined as never, audit: { async append() {} }
  }), ProviderExecutionError);
});

test("rejects a gateway wired to a different adapter registry than its router", () => {
  const routingRegistry = new AiProviderAdapterRegistry();
  routingRegistry.register({ providerId: "local", async invoke() { return response("route registry"); } });
  const invocationRegistry = new AiProviderAdapterRegistry();
  invocationRegistry.register({ providerId: "local", async invoke() { return response("other registry"); } });
  const router = new AiProviderRouter({
    candidates: [candidate("local")], adapters: routingRegistry,
    audit: { async append() {} }, now: () => 1_000
  });
  assert.throws(() => new ProviderExecutionGateway({
    router, adapters: invocationRegistry,
    authorizer: { async authorize() { return { allowed: true }; } },
    audit: { async append() {} }
  }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_adapter_unavailable");
});

test("fails closed when timeout audit persistence fails and never starts fallback", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  let calls = 0;
  const { gateway } = setup({
    candidates, timeoutMs: 5,
    invoke: () => async () => {
      calls += 1;
      return new Promise(() => {});
    },
    audit: async event => {
      if (event.reason === "adapter_timeout") throw new Error("audit unavailable");
    }
  });
  await assert.rejects(gateway.execute({ ...request, fallback: "eligible" }), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_audit_unavailable");
  assert.equal(calls, 1);
});

test("ignores a late adapter result after the invocation deadline", async () => {
  const { gateway, events } = setup({
    timeoutMs: 5,
    invoke: () => async () => new Promise(resolve => {
      setTimeout(() => resolve(response("late result")), 20);
    })
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_timeout");
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(events.map(event => event.eventType), [
    "provider.invoke.started", "provider.invoke.failed"
  ]);
  assert.equal(events[1]?.reason, "adapter_timeout");
});


test("skips an open provider circuit and uses only explicitly enabled eligible fallback", async () => {
  const candidates = [candidate("first"), candidate("second", { qualityScore: 70 })];
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 10_000, now: () => 1_000 });
  let firstCalls = 0;
  const { gateway, events } = setup({
    candidates, circuitBreaker: breaker,
    invoke: providerId => async () => {
      if (providerId === "first") { firstCalls += 1; throw new Error("provider outage"); }
      return response("fallback after circuit opened");
    }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_failed");
  const result = await gateway.execute({ ...request, fallback: "eligible" });
  assert.equal(result.providerId, "second");
  assert.equal(firstCalls, 1);
  assert.equal(events.some(event => event.reason === "provider_circuit_open"), true);
});

test("open provider circuit fails closed when fallback is disabled", async () => {
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 10_000, now: () => 1_000 });
  const { gateway } = setup({
    circuitBreaker: breaker,
    invoke: () => async () => { throw new Error("outage"); }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_failed");
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_circuit_open");
});


test("enforces the per-provider in-flight limit and releases the slot after adapter settlement", async () => {
  let resolveFirst!: (value: unknown) => void;
  let signalStarted!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  let calls = 0;
  const limiter = new ProviderConcurrencyLimiter({ maxConcurrent: 1 });
  const { gateway } = setup({
    concurrencyLimiter: limiter,
    invoke: () => async () => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        return new Promise(resolve => { resolveFirst = resolve; });
      }
      return response("second");
    }
  });
  const first = gateway.execute(request);
  await started;
  assert.equal(limiter.getSnapshot("local").inFlight, 1);
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_concurrency_limited");
  assert.equal(calls, 1);
  resolveFirst(response("first"));
  assert.equal((await first).output.status, "success");
  assert.equal(limiter.getSnapshot("local").inFlight, 0);
  const second = await gateway.execute(request);
  assert.equal(second.output.status, "success");
  if (second.output.status === "success") assert.equal(second.output.content, "second");
  assert.equal(calls, 2);
});

test("retains a timed-out adapter slot until the underlying adapter promise settles", async () => {
  let settleAdapter!: (value: unknown) => void;
  const limiter = new ProviderConcurrencyLimiter({ maxConcurrent: 1 });
  const { gateway } = setup({
    timeoutMs: 5,
    concurrencyLimiter: limiter,
    invoke: () => async () => new Promise(resolve => { settleAdapter = resolve; })
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_timeout");
  assert.equal(limiter.getSnapshot("local").inFlight, 1);
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_concurrency_limited");
  settleAdapter(response("late completion"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(limiter.getSnapshot("local").inFlight, 0);
});

test("exposes privacy-minimizing provider diagnostics with circuit and concurrency state", async () => {
  const { gateway } = setup();
  await gateway.execute(request);
  const [snapshot] = gateway.getDiagnostics();
  assert.ok(snapshot);
  assert.equal(snapshot.metrics.providerId, "local");
  assert.equal(snapshot.metrics.attemptsStarted, 1);
  assert.equal(snapshot.metrics.attemptsSucceeded, 1);
  assert.equal(snapshot.metrics.attemptsFailed, 0);
  assert.equal(snapshot.metrics.attemptsBlocked, 0);
  assert.equal(snapshot.circuit.state, "closed");
  assert.equal(snapshot.concurrency.inFlight, 0);
  assert.equal("prompt" in snapshot.metrics, false);
  assert.equal("output" in snapshot.metrics, false);
});


test("persists a bounded payload-free explanation of the adaptive routing decision", async () => {
  const candidates = [
    candidate("first", { qualityScore: 90 }),
    candidate("second", { qualityScore: 70 })
  ];
  const { gateway, events } = setup({ candidates });
  await gateway.execute({ ...request, fallback: "eligible" });
  const decisionEvent = events.find(event => event.routingDecision !== undefined);
  assert.ok(decisionEvent);
  assert.equal(decisionEvent?.routingDecision?.policyVersion, "cp49-v1");
  assert.match(decisionEvent?.routingDecision?.decisionFingerprint ?? "", /^[a-f0-9]{64}$/);
  assert.equal(decisionEvent?.routingDecision?.selectedProviderId, "first");
  assert.deepEqual(
    decisionEvent?.routingDecision?.rankedCandidates.map(item => item.providerId),
    ["first", "second"]
  );
  assert.deepEqual(decisionEvent?.routingDecision?.rejectedCandidates, []);
  assert.ok(events.every(event => !("input" in event) && !("output" in event)));
});

test("fails closed when runtime routing decision audit cannot be persisted", async () => {
  let adapterCalls = 0;
  const { gateway } = setup({
    invoke: () => async () => { adapterCalls += 1; return response(); },
    audit: async event => {
      if (event.eventType === "provider.invoke.started" && event.routingDecision) {
        throw new Error("audit unavailable");
      }
    }
  });
  await assert.rejects(gateway.execute(request), (error: unknown) =>
    error instanceof ProviderExecutionError && error.code === "provider_execution_audit_unavailable");
  assert.equal(adapterCalls, 0);
});
