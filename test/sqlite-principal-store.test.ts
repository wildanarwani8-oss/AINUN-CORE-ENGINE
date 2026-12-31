import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqlitePrincipalStore } from "../src/core/sqlite-principal-store.ts";
import { SqliteHumanPrincipalDirectory } from "../src/core/sqlite-human-principal-directory.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder:human-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-local-bootstrap"
};
const operator: Principal = {
  subject: "operator:human-001", kind: "human", roles: ["operator"],
  moduleScopes: ["academy"], status: "active", issuer: "trusted-local-bootstrap"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo", "agent"],
  moduleScopes: ["orchestration"], status: "active", issuer: "trusted-local-bootstrap"
};

async function withStore(run: (store: SqlitePrincipalStore, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ainun-principal-"));
  const path = join(dir, "principals.sqlite");
  const store = new SqlitePrincipalStore(path);
  try {
    await run(store, path);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("persists trusted principals and module scopes across restart", async () =>
  withStore(async (store, path) => {
    await store.register(founder);
    await store.register(operator);
    await store.register(ceo);
    store.close();
    const reopened = new SqlitePrincipalStore(path);
    try {
      assert.deepEqual(await reopened.get(founder.subject), founder);
      assert.deepEqual(await reopened.get(operator.subject), operator);
      assert.deepEqual(await reopened.get(ceo.subject), ceo);
    } finally {
      reopened.close();
    }
  }));

test("suspension and revocation persist and are idempotent", async () =>
  withStore(async (store, path) => {
    await store.register(operator);
    assert.equal(await store.setStatus(operator.subject, "suspended"), true);
    assert.equal(await store.setStatus(operator.subject, "suspended"), false);
    store.close();
    const reopened = new SqlitePrincipalStore(path);
    try {
      assert.deepEqual(await reopened.get(operator.subject), { ...operator, status: "suspended" });
      assert.equal(await reopened.setStatus(operator.subject, "revoked"), true);
      assert.deepEqual(await reopened.get(operator.subject), { ...operator, status: "revoked" });
    } finally {
      reopened.close();
    }
  }));

test("rejects duplicate subjects and malformed or contradictory identities", async () =>
  withStore(async store => {
    await store.register(founder);
    await assert.rejects(() => store.register(founder), /principal_subject_collision/);
    await assert.rejects(() => store.register({ ...founder, subject: " " }), /principal_invalid/);
    await assert.rejects(() => store.register({ ...founder, kind: "agent" }), /principal_invalid/);
    await assert.rejects(() => store.register({ ...ceo, roles: ["founder", "ceo"] }), /principal_invalid/);
    await assert.rejects(() => store.register({
      ...operator, moduleScopes: ["academy", "academy"]
    }), /principal_invalid/);
  }));

test("directory exposes only active human Founder/operator principals", async () =>
  withStore(async store => {
    await store.register(founder);
    await store.register(operator);
    await store.register(ceo);
    const directory = new SqliteHumanPrincipalDirectory(store);
    assert.deepEqual(await directory.findHumanPrincipal(founder.subject), founder);
    assert.deepEqual(await directory.findHumanPrincipal(operator.subject), operator);
    assert.equal(await directory.findHumanPrincipal(ceo.subject), undefined);
    assert.equal(await directory.findHumanPrincipal("missing"), undefined);
    assert.equal(await directory.findHumanPrincipal(" "), undefined);
    await store.setStatus(operator.subject, "suspended");
    assert.equal(await directory.findHumanPrincipal(operator.subject), undefined);
  }));

test("SQLite mobile directory rejects Living Agent and physical-character identities", async () => {
  const { CHARACTER_MASTER_REGISTRY } = await import("../src/registry/character-master.ts");
  const protectedEntries = CHARACTER_MASTER_REGISTRY
    .filter(entry => entry.kind === "living-agent" || entry.kind === "physical-character" || entry.id === "ainun-core")
    .map(entry => ({
      subject: entry.id, kind: "human" as const, roles: ["operator" as const],
      status: "active" as const, issuer: "test-roster"
    }));
  await withStore(async store => {
    for (const principal of protectedEntries) await store.register(principal);
    const directory = new SqliteHumanPrincipalDirectory(store);
    for (const principal of protectedEntries) {
      assert.equal(await directory.findHumanPrincipal(principal.subject), undefined);
    }
  });
});
