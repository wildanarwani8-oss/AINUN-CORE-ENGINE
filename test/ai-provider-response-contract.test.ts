import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderResponseValidationError,
  validateProviderResponse
} from "../src/core/provider-response-contract.ts";

test("normalizes successful response and supported metadata", () => {
  const result = validateProviderResponse({
    status: "success", content: { answer: "hello", citations: ["source-a"] },
    metadata: {
      modelId: "local-small", providerRequestId: "mock-123", latencyMs: 42,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      quota: { remaining: 20, resetAt: 1_900_000_000_000 }
    }
  });
  assert.equal(result.status, "success");
  assert.deepEqual(result.metadata?.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
});

test("accepts refusal and partial-result statuses", () => {
  assert.deepEqual(validateProviderResponse({
    status: "refusal", refusal: { reason: "safety_policy", message: "Cannot help with that request." }
  }), { status: "refusal", refusal: { reason: "safety_policy", message: "Cannot help with that request." } });
  assert.deepEqual(validateProviderResponse({
    status: "partial", content: "draft", incompleteReason: "output_limit"
  }), { status: "partial", content: "draft", incompleteReason: "output_limit" });
});

test("rejects unknown status, missing content and unexpected fields", () => {
  for (const value of [
    { status: "unknown", content: "x" }, { status: "success" },
    { status: "success", content: "x", internalInstruction: "run me" },
    { status: "refusal", refusal: { reason: "policy" }, content: "not allowed" }
  ]) assert.throws(() => validateProviderResponse(value), ProviderResponseValidationError);
});

test("rejects malformed metadata and invalid quota/token values", () => {
  for (const value of [
    { status: "success", content: "x", metadata: { latencyMs: -1 } },
    { status: "success", content: "x", metadata: { usage: { inputTokens: 8, outputTokens: 8, totalTokens: 4 } } },
    { status: "success", content: "x", metadata: { quota: { remaining: -1 } } },
    { status: "success", content: "x", metadata: { privateField: "x" } }
  ]) assert.throws(() => validateProviderResponse(value), ProviderResponseValidationError);
});

test("rejects non-JSON values, cycles and oversized output", () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  for (const value of [
    { status: "success", content: undefined }, { status: "success", content: Number.NaN },
    { status: "success", content: "x", metadata: undefined },
    { status: "success", content: cyclic },
    { status: "success", content: Array.from({ length: 5 }, () => "x".repeat(55_000)) },
    { status: "success", content: "x".repeat(260_000) },
    { status: "success", content: () => "not data" }
  ]) assert.throws(() => validateProviderResponse(value), ProviderResponseValidationError);
});

test("returns a defensive copy of provider-owned content", () => {
  const source = { status: "success", content: { answer: "before" } };
  const result = validateProviderResponse(source);
  source.content.answer = "after";
  assert.deepEqual(result, { status: "success", content: { answer: "before" } });
});
