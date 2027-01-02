import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRuntimeDiagnostics } from "../src/core/provider-runtime-diagnostics.ts";
import type { ProviderInvocationAuditEvent } from "../src/core/ai-provider-execution.ts";

function event(eventType: ProviderInvocationAuditEvent["eventType"], overrides: Partial<ProviderInvocationAuditEvent> = {}): ProviderInvocationAuditEvent {
  return {
    eventType, requestId: "request-safe-id", taskId: "task-safe-id",
    providerId: "local", modelId: "local-model", capability: "text.generation",
    attempt: 1, occurredAt: 1_000, ...overrides
  };
}

test("aggregates safe lifecycle counters and reason codes", () => {
  const diagnostics = new ProviderRuntimeDiagnostics();
  diagnostics.record(event("provider.invoke.started"));
  diagnostics.record(event("provider.invoke.succeeded", { occurredAt: 1_010 }));
  diagnostics.record(event("provider.invoke.failed", { occurredAt: 1_020, reason: "adapter_timeout" }));
  diagnostics.record(event("provider.invoke.blocked", { occurredAt: 1_030, reason: "provider_concurrency_limit" }));
  assert.deepEqual(diagnostics.getSnapshot("local"), {
    providerId: "local", attemptsStarted: 1, attemptsSucceeded: 1,
    attemptsFailed: 1, attemptsBlocked: 1, lastEventAt: 1_030,
    lastEventType: "provider.invoke.blocked", lastReason: "provider_concurrency_limit",
    reasonCounts: { adapter_timeout: 1, provider_concurrency_limit: 1 }
  });
});

test("returns defensive snapshots in stable provider order", () => {
  const diagnostics = new ProviderRuntimeDiagnostics();
  diagnostics.record(event("provider.invoke.started", { providerId: "zeta" }));
  diagnostics.record(event("provider.invoke.started", { providerId: "alpha" }));
  const snapshots = diagnostics.listSnapshots();
  assert.deepEqual(snapshots.map(item => item.providerId), ["alpha", "zeta"]);
  (snapshots[0]!.reasonCounts as Record<string, number>).tampered = 99;
  assert.equal(diagnostics.getSnapshot("alpha").reasonCounts.tampered, undefined);
});

test("bounds provider cardinality and rejects invalid configuration", () => {
  const diagnostics = new ProviderRuntimeDiagnostics({ maxProviders: 1 });
  assert.equal(diagnostics.record(event("provider.invoke.started", { providerId: "first" })), true);
  assert.equal(diagnostics.record(event("provider.invoke.started", { providerId: "second" })), false);
  assert.equal(diagnostics.listSnapshots().length, 1);
  assert.throws(() => new ProviderRuntimeDiagnostics({ maxProviders: 0 }));
  assert.throws(() => new ProviderRuntimeDiagnostics({ maxProviders: 10_001 }));
});

test("rejects malformed events without mutating counters", () => {
  const diagnostics = new ProviderRuntimeDiagnostics();
  assert.equal(diagnostics.record(event("provider.invoke.started", { providerId: " " })), false);
  assert.equal(diagnostics.record(event("provider.invoke.started", { occurredAt: Number.NaN })), false);
  assert.deepEqual(diagnostics.listSnapshots(), []);
});
