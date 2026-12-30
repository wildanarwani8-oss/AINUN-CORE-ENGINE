import test from "node:test";
import assert from "node:assert/strict";
import { PrincipalAuthorizationService } from "../src/core/principal-authorization.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
const faber: Principal = {
  subject: "faber-service", kind: "service", roles: ["faber-authority"],
  status: "active", issuer: "trusted-service-adapter"
};
const request = {
  permission: "repository:write",
  resource: { ownerType: "platform" as const, ownerId: "platform",
    moduleId: "governance", sensitivity: "normal" as const }
};
function service(entries: Principal[]) {
  return new PrincipalAuthorizationService({
    async get(subject) { return entries.find((entry) => entry.subject === subject); }
  });
}

test("resolves Founder from trusted store before granting privileged access", async () => {
  assert.deepEqual(await service([founder]).authorizeSubject(founder.subject, request), {
    allowed: true, reason: "role_permission_granted"
  });
});
test("does not accept a caller-supplied CEO role in place of stored Founder identity", async () => {
  assert.deepEqual(await service([ceo]).authorizeSubject(ceo.subject, request), {
    allowed: false, reason: "founder_authority_required"
  });
});
test("denies unknown subjects", async () => {
  assert.deepEqual(await service([]).authorizeSubject("unknown", request), {
    allowed: false, reason: "principal_not_found"
  });
});
test("denies empty subjects", async () => {
  assert.deepEqual(await service([founder]).authorizeSubject(" ", request), {
    allowed: false, reason: "invalid_principal"
  });
});
test("denies suspended principals loaded from store", async () => {
  assert.deepEqual(await service([{ ...founder, status: "suspended" }])
    .authorizeSubject(founder.subject, { ...request, permission: "audit:read" }), {
      allowed: false, reason: "principal_inactive"
    });
});
test("FABER remains the only World State decision authority", async () => {
  assert.deepEqual(await service([ceo]).authorizeSubject(ceo.subject, {
    ...request, permission: "worldstate:decide"
  }), { allowed: false, reason: "permission_denied" });
  assert.deepEqual(await service([faber]).authorizeSubject(faber.subject, {
    ...request, permission: "worldstate:decide"
  }), { allowed: true, reason: "role_permission_granted" });
});
test("fails closed when the trusted principal store is unavailable", async () => {
  const unavailable = new PrincipalAuthorizationService({
    async get() { throw new Error("database details must not leak"); }
  });
  assert.deepEqual(await unavailable.authorizeSubject(founder.subject, request), {
    allowed: false, reason: "invalid_principal"
  });
});
