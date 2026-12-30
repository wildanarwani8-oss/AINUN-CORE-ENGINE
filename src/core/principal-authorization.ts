import { authorize, type AuthorizationDecision } from "./authorization.ts";
import type { AuthorizationRequest, Principal } from "./identity.ts";
import type { PrincipalStore } from "./sqlite-principal-store.ts";

export type PrincipalAuthorizationDecision =
  | AuthorizationDecision
  | { allowed: false; reason: "principal_not_found" };

/**
 * Resolves a principal from trusted persistent storage before authorization.
 * subject must be supplied by a verified server-side identity adapter, never
 * copied from an untrusted request body. This service does not authenticate.
 */
export class PrincipalAuthorizationService {
  private readonly principals: Pick<PrincipalStore, "get">;
  constructor(principals: Pick<PrincipalStore, "get">) {
    this.principals = principals;
  }

  async authorizeSubject(
    trustedSubject: string,
    request: AuthorizationRequest
  ): Promise<PrincipalAuthorizationDecision> {
    if (typeof trustedSubject !== "string" || trustedSubject.trim().length === 0) {
      return { allowed: false, reason: "invalid_principal" };
    }
    let principal: Principal | undefined;
    try {
      principal = await this.principals.get(trustedSubject);
    } catch {
      return { allowed: false, reason: "invalid_principal" };
    }
    if (!principal) return { allowed: false, reason: "principal_not_found" };
    return authorize(principal, request);
  }
}
