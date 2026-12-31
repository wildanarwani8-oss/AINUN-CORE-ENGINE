import test from "node:test";
import assert from "node:assert/strict";
import { MobileIdentityError, MobileIdentityService } from "../src/core/mobile-identity.ts";
import type { MobilePrincipalDirectory, MobileTokenVerifier, VerifiedMobileTokenClaims } from "../src/core/mobile-identity.ts";
import type { Principal } from "../src/core/identity.ts";

const now = 1_800_000_000_000;
const claims: VerifiedMobileTokenClaims = {
  subject: "founder-001", issuer: "https://identity.lyceum.local", audience: "ainun-mobile",
  issuedAt: now - 1_000, expiresAt: now + 60_000, tokenId: "token-001"
};
const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "server-principal-directory"
};

function service(tokenClaims: VerifiedMobileTokenClaims | null = claims, principal?: Principal) {
  const resolvedPrincipal = arguments.length < 2 ? founder : principal;
  const verifier: MobileTokenVerifier = {
    async verify(token) { assert.equal(token, "opaque-mobile-credential"); return tokenClaims; }
  };
  const directory: MobilePrincipalDirectory = {
    async findHumanPrincipal(subject) { assert.equal(subject, claims.subject); return resolvedPrincipal; }
  };
  return new MobileIdentityService(verifier, directory, {
    issuer: claims.issuer, audience: "ainun-mobile", now: () => now, clockSkewMs: 0
  });
}

test("authenticates a mobile credential and resolves Founder role server-side", async () => {
  const principal = await service().authenticate("opaque-mobile-credential");
  assert.equal(principal.subject, "founder-001");
  assert.equal(principal.kind, "human");
  assert.deepEqual(principal.roles, ["founder"]);
});
test("rejects missing credentials", async () => {
  await assert.rejects(service().authenticate("  "), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_missing");
});
test("rejects unverifiable credentials", async () => {
  await assert.rejects(service(null).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_invalid");
});
test("rejects an incorrect issuer", async () => {
  await assert.rejects(service({ ...claims, issuer: "untrusted" }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_issuer_invalid");
});
test("rejects an incorrect audience", async () => {
  await assert.rejects(service({ ...claims, audience: "other" }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_audience_invalid");
});
test("rejects expired credentials", async () => {
  await assert.rejects(service({ ...claims, expiresAt: now }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_expired");
});
test("rejects credentials that are not yet valid", async () => {
  await assert.rejects(service({ ...claims, notBefore: now + 1 }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_credential_not_yet_valid");
});
test("rejects a principal absent from the trusted directory", async () => {
  await assert.rejects(service(claims, undefined).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_principal_not_found");
});
test("rejects suspended principals", async () => {
  await assert.rejects(service(claims, { ...founder, status: "suspended" }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_principal_inactive");
});
test("rejects an agent identity on the human mobile session boundary", async () => {
  await assert.rejects(service(claims, { ...founder, kind: "agent" }).authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.code === "mobile_principal_invalid");
});
test("does not derive Founder authority from token claims", async () => {
  const forgedClaims = { ...claims, roles: ["founder"], moduleScopes: ["platform"] } as VerifiedMobileTokenClaims;
  const operator: Principal = { ...founder, roles: ["operator"] };
  const principal = await service(forgedClaims, operator).authenticate("opaque-mobile-credential");
  assert.deepEqual(principal.roles, ["operator"]);
});
test("rejects verifier exceptions without exposing adapter details", async () => {
  const verifier: MobileTokenVerifier = { async verify() { throw new Error("sensitive verifier internals"); } };
  const directory: MobilePrincipalDirectory = { async findHumanPrincipal() { return founder; } };
  const instance = new MobileIdentityService(verifier, directory, {
    issuer: claims.issuer, audience: "ainun-mobile", now: () => now, clockSkewMs: 0
  });
  await assert.rejects(instance.authenticate("opaque-mobile-credential"), (e: unknown) => e instanceof MobileIdentityError && e.message === "mobile_credential_invalid");
});
