import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteApprovalStore } from "../src/core/sqlite-approval-store.ts";
import type { ApprovalGrant } from "../src/core/contracts.ts";
import type { ApprovalAuditEvent } from "../src/core/approval.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp08-"));
  const path = join(directory, "approvals.sqlite");
  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}
const grant: ApprovalGrant = {
  approvalId: "approval-001", status: "approved", actorId: "ainun-core",
  approvedBy: "founder-001", approverRole: "founder", taskId: "task-001",
  action: "repository.write", resource: "repo:AINUN-CORE-ENGINE/branch:feat",
  requestId: "request-001", expiresAt: 99_000
};
const issuedEvent: ApprovalAuditEvent = {
  eventId: "event-issued", eventType: "approval.issued", approvalId: grant.approvalId,
  founderId: grant.approvedBy, actorId: grant.actorId, taskId: grant.taskId,
  action: grant.action, resource: grant.resource, requestId: grant.requestId, occurredAt: 1_000
};

test("approval and audit survive store restart", async () => {
  const f = fixture();
  try {
    const first = new SqliteApprovalStore(f.path);
    await first.put(grant); await first.append(issuedEvent); first.close();
    const reopened = new SqliteApprovalStore(f.path);
    assert.deepEqual(await reopened.consume(grant.approvalId), grant);
    assert.deepEqual(await reopened.listAuditEvents(), [issuedEvent]);
    reopened.close();
  } finally { f.cleanup(); }
});
test("approval can be consumed only once, including concurrent consumers", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant);
    const results = await Promise.all([store.consume(grant.approvalId), store.consume(grant.approvalId)]);
    assert.equal(results.filter(Boolean).length, 1); store.close();
  } finally { f.cleanup(); }
});
test("approval identifiers are unique", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant); await assert.rejects(store.put(grant), /approval_id_collision/); store.close();
  } finally { f.cleanup(); }
});
test("audit events preserve optional Founder and denial reason fields", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    const denied: ApprovalAuditEvent = { ...issuedEvent, eventId: "event-denied",
      eventType: "approval.consume_denied", founderId: undefined, reason: "binding_mismatch", occurredAt: 2_000 };
    await store.append(issuedEvent); await store.append(denied);
    const expectedDenied: ApprovalAuditEvent = { ...denied }; delete expectedDenied.founderId;
    assert.deepEqual(await store.listAuditEvents(grant.approvalId), [issuedEvent, expectedDenied]);
    store.close();
  } finally { f.cleanup(); }
});
test("audit records remain available after approval consumption", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.put(grant); await store.append(issuedEvent); assert.ok(await store.consume(grant.approvalId));
    await store.append({ ...issuedEvent, eventId: "event-consumed", eventType: "approval.consumed", occurredAt: 2_000 });
    assert.equal(await store.consume(grant.approvalId), undefined);
    assert.deepEqual((await store.listAuditEvents()).map(event => event.eventType), ["approval.issued", "approval.consumed"]);
    store.close();
  } finally { f.cleanup(); }
});
test("approval audit chain detects tampering and refuses further appends", async () => {
  const f = fixture();
  try {
    const store = new SqliteApprovalStore(f.path);
    await store.append(issuedEvent);
    assert.equal((await store.verifyAuditChain()).valid, true);
    store.close();
    const raw = new DatabaseSync(f.path);
    raw.prepare("UPDATE ainun_approval_audit SET action = ? WHERE event_id = ?").run("repository.delete", issuedEvent.eventId);
    raw.close();
    const corrupted = new SqliteApprovalStore(f.path);
    const verification = await corrupted.verifyAuditChain();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, "event_hash_mismatch");
    await assert.rejects(corrupted.append({ ...issuedEvent, eventId: "event-after-tamper", occurredAt: 2_000 }),
      /approval_audit_integrity_failed/);
    assert.equal((await corrupted.listAuditEvents()).length, 1);
    corrupted.close();
  } finally { f.cleanup(); }
});
test("approval audit chain migration backfills legacy events deterministically", async () => {
  const f = fixture();
  try {
    const legacy = new DatabaseSync(f.path);
    legacy.exec(`
      CREATE TABLE ainun_approval_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN ('approval.issued','approval.consumed','approval.consume_denied')),
        approval_id TEXT NOT NULL, actor_id TEXT NOT NULL, task_id TEXT NOT NULL,
        action TEXT NOT NULL, resource TEXT NOT NULL, request_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, founder_id TEXT,
        reason TEXT CHECK (reason IS NULL OR reason IN ('expired','binding_mismatch'))
      );
    `);
    const insert = legacy.prepare(`INSERT INTO ainun_approval_audit
      (event_id,event_type,approval_id,actor_id,task_id,action,resource,request_id,occurred_at,founder_id,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    insert.run("legacy-b","approval.consumed","approval-1","ainun-core","task","agent.assign","module:x","req",200,"founder",null);
    insert.run("legacy-a","approval.issued","approval-1","ainun-core","task","agent.assign","module:x","req",100,"founder",null);
    legacy.close();
    const migrated = new SqliteApprovalStore(f.path);
    assert.deepEqual((await migrated.listAuditEvents()).map(event => event.eventId), ["legacy-a","legacy-b"]);
    const verification = await migrated.verifyAuditChain();
    assert.equal(verification.valid, true); assert.equal(verification.eventCount, 2);
    migrated.close();
  } finally { f.cleanup(); }
});
