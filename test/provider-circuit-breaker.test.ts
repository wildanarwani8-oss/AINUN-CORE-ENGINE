import assert from "node:assert/strict";
import test from "node:test";
import { ProviderCircuitBreaker } from "../src/core/provider-circuit-breaker.ts";

test("opens after the configured consecutive failure threshold", () => {
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 100, now: () => 1_000 });
  assert.equal(breaker.tryAcquire("local"), true);
  breaker.recordFailure("local");
  assert.equal(breaker.getSnapshot("local").state, "closed");
  breaker.recordFailure("local");
  assert.equal(breaker.getSnapshot("local").state, "open");
  assert.equal(breaker.tryAcquire("local"), false);
});

test("allows one half-open probe after cooldown and closes on success", () => {
  let now = 1_000;
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 100, now: () => now });
  breaker.recordFailure("local");
  assert.equal(breaker.tryAcquire("local"), false);
  now = 1_100;
  assert.equal(breaker.tryAcquire("local"), true);
  assert.equal(breaker.getSnapshot("local").state, "half_open");
  assert.equal(breaker.tryAcquire("local"), false);
  breaker.recordSuccess("local");
  assert.deepEqual(breaker.getSnapshot("local"), {
    providerId: "local", state: "closed", consecutiveFailures: 0, probeInFlight: false
  });
});

test("reopens when the half-open probe fails", () => {
  let now = 0;
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 50, now: () => now });
  breaker.recordFailure("local");
  now = 50;
  assert.equal(breaker.tryAcquire("local"), true);
  breaker.recordFailure("local");
  assert.equal(breaker.getSnapshot("local").state, "open");
  assert.equal(breaker.getSnapshot("local").openedAt, 50);
});

test("releases a half-open probe when authorization blocks before adapter invocation", () => {
  let now = 0;
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 50, now: () => now });
  breaker.recordFailure("local");
  now = 50;
  assert.equal(breaker.tryAcquire("local"), true);
  breaker.release("local");
  assert.equal(breaker.tryAcquire("local"), true);
  assert.equal(breaker.getSnapshot("local").state, "half_open");
});

test("rejects unsafe breaker configuration", () => {
  assert.throws(() => new ProviderCircuitBreaker({ failureThreshold: 0 }));
  assert.throws(() => new ProviderCircuitBreaker({ resetTimeoutMs: 0 }));
});
