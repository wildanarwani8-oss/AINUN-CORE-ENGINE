import { AuthenticatedTaskApi } from "./authenticated-task-api.ts";
import type { AuthenticatedTaskRouter } from "./authenticated-task-api.ts";
import { StaticHumanPrincipalDirectory } from "./principal-directory.ts";
import { MobileIdentityService, type MobileIdentityOptions, type MobileTokenVerifier } from "./mobile-identity.ts";
import type { Principal } from "./identity.ts";
import {
  PolicyBackedTaskAuthorizationResolver,
  type TaskResourcePolicyEntry
} from "./task-authorization-resolver.ts";

export type AuthenticatedTaskCompositionOptions = {
  tokenVerifier: MobileTokenVerifier;
  humanPrincipals: readonly Principal[];
  mobileIdentity: MobileIdentityOptions;
  actionPermissions: Readonly<Record<string, string>>;
  resourcePolicies: readonly TaskResourcePolicyEntry[];
  router: AuthenticatedTaskRouter;
};

/**
 * Explicit dependency-injection composition root for the authenticated task
 * boundary. No HTTP server, token issuer, database, provider or runtime is
 * created here; all external adapters must be supplied by the host.
 */
export function composeAuthenticatedTaskApi(options: AuthenticatedTaskCompositionOptions): AuthenticatedTaskApi {
  const directory = new StaticHumanPrincipalDirectory(options.humanPrincipals);
  const identities = new MobileIdentityService(options.tokenVerifier, directory, options.mobileIdentity);
  const authorization = new PolicyBackedTaskAuthorizationResolver(
    options.actionPermissions,
    options.resourcePolicies
  );
  return new AuthenticatedTaskApi(identities, authorization, options.router);
}
