import { AuthenticatedTaskApi } from "./authenticated-task-api.ts";
import type { AuthenticatedTaskRouter } from "./authenticated-task-api.ts";
import {
  MobileIdentityService,
  type MobileIdentityOptions,
  type MobilePrincipalDirectory,
  type MobileTokenVerifier
} from "./mobile-identity.ts";
import {
  PolicyBackedTaskAuthorizationResolver,
  type TaskResourcePolicyEntry
} from "./task-authorization-resolver.ts";

export type AuthenticatedTaskCompositionOptions = {
  tokenVerifier: MobileTokenVerifier;
  principalDirectory: MobilePrincipalDirectory;
  mobileIdentity: MobileIdentityOptions;
  actionPermissions: Readonly<Record<string, string>>;
  resourcePolicies: readonly TaskResourcePolicyEntry[];
  router: AuthenticatedTaskRouter;
};

/**
 * Explicit dependency-injection composition root for the authenticated task
 * boundary. Durable identity storage and token verification are host-supplied;
 * no HTTP listener, credential issuer, provider or runtime is activated here.
 */
export function composeAuthenticatedTaskApi(options: AuthenticatedTaskCompositionOptions): AuthenticatedTaskApi {
  const identities = new MobileIdentityService(
    options.tokenVerifier,
    options.principalDirectory,
    options.mobileIdentity
  );
  const authorization = new PolicyBackedTaskAuthorizationResolver(
    options.actionPermissions,
    options.resourcePolicies
  );
  return new AuthenticatedTaskApi(identities, authorization, options.router);
}
