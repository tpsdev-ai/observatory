import { isLoopbackBindHost, type ObservatoryConfig } from "./config.js";
import { isLoopbackRequest, verifyDevLocalToken } from "./security.js";
import type {
  AuthLookupStore,
  AuthVerdict,
  ConsolePrincipal,
  HttpRequestLike,
  PrincipalKind,
  PrincipalStatus,
  RawAgentRecord,
  RawCredentialRecord,
  RequestSessionLike,
} from "./types.js";

const ADMIN_ROLE = "admin";

/**
 * Agent IDs named in `FLAIR_ADMIN_AGENTS` (comma-separated, trimmed),
 * matching Flair's `configuredAdminAgentIds()` in `resources/agent-admin.ts`.
 */
export function configuredAdminAgentIds(
  raw: string | undefined = process.env.FLAIR_ADMIN_AGENTS,
): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Flair's exact admin predicate (resources/agent-admin.ts:95 + resources/agent-auth.ts:104):
 * an agent is an admin iff its id is in FLAIR_ADMIN_AGENTS OR its stored `role === "admin"`.
 * Legacy records carrying `admin: true` with a non-admin `role` are NOT admins in Flair.
 */
export function isFlairAdmin(
  agentId: string,
  row: RawAgentRecord | null | undefined,
  rawAdminEnv: string | undefined = process.env.FLAIR_ADMIN_AGENTS,
): boolean {
  return configuredAdminAgentIds(rawAdminEnv).has(agentId) || row?.role === ADMIN_ROLE;
}

/**
 * Single shared deactivation predicate matching Flair's `src/lib/principal-status.ts:24-27`:
 * a principal is deactivated iff `status` is present (not undefined) and not strictly `"active"`.
 * Absent (`undefined`) status means active for 0.x backward compatibility; explicit `null`, `""`,
 * `"suspended"`, `"deactivated"`, etc. are all locked out.
 */
export function isPrincipalDeactivated(agent: RawAgentRecord | null | undefined): boolean {
  if (agent == null) return false;
  if (agent.status === undefined) return false;
  return agent.status !== "active";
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
    admin: isFlairAdmin(id, agent),
    runtime:
      typeof agent.runtime === "string" && agent.runtime.trim() ? agent.runtime.trim() : undefined,
    subjects: Array.isArray(agent.subjects)
      ? Object.freeze(agent.subjects.filter((s): s is string => typeof s === "string"))
      : undefined,
    oauthProvider: oauthMeta?.provider,
    oauthSubject: oauthMeta?.subject,
  });
}

type OAuthIdentityExtraction =
  | { readonly kind: "none" }
  | { readonly kind: "invalid"; readonly reason: string; readonly provider?: string }
  | { readonly kind: "valid"; readonly provider: string; readonly subject: string };

/**
 * Extract the immutable OAuth identity pair from a verified `@harperfast/oauth` session:
 *  - provider: `session.oauth.providerConfigId` (falling back to deprecated `session.oauth.provider`
 *    only when `providerConfigId` is absent; preserved verbatim with exact case).
 *  - subject: `session.oauthUser.providerUserId` (stable provider user ID — NEVER mutable
 *    `username`, `login`, or `email`; preserved verbatim without trimming).
 */
