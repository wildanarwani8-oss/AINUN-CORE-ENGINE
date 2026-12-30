import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqlitePrincipalStore } from "../src/core/sqlite-principal-store.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder:human-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-local-bootstrap"
};
const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo", "agent"],
  moduleScopes: ["orchestration"], status: "active", issuer: "trusted-local-bootstrap"
};
async function withStore(run: (store: SqlitePrincipalStore, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ainun-principal-"));
  const path = join(dir, "principals.sqlite");
  const store = new SqlitePrincipalStore(path);
  try { await run(store, path); }
  finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("persists trusted principals and explicit module scopes across restart", async () =>
  withStore(async (store, path) => {
    await store.register(founder);
    await store.register(ceo);
    store.close();
    const reopened = new SqlitePrincipalStore(path);
    try {
      assert.deepEqual(await reopened.get(founder.subject), founder);
      assert.deepEqual(await reopened.get(ceo.subject), ceo);
    } finally { reopened.close(); }
  }));

test("suspension and revocation persist and are idempotent", async () =>
  withStore(async (store, path) => {
    await store.register(ceo);
    assert.equal(await store.setStatus(ceo.subject, "suspended"), true);
    assert.equal(await store.setStatus(ceo.subject, "suspended"), false);
    store.close();
    const reopened = new SqlitePrincipalStore(path);
    try {
      assert.deepEqual(await reopened.get(ceo.subject), { ...ceo, status: "suspended" });
      assert.equal(await reopened.setStatus(ceo.subject, "revoked"), true);
      assert.deepEqual(await reopened.get(ceo.subject), { ...ceo, status: "revoked" });
    } finally { reopened.close(); }
  }));

test("rejects duplicate subjects", async () => withStore(async (store) => {
  await store.register(founder);
  await assert.rejects(() => store.register(founder), /principal_subject_collision/);
}));

test("rejects malformed and contradictory trusted identities", async () =>
  withStore(async (store) => {
    await assert.rejects(() => store.register({ ...founder, subject: " " }), /principal_invalid/);
    await assert.rejects(() => store.register({ ...founder, kind: "agent" }), /principal_invalid/);
    await assert.rejects(() => store.register({
      ...ceo, roles: ["founder", "ceo"]
    }), /principal_invalid/);
    await assert.rejects(() => store.register({
      ...ceo, moduleScopes: ["orchestration", "orchestration"]
    }), /principal_invalid/);
  }));

test("does not return missing identities and rejects invalid status updates", async () =>
  withStore(async (store) => {
    assert.equal(await store.get("missing"), undefined);
    assert.equal(await store.get(" "), undefined);
    assert.equal(await store.setStatus("missing", "revoked"), false);
    assert.equal(await store.setStatus("missing", "unknown" as Principal["status"]), false);
  }));
