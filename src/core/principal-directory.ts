import type { Principal, PrincipalRole } from "./identity.ts";
import type { MobilePrincipalDirectory } from "./mobile-identity.ts";
import { findCharacterMasterEntry } from "../registry/character-master.ts";

const mobileHumanRoles = new Set<PrincipalRole>(["founder", "operator"]);

function validText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Immutable in-memory directory adapter for local composition and tests.
 * Production deployments must inject a durable trusted directory adapter.
 * Mobile principals are human-only; CEO, agent and FABER service identities
 * cannot be converted into mobile human principals.
 */
export class StaticHumanPrincipalDirectory implements MobilePrincipalDirectory {
  private readonly principals: ReadonlyMap<string, Principal>;

  constructor(entries: readonly Principal[]) {
    const principals = new Map<string, Principal>();
    for (const entry of entries) {
      const rosterIdentity = entry && validText(entry.subject) ? findCharacterMasterEntry(entry.subject) : undefined;
      if (!entry || !validText(entry.subject) || !validText(entry.issuer) ||
          rosterIdentity?.kind === "living-agent" || rosterIdentity?.kind === "physical-character" ||
          rosterIdentity?.id === "ainun-core" ||
          entry.kind !== "human" || entry.status !== "active" ||
          !Array.isArray(entry.roles) || entry.roles.length === 0 ||
          entry.roles.some(role => !mobileHumanRoles.has(role)) ||
          (entry.moduleScopes !== undefined &&
            (!Array.isArray(entry.moduleScopes) || entry.moduleScopes.some(scope => !validText(scope))))) {
        throw new Error("invalid_mobile_human_principal_directory_entry");
      }
      if (principals.has(entry.subject)) {
        throw new Error("duplicate_mobile_human_principal");
      }
      principals.set(entry.subject, {
        subject: entry.subject,
        kind: "human",
        roles: [...entry.roles],
        ...(entry.moduleScopes ? { moduleScopes: [...entry.moduleScopes] } : {}),
        status: "active",
        issuer: entry.issuer
      });
    }
    this.principals = principals;
  }

  async findHumanPrincipal(subject: string): Promise<Principal | undefined> {
    if (!validText(subject)) return undefined;
    const principal = this.principals.get(subject);
    return principal ? {
      ...principal,
      roles: [...principal.roles],
      ...(principal.moduleScopes ? { moduleScopes: [...principal.moduleScopes] } : {})
    } : undefined;
  }
}
