import type { ObservatoryConfig } from "./config.js";
import { isLoopbackRequest } from "./security.js";
import type {
  AuthLookupStore,
  AuthVerdict,
  ConsolePrincipal,
  HttpRequestLike,
  OAuthSessionUser,
  PrincipalKind,
  PrincipalStatus,
  RawAgentRecord,
  RawCredentialRecord,
  RequestSessionLike,
} from "./types.js";

/**
 * Single shared deactivation predicate (mirrors Flair's principal-status.ts):
 * a principal is deactivated iff status is explicitly "deactivated" (case-insensitive).
 * Absent status defaults to "active" for 0.x backward compatibility.
 */
export function isPrincipalDeactivated(agent: RawAgentRecord | null | undefined): boolean {
  if (!agent) return true;
  const status = typeof agent.status === "string" ? agent.status.trim().toLowerCase() : "";
  return status === "deactivated";
}

function normalizePrincipal(
  agent: RawAgentRecord,
  oauthMeta?: { readonly provider?: string; readonly subject?: string },
): ConsolePrincipal {
  const id = typeof agent.id === "string" ? agent.id.trim() : "";
  if (!id) {
    throw new Error("Cannot construct ConsolePrincipal from Agent record without id");
  }
  const kind: PrincipalKind = agent.kind === "human" ? "human" : "agent";
  const status: PrincipalStatus = isPrincipalDeactivated(agent) ? "deactivated" : "active";
  const name = typeof agent.name === "string" && agent.name.trim() ? agent.name.trim() : id;
  const displayName =
    typeof agent.displayName === "string" && agent.displayName.trim()
      ? agent.displayName.trim()
      : name;

  return Object.freeze({
    id,
    name,
    displayName,
    kind,
    role: typeof agent.role === "string" && agent.role.trim() ? agent.role.trim() : undefined,
    status,
    admin: agent.admin === true,
    runtime:
      typeof agent.runtime === "string" && agent.runtime.trim() ? agent.runtime.trim() : undefined,
    subjects: Array.isArray(agent.subjects)
      ? Object.freeze(agent.subjects.filter((s): s is string => typeof s === "string"))
      : undefined,
    oauthProvider: oauthMeta?.provider,
    oauthSubject: oauthMeta?.subject,
  });
}

function extractOAuthSubject(user: OAuthSessionUser | undefined): string | null {
  if (!user || typeof user !== "object") return null;
  const candidates = [
    user.username,
    user.login,
    user.sub,
    user.id !== undefined ? String(user.id) : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      return c.trim();
    }
  }
  return null;
}

function extractSessionId(
  session: RequestSessionLike | undefined,
  fallbackIdentity: string,
): string {
  const raw = session?.id ?? session?.sessionId;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return `session:${fallbackIdentity}`;
}

function selectActiveIdpMapping(
  creds: readonly RawCredentialRecord[],
  provider: string,
  subject: string,
):
  | { readonly kind: "active"; readonly principalId: string }
  | { readonly kind: "inactive"; readonly status: string }
  | { readonly kind: "none" } {
  const matching = creds.filter((c) => {
    if (c.kind !== "idp") return false;
    const credSub = typeof c.idpSubject === "string" ? c.idpSubject.trim() : "";
    if (credSub !== subject) return false;
    const credProvider =
      typeof c.idpProvider === "string" ? c.idpProvider.trim().toLowerCase() : "";
    return !credProvider || !provider || credProvider === provider;
  });

  if (matching.length === 0) {
    return { kind: "none" };
  }

  for (const cred of matching) {
    const status = typeof cred.status === "string" ? cred.status.trim() : "";
    const principalId = typeof cred.principalId === "string" ? cred.principalId.trim() : "";
    if (status === "active" && principalId.length > 0) {
      return { kind: "active", principalId };
    }
  }

  const first = matching[0];
  const reportedStatus =
    typeof first?.status === "string" && first.status.trim() ? first.status.trim() : "unknown";
  return { kind: "inactive", status: reportedStatus };
}

/**
 * Single centralized, fail-closed authentication and identity resolution gate.
 *
 * Resolution order:
 *  1. Verified @harperfast/oauth session -> Credential(kind:"idp", status:"active") -> active Agent.
 *  2. Explicit loopback-only dev mode (ONLY if OBSERVATORY_DEV_LOCAL_PRINCIPAL is set AND
 *     isLoopbackRequest(req) passes strict socket + no-proxy-header + localhost-Host checks).
 *  3. Otherwise -> 401 unauthenticated.
 *
 * Fail-closed guarantees:
 *  - Storage read failure -> 503 unavailable (never treated as "unmapped" or "allowed").
 *  - Unmapped OAuth subject / revoked IdP credential / deactivated principal -> 403 forbidden
 *    (never falls back to anonymous or admin).
 *  - Re-verifies Agent status on every request so deactivation revokes access immediately.
 */
