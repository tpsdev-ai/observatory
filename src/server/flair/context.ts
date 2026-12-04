import {
  adminContext,
  agentContext,
  type CallContext,
  collectionResource,
  InProcessContextError,
  internalContext,
} from "@tpsdev-ai/flair";
import type { ConsolePrincipal } from "../core/types.js";

/**
 * Runtime-guarded Flair in-process call context builders backed directly by
 * `@tpsdev-ai/flair`'s official in-process seam (`flair#956`).
 *
 * Security invariants:
 *  - NEVER constructs a Harper `super_user` context.
 *  - Non-admin callers always receive `agentContext(principal.id)` (`tpsAgentIsAdmin: false`).
 *  - Verified Flair admins (checked fresh against `role === "admin"` or `FLAIR_ADMIN_AGENTS`
 *    and active status) receive `adminContext(principal.id)`.
 *  - Missing/empty/blank principal IDs throw `FlairContextError` (`InProcessContextError`).
 */

export type FlairCallContext = CallContext;
export const FlairContextError = InProcessContextError;
export { internalContext };

export function buildFlairAgentContext(principalId: string): FlairCallContext {
  const cleanId = typeof principalId === "string" ? principalId.trim() : principalId;
  return agentContext(cleanId);
}

export function buildFlairAdminContext(principal: ConsolePrincipal): FlairCallContext {
  if (!principal || typeof principal.id !== "string" || principal.id.trim().length === 0) {
    throw new FlairContextError("Refusing to build Flair admin context: invalid principal");
  }
  if (principal.status !== "active") {
    throw new FlairContextError(
      `Refusing to build Flair admin context: principal "${principal.id}" is not active`,
    );
  }
  if (principal.admin !== true) {
    throw new FlairContextError(
      `Refusing to build Flair admin context: principal "${principal.id}" does not hold admin authority`,
    );
  }
  return adminContext(principal.id.trim());
}

export function buildFlairContextForPrincipal(principal: ConsolePrincipal): FlairCallContext {
  if (!principal || typeof principal.id !== "string" || principal.id.trim().length === 0) {
    throw new FlairContextError("Refusing to build Flair context: invalid principal");
  }
  if (principal.status !== "active") {
    throw new FlairContextError(
      `Refusing to build Flair context: principal "${principal.id}" is not active`,
    );
  }
  return principal.admin ? buildFlairAdminContext(principal) : buildFlairAgentContext(principal.id);
}

/**
 * Open a Harper collection resource handle with a mandatory Flair CallContext
 * via `@tpsdev-ai/flair`'s `collectionResource()`.
 */
export async function openCollectionResource<T = Record<string, unknown>>(
  resourceClass: unknown,
  context: FlairCallContext,
): Promise<T> {
  if (!context || typeof context !== "object") {
    throw new FlairContextError("openCollectionResource requires an explicit FlairCallContext");
  }
  if (context.__flairInternal !== true) {
    const tpsAgent = context.request?.tpsAgent;
    if (typeof tpsAgent !== "string" || tpsAgent.trim().length === 0) {
      throw new FlairContextError(
        "openCollectionResource requires a non-empty request.tpsAgent or internalContext()",
      );
    }
  }
  if (!resourceClass) {
    throw new FlairContextError("openCollectionResource requires a Flair resource class");
  }
  return collectionResource<T>(resourceClass, context);
}
