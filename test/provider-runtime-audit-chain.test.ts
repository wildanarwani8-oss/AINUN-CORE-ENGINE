import assert from "node:assert/strict";
import test from "node:test";
import { ProviderInvocationAuditChain, type ProviderAuditChainEvent } from "../src/core/provider-runtime-audit-chain.ts";

function event(index: number): ProviderAuditChainEvent {
  return { eventType: "provider.invoke.started", requestId: "request-" + index,
    taskId: "task-" + index, providerId: "local", modelId: "model",
    capability: "text.generation", attempt: 1, occurredAt: index };
}

test("appends a verifiable sequential hash chain", async () => {
  const chain = new ProviderInvocationAuditChain();
  await chain.append(event(1));
  await chain.append(event(2));
  const records = chain.snapshot();
  assert.equal(records.length, 2);
  assert.equal(records[0]?.sequence, 1);
  assert.equal(records[0]?.previousHash, null);
  assert.equal(records[1]?.sequence, 2);
  assert.equal(records[1]?.previousHash, records[0]?.hash);
  assert.equal(chain.verify(records), true);
});

test("detects event, hash, sequence, and link tampering", async () => {
  const chain = new ProviderInvocationAuditChain();
  await chain.append(event(1));
  await chain.append(event(2));
  const records = chain.snapshot();
  const altered = records.map(item => ({ ...item, event: { ...item.event } }));
  altered[0]!.event.providerId = "tampered";
  assert.equal(chain.verify(altered), false);
  const brokenLink = records.map(item => ({ ...item }));
  brokenLink[1]!.previousHash = "f".repeat(64);
  assert.equal(chain.verify(brokenLink), false);
  const brokenSequence = records.map(item => ({ ...item }));
  brokenSequence[0]!.sequence = 4;
  assert.equal(chain.verify(brokenSequence), false);
});

test("snapshots caller input before queued append and rejects unsafe fields", async () => {
  const chain = new ProviderInvocationAuditChain();
  const input = event(1);
  const pending = chain.append(input);
  input.providerId = "mutated-after-call";
  const record = await pending;
  assert.equal(record.event.providerId, "local");
  assert.equal(chain.verify(), true);
  await assert.rejects(chain.append({ ...event(2), unexpected: "payload" } as ProviderAuditChainEvent));
  await assert.rejects(chain.append({ ...event(3), reason: "unsafe reason!" }));
});

test("serializes concurrent appends without duplicate sequence numbers", async () => {
  const chain = new ProviderInvocationAuditChain();
  await Promise.all(Array.from({ length: 40 }, (_, index) => chain.append(event(index))));
  const records = chain.snapshot();
  assert.deepEqual(records.map(item => item.sequence),
    Array.from({ length: 40 }, (_, index) => index + 1));
  assert.equal(chain.verify(records), true);
});

test("rejects malformed events and enforces capacity", async () => {
  const chain = new ProviderInvocationAuditChain({ maxRecords: 1 });
  await assert.rejects(chain.append({ ...event(1), attempt: 0 }));
  await chain.append(event(1));
  await assert.rejects(chain.append(event(2)), /provider_audit_chain_capacity/);
  assert.equal(chain.length, 1);
});