export async function resolveConsoleAuth(
  req: HttpRequestLike,
  store: AuthLookupStore,
  config: ObservatoryConfig,
): Promise<AuthVerdict> {
  const session = req.session;
  const oauthUser = session?.oauthUser;
  const subject = extractOAuthSubject(oauthUser);

  if (subject) {
    const provider =
      typeof session?.oauth?.provider === "string" && session.oauth.provider.trim()
        ? session.oauth.provider.trim().toLowerCase()
        : "oauth";

    let creds: readonly RawCredentialRecord[];
    try {
      creds = await store.findIdpCredentials(provider, subject);
    } catch {
      return {
        kind: "unavailable",
        status: 503,
        code: "auth_store_unavailable",
        message: "Unable to verify identity mapping against Flair credential store",
      };
    }

    const mapping = selectActiveIdpMapping(creds, provider, subject);
    if (mapping.kind === "none") {
      return {
        kind: "forbidden",
        status: 403,
        code: "unmapped_identity",
        message: `Authenticated ${provider} login "${subject}" is not mapped to any Flair principal. Ask an administrator to link this identity with an active Credential(kind:"idp").`,
        oauthProvider: provider,
        oauthSubject: subject,
      };
    }
    if (mapping.kind === "inactive") {
      return {
        kind: "forbidden",
        status: 403,
        code: "credential_inactive",
        message: `Identity mapping for "${subject}" is not active (status: ${mapping.status}). An administrator must re-link this identity.`,
        oauthProvider: provider,
        oauthSubject: subject,
      };
    }

    let agent: RawAgentRecord | null;
    try {
      agent = await store.getAgent(mapping.principalId);
    } catch {
      return {
        kind: "unavailable",
        status: 503,
        code: "auth_store_unavailable",
        message: "Unable to read Flair principal record",
      };
    }

    if (!agent?.id) {
      return {
        kind: "forbidden",
        status: 403,
        code: "principal_not_found",
        message: `Mapped Flair principal "${mapping.principalId}" does not exist.`,
        oauthProvider: provider,
        oauthSubject: subject,
      };
    }

    if (isPrincipalDeactivated(agent)) {
      return {
        kind: "forbidden",
        status: 403,
        code: "principal_deactivated",
        message: `Flair principal "${agent.id}" is deactivated.`,
        oauthProvider: provider,
        oauthSubject: subject,
      };
    }

    const principal = normalizePrincipal(agent, { provider, subject });
    const sessionId = extractSessionId(session, `${provider}:${subject}`);
    return {
      kind: "authenticated",
      principal,
      sessionId,
      authMode: "oauth",
    };
  }

  // Explicit loopback-only local development escape hatch (OFF by default).
  if (config.devLocalPrincipal) {
    if (!isLoopbackRequest(req)) {
      return {
        kind: "unauthenticated",
        status: 401,
        code: "unauthenticated",
        message: "Authentication required via OAuth",
      };
    }

    let agent: RawAgentRecord | null;
    try {
      agent = await store.getAgent(config.devLocalPrincipal);
    } catch {
      return {
        kind: "unavailable",
        status: 503,
        code: "auth_store_unavailable",
        message: "Unable to read local dev principal record from Flair",
      };
    }

    if (!agent?.id) {
      return {
        kind: "forbidden",
        status: 403,
        code: "principal_not_found",
        message: `Configured OBSERVATORY_DEV_LOCAL_PRINCIPAL "${config.devLocalPrincipal}" was not found in Flair.`,
      };
    }

    if (isPrincipalDeactivated(agent)) {
      return {
        kind: "forbidden",
        status: 403,
        code: "principal_deactivated",
        message: `Configured OBSERVATORY_DEV_LOCAL_PRINCIPAL "${agent.id}" is deactivated.`,
      };
    }

    const principal = normalizePrincipal(agent);
    return {
      kind: "authenticated",
      principal,
      sessionId: `dev-loopback:${principal.id}`,
      authMode: "dev-loopback",
    };
  }

  return {
    kind: "unauthenticated",
    status: 401,
    code: "unauthenticated",
    message: "Authentication required via OAuth",
  };
}
