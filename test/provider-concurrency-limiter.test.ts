import assert from "node:assert/strict";
import test from "node:test";
import { ProviderConcurrencyLimiter } from "../src/core/provider-concurrency-limiter.ts";

test("admits up to the configured provider concurrency and rejects excess work", () => {
  const limiter = new ProviderConcurrencyLimiter({ maxConcurrent: 2 });
  const releaseOne = limiter.tryAcquire("local");
  const releaseTwo = limiter.tryAcquire("local");
  assert.equal(typeof releaseOne, "function");
  assert.equal(typeof releaseTwo, "function");
  assert.equal(limiter.tryAcquire("local"), undefined);
  assert.deepEqual(limiter.getSnapshot("local"), {
    providerId: "local", inFlight: 2, limit: 2
  });
  releaseOne?.();
  assert.equal(limiter.getSnapshot("local").inFlight, 1);
  assert.equal(typeof limiter.tryAcquire("local"), "function");
  releaseTwo?.();
});

test("release is idempotent and provider limits are isolated", () => {
  const limiter = new ProviderConcurrencyLimiter({ maxConcurrent: 1 });
  const release = limiter.tryAcquire("provider-a");
  assert.equal(typeof limiter.tryAcquire("provider-a"), "undefined");
  assert.equal(typeof limiter.tryAcquire("provider-b"), "function");
  release?.();
  release?.();
  assert.equal(limiter.getSnapshot("provider-a").inFlight, 0);
});

test("rejects invalid concurrency limits", () => {
  assert.throws(() => new ProviderConcurrencyLimiter({ maxConcurrent: 0 }));
  assert.throws(() => new ProviderConcurrencyLimiter({ maxConcurrent: 1.5 }));
  assert.throws(() => new ProviderConcurrencyLimiter({ maxConcurrent: 10_001 }));
});
