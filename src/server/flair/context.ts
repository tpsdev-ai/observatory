import type { ConsolePrincipal } from "../core/types.js";

/**
 * Runtime-guarded Flair in-process call context builders.
 *
 * Mirrors Flair's `resources/in-process.ts` safety contract:
 *   - Flair's `resolveAgentAuth({ request: { tpsAgent: undefined | "" } })`
 *     resolves to `{ kind: "internal" }` (UNFILTERED!).
 *   - Therefore `buildFlairAgentContext` strictly throws on any missing, empty,
 *     blank, or non-string principalId so a bug can NEVER silently escalate.
 *   - `buildFlairAdminContext` is a separate, auditable constructor that
 *     runtime-asserts `principal.admin === true && principal.status === "active"`.
 */

export interface FlairCallContext {
  readonly request: {
    readonly tpsAgent: string;
    readonly tpsAgentIsAdmin?: boolean;
  };
  readonly user?: {
    readonly username: string;
    readonly role: {
      readonly permission: {
        readonly super_user: boolean;
      };
    };
  };
}

export class FlairContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlairContextError";
  }
}

export function buildFlairAgentContext(principalId: string): FlairCallContext {
  if (typeof principalId !== "string" || principalId.trim().length === 0) {
    throw new FlairContextError(
      "Refusing to build Flair agent context: principalId must be a non-empty string",
    );
  }
  const cleanId = principalId.trim();
  return Object.freeze({
    request: Object.freeze({
      tpsAgent: cleanId,
      tpsAgentIsAdmin: false,
    }),
  });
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
  const cleanId = principal.id.trim();
  return Object.freeze({
    request: Object.freeze({
      tpsAgent: cleanId,
      tpsAgentIsAdmin: true,
    }),
    user: Object.freeze({
      username: cleanId,
      role: Object.freeze({
        permission: Object.freeze({
          super_user: true,
        }),
      }),
    }),
  });
}

export function buildFlairContextForPrincipal(principal: ConsolePrincipal): FlairCallContext {
  return principal.admin ? buildFlairAdminContext(principal) : buildFlairAgentContext(principal.id);
}

export interface HarperResourceClassLike {
  getResource?(
    id: string | undefined,
    context: FlairCallContext,
    options?: { readonly isCollection?: boolean },
  ): Record<string, unknown>;
}

/**
 * Open a Harper collection resource handle with a mandatory FlairCallContext.
 * Mirrors Flair's `collectionResource()` so `post()` works cleanly without
 * hitting Harper's private `#isCollection` getter-only field.
 */
export function openCollectionResource(
  resourceClass: HarperResourceClassLike | undefined,
  context: FlairCallContext,
): Record<string, unknown> | null {
  if (!context?.request?.tpsAgent) {
    throw new FlairContextError("openCollectionResource requires a non-empty FlairCallContext");
  }
  if (!resourceClass || typeof resourceClass.getResource !== "function") {
    return null;
  }
  return resourceClass.getResource(undefined, context, { isCollection: true });
}
