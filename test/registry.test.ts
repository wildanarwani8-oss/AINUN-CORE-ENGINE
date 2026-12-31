import test from "node:test";
import assert from "node:assert/strict";
import {
  CHARACTER_MASTER_REGISTRY,
  findCharacterMasterEntry,
  listCharacterMasterEntries
} from "../src/registry/index.ts";

test("Character Master registry contains 21 unique identities", () => {
  assert.equal(CHARACTER_MASTER_REGISTRY.length, 21);
  assert.equal(new Set(CHARACTER_MASTER_REGISTRY.map((entry) => entry.id)).size, 21);
});

test("registry separates governance, Living Agents, and physical characters", () => {
  assert.equal(listCharacterMasterEntries("governance").length, 2);
  assert.equal(listCharacterMasterEntries("living-agent").length, 16);
  assert.equal(listCharacterMasterEntries("physical-character").length, 3);
});

test("Founder and AINUN have distinct governance roles", () => {
  assert.equal(findCharacterMasterEntry("founder")?.title, "Founder — otoritas tertinggi");
  assert.equal(findCharacterMasterEntry("ainun-core")?.title, "CEO — koordinasi operasional");
});

test("physical trio are not registered as AI agents", () => {
  for (const id of ["pak-guru-aidan", "kristoper-asnawi", "asep-sekelekton"]) {
    const entry = findCharacterMasterEntry(id);
    assert.equal(entry?.kind, "physical-character");
    assert.equal(entry?.runtimeStatus, "not_an_ai_agent");
  }
});

test("new Living Agent entries do not receive invented specializations", () => {
  assert.equal(findCharacterMasterEntry("fatimah-al-fihri")?.domain, "Belum ditetapkan");
  assert.equal(findCharacterMasterEntry("lubna-of-cordoba")?.domain, "Belum ditetapkan");
});
