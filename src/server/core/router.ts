import { AdapterRegistry, buildCapabilities } from "./adapters.js";
import { resolveConsoleAuth } from "./auth.js";
import type { ObservatoryConfig } from "./config.js";
import { summarizeSectors } from "./presence.js";
import {
  clampLimit,
  isValidIdentifier,
  jsonResponse,
  mintCsrfToken,
  parseJsonBody,
  sanitizeBoundedString,
  sanitizeStringArray,
  verifyCsrf,
} from "./security.js";
import type { ConsolePrincipal, FlairGateway, HttpRequestLike, HttpResponseLike } from "./types.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_VISIBILITIES = new Set(["shared", "private"]);
const ALLOWED_DURABILITIES = new Set(["permanent", "persistent", "standard", "ephemeral"]);
const ALLOWED_MESSAGE_BOXES = new Set(["all", "inbox", "sent", "deadletter"]);
const VALID_SOUL_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const VALID_EVENT_KIND = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

export interface RouterDependencies {
  readonly config: ObservatoryConfig;
  readonly flair: FlairGateway;
  readonly adapters?: AdapterRegistry;
  readonly now?: () => number;
}

function parseUrl(reqUrl: string): URL | null {
  try {
    return new URL(reqUrl, "http://localhost");
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function requireAdmin(caller: ConsolePrincipal): HttpResponseLike | null {
  if (!caller.admin) {
    return jsonResponse(403, {
      error: "Administrator authority required",
      code: "admin_required",
    });
  }
  return null;
}

function buildProviderLinks(
  providers: readonly string[],
  basePath: string,
): Array<{ readonly id: string; readonly label: string; readonly loginUrl: string }> {
  const labels: Record<string, string> = {
    github: "GitHub",
    google: "Google",
    azure: "Microsoft Entra ID",
    auth0: "Auth0",
    okta: "Okta",
    oidc: "SSO / OIDC",
  };
  const redirect = encodeURIComponent(`${basePath}/`);
  return providers.map((id) => ({
    id,
    label: labels[id] ?? id.toUpperCase(),
    loginUrl: `/oauth/${encodeURIComponent(id)}/login?redirect=${redirect}`,
  }));
}

/**
 * Pure BFF router for `${config.basePath}/api/*`.
 * Handles auth, CSRF, input validation, scoping, and delegation to FlairGateway
 * and registered ConsoleAdapters. Never leaks internal stack traces or tokens.
 */
export function createApiRouter(deps: RouterDependencies) {
  const adapters = deps.adapters ?? new AdapterRegistry();
  const { config, flair } = deps;
  const apiPrefix = `${config.basePath}/api`;

  return async function handleApiRequest(req: HttpRequestLike): Promise<HttpResponseLike | null> {
    const parsed = parseUrl(req.url);
    if (!parsed) {
      return jsonResponse(400, { error: "Malformed request URL", code: "invalid_url" });
    }

    const pathname = parsed.pathname;
    if (pathname !== apiPrefix && !pathname.startsWith(`${apiPrefix}/`)) {
      return null;
    }

    const subPath = pathname.slice(apiPrefix.length) || "/";
    const method = req.method.toUpperCase();
    const providers = buildProviderLinks(config.oauthProviders, config.basePath);

    // ─── Auth session probe (safe summary; never exposes raw session/tokens) ───
    if (subPath === "/auth/session" && method === "GET") {
      const verdict = await resolveConsoleAuth(req, flair, config);
      if (verdict.kind === "unavailable") {
        return jsonResponse(503, {
          authenticated: false,
          code: verdict.code,
          error: verdict.message,
          providers,
          basePath: config.basePath,
        });
      }
      if (verdict.kind === "unauthenticated") {
        return jsonResponse(200, {
          authenticated: false,
          mapped: false,
          providers,
          basePath: config.basePath,
        });
      }
      if (verdict.kind === "forbidden") {
        return jsonResponse(200, {
          authenticated: true,
          mapped: false,
          code: verdict.code,
          error: verdict.message,
          oauthProvider: verdict.oauthProvider,
          oauthSubject: verdict.oauthSubject,
          providers,
          basePath: config.basePath,
        });
      }
      const csrfToken = mintCsrfToken(config.csrfSecret, verdict.sessionId);
      return jsonResponse(200, {
        authenticated: true,
        mapped: true,
        authMode: verdict.authMode,
        principal: verdict.principal,
        csrfToken,
        providers,
        basePath: config.basePath,
      });
    }

    // ─── Every other API route is strictly fail-closed authenticated ─────────
    const auth = await resolveConsoleAuth(req, flair, config);
    if (auth.kind === "unauthenticated") {
      return jsonResponse(401, { error: auth.message, code: auth.code });
    }
    if (auth.kind === "forbidden") {
      return jsonResponse(403, { error: auth.message, code: auth.code });
    }
    if (auth.kind === "unavailable") {
      return jsonResponse(503, { error: auth.message, code: auth.code });
    }

    const caller = auth.principal;

    // ─── CSRF enforcement on EVERY mutating method ───────────────────────────
    if (MUTATING_METHODS.has(method)) {
      const csrf = verifyCsrf(req, {
        secret: config.csrfSecret,
        sessionId: auth.sessionId,
      });
      if (!csrf.ok) {
        return jsonResponse(403, {
          error: `CSRF verification failed: ${csrf.reason}`,
          code: "csrf_failed",
        });
      }
    }

    try {
      // ─── Logout ────────────────────────────────────────────────────────────
      if (subPath === "/auth/logout" && method === "POST") {
        if (typeof req.session?.delete === "function") {
          await req.session.delete();
        }
        const provider = caller.oauthProvider ?? config.oauthProviders[0];
        return jsonResponse(200, {
          ok: true,
          oauthLogoutUrl: provider ? `/oauth/${encodeURIComponent(provider)}/logout` : null,
        });
      }

      // ─── Capabilities ──────────────────────────────────────────────────────
      if (subPath === "/capabilities" && method === "GET") {
        const caps = await buildCapabilities(config, flair, adapters);
        return jsonResponse(200, caps);
      }

      // ─── Sector Overview ───────────────────────────────────────────────────
      if (subPath === "/overview" && method === "GET") {
        const [agents, presence, events, messages, activeAdapters] = await Promise.all([
          flair.listAgents(caller),
          flair.listPresence(caller),
          flair.listEvents(caller, { limit: 30 }),
          flair.listMessages(caller, { box: "all", limit: 50 }),
          adapters.detectActive(),
        ]);

        const presenceByAgent = new Map(presence.map((p) => [p.agentId, p]));
        const roster = agents.map((agent) => ({
          ...agent,
          presence: presenceByAgent.get(agent.id),
        }));
        const sectors = summarizeSectors(presence, agents.length);
        const deadLetters = messages.filter((m) => m.state === "failed").length;
        const unreadInbox = messages.filter(
          (m) => m.to === caller.id && m.state !== "consumed" && m.state !== "failed",
        ).length;

        return jsonResponse(200, {
          generatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
          sectors,
          stats: {
            totalPrincipals: agents.length,
            activeOnline: presence.filter((p) => p.status === "active").length,
            idleCount: presence.filter((p) => p.status === "idle").length,
            staleCount: presence.filter((p) => p.status === "stale").length,
            recentEvents: events.length,
            unreadInbox,
            deadLetters,
          },
          roster,
          recentEvents: events,
          adapters: activeAdapters,
        });
      }

      // ─── Agents & Principals ───────────────────────────────────────────────
      if (subPath === "/agents" && method === "GET") {
        const [agents, presence] = await Promise.all([
          flair.listAgents(caller),
          flair.listPresence(caller),
        ]);
        const byId = new Map(presence.map((p) => [p.agentId, p]));
        return jsonResponse(200, {
          agents: agents.map((a) => ({ ...a, presence: byId.get(a.id) })),
        });
      }

      if (subPath === "/agents" && method === "POST") {
        const denied = requireAdmin(caller);
        if (denied) return denied;

        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        const idRes = sanitizeBoundedString(body.data.id, { maxLen: 64, required: true });
        if (!idRes.ok || !isValidIdentifier(idRes.value)) {
          return jsonResponse(400, {
            error: "id must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$",
            code: "invalid_id",
          });
        }
        const nameRes = sanitizeBoundedString(body.data.name, { maxLen: 120, required: true });
        if (!nameRes.ok) return jsonResponse(400, { error: `name: ${nameRes.error}` });

        const displayNameRes = sanitizeBoundedString(body.data.displayName, { maxLen: 120 });
        if (!displayNameRes.ok)
          return jsonResponse(400, { error: `displayName: ${displayNameRes.error}` });

        const roleRes = sanitizeBoundedString(body.data.role, { maxLen: 120 });
        if (!roleRes.ok) return jsonResponse(400, { error: `role: ${roleRes.error}` });

        const runtimeRes = sanitizeBoundedString(body.data.runtime, { maxLen: 64 });
        if (!runtimeRes.ok) return jsonResponse(400, { error: `runtime: ${runtimeRes.error}` });

        const pubKeyRes = sanitizeBoundedString(body.data.publicKey, { maxLen: 256 });
        if (!pubKeyRes.ok) return jsonResponse(400, { error: `publicKey: ${pubKeyRes.error}` });

        const kind = body.data.kind === "human" ? "human" : "agent";
        const admin = body.data.admin === true;

        const created = await flair.createAgent(caller, {
          id: idRes.value,
          name: nameRes.value,
          displayName: displayNameRes.value || undefined,
          kind,
          role: roleRes.value || undefined,
          runtime: runtimeRes.value || undefined,
          publicKey: pubKeyRes.value || undefined,
          admin,
        });
        return jsonResponse(201, { agent: created });
      }

      const agentStatusMatch = /^\/agents\/([^/]+)\/status$/.exec(subPath);
      if (agentStatusMatch && method === "PATCH") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const targetId = decodeSegment(agentStatusMatch[1] ?? "");
        if (!targetId || !isValidIdentifier(targetId)) {
          return jsonResponse(400, { error: "Invalid agent id", code: "invalid_id" });
        }
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });
        const status = body.data.status;
        if (status !== "active" && status !== "deactivated") {
          return jsonResponse(400, { error: 'status must be "active" or "deactivated"' });
        }
        if (targetId === caller.id && status === "deactivated") {
          return jsonResponse(400, {
            error: "Refusing to deactivate your own active admin principal from the console",
            code: "self_deactivation_blocked",
          });
        }
        const updated = await flair.setAgentStatus(caller, targetId, status);
        if (!updated) return jsonResponse(404, { error: "Principal not found", code: "not_found" });
        return jsonResponse(200, { agent: updated });
      }

      const agentDetailMatch = /^\/agents\/([^/]+)$/.exec(subPath);
      if (agentDetailMatch && method === "GET") {
        const targetId = decodeSegment(agentDetailMatch[1] ?? "");
        if (!targetId || !isValidIdentifier(targetId)) {
          return jsonResponse(400, { error: "Invalid agent id", code: "invalid_id" });
        }
        const detail = await flair.getAgentDetail(caller, targetId);
        if (!detail) return jsonResponse(404, { error: "Principal not found", code: "not_found" });
        return jsonResponse(200, detail);
      }

      // ─── Credentials ───────────────────────────────────────────────────────
      if (subPath === "/credentials" && method === "GET") {
        const requestedPrincipal = parsed.searchParams.get("principalId")?.trim();
        if (requestedPrincipal && requestedPrincipal !== caller.id && !caller.admin) {
          return jsonResponse(403, {
            error: "Cannot inspect another principal's credentials",
            code: "forbidden",
          });
        }
        const effectiveTarget = caller.admin ? requestedPrincipal || undefined : caller.id;
        const credentials = await flair.listCredentials(caller, effectiveTarget);
        return jsonResponse(200, { credentials });
      }

      if (subPath === "/credentials/idp" && method === "POST") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        const principalId = sanitizeBoundedString(body.data.principalId, {
          maxLen: 64,
          required: true,
        });
        if (!principalId.ok || !isValidIdentifier(principalId.value)) {
          return jsonResponse(400, { error: "Invalid principalId" });
        }
        const idpProvider = sanitizeBoundedString(body.data.idpProvider, {
          maxLen: 64,
          required: true,
        });
        if (!idpProvider.ok)
          return jsonResponse(400, { error: `idpProvider: ${idpProvider.error}` });
        const idpSubject = sanitizeBoundedString(body.data.idpSubject, {
          maxLen: 160,
          required: true,
        });
        if (!idpSubject.ok) return jsonResponse(400, { error: `idpSubject: ${idpSubject.error}` });
        const idpEmail = sanitizeBoundedString(body.data.idpEmail, { maxLen: 200 });
        if (!idpEmail.ok) return jsonResponse(400, { error: `idpEmail: ${idpEmail.error}` });
        const label = sanitizeBoundedString(body.data.label, { maxLen: 120 });
        if (!label.ok) return jsonResponse(400, { error: `label: ${label.error}` });

        const credential = await flair.linkIdpCredential(caller, {
          principalId: principalId.value,
          idpProvider: idpProvider.value.toLowerCase(),
          idpSubject: idpSubject.value,
          idpEmail: idpEmail.value || undefined,
          label: label.value || undefined,
        });
        return jsonResponse(201, { credential });
      }

      const credMatch = /^\/credentials\/([^/]+)$/.exec(subPath);
      if (credMatch && method === "PATCH") {
        const credId = decodeSegment(credMatch[1] ?? "");
        if (!credId) return jsonResponse(400, { error: "Invalid credential id" });
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        // Explicitly reject attempts to tamper with kind/principalId/idpProvider/idpSubject.
        for (const forbidden of ["kind", "principalId", "idpProvider", "idpSubject", "tokenHash"]) {
          if (forbidden in body.data) {
            return jsonResponse(403, {
              error: `Field "${forbidden}" cannot be modified via credential patch`,
              code: "immutable_credential_field",
            });
          }
        }

        const label =
          body.data.label !== undefined
            ? sanitizeBoundedString(body.data.label, { maxLen: 120 })
            : undefined;
        if (label && !label.ok) return jsonResponse(400, { error: `label: ${label.error}` });

        let status: "active" | "revoked" | undefined;
        if (body.data.status !== undefined) {
          if (body.data.status !== "revoked" && body.data.status !== "active") {
            return jsonResponse(400, { error: 'status must be "revoked" or "active"' });
          }
          if (body.data.status === "active" && !caller.admin) {
            return jsonResponse(403, {
              error: "Only an administrator may reactivate a credential",
              code: "admin_required",
            });
          }
          status = body.data.status;
        }

        const updated = await flair.updateCredential(caller, credId, {
          label: label?.ok ? label.value : undefined,
          status,
        });
        if (!updated) return jsonResponse(404, { error: "Credential not found" });
        return jsonResponse(200, { credential: updated });
      }

      if (credMatch && method === "DELETE") {
        const credId = decodeSegment(credMatch[1] ?? "");
        if (!credId) return jsonResponse(400, { error: "Invalid credential id" });
        const deleted = await flair.deleteCredential(caller, credId);
        if (!deleted) return jsonResponse(404, { error: "Credential not found" });
        return jsonResponse(200, { ok: true, id: credId });
      }

      // ─── Memory & Semantic Recall ──────────────────────────────────────────
      if (subPath === "/memories" && method === "GET") {
        const agentId = parsed.searchParams.get("agentId")?.trim() || undefined;
        const visibility = parsed.searchParams.get("visibility")?.trim() || undefined;
        const durability = parsed.searchParams.get("durability")?.trim() || undefined;
        const tag = parsed.searchParams.get("tag")?.trim() || undefined;
        const q = parsed.searchParams.get("q")?.trim().slice(0, 200) || undefined;
        const includeArchived = parsed.searchParams.get("includeArchived") === "true";
        const limit = clampLimit(parsed.searchParams.get("limit"), 60, 200);

        const memories = await flair.listMemories(caller, {
          agentId,
          visibility,
          durability,
          tag,
          q,
          includeArchived,
          limit,
        });
        return jsonResponse(200, { memories });
      }

      if (subPath === "/memories/recall" && method === "POST") {
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        const queryRes = sanitizeBoundedString(body.data.query, { maxLen: 500, required: true });
        if (!queryRes.ok) return jsonResponse(400, { error: `query: ${queryRes.error}` });

        const tagRes = sanitizeBoundedString(body.data.tag, { maxLen: 64 });
        if (!tagRes.ok) return jsonResponse(400, { error: `tag: ${tagRes.error}` });

        const limit = clampLimit(
          body.data.limit !== undefined ? String(body.data.limit) : undefined,
          15,
          50,
        );
        const hits = await flair.recallMemories(caller, {
          query: queryRes.value,
          limit,
          tag: tagRes.value || undefined,
        });
        return jsonResponse(200, { hits });
      }

      if (subPath === "/memories" && method === "POST") {
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        // Never allow forging authorship via body.agentId.
        if (body.data.agentId !== undefined && body.data.agentId !== caller.id) {
          return jsonResponse(403, {
            error: "Cannot forge memory authorship (agentId is stamped from verified principal)",
            code: "forged_authorship",
          });
        }

        const contentRes = sanitizeBoundedString(body.data.content, {
          maxLen: 16_000,
          multiline: true,
          required: true,
        });
        if (!contentRes.ok) return jsonResponse(400, { error: `content: ${contentRes.error}` });

        const durability = (body.data.durability ?? "standard") as string;
        if (!ALLOWED_DURABILITIES.has(durability)) {
          return jsonResponse(400, {
            error: 'durability must be "permanent", "persistent", "standard", or "ephemeral"',
          });
        }
        const defaultVisibility = durability === "ephemeral" ? "private" : "shared";
        const visibility = (body.data.visibility ?? defaultVisibility) as string;
        if (!ALLOWED_VISIBILITIES.has(visibility)) {
          return jsonResponse(400, { error: 'visibility must be "shared" or "private"' });
        }
        if (durability === "ephemeral" && visibility !== "private") {
          return jsonResponse(400, {
            error: 'ephemeral memories must have visibility "private"',
          });
        }
        const tagsRes = sanitizeStringArray(body.data.tags, { maxItems: 20, maxItemLen: 48 });
        if (!tagsRes.ok) return jsonResponse(400, { error: `tags: ${tagsRes.error}` });

        const created = await flair.createMemory(caller, {
          content: contentRes.value,
          visibility: visibility as "shared" | "private",
          durability: durability as "permanent" | "persistent" | "standard" | "ephemeral",
          tags: tagsRes.value,
        });
        return jsonResponse(201, { memory: created });
      }

      const memArchiveMatch = /^\/memories\/([^/]+)\/archive$/.exec(subPath);
      if (memArchiveMatch && method === "POST") {
        const memId = decodeSegment(memArchiveMatch[1] ?? "");
        if (!memId) return jsonResponse(400, { error: "Invalid memory id" });
        const archived = await flair.archiveMemory(caller, memId);
        if (!archived) return jsonResponse(404, { error: "Memory not found or forbidden" });
        return jsonResponse(200, { memory: archived });
      }

      const memMatch = /^\/memories\/([^/]+)$/.exec(subPath);
      if (memMatch && method === "PATCH") {
        const memId = decodeSegment(memMatch[1] ?? "");
        if (!memId) return jsonResponse(400, { error: "Invalid memory id" });
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });
        if ("agentId" in body.data) {
          return jsonResponse(403, {
            error: "Cannot reassign memory ownership",
            code: "forged_authorship",
          });
        }

        const content =
          body.data.content !== undefined
            ? sanitizeBoundedString(body.data.content, {
                maxLen: 16_000,
                multiline: true,
                required: true,
              })
            : undefined;
        if (content && !content.ok)
          return jsonResponse(400, { error: `content: ${content.error}` });

        let visibility: "shared" | "private" | undefined;
        if (body.data.visibility !== undefined) {
          if (body.data.visibility !== "shared" && body.data.visibility !== "private") {
            return jsonResponse(400, { error: 'visibility must be "shared" or "private"' });
          }
          visibility = body.data.visibility;
        }

        let durability: "permanent" | "persistent" | "standard" | "ephemeral" | undefined;
        if (body.data.durability !== undefined) {
          if (!ALLOWED_DURABILITIES.has(String(body.data.durability))) {
            return jsonResponse(400, { error: "invalid durability" });
          }
          durability = body.data.durability as
            | "permanent"
            | "persistent"
            | "standard"
            | "ephemeral";
        }

        const tags =
          body.data.tags !== undefined
            ? sanitizeStringArray(body.data.tags, { maxItems: 20, maxItemLen: 48 })
            : undefined;
        if (tags && !tags.ok) return jsonResponse(400, { error: `tags: ${tags.error}` });

        const updated = await flair.updateMemory(caller, memId, {
          content: content?.ok ? content.value : undefined,
          visibility,
          durability,
          tags: tags?.ok ? tags.value : undefined,
        });
        if (!updated) return jsonResponse(404, { error: "Memory not found or forbidden" });
        return jsonResponse(200, { memory: updated });
      }

      // ─── Memory Candidates (Admin) ─────────────────────────────────────────
      if (subPath === "/candidates" && method === "GET") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const candidates = await flair.listMemoryCandidates(caller);
        return jsonResponse(200, { candidates });
      }

      const candActionMatch = /^\/candidates\/([^/]+)\/(promote|reject)$/.exec(subPath);
      if (candActionMatch && method === "POST") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const candId = decodeSegment(candActionMatch[1] ?? "");
        const action = candActionMatch[2];
        if (!candId) return jsonResponse(400, { error: "Invalid candidate id" });
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });
        const rationaleRes = sanitizeBoundedString(body.data.rationale, { maxLen: 500 });
        if (!rationaleRes.ok)
          return jsonResponse(400, { error: `rationale: ${rationaleRes.error}` });
        const rationale = rationaleRes.value || undefined;
        const result =
          action === "promote"
            ? await flair.promoteMemoryCandidate(caller, candId, rationale)
            : await flair.rejectMemoryCandidate(caller, candId, rationale);
        if (!result) return jsonResponse(404, { error: "Memory candidate not found" });
        return jsonResponse(200, { candidate: result });
      }

      // ─── Soul & Skills ─────────────────────────────────────────────────────
      if (subPath === "/soul" && method === "GET") {
        const agentId = parsed.searchParams.get("agentId")?.trim() || undefined;
        const entries = await flair.listSoul(caller, agentId);
        return jsonResponse(200, { entries });
      }

      const soulMatch = /^\/soul\/([^/]+)$/.exec(subPath);
      if (soulMatch && method === "PUT") {
        const key = decodeSegment(soulMatch[1] ?? "");
        if (!key || !VALID_SOUL_KEY.test(key)) {
          return jsonResponse(400, { error: "Invalid soul entry key" });
        }
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });

        const targetAgentId =
          typeof body.data.agentId === "string" && body.data.agentId.trim()
            ? body.data.agentId.trim()
            : caller.id;
        if (!isValidIdentifier(targetAgentId)) {
          return jsonResponse(400, { error: "Invalid target agentId" });
        }
        if (targetAgentId !== caller.id && !caller.admin) {
          return jsonResponse(403, {
            error: "Cannot modify another principal's soul entries",
            code: "forbidden",
          });
        }

        const valueRes = sanitizeBoundedString(body.data.value, {
          maxLen: 16_000,
          multiline: true,
          required: true,
        });
        if (!valueRes.ok) return jsonResponse(400, { error: `value: ${valueRes.error}` });

        const entry = await flair.upsertSoulEntry(caller, targetAgentId, key, valueRes.value);
        return jsonResponse(200, { entry });
      }

      if (subPath === "/skills" && method === "GET") {
        const agentId = parsed.searchParams.get("agentId")?.trim() || undefined;
        const skills = await flair.listSkills(caller, agentId);
        return jsonResponse(200, { skills });
      }

      // ─── Relay / Mail ──────────────────────────────────────────────────────
      if (subPath === "/messages" && method === "GET") {
        const rawBox = parsed.searchParams.get("box")?.trim() || "all";
        const box = ALLOWED_MESSAGE_BOXES.has(rawBox)
          ? (rawBox as "all" | "inbox" | "sent" | "deadletter")
          : "all";
        const threadId = parsed.searchParams.get("threadId")?.trim() || undefined;
        const limit = clampLimit(parsed.searchParams.get("limit"), 80, 200);
        const messages = await flair.listMessages(caller, { box, threadId, limit });
        return jsonResponse(200, { messages });
      }

      const msgAckMatch = /^\/messages\/([^/]+)\/ack$/.exec(subPath);
      if (msgAckMatch && method === "POST") {
        const msgId = decodeSegment(msgAckMatch[1] ?? "");
        if (!msgId) return jsonResponse(400, { error: "Invalid message id" });
        const acked = await flair.ackMessage(caller, msgId);
        if (!acked)
          return jsonResponse(404, { error: "Message not found or not addressed to you" });
        return jsonResponse(200, { message: acked });
      }

      // ─── OrgEvents & Workspaces ────────────────────────────────────────────
      if (subPath === "/events" && method === "GET") {
        const kind = parsed.searchParams.get("kind")?.trim() || undefined;
        const authorId = parsed.searchParams.get("authorId")?.trim() || undefined;
        const scope = parsed.searchParams.get("scope")?.trim() || undefined;
        const entity = parsed.searchParams.get("entity")?.trim() || undefined;
        const limit = clampLimit(parsed.searchParams.get("limit"), 80, 200);
        const events = await flair.listEvents(caller, { kind, authorId, scope, entity, limit });
        return jsonResponse(200, { events });
      }

      if (subPath === "/events" && method === "POST") {
        const body = parseJsonBody(req, config.maxBodyBytes);
        if (!body.ok) return jsonResponse(body.status, { error: body.error, code: "invalid_body" });
        if (body.data.authorId !== undefined && body.data.authorId !== caller.id) {
          return jsonResponse(403, {
            error: "Cannot forge event authorId",
            code: "forged_authorship",
          });
        }

        const kindRes = sanitizeBoundedString(body.data.kind, { maxLen: 64, required: true });
        if (!kindRes.ok || !VALID_EVENT_KIND.test(kindRes.value)) {
          return jsonResponse(400, { error: "Invalid event kind" });
        }
        const summaryRes = sanitizeBoundedString(body.data.summary, {
          maxLen: 500,
          required: true,
        });
        if (!summaryRes.ok) return jsonResponse(400, { error: `summary: ${summaryRes.error}` });

        const detailRes = sanitizeBoundedString(body.data.detail, {
          maxLen: 4_000,
          multiline: true,
        });
        if (!detailRes.ok) return jsonResponse(400, { error: `detail: ${detailRes.error}` });

        const scopeRes = sanitizeBoundedString(body.data.scope, { maxLen: 120 });
        if (!scopeRes.ok) return jsonResponse(400, { error: `scope: ${scopeRes.error}` });

        const refIdRes = sanitizeBoundedString(body.data.refId, { maxLen: 160 });
        if (!refIdRes.ok) return jsonResponse(400, { error: `refId: ${refIdRes.error}` });

        const targetIds = sanitizeStringArray(body.data.targetIds, {
          maxItems: 25,
          maxItemLen: 64,
        });
        if (!targetIds.ok) return jsonResponse(400, { error: `targetIds: ${targetIds.error}` });

        const entities = sanitizeStringArray(body.data.entities, {
          maxItems: 25,
          maxItemLen: 120,
        });
        if (!entities.ok) return jsonResponse(400, { error: `entities: ${entities.error}` });

        const created = await flair.createEvent(caller, {
          kind: kindRes.value,
          summary: summaryRes.value,
          detail: detailRes.value || undefined,
          scope: scopeRes.value || undefined,
          refId: refIdRes.value || undefined,
          targetIds: targetIds.value,
          entities: entities.value,
        });
        return jsonResponse(201, { event: created });
      }

      if (subPath === "/workspaces" && method === "GET") {
        const agentId = parsed.searchParams.get("agentId")?.trim() || undefined;
        const phase = parsed.searchParams.get("phase")?.trim() || undefined;
        const limit = clampLimit(parsed.searchParams.get("limit"), 60, 200);
        const workspaces = await flair.listWorkspaces(caller, { agentId, phase, limit });
        return jsonResponse(200, { workspaces });
      }

      // ─── Federation & Instance Ops (Admin only) ────────────────────────────
      if (subPath === "/ops/federation" && method === "GET") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const data = await flair.getFederationOverview(caller);
        return jsonResponse(200, data);
      }

      if (subPath === "/ops/instance" && method === "GET") {
        const denied = requireAdmin(caller);
        if (denied) return denied;
        const data = await flair.getInstanceOverview(caller);
        return jsonResponse(200, data);
      }

      // ─── Progressive Adapter Seam: /api/adapters/:id/* ─────────────────────
      const adapterMatch = /^\/adapters\/([^/]+)(\/.*)?$/.exec(subPath);
      if (adapterMatch) {
        const adapterId = decodeSegment(adapterMatch[1] ?? "");
        const adapter = adapterId ? adapters.get(adapterId) : undefined;
        if (!adapter) {
          return jsonResponse(404, { error: "Adapter not found", code: "adapter_not_found" });
        }
        const active = await adapters.isAdapterActive(adapter);
        if (!active) {
          return jsonResponse(404, { error: "Adapter inactive", code: "adapter_inactive" });
        }
        const adapterSubPath = adapterMatch[2] || "/";
        const response = await adapter.handle(adapterSubPath, req, caller);
        if (response) return response;
      }

      return jsonResponse(404, { error: "API route not found", code: "not_found" });
    } catch (err) {
      if (err instanceof ConsoleActionError) {
        return jsonResponse(err.status, { error: err.message, code: err.code });
      }
      // Never leak raw error stacks or internal database details to HTTP callers.
      return jsonResponse(500, {
        error: "Internal console error",
        code: "internal_error",
      });
    }
  };
}

export class ConsoleActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ConsoleActionError";
    this.status = status;
    this.code = code;
  }
}