function extractOAuthIdentity(session: RequestSessionLike | undefined): OAuthIdentityExtraction {
  if (!session || (!session.oauth && !session.oauthUser)) {
    return { kind: "none" };
  }

  if (session.oauth?.authTrust === "untrusted") {
    return {
      kind: "invalid",
      reason: "OAuth session has untrusted provenance",
    };
  }

  const provider =
    typeof session.oauth?.providerConfigId === "string" &&
    session.oauth.providerConfigId.trim().length > 0
      ? session.oauth.providerConfigId
      : typeof session.oauth?.provider === "string" && session.oauth.provider.trim().length > 0
        ? session.oauth.provider
        : "";

  const rawUserId = session.oauthUser?.providerUserId;
  const subject =
    typeof rawUserId === "string" && rawUserId.trim().length > 0
      ? rawUserId
      : typeof rawUserId === "number" && Number.isFinite(rawUserId)
        ? String(rawUserId)
        : "";

  if (!provider || !subject) {
    return {
      kind: "invalid",
      reason:
        "OAuth session is missing a stable providerConfigId or providerUserId; refusing mutable username fallback",
      provider: provider || undefined,
    };
  }

  return { kind: "valid", provider, subject };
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

export function selectActiveIdpMapping(
  creds: readonly RawCredentialRecord[],
  provider: string,
  subject: string,
):
  | { readonly kind: "active"; readonly principalId: string }
  | { readonly kind: "ambiguous"; readonly principalIds: readonly string[] }
  | { readonly kind: "inactive"; readonly status: string }
  | { readonly kind: "none" } {
  if (provider.length === 0 || provider.trim().length === 0 || subject.length === 0) {
    return { kind: "none" };
  }

  // Exact verbatim comparison matching Flair's resources/XAA.ts:205-256:
  // no case-folding or trimming so mixed-case providerConfigIds cannot collide.
  const matching = creds.filter((c) => {
    if (c.kind !== "idp") return false;
    if (typeof c.idpSubject !== "string" || c.idpSubject !== subject) return false;
    return (
      typeof c.idpProvider === "string" && c.idpProvider.length > 0 && c.idpProvider === provider
    );
  });

  if (matching.length === 0) {
    return { kind: "none" };
  }

  const activePrincipals = new Set<string>();
  for (const cred of matching) {
    if (
      cred.status === "active" &&
      typeof cred.principalId === "string" &&
      cred.principalId.length > 0
    ) {
      activePrincipals.add(cred.principalId);
    }
  }

  if (activePrincipals.size > 1) {
    return { kind: "ambiguous", principalIds: [...activePrincipals].sort() };
  }
  if (activePrincipals.size === 1) {
    const [principalId] = [...activePrincipals];
    if (principalId) {
      return { kind: "active", principalId };
    }
  }

  const first = matching[0];
  const reportedStatus =
    typeof first?.status === "string" && first.status.length > 0 ? first.status : "unknown";
  return { kind: "inactive", status: reportedStatus };
}

/**
 * Single centralized, fail-closed authentication and identity resolution gate.
 *
 * Resolution order:
 *  1. Verified @harperfast/oauth session -> exact (providerConfigId, providerUserId) ->
 *     unambiguous active Credential(kind:"idp") -> active Agent (checked with Flair's exact rules).
 *  2. Explicit loopback-only local dev mode (ONLY when OBSERVATORY_DEV_LOCAL_PRINCIPAL and
 *     OBSERVATORY_DEV_LOCAL_TOKEN are set, Harper listener is verified loopback-only, request is
 *     direct loopback, token matches, AND the target principal is active and NOT an admin).
 *  3. Otherwise -> 401 unauthenticated.
 */
export async function resolveConsoleAuth(
  req: HttpRequestLike,
  store: AuthLookupStore,
  config: ObservatoryConfig,
): Promise<AuthVerdict> {
  const session = req.session;
  const extracted = extractOAuthIdentity(session);

  if (extracted.kind === "invalid") {
    return {
      kind: "forbidden",
      status: 403,
      code: "missing_stable_subject",
      message: extracted.reason,
      oauthProvider: extracted.provider,
    };
  }

  if (extracted.kind === "valid") {
    const { provider, subject } = extracted;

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
        message: `Authenticated ${provider} identity "${subject}" is not mapped to any Flair principal. Ask an administrator to link this identity with an active Credential(kind:"idp").`,
        oauthProvider: provider,
        oauthSubject: subject,
      };
    }
    if (mapping.kind === "ambiguous") {
      return {
        kind: "forbidden",
        status: 403,
        code: "ambiguous_identity_mapping",
        message: `Conflicting active identity mappings exist for ${provider}:${subject}. An administrator must resolve duplicate Credential(kind:"idp") entries.`,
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
  // Requires ALL FOUR invariants (tps-flint #6):
  //   1. Harper HTTP listener is verified loopback-only (env bind spec + live socket address)
  //   2. Request socket + Host are direct loopback with zero forwarding headers
  //   3. Request presents the explicit shared OBSERVATORY_DEV_LOCAL_TOKEN
  //   4. Target principal is active and NOT an admin
  if (config.devLocalPrincipal) {
    const runtimeListenerOk =
      req.listenerAddress === undefined ? true : isLoopbackBindHost(req.listenerAddress);
    if (
      !config.devLoopbackListenerOnly ||
      !runtimeListenerOk ||
      !isLoopbackRequest(req) ||
      !verifyDevLocalToken(req, config.devLocalToken)
    ) {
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

    if (isFlairAdmin(agent.id, agent)) {
      return {
        kind: "forbidden",
        status: 403,
        code: "dev_admin_forbidden",
        message: `OBSERVATORY_DEV_LOCAL_PRINCIPAL "${agent.id}" cannot hold admin authority; use OAuth for admin access.`,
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
