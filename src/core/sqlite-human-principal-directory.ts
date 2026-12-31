import type { Principal, PrincipalRole } from "./identity.ts";
import type { MobilePrincipalDirectory } from "./mobile-identity.ts";
import { findCharacterMasterEntry } from "../registry/character-master.ts";
import type { PrincipalStore } from "./sqlite-principal-store.ts";

const allowedHumanRoles = new Set<PrincipalRole>(["founder", "operator"]);
const validText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Exposes only active human Founder/operator records from the durable store.
 * Governance agents, service identities, Living Agents and physical
 * characters remain outside the mobile-human authentication boundary.
 */
export class SqliteHumanPrincipalDirectory implements MobilePrincipalDirectory {
  private readonly store: PrincipalStore;

  constructor(store: PrincipalStore) {
    this.store = store;
  }

  async findHumanPrincipal(subject: string): Promise<Principal | undefined> {
    if (!validText(subject)) return undefined;
    const principal = await this.store.get(subject);
    if (!principal || principal.kind !== "human" || principal.status !== "active" ||
        !validText(principal.issuer) || !Array.isArray(principal.roles) ||
        principal.roles.length === 0 || principal.roles.some(role => !allowedHumanRoles.has(role))) {
      return undefined;
    }

    const rosterIdentity = findCharacterMasterEntry(principal.subject);
    if (rosterIdentity?.kind === "living-agent" ||
        rosterIdentity?.kind === "physical-character" ||
        rosterIdentity?.id === "ainun-core") {
      return undefined;
    }

    return {
      subject: principal.subject,
      kind: "human",
      roles: [...principal.roles],
      ...(principal.moduleScopes ? { moduleScopes: [...principal.moduleScopes] } : {}),
      status: "active",
      issuer: principal.issuer
    };
  }
}
