import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteApprovalStore } from "../src/core/sqlite-approval-store.ts";
import type { ApprovalGrant } from "../src/core/contracts.ts";
import type { ApprovalAuditEvent } from "../src/core/approval.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp08-"));
  const path = join(directory, "approvals.sqlite");
  return {
    path,
    cleanup: () => rmSync(directory, { recursive: true, force: true })
  };
}

const grant: ApprovalGrant = {
  approvalId: "approval-001",
  status: "approved",
  actorId: "ainun-core",
  approvedBy: "founder-001",
  approverRole: "founder",
  taskId: "task-001",
  action: "repository.write",
  resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  requestId: "request-001",
  expiresAt: 99_000
};

const issuedEvent: ApprovalAuditEvent = {
  eventId: "event-issued",
  eventType: "approval.issued",
  approvalId: grant.approvalId,
  founderId: grant.approvedBy,
  actorId: grant.actorId,
  taskId: grant.taskId,
  action: grant.action,
  resource: grant.resource,
  requestId: grant.requestId,
  occurredAt: 1_000
};

test("approval and audit survive store restart", async () => {
  const f = fixture();
  try {
    const first = new SqliteApprovalStore(f.path);
    await first.put(grant);
    await first.append(issuedEvent);
    first.close();

    const reopened = new SqliteApprovalStore(f.path);
    assert.deepEqual(await reopened.consume(grant.approvalId), grant);
    assert.deepEqual(await reopened.listAuditEvents(), [issuedEvent]);
    reopened.close();
  } finally {
    f.cleanup();
  }
});

test("approval can be consumed only once, including concurrent consumers", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant);
    const results = await Promise.all([
      store.consume(grant.approvalId),
      store.consume(grant.approvalId)
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    store.close();
  } finally {
    f.cleanup();
  }
});

test("approval identifiers are unique", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant);
    await assert.rejects(store.put(grant), /approval_id_collision/);
    store.close();
  } finally {
    f.cleanup();
  }
});

test("audit events preserve optional Founder and denial reason fields", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    const denied: ApprovalAuditEvent = {
      ...issuedEvent,
      eventId: "event-denied",
      eventType: "approval.consume_denied",
      founderId: undefined,
      reason: "binding_mismatch",
      occurredAt: 2_000
    };
    await store.append(issuedEvent);
    await store.append(denied);
    const expectedDenied: ApprovalAuditEvent = { ...denied };
    delete expectedDenied.founderId;
    assert.deepEqual(await store.listAuditEvents(grant.approvalId), [
      issuedEvent,
      expectedDenied
    ]);
    store.close();
  } finally {
    f.cleanup();
  }
});

test("audit records remain available after approval consumption", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant);
    await store.append(issuedEvent);
    assert.ok(await store.consume(grant.approvalId));
    await store.append({
      ...issuedEvent,
      eventId: "event-consumed",
      eventType: "approval.consumed",
      occurredAt: 2_000
    });
    assert.equal(await store.consume(grant.approvalId), undefined);
    assert.deepEqual(
      (await store.listAuditEvents()).map((event) => event.eventType),
      ["approval.issued", "approval.consumed"]
    );
    store.close();
  } finally {
    f.cleanup();
  }
});
