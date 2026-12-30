import test from "node:test";
import assert from "node:assert/strict";
import type { Principal } from "../src/core/identity.ts";
import {
  TrustedIdentityAdapter,
  getVerifiedSubject,
  isVerifiedIdentityContext
} from "../src/core/trusted-identity-adapter.ts";

const activeFounder: Principal = {
  subject: "founder-001",
  kind: "human",
  roles: ["founder"],
  status: "active",
  issuer: "test-session-verifier"
};

test("CP-18 adapter mints an opaque context only after server session verification", async () => {
  const adapter = new TrustedIdentityAdapter({
    async verifySession(credential) {
      return credential === "valid-session" ? activeFounder : null;
    }
  });
  const context = await adapter.authenticate("valid-session");
  assert.ok(context);
  assert.equal(isVerifiedIdentityContext(context), true);
  assert.equal(getVerifiedSubject(context), "founder-001");
});

test("CP-18 rejects empty or invalid sessions", async () => {
  const adapter = new TrustedIdentityAdapter({
    async verifySession() { return null; }
  });
  assert.equal(await adapter.authenticate(""), null);
  assert.equal(await adapter.authenticate("invalid-session"), null);
});

test("CP-18 rejects suspended principals", async () => {
  const adapter = new TrustedIdentityAdapter({
    async verifySession() { return { ...activeFounder, status: "suspended" }; }
  });
  assert.equal(await adapter.authenticate("valid-session"), null);
});

test("CP-18 fails closed when the server verifier throws", async () => {
  const adapter = new TrustedIdentityAdapter({
    async verifySession() { throw new Error("sensitive verifier detail"); }
  });
  assert.equal(await adapter.authenticate("valid-session"), null);
});

test("CP-18 rejects a structurally forged context", () => {
  const forged = Object.freeze({});
  assert.equal(isVerifiedIdentityContext(forged), false);
  assert.equal(getVerifiedSubject(forged), null);
});
