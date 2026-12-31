import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqlitePrincipalStore } from "../src/core/sqlite-principal-store.ts";
import { SqlitePrincipalLifecycleAuditSink } from "../src/core/sqlite-principal-lifecycle-audit.ts";
import { PrincipalLifecycleError, PrincipalLifecycleService } from "../src/core/principal-lifecycle.ts";
import { createLocalGuestContext, isRemoteHumanPrincipal } from "../src/core/local-guest-access.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder:human-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-local-bootstrap"
};
const operator: Principal = {
  subject: "operator:human-001", kind: "human", roles: ["operator"],
  moduleScopes: ["academy"], status: "active", issuer: "founder-provisioning"
};

async function withLifecycle(run: (
  store: SqlitePrincipalStore,
  audit: SqlitePrincipalLifecycleAuditSink,
  lifecycle: PrincipalLifecycleService
) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ainun-lifecycle-"));
  const store = new SqlitePrincipalStore(join(dir, "principals.sqlite"));
  const audit = new SqlitePrincipalLifecycleAuditSink(join(dir, "principal-audit.sqlite"));
  let event = 0;
  const lifecycle = new PrincipalLifecycleService(store, audit, {
    founderSubject: founder.subject,
    now: () => 1_800_000_000_000,
    createEventId: () => `principal-event-${++event}`
  });
  try {
    await store.register(founder); // Trusted bootstrap is deliberately outside lifecycle administration.
    await run(store, audit, lifecycle);
  } finally {
    store.close();
    audit.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Founder can register a non-Founder principal and both intent and result are audited", async () =>
  withLifecycle(async (store, audit, lifecycle) => {
    await lifecycle.register(founder, operator, "request-register-001");
    assert.deepEqual(await store.get(operator.subject), operator);
    const events = await audit.listEvents(operator.subject);
    assert.deepEqual(events.map(event => event.eventType), [
      "principal.register_requested", "principal.registered"
    ]);
    assert.equal((await audit.verifyAuditChain()).valid, true);
  }));

test("non-Founder cannot provision principals and denial is appended to the audit chain", async () =>
  withLifecycle(async (store, audit, lifecycle) => {
    await assert.rejects(
      lifecycle.register(operator, { ...operator, subject: "operator:second" }, "request-register-denied"),
      (error: unknown) => error instanceof PrincipalLifecycleError && error.code === "principal_lifecycle_unauthorized"
    );
    assert.equal(await store.get("operator:second"), undefined);
    const events = await audit.listEvents("operator:second");
    assert.equal(events[0]?.eventType, "principal.operation_denied");
    assert.equal(events[0]?.reason, "founder_authority_required");
  }));

test("Founder identity and Founder role cannot be provisioned or status-mutated through lifecycle", async () =>
  withLifecycle(async (_store, audit, lifecycle) => {
    await assert.rejects(
      lifecycle.register(founder, { ...operator, subject: "founder:second", roles: ["founder"] }, "request-second-founder"),
      (error: unknown) => error instanceof PrincipalLifecycleError && error.code === "principal_founder_protected"
    );
    await assert.rejects(
      lifecycle.setStatus(founder, founder.subject, "suspended", "request-suspend-founder"),
      (error: unknown) => error instanceof PrincipalLifecycleError && error.code === "principal_founder_protected"
    );
    assert.equal((await audit.verifyAuditChain()).valid, true);
  }));

test("status transitions are audited and revoked principals are terminal", async () =>
  withLifecycle(async (store, audit, lifecycle) => {
    await lifecycle.register(founder, operator, "request-register-002");
    assert.equal(await lifecycle.setStatus(founder, operator.subject, "suspended", "request-suspend-001"), true);
    assert.equal(await lifecycle.setStatus(founder, operator.subject, "active", "request-reactivate-001"), true);
    assert.equal(await lifecycle.setStatus(founder, operator.subject, "revoked", "request-revoke-001"), true);
    await assert.rejects(
      lifecycle.setStatus(founder, operator.subject, "active", "request-reactivate-revoked"),
      (error: unknown) => error instanceof PrincipalLifecycleError && error.code === "principal_status_transition_invalid"
    );
    assert.equal((await store.get(operator.subject))?.status, "revoked");
    const events = await audit.listEvents(operator.subject);
    assert.equal(events.filter(event => event.eventType === "principal.status_changed").length, 3);
    assert.equal((await audit.verifyAuditChain()).valid, true);
  }));

test("audit failure prevents principal registration from mutating the store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ainun-lifecycle-fail-"));
  const store = new SqlitePrincipalStore(join(dir, "principals.sqlite"));
  const failingAudit = {
    async append() { throw new Error("audit unavailable"); },
    async listEvents() { return []; },
    async verifyAuditChain() { return { valid: true, eventCount: 0, lastHash: "0".repeat(64) }; }
  };
  try {
    await store.register(founder);
    const lifecycle = new PrincipalLifecycleService(store, failingAudit, { founderSubject: founder.subject });
    await assert.rejects(
      lifecycle.register(founder, operator, "request-audit-fail"),
      (error: unknown) => error instanceof PrincipalLifecycleError && error.code === "principal_lifecycle_audit_unavailable"
    );
    assert.equal(await store.get(operator.subject), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local guest context is not a remote human principal and has no remote credential", () => {
  const guest = createLocalGuestContext();
  assert.equal(guest.kind, "guest");
  assert.equal(guest.trustBoundary, "local-only");
  assert.equal(guest.remoteCredential, null);
  assert.equal(isRemoteHumanPrincipal(guest), false);
  assert.equal(isRemoteHumanPrincipal(founder), true);
});
