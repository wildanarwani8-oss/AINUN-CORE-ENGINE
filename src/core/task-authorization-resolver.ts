import { authorize } from "./authorization.ts";
import type { AuthorizationRequest, Principal, ResourceContext } from "./identity.ts";
import type { TaskRequest } from "./contracts.ts";
import type { TaskAuthorizationResolver } from "./authenticated-task-api.ts";

export type TaskResourcePolicyEntry = {
  resource: string;
  context: ResourceContext;
};

/**
 * Resolves authorization only from exact server-configured action and resource
 * maps. Client task strings are lookup keys, never the source of ownership,
 * module scope, or sensitivity.
 */
export class PolicyBackedTaskAuthorizationResolver implements TaskAuthorizationResolver {
  private readonly permissions: ReadonlyMap<string, string>;
  private readonly resources: ReadonlyMap<string, ResourceContext>;

  constructor(
    actionPermissions: Readonly<Record<string, string>>,
    resourcePolicies: readonly TaskResourcePolicyEntry[]
  ) {
    const permissions = new Map<string, string>();
    for (const [action, permission] of Object.entries(actionPermissions)) {
      if (!action.trim() || !permission.trim() || permissions.has(action)) {
        throw new Error("invalid_task_action_permission_policy");
      }
      permissions.set(action, permission);
    }

    const resources = new Map<string, ResourceContext>();
    for (const entry of resourcePolicies) {
      const context = entry?.context;
      if (!entry || typeof entry.resource !== "string" || !entry.resource.trim() ||
          !context || !["user", "module", "platform", "system"].includes(context.ownerType) ||
          !context.ownerId.trim() || !context.moduleId.trim() ||
          !["normal", "sensitive", "critical"].includes(context.sensitivity) ||
          resources.has(entry.resource)) {
        throw new Error("invalid_task_resource_policy");
      }
      resources.set(entry.resource, { ...context });
    }

    this.permissions = permissions;
    this.resources = resources;
  }

  resolve(principal: Principal, task: TaskRequest): AuthorizationRequest {
    const permission = this.permissions.get(task.action);
    const resource = this.resources.get(task.resource);
    if (!permission || !resource) throw new Error("task_policy_not_configured");

    const request: AuthorizationRequest = {
      permission,
      resource: { ...resource }
    };
    const decision = authorize(principal, request);
    if (!decision.allowed) throw new Error("task_authorization_denied");
    return request;
  }
}
