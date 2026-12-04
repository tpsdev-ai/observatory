import { randomBytes, randomUUID } from "node:crypto";
import { Flair, type FlairServer } from "@tpsdev-ai/flair";
import type { ObservatoryConfig } from "../core/config.js";
import { projectPresence, type RawPresenceRow } from "../core/presence.js";
import { ConsoleActionError } from "../core/router.js";
import type {
  AgentDto,
  CapabilitiesDto,
  ConsolePrincipal,
  CreateAgentInput,
  CreateEventInput,
  CreateMemoryInput,
  CredentialDto,
  EventQueryParams,
  FederationRetryDto,
  FlairGateway,
  InstanceDto,
  LinkIdpInput,
  MemoryCandidateDto,
  MemoryDto,
  MemoryQueryParams,
  MessageDto,
  MessageQueryParams,
  OrgEventDto,
  PeerDto,
  PresenceDto,
  PrincipalStatus,
  RawAgentRecord,
  RawCredentialRecord,
  RecallInput,
  RelationshipDto,
  SkillAssignmentDto,
  SoulEntryDto,
  SyncLogDto,
  UpdateCredentialInput,
  UpdateMemoryInput,
  WorkspaceQueryParams,
  WorkspaceStateDto,
} from "../core/types.js";
import {
  buildFlairAdminContext,
  buildFlairContextForPrincipal,
  type FlairCallContext,
  internalContext,
  openCollectionResource,
} from "./context.js";
import {
  projectAgent,
  projectCredential,
  projectFederationRetry,
  projectInstance,
  projectMemory,
  projectMemoryCandidate,
  projectMessage,
  projectOrgEvent,
  projectPeer,
  projectRelationship,
  projectSkillAssignment,
  projectSoulEntry,
  projectSyncLog,
  projectWorkspaceState,
} from "./dto.js";

type LooseRecord = Record<string, unknown>;

export interface FlairSearchCondition {
  readonly attribute?: string;
  readonly comparator?: string;
  readonly value?: unknown;
  readonly search_attribute?: string;
  readonly search_type?: string;
  readonly search_value?: unknown;
}

export interface FlairSearchSort {
  readonly attribute: string;
  readonly descending?: boolean;
}

export interface FlairSearchQuery {
  readonly conditions?: readonly FlairSearchCondition[];
  readonly operator?: "and" | "or";
  readonly sort?: FlairSearchSort;
  readonly limit?: number;
}

export interface FlairResourceClassLike {
  new (
    target?: unknown,
    context?: FlairCallContext,
  ): {
    get?(target?: unknown): Promise<unknown> | unknown;
    search?(query?: unknown): Promise<unknown> | unknown;
    post?(body?: unknown, context?: unknown): Promise<unknown> | unknown;
    put?(body?: unknown, context?: unknown): Promise<unknown> | unknown;
    patch?(body?: unknown, context?: unknown): Promise<unknown> | unknown;
    delete?(target?: unknown, context?: unknown): Promise<unknown> | unknown;
  };
  get?(target?: unknown, context?: FlairCallContext): Promise<unknown> | unknown;
  search?(query?: unknown, context?: FlairCallContext): Promise<unknown> | unknown;
  post?(body?: unknown, context?: FlairCallContext): Promise<unknown> | unknown;
  put?(record?: unknown, context?: FlairCallContext): Promise<unknown> | unknown;
  patch?(id: string, changes: LooseRecord, context?: FlairCallContext): Promise<unknown> | unknown;
  delete?(id: string, context?: FlairCallContext): Promise<unknown> | unknown;
  getRecordCount?(options?: {
    readonly exactCount?: boolean;
  }): Promise<{ readonly recordCount?: number } | number>;
  getResource?(
    target: unknown,
    context: FlairCallContext,
    options?: { readonly isCollection?: boolean; readonly method?: string },
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

/**
 * SyncLog is the only Flair federation audit table without a registered Flair
 * resource class in @tpsdev-ai/flair 0.63.1. Read-only access for admin ops only.
 */
export interface SyncLogReadOnlyTable {
  search(query?: unknown): AsyncIterable<LooseRecord> | Iterable<LooseRecord>;
}

export interface HarperFlairGatewayDeps {
  readonly server: FlairServer;
  readonly config: ObservatoryConfig;
  readonly getSyncLogTable?: () => SyncLogReadOnlyTable | undefined;
  readonly now?: () => number;
}

interface UnwrappedFailure {
  readonly __flairFailure: true;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

function isUnwrappedFailure(v: unknown): v is UnwrappedFailure {
  return Boolean(v && typeof v === "object" && (v as UnwrappedFailure).__flairFailure === true);
}

function isResponseLike(v: unknown): v is Response {
  return Boolean(
    v &&
      typeof v === "object" &&
      typeof (v as Response).json === "function" &&
      "status" in (v as Response),
  );
}

async function unwrapValue(raw: unknown): Promise<unknown> {
  if (isResponseLike(raw)) {
    const status = typeof raw.status === "number" ? raw.status : 500;
    let body: LooseRecord | null = null;
    try {
      const parsed = await raw.json();
      if (parsed && typeof parsed === "object") body = parsed as LooseRecord;
    } catch {
      body = null;
    }
    if (status >= 200 && status < 300) {
      return body ?? {};
    }
    const errCode =
      typeof body?.error === "string" && body.error.trim()
        ? body.error.trim()
        : `flair_http_${status}`;
    const errMsg =
      typeof body?.message === "string" && body.message.trim() ? body.message.trim() : errCode;
    return {
      __flairFailure: true,
      status,
      code: errCode,
      message: errMsg,
    } satisfies UnwrappedFailure;
  }

  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "error" in raw &&
    typeof (raw as LooseRecord).status === "number" &&
    ((raw as LooseRecord).status as number) >= 400
  ) {
    const rec = raw as LooseRecord;
    const status = rec.status as number;
    const code = typeof rec.error === "string" ? rec.error : `flair_http_${status}`;
    const message = typeof rec.message === "string" ? rec.message : code;
    return {
      __flairFailure: true,
      status,
      code,
      message,
    } satisfies UnwrappedFailure;
  }

  return raw;
}

async function runFlairCall<T = unknown>(fn: () => Promise<unknown> | unknown): Promise<T> {
  try {
    const raw = await fn();
    const unwrapped = await unwrapValue(raw);
    if (isUnwrappedFailure(unwrapped)) {
      throw new ConsoleActionError(unwrapped.status, unwrapped.code, unwrapped.message);
    }
    return unwrapped as T;
  } catch (err) {
    if (err instanceof ConsoleActionError) throw err;
    if (isResponseLike(err)) {
      const unwrapped = await unwrapValue(err);
      if (isUnwrappedFailure(unwrapped)) {
        throw new ConsoleActionError(unwrapped.status, unwrapped.code, unwrapped.message);
      }
    }
    if (err && typeof err === "object" && "statusCode" in err) {
      const status = Number((err as { statusCode?: unknown }).statusCode);
      if (Number.isFinite(status) && status >= 400 && status < 600) {
        const message = err instanceof Error ? err.message : "Flair request refused";
        const code =
          typeof (err as { code?: unknown }).code === "string"
            ? String((err as { code?: unknown }).code)
            : `flair_http_${status}`;
        throw new ConsoleActionError(status, code, message);
      }
    }
    throw err;
  }
}

async function collectRows(source: unknown, maxRows?: number): Promise<LooseRecord[]> {
  if (!source) return [];
  const unwrapped = await unwrapValue(source);
  if (isUnwrappedFailure(unwrapped)) {
    throw new ConsoleActionError(unwrapped.status, unwrapped.code, unwrapped.message);
  }
  if (Array.isArray(unwrapped)) {
    const filtered = unwrapped.filter((r): r is LooseRecord => Boolean(r && typeof r === "object"));
    return maxRows !== undefined ? filtered.slice(0, maxRows) : filtered;
  }
  const rows: LooseRecord[] = [];
  if (unwrapped && typeof unwrapped === "object" && Symbol.asyncIterator in unwrapped) {
    for await (const row of unwrapped as AsyncIterable<unknown>) {
      if (row && typeof row === "object") rows.push(row as LooseRecord);
      if (maxRows !== undefined && rows.length >= maxRows) break;
    }
    return rows;
  }
  if (unwrapped && typeof unwrapped === "object" && Symbol.iterator in unwrapped) {
    for (const row of unwrapped as Iterable<unknown>) {
      if (row && typeof row === "object") rows.push(row as LooseRecord);
      if (maxRows !== undefined && rows.length >= maxRows) break;
    }
    return rows;
  }
  return rows;
}

function compareIsoDesc(a?: string, b?: string): number {
  return (b ?? "").localeCompare(a ?? "");
}

function lookupResourceClass(
  server: FlairServer,
  name: string,
): FlairResourceClassLike | undefined {
  const entry = server.resources?.get?.(name) ?? server.resources?.getMatch?.(name);
  if (!entry) return undefined;
  if (typeof entry === "function") return entry as unknown as FlairResourceClassLike;
  if (typeof entry === "object" && "Resource" in entry && entry.Resource) {
    return entry.Resource as FlairResourceClassLike;
  }
  return undefined;
}

/**
 * Co-hosted Harper Flair gateway backed directly by `@tpsdev-ai/flair`.
 *
 * Security & integration invariants:
 *  - Every read and write is routed through Flair's own resources (via `new Flair(server)`
 *    and `@tpsdev-ai/flair`'s `agentContext` / `adminContext` / `collectionResource`) as
 *    the verified caller.
 *  - Zero raw `databases.flair.*.put()` or `delete()` calls.
 *  - Zero `super_user` context fabrication.
 *  - Uses indexed lookups (`idpSubject`, `principalId`, `agentId`, `authorId`) instead of
 *    2,000-row table scans.
 *  - All outputs pass through allowlist DTO projectors so hashes/tokens/keys never leak.
 */
export class HarperFlairGateway implements FlairGateway {
  readonly #deps: HarperFlairGatewayDeps;
  readonly #flair: Flair;

  constructor(deps: HarperFlairGatewayDeps) {
    this.#deps = deps;
    this.#flair = new Flair(deps.server);
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #getResource(name: string): FlairResourceClassLike | undefined {
    return lookupResourceClass(this.#deps.server, name);
  }

  #requireResource(name: string): FlairResourceClassLike {
    const Cls = this.#getResource(name);
    if (!Cls) {
      throw new ConsoleActionError(
        503,
        "flair_resource_unavailable",
        `Flair resource "${name}" is not loaded in this Harper instance`,
      );
    }
    return Cls;
  }

  async #resourceGet(name: string, id: string, ctx: FlairCallContext): Promise<LooseRecord | null> {
    const Cls = this.#requireResource(name);
    try {
      const raw =
        typeof Cls.get === "function"
          ? await Cls.get(id, ctx)
          : await new Cls(undefined, ctx).get?.(id);
      const unwrapped = await unwrapValue(raw);
      if (isUnwrappedFailure(unwrapped)) {
        if (unwrapped.status === 404) return null;
        throw new ConsoleActionError(unwrapped.status, unwrapped.code, unwrapped.message);
      }
      if (!unwrapped || typeof unwrapped !== "object" || Array.isArray(unwrapped)) {
        return null;
      }
      return unwrapped as LooseRecord;
    } catch (err) {
      if (err instanceof ConsoleActionError) throw err;
      if (isResponseLike(err)) {
        const unwrapped = await unwrapValue(err);
        if (isUnwrappedFailure(unwrapped)) {
          if (unwrapped.status === 404) return null;
          throw new ConsoleActionError(unwrapped.status, unwrapped.code, unwrapped.message);
        }
      }
      throw err;
    }
  }

  async #resourceSearch(
    name: string,
    ctx: FlairCallContext,
    query?: FlairSearchQuery,
    maxRows?: number,
  ): Promise<LooseRecord[]> {
    const Cls = this.#getResource(name);
    if (!Cls) return [];
    const source = await runFlairCall(() => {
      if (typeof Cls.search === "function") {
        return query ? Cls.search(query, ctx) : Cls.search(undefined, ctx);
      }
      const inst = new Cls(undefined, ctx);
      if (typeof inst.search === "function") {
        return query ? inst.search(query) : inst.search();
      }
      return [];
    });
    return collectRows(source, maxRows);
  }

  async #resourceCreate(
    name: string,
    ctx: FlairCallContext,
    body: LooseRecord,
  ): Promise<LooseRecord> {
    const Cls = this.#requireResource(name);
    const result = await runFlairCall<unknown>(async () => {
      if (typeof Cls.getResource === "function") {
        const handle = await openCollectionResource<{
          post?: (b: LooseRecord, c?: unknown) => Promise<unknown> | unknown;
        }>(Cls, ctx);
        if (handle && typeof handle.post === "function") {
          return handle.post(body, ctx);
        }
      }
      const inst = new Cls(undefined, ctx);
      if (typeof inst.post === "function") {
        return inst.post(body, ctx);
      }
      throw new ConsoleActionError(
        503,
        "flair_resource_unavailable",
        `Flair resource "${name}" does not expose post()`,
      );
    });
    return result && typeof result === "object" && !Array.isArray(result)
      ? (result as LooseRecord)
      : {};
  }

  async #resourcePostAction(
    name: string,
    ctx: FlairCallContext,
    body: LooseRecord,
  ): Promise<LooseRecord> {
    const Cls = this.#requireResource(name);
    const result = await runFlairCall<unknown>(() => {
      const inst = new Cls(undefined, ctx);
      if (typeof inst.post !== "function") {
        throw new ConsoleActionError(
          503,
          "flair_resource_unavailable",
          `Flair action resource "${name}" does not expose post()`,
        );
      }
      return inst.post(body, ctx);
    });
    return result && typeof result === "object" && !Array.isArray(result)
      ? (result as LooseRecord)
      : {};
  }

  async #resourcePatch(
    name: string,
    id: string,
    changes: LooseRecord,
    ctx: FlairCallContext,
  ): Promise<unknown> {
    const Cls = this.#requireResource(name);
    return runFlairCall(() => {
      if (typeof Cls.patch === "function") {
        return Cls.patch(id, changes, ctx);
      }
      throw new ConsoleActionError(
        503,
        "flair_resource_unavailable",
        `Flair resource "${name}" does not expose patch()`,
      );
    });
  }

  async #resourceDelete(name: string, id: string, ctx: FlairCallContext): Promise<unknown> {
    const Cls = this.#requireResource(name);
    return runFlairCall(() => {
      if (typeof Cls.delete === "function") {
        return Cls.delete(id, ctx);
      }
      throw new ConsoleActionError(
        503,
        "flair_resource_unavailable",
        `Flair resource "${name}" does not expose delete()`,
      );
    });
  }

  async #resourceCount(name: string, ctx: FlairCallContext): Promise<number> {
    const Cls = this.#getResource(name);
    if (!Cls) return 0;
    if (typeof Cls.getRecordCount === "function") {
      const res = await runFlairCall<unknown>(() => Cls.getRecordCount?.({ exactCount: false }));
      if (typeof res === "number" && Number.isFinite(res)) return res;
      if (
        res &&
        typeof res === "object" &&
        typeof (res as { recordCount?: unknown }).recordCount === "number"
      ) {
        return (res as { recordCount: number }).recordCount;
      }
    }
    const rows = await this.#resourceSearch(name, ctx, { limit: 1000 });
    return rows.length;
  }

  // ─── Pre-auth identity resolution (indexed lookup; never 2,000-row scan) ──

  async findIdpCredentials(
    provider: string,
    subject: string,
  ): Promise<readonly RawCredentialRecord[]> {
    if (provider.length === 0 || provider.trim().length === 0 || subject.length === 0) return [];

    // Exact verbatim indexed lookup on `kind` + `idpSubject` + `idpProvider` matching Flair XAA.ts.
    this.#requireResource("Credential");
    const rows = await this.#resourceSearch("Credential", internalContext(), {
      operator: "and",
      conditions: [
        { attribute: "kind", comparator: "equals", value: "idp" },
        { attribute: "idpSubject", comparator: "equals", value: subject },
        { attribute: "idpProvider", comparator: "equals", value: provider },
      ],
      limit: 50,
    });

    return rows.filter(
      (row) =>
        row.kind === "idp" &&
        typeof row.idpSubject === "string" &&
        row.idpSubject === subject &&
        typeof row.idpProvider === "string" &&
        row.idpProvider.length > 0 &&
        row.idpProvider === provider,
    ) as readonly RawCredentialRecord[];
  }

  async getAgent(agentId: string): Promise<RawAgentRecord | null> {
    const row = await this.#resourceGet("Agent", agentId, internalContext());
    return row ? (row as RawAgentRecord) : null;
  }

  // ─── Capabilities ─────────────────────────────────────────────────────────

  async probeCapabilities(): Promise<CapabilitiesDto["flair"]> {
    const hasAgent = Boolean(this.#getResource("Agent"));
    return {
      available: hasAgent,
      semanticSearch: Boolean(this.#getResource("SemanticSearch")),
      relayMessaging: Boolean(this.#getResource("Message")),
      browserSigningSupported: false, // Phase 2: browser WebCrypto Ed25519 signing seam
      federation: Boolean(this.#getResource("Peer") || this.#getResource("Instance")),
      memoryCandidates: Boolean(this.#getResource("MemoryCandidate")),
      workspaces: Boolean(this.#getResource("WorkspaceState")),
      skills: Boolean(this.#getResource("OrgSkillAssignment")),
    };
  }

  // ─── Agents / Principals ──────────────────────────────────────────────────

  async listAgents(caller: ConsolePrincipal): Promise<readonly AgentDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const rows = await this.#resourceSearch("Agent", ctx, { limit: 500 });
    return rows
      .map(projectAgent)
      .filter((a): a is AgentDto => a !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getAgentDetail(caller: ConsolePrincipal, agentId: string) {
    const ctx = buildFlairContextForPrincipal(caller);
    const rawAgent = await this.#resourceGet("Agent", agentId, ctx);
    if (!rawAgent) return null;
    const baseAgent = projectAgent(rawAgent);
    if (!baseAgent) return null;

    // Non-admins cannot read another principal's owner-only Credential, Relationship,
    // or WorkspaceState records. Skipping those queries upfront avoids masking genuine
    // Flair/storage errors with `.catch(() => [])`.
    const canReadOwnerScoped = caller.admin || agentId === caller.id;

    const [presenceList, credRows, relRows, eventRows, wsRows] = await Promise.all([
      this.listPresence(caller),
      canReadOwnerScoped
        ? this.#resourceSearch("Credential", ctx, {
            conditions: [{ attribute: "principalId", comparator: "equals", value: agentId }],
            limit: 100,
          })
        : Promise.resolve<LooseRecord[]>([]),
      canReadOwnerScoped
        ? this.#resourceSearch("Relationship", ctx, {
            conditions: [{ attribute: "agentId", comparator: "equals", value: agentId }],
            sort: { attribute: "createdAt", descending: true },
            limit: 100,
          })
        : Promise.resolve<LooseRecord[]>([]),
      this.#resourceSearch("OrgEvent", ctx, {
        conditions: [{ attribute: "authorId", comparator: "equals", value: agentId }],
        sort: { attribute: "createdAt", descending: true },
        limit: 20,
      }),
      canReadOwnerScoped
        ? this.#resourceSearch("WorkspaceState", ctx, {
            conditions: [{ attribute: "agentId", comparator: "equals", value: agentId }],
            sort: { attribute: "timestamp", descending: true },
            limit: 10,
          })
        : Promise.resolve<LooseRecord[]>([]),
    ]);

    const presence = presenceList.find((p) => p.agentId === agentId);

    const credentials = credRows
      .filter((c) => c.principalId === agentId)
      .map(projectCredential)
      .filter((c): c is CredentialDto => c !== null);

    const relationships = relRows
      .filter((r) => caller.admin || r.agentId === caller.id)
      .map(projectRelationship)
      .filter((r): r is RelationshipDto => r !== null);

    const recentEvents = eventRows
      .filter((e) => e.authorId === agentId)
      .map(projectOrgEvent)
      .filter((e): e is OrgEventDto => e !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
      .slice(0, 20);

    const workspaces = wsRows
      .filter((w) => w.agentId === agentId && (caller.admin || w.agentId === caller.id))
      .map(projectWorkspaceState)
      .filter((w): w is WorkspaceStateDto => w !== null)
      .sort((a, b) => compareIsoDesc(a.timestamp ?? a.createdAt, b.timestamp ?? b.createdAt))
      .slice(0, 10);

    return {
      agent: { ...baseAgent, presence },
      credentials,
      relationships,
      recentEvents,
      workspaces,
    };
  }

  async createAgent(caller: ConsolePrincipal, input: CreateAgentInput): Promise<AgentDto> {
    const ctx = buildFlairAdminContext(caller);
    const existing = await this.#resourceGet("Agent", input.id, ctx);
    if (existing) {
      throw new ConsoleActionError(
        409,
        "principal_exists",
        `Principal "${input.id}" already exists`,
      );
    }

    const nowIso = new Date(this.#now()).toISOString();
    const record: LooseRecord = {
      id: input.id,
      name: input.name,
      displayName: input.displayName ?? input.name,
      kind: input.kind,
      type: input.kind,
      // Align with Flair's reconcileAdminFields: admin role is authoritative.
      role: input.admin ? "admin" : input.role,
      status: "active",
      admin: input.admin,
      runtime: input.runtime ?? "headless",
      publicKey: input.publicKey || "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.#resourceCreate("Agent", ctx, record);

    // Strictly read back persisted row; never fall back to local record on missing row.
    const saved = await this.#resourceGet("Agent", input.id, ctx);
    const projected = saved ? projectAgent(saved) : null;
    if (!projected) {
      throw new ConsoleActionError(500, "agent_create_failed", "Failed to read created principal");
    }
    return projected;
  }

  async setAgentStatus(
    caller: ConsolePrincipal,
    agentId: string,
    status: PrincipalStatus,
  ): Promise<AgentDto | null> {
    const ctx = buildFlairAdminContext(caller);
    const existing = await this.#resourceGet("Agent", agentId, ctx);
    if (!existing) return null;
    await this.#resourcePatch(
      "Agent",
      agentId,
      {
        status,
        updatedAt: new Date(this.#now()).toISOString(),
      },
      ctx,
    );
    const saved = await this.#resourceGet("Agent", agentId, ctx);
    return saved ? projectAgent(saved) : null;
  }

  // ─── Presence ─────────────────────────────────────────────────────────────

  async listPresence(caller: ConsolePrincipal): Promise<readonly PresenceDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const Cls = this.#getResource("Presence");
    if (!Cls) return [];

    // Flair's Presence resource exposes roster rows via search() or get().
    let rows: LooseRecord[] = [];
    if (typeof Cls.search === "function") {
      rows = await this.#resourceSearch("Presence", ctx);
    } else {
      const raw = await runFlairCall(() => new Cls(undefined, ctx).get?.());
      rows = await collectRows(raw);
    }

    const nowMs = this.#now();
    return rows
      .map((row) => {
        const normalized: RawPresenceRow = {
          ...(row as RawPresenceRow),
          agentId:
            typeof row.agentId === "string"
              ? row.agentId
              : typeof row.id === "string"
                ? row.id
                : undefined,
        };
        return projectPresence(normalized, nowMs, this.#deps.config);
      })
      .filter((p): p is PresenceDto => p !== null)
      .sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  // ─── Credentials ──────────────────────────────────────────────────────────

  async listCredentials(
    caller: ConsolePrincipal,
    principalId?: string,
  ): Promise<readonly CredentialDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const effectiveOwner = caller.admin ? principalId : caller.id;
    const query: FlairSearchQuery = effectiveOwner
      ? {
          conditions: [{ attribute: "principalId", comparator: "equals", value: effectiveOwner }],
          limit: 200,
        }
      : { limit: 200 };
    const rows = await this.#resourceSearch("Credential", ctx, query);
    return rows
      .filter((row) => !effectiveOwner || row.principalId === effectiveOwner)
      .map(projectCredential)
      .filter((c): c is CredentialDto => c !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt));
  }

  async linkIdpCredential(caller: ConsolePrincipal, input: LinkIdpInput): Promise<CredentialDto> {
    const ctx = buildFlairAdminContext(caller);
    const target = await this.#resourceGet("Agent", input.principalId, ctx);
    if (!target) {
      throw new ConsoleActionError(
        404,
        "principal_not_found",
        `Principal "${input.principalId}" does not exist`,
      );
    }

    // Preserve provider config ID and subject verbatim (matching Flair resources/XAA.ts).
    const provider = input.idpProvider;
    const subject = input.idpSubject;

    // Refuse creating a conflicting active mapping for the exact (idpProvider, idpSubject)
    // pointing to a different principal.
    const existingMappings = await this.#resourceSearch("Credential", ctx, {
      operator: "and",
      conditions: [
        { attribute: "kind", comparator: "equals", value: "idp" },
        { attribute: "idpSubject", comparator: "equals", value: subject },
        { attribute: "idpProvider", comparator: "equals", value: provider },
      ],
      limit: 50,
    });
    const conflicting = existingMappings.find(
      (c) =>
        c.status === "active" &&
        c.idpProvider === provider &&
        c.idpSubject === subject &&
        c.principalId !== input.principalId,
    );
    if (conflicting) {
      throw new ConsoleActionError(
        409,
        "conflicting_idp_mapping",
        `Identity "${provider}:${subject}" is already actively mapped to another principal`,
      );
    }

    const nowIso = new Date(this.#now()).toISOString();
    const provSlug = provider.replace(/[^a-zA-Z0-9_-]/g, "") || "idp";
    const id = `cred_idp_${provSlug}_${randomBytes(6).toString("hex")}`;
    const record: LooseRecord = {
      id,
      principalId: input.principalId,
      kind: "idp",
      label: input.label ?? `${provider}:${subject}`,
      status: "active",
      idpProvider: provider,
      idpSubject: subject,
      idpEmail: input.idpEmail,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.#resourceCreate("Credential", ctx, record);
    const saved = await this.#resourceGet("Credential", id, ctx);
    const projected = saved ? projectCredential(saved) : null;
    if (!projected) {
      throw new ConsoleActionError(
        500,
        "credential_create_failed",
        "Failed to read created credential",
      );
    }
    return projected;
  }

  async updateCredential(
    caller: ConsolePrincipal,
    credentialId: string,
    input: UpdateCredentialInput,
  ): Promise<CredentialDto | null> {
    const ctx = buildFlairContextForPrincipal(caller);
    const existing = await this.#resourceGet("Credential", credentialId, ctx);
    if (!existing) return null;

    // Atomic partial patch via Flair's Credential.patch(): sends ONLY the requested
    // fields so a label-only update cannot clobber a concurrent revocation, and Flair
    // runs owner + idp_mapping_admin_only + stored_row_changed conflict checks.
    const changes: LooseRecord = {
      updatedAt: new Date(this.#now()).toISOString(),
    };
    if (input.label !== undefined) changes.label = input.label;
    if (input.status !== undefined) changes.status = input.status;

    await this.#resourcePatch("Credential", credentialId, changes, ctx);
    const saved = await this.#resourceGet("Credential", credentialId, ctx);
    return saved ? projectCredential(saved) : null;
  }

  async deleteCredential(caller: ConsolePrincipal, credentialId: string): Promise<boolean> {
    const ctx = buildFlairContextForPrincipal(caller);
    const existing = await this.#resourceGet("Credential", credentialId, ctx);
    if (!existing) return false;
    await this.#resourceDelete("Credential", credentialId, ctx);
    return true;
  }

  // ─── Memories & Semantic Recall (via @tpsdev-ai/flair facade + resources) ─

  async listMemories(
    caller: ConsolePrincipal,
    params: MemoryQueryParams,
  ): Promise<readonly MemoryDto[]> {
    const fetchLimit =
      params.q || params.visibility || !params.includeArchived
        ? Math.min(params.limit * 4, 200)
        : params.limit;
    let rows: LooseRecord[];
    if (!caller.admin) {
      // Non-admin callers read through Flair's official `flair.as(caller.id).memory.search`
      // with an explicit upper limit so whole tables are never scanned.
      const handle = this.#flair.as(caller.id);
      rows = (await runFlairCall(() =>
        handle.memory.search({
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.durability ? { durability: params.durability } : {}),
          ...(params.tag ? { tags: [params.tag] } : {}),
          limit: fetchLimit,
        }),
      )) as LooseRecord[];
    } else {
      const ctx = buildFlairAdminContext(caller);
      const conditions: FlairSearchCondition[] = [];
      if (params.agentId) {
        conditions.push({ attribute: "agentId", comparator: "equals", value: params.agentId });
      }
      if (params.durability) {
        conditions.push({
          attribute: "durability",
          comparator: "equals",
          value: params.durability,
        });
      }
      if (params.tag) {
        conditions.push({ attribute: "tags", comparator: "contains", value: params.tag });
      }
      if (!params.includeArchived) {
        conditions.push({ attribute: "archived", comparator: "equals", value: false });
      }
      const query: FlairSearchQuery = {
        ...(conditions.length > 0 ? { operator: "and", conditions } : {}),
        sort: { attribute: "createdAt", descending: true },
        limit: fetchLimit,
      };
      rows = await this.#resourceSearch("Memory", ctx, query);
    }

    const qLower = params.q?.toLowerCase();
    return rows
      .map(projectMemory)
      .filter((m): m is MemoryDto => m !== null)
      .filter((m) => {
        if (!params.includeArchived && m.archived) return false;
        if (params.agentId && m.agentId !== params.agentId) return false;
        if (params.visibility && m.visibility !== params.visibility) return false;
        if (params.durability && m.durability !== params.durability) return false;
        if (params.tag && !m.tags.includes(params.tag)) return false;
        if (qLower) {
          const hay = `${m.content} ${m.tags.join(" ")} ${m.agentId}`.toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      })
      .sort((a, b) => compareIsoDesc(a.updatedAt ?? a.createdAt, b.updatedAt ?? b.createdAt))
      .slice(0, params.limit);
  }

  async recallMemories(
    caller: ConsolePrincipal,
    input: RecallInput,
  ): Promise<readonly MemoryDto[]> {
    let rawHits: unknown;
    if (!caller.admin) {
      // Official `@tpsdev-ai/flair` in-process recall API.
      const handle = this.#flair.as(caller.id);
      rawHits = await runFlairCall(() =>
        handle.recall(input.query, {
          limit: input.limit,
          ...(input.tag ? { tag: input.tag } : {}),
        }),
      );
    } else {
      const ctx = buildFlairAdminContext(caller);
      const res = await this.#resourcePostAction("SemanticSearch", ctx, {
        q: input.query,
        limit: input.limit,
        ...(input.tag ? { tag: input.tag } : {}),
      });
      rawHits = Array.isArray(res) ? res : res.results;
    }

    const list = Array.isArray(rawHits) ? rawHits : [];
    return list
      .filter((item): item is LooseRecord => Boolean(item && typeof item === "object"))
      .map(projectMemory)
      .filter((m): m is MemoryDto => m !== null)
      .slice(0, input.limit);
  }

  async createMemory(caller: ConsolePrincipal, input: CreateMemoryInput): Promise<MemoryDto> {
    const id = `mem_${randomUUID()}`;
    let created: unknown;
    if (!caller.admin) {
      // Official `@tpsdev-ai/flair` in-process memory write API (runs redaction,
      // content safety, durability-keyed default visibility, embedding, provenance).
      const handle = this.#flair.as(caller.id);
      created = await runFlairCall(() =>
        handle.memory.write(input.content, {
          id,
          ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
          durability: input.durability,
          tags: [...input.tags],
        }),
      );
    } else {
      const ctx = buildFlairAdminContext(caller);
      created = await this.#resourceCreate("Memory", ctx, {
        id,
        agentId: caller.id,
        content: input.content,
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        durability: input.durability,
        tags: [...input.tags],
      });
    }

    if (created && typeof created === "object" && !Array.isArray(created)) {
      const direct = projectMemory(created as LooseRecord);
      if (direct) return direct;
    }

    const createdId =
      created &&
      typeof created === "object" &&
      typeof (created as LooseRecord).id === "string" &&
      (created as LooseRecord).id
        ? String((created as LooseRecord).id)
        : id;
    const saved = await this.#resourceGet(
      "Memory",
      createdId,
      buildFlairContextForPrincipal(caller),
    );
    const projected = saved ? projectMemory(saved) : null;
    if (!projected) {
      throw new ConsoleActionError(500, "memory_create_failed", "Failed to read created memory");
    }
    return projected;
  }

  async updateMemory(
    caller: ConsolePrincipal,
    memoryId: string,
    input: UpdateMemoryInput,
  ): Promise<MemoryDto | null> {
    const ctx = buildFlairContextForPrincipal(caller);
    const existing = await this.#resourceGet("Memory", memoryId, ctx);
    if (!existing) return null;

    const changes: LooseRecord = {};
    if (input.content !== undefined) changes.content = input.content;
    if (input.visibility !== undefined) changes.visibility = input.visibility;
    if (input.durability !== undefined) changes.durability = input.durability;
    if (input.tags !== undefined) changes.tags = [...input.tags];

    await this.#resourcePatch("Memory", memoryId, changes, ctx);
    const saved = await this.#resourceGet("Memory", memoryId, ctx);
    return saved ? projectMemory(saved) : null;
  }

  async archiveMemory(caller: ConsolePrincipal, memoryId: string): Promise<MemoryDto | null> {
    const ctx = buildFlairContextForPrincipal(caller);
    try {
      await this.#resourcePostAction("MemoryArchive", ctx, {
        id: memoryId,
        action: "basement",
      });
    } catch (err) {
      if (err instanceof ConsoleActionError && err.status === 404) {
        return null;
      }
      throw err;
    }
    const saved = await this.#resourceGet("Memory", memoryId, ctx);
    return saved ? projectMemory(saved) : null;
  }

  // ─── Memory Candidates (Flair MemoryCandidate + PromoteMemoryCandidate) ───

  async listMemoryCandidates(caller: ConsolePrincipal): Promise<readonly MemoryCandidateDto[]> {
    const ctx = buildFlairAdminContext(caller);
    const rows = await this.#resourceSearch("MemoryCandidate", ctx, {
      sort: { attribute: "generatedAt", descending: true },
      limit: 200,
    });
    return rows
      .map(projectMemoryCandidate)
      .filter((c): c is MemoryCandidateDto => c !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt));
  }

  async promoteMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
    rationale?: string,
  ): Promise<MemoryCandidateDto | null> {
    const ctx = buildFlairAdminContext(caller);
    const effectiveRationale =
      rationale && rationale.trim().length > 0
        ? rationale.trim()
        : "Approved via TPS Observatory console";

    try {
      await this.#resourcePostAction("PromoteMemoryCandidate", ctx, {
        candidateId,
        rationale: effectiveRationale,
        reviewerId: caller.id,
      });
    } catch (err) {
      if (err instanceof ConsoleActionError && err.status === 404) {
        return null;
      }
      throw err;
    }

    const saved = await this.#resourceGet("MemoryCandidate", candidateId, ctx);
    return saved ? projectMemoryCandidate(saved) : null;
  }

  async rejectMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
    rationale?: string,
  ): Promise<MemoryCandidateDto | null> {
    const ctx = buildFlairAdminContext(caller);
    const existing = await this.#resourceGet("MemoryCandidate", candidateId, ctx);
    if (!existing) return null;
    if (existing.status !== "pending") {
      throw new ConsoleActionError(409, "candidate_not_pending", "Candidate is not pending");
    }
    await this.#resourcePatch(
      "MemoryCandidate",
      candidateId,
      {
        status: "rejected",
        reviewerId: caller.id,
        reviewRationale:
          rationale && rationale.trim().length > 0
            ? rationale.trim()
            : "Rejected via TPS Observatory console",
        decidedAt: new Date(this.#now()).toISOString(),
      },
      ctx,
    );
    const saved = await this.#resourceGet("MemoryCandidate", candidateId, ctx);
    return saved ? projectMemoryCandidate(saved) : null;
  }

  // ─── Soul & Skills (Read-only Soul per Flair soul-write-policy) ──────────

  async listSoul(caller: ConsolePrincipal, agentId?: string): Promise<readonly SoulEntryDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const query: FlairSearchQuery = agentId
      ? {
          conditions: [{ attribute: "agentId", comparator: "equals", value: agentId }],
          limit: 200,
        }
      : { limit: 200 };
    const rows = await this.#resourceSearch("Soul", ctx, query);
    return rows
      .map(projectSoulEntry)
      .filter((s): s is SoulEntryDto => s !== null)
      .filter((s) => !agentId || s.agentId === agentId)
      .sort((a, b) => `${a.agentId}:${a.key}`.localeCompare(`${b.agentId}:${b.key}`));
  }

  async listSkills(
    caller: ConsolePrincipal,
    agentId?: string,
  ): Promise<readonly SkillAssignmentDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const rows = await this.#resourceSearch("OrgSkillAssignment", ctx, { limit: 200 });
    return rows
      .map(projectSkillAssignment)
      .filter((s): s is SkillAssignmentDto => s !== null)
      .filter((s) => !agentId || s.agentId === agentId || s.agentId === "*");
  }

  // ─── Relay Mail (Flair Message + MessageAck) ──────────────────────────────

  async listMessages(
    caller: ConsolePrincipal,
    params: MessageQueryParams,
  ): Promise<readonly MessageDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const conditions: FlairSearchCondition[] = [];
    if (params.threadId) {
      conditions.push({ attribute: "threadId", comparator: "equals", value: params.threadId });
    }
    if (params.box === "inbox") {
      conditions.push({ attribute: "to", comparator: "equals", value: caller.id });
    } else if (params.box === "sent") {
      conditions.push({ attribute: "from", comparator: "equals", value: caller.id });
    } else if (params.box === "deadletter") {
      conditions.push({ attribute: "state", comparator: "equals", value: "failed" });
    }
    const fetchLimit = params.box === "inbox" ? Math.min(params.limit * 2, 200) : params.limit;
    const query: FlairSearchQuery = {
      ...(conditions.length > 0 ? { operator: "and", conditions } : {}),
      sort: { attribute: "createdAt", descending: true },
      limit: fetchLimit,
    };
    const rows = await this.#resourceSearch("Message", ctx, query);
    return rows
      .map(projectMessage)
      .filter((m): m is MessageDto => m !== null)
      .filter((m) => {
        if (params.threadId && m.threadId !== params.threadId) return false;
        if (params.box === "inbox") return m.to === caller.id && m.state !== "failed";
        if (params.box === "sent") return m.from === caller.id;
        if (params.box === "deadletter") return m.state === "failed";
        return true;
      })
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt) || b.seq - a.seq)
      .slice(0, params.limit);
  }

  async ackMessage(caller: ConsolePrincipal, messageId: string): Promise<MessageDto | null> {
    const ctx = buildFlairContextForPrincipal(caller);
    try {
      await this.#resourcePostAction("MessageAck", ctx, { id: messageId });
    } catch (err) {
      if (err instanceof ConsoleActionError && err.status === 404) {
        return null;
      }
      throw err;
    }
    const saved = await this.#resourceGet("Message", messageId, ctx);
    return saved ? projectMessage(saved) : null;
  }

  // ─── OrgEvents & Workspaces ───────────────────────────────────────────────

  async listEvents(
    caller: ConsolePrincipal,
    params: EventQueryParams,
  ): Promise<readonly OrgEventDto[]> {
    const ctx = buildFlairContextForPrincipal(caller);
    const conditions: FlairSearchCondition[] = [];
    if (params.kind) {
      conditions.push({ attribute: "kind", comparator: "equals", value: params.kind });
    }
    if (params.authorId) {
      conditions.push({ attribute: "authorId", comparator: "equals", value: params.authorId });
    }
    if (params.scope) {
      conditions.push({ attribute: "scope", comparator: "equals", value: params.scope });
    }
    if (params.entity) {
      conditions.push({ attribute: "entities", comparator: "contains", value: params.entity });
    }
    const query: FlairSearchQuery = {
      ...(conditions.length > 0 ? { operator: "and", conditions } : {}),
      sort: { attribute: "createdAt", descending: true },
      limit: params.limit,
    };
    const rows = await this.#resourceSearch("OrgEvent", ctx, query);
    return rows
      .map(projectOrgEvent)
      .filter((e): e is OrgEventDto => e !== null)
      .filter((e) => {
        if (params.kind && e.kind !== params.kind) return false;
        if (params.authorId && e.authorId !== params.authorId) return false;
        if (params.scope && e.scope !== params.scope) return false;
        if (params.entity && !e.entities.includes(params.entity)) return false;
        return true;
      })
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
      .slice(0, params.limit);
  }

  async createEvent(caller: ConsolePrincipal, input: CreateEventInput): Promise<OrgEventDto> {
    const ctx = buildFlairContextForPrincipal(caller);
    const id = `evt_${randomUUID()}`;
    const record: LooseRecord = {
      id,
      authorId: caller.id,
      kind: input.kind,
      summary: input.summary,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.refId ? { refId: input.refId } : {}),
      ...(input.targetIds?.length ? { targetIds: [...input.targetIds] } : {}),
      ...(input.entities?.length ? { entities: [...input.entities] } : {}),
    };

    const created = await this.#resourceCreate("OrgEvent", ctx, record);
    const direct = projectOrgEvent(created);
    if (direct) return direct;

    const saved = await this.#resourceGet("OrgEvent", id, ctx);
    const projected = saved ? projectOrgEvent(saved) : null;
    if (!projected) {
      throw new ConsoleActionError(500, "event_create_failed", "Failed to read created event");
    }
    return projected;
  }

  async listWorkspaces(
    caller: ConsolePrincipal,
    params: WorkspaceQueryParams,
  ): Promise<readonly WorkspaceStateDto[]> {
    // Routed through Flair's WorkspaceState resource as the caller: Flair enforces
    // owner-only reads for non-admin callers and unfiltered reads for admins.
    const ctx = buildFlairContextForPrincipal(caller);
    const conditions: FlairSearchCondition[] = [];
    if (params.agentId) {
      conditions.push({ attribute: "agentId", comparator: "equals", value: params.agentId });
    }
    if (params.phase) {
      conditions.push({ attribute: "phase", comparator: "equals", value: params.phase });
    }
    const query: FlairSearchQuery = {
      ...(conditions.length > 0 ? { operator: "and", conditions } : {}),
      sort: { attribute: "timestamp", descending: true },
      limit: params.limit,
    };
    const rows = await this.#resourceSearch("WorkspaceState", ctx, query);
    return rows
      .map(projectWorkspaceState)
      .filter((w): w is WorkspaceStateDto => w !== null)
      .filter((w) => {
        if (params.agentId && w.agentId !== params.agentId) return false;
        if (params.phase && w.phase !== params.phase) return false;
        return true;
      })
      .sort((a, b) => compareIsoDesc(a.timestamp ?? a.createdAt, b.timestamp ?? b.createdAt))
      .slice(0, params.limit);
  }

  // ─── Federation & Instance Ops (Admin only) ───────────────────────────────

  async getFederationOverview(caller: ConsolePrincipal) {
    const ctx = buildFlairAdminContext(caller);
    const syncTable = this.#deps.getSyncLogTable?.();
    const [instRows, peerRows, logRows, retryRows] = await Promise.all([
      this.#resourceSearch("Instance", ctx, { limit: 10 }),
      this.#resourceSearch("Peer", ctx, {
        sort: { attribute: "createdAt", descending: true },
        limit: 200,
      }),
      syncTable
        ? collectRows(
            syncTable.search({
              sort: { attribute: "createdAt", descending: true },
              limit: 60,
            }),
            60,
          )
        : Promise.resolve<LooseRecord[]>([]),
      this.#resourceSearch("FederationRetry", ctx, {
        sort: { attribute: "firstRefusedAt", descending: true },
        limit: 200,
      }),
    ]);

    const instance: InstanceDto | null = instRows[0] ? projectInstance(instRows[0]) : null;
    const peers = peerRows
      .map(projectPeer)
      .filter((p): p is PeerDto => p !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
    const syncLogs = logRows
      .map(projectSyncLog)
      .filter((s): s is SyncLogDto => s !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
      .slice(0, 60);
    const retries = retryRows
      .map(projectFederationRetry)
      .filter((r): r is FederationRetryDto => r !== null)
      .sort((a, b) =>
        compareIsoDesc(a.lastAttemptAt ?? a.firstRefusedAt, b.lastAttemptAt ?? b.firstRefusedAt),
      );

    return { instance, peers, syncLogs, retries };
  }

  async getInstanceOverview(caller: ConsolePrincipal) {
    const ctx = buildFlairAdminContext(caller);
    const [instRows, agentRows, memories, messages, deadLetterRows, events, peers] =
      await Promise.all([
        this.#resourceSearch("Instance", ctx, { limit: 10 }),
        this.#resourceSearch("Agent", ctx, { limit: 500 }),
        this.#resourceCount("Memory", ctx),
        this.#resourceCount("Message", ctx),
        this.#resourceSearch("Message", ctx, {
          conditions: [{ attribute: "state", comparator: "equals", value: "failed" }],
          limit: 1000,
        }),
        this.#resourceCount("OrgEvent", ctx),
        this.#resourceCount("Peer", ctx),
      ]);

    const agents = agentRows.map(projectAgent).filter((a): a is AgentDto => a !== null);

    return {
      instance: instRows[0] ? projectInstance(instRows[0]) : null,
      counts: {
        principals: agents.length,
        activePrincipals: agents.filter((a) => a.status === "active").length,
        humans: agents.filter((a) => a.kind === "human").length,
        agents: agents.filter((a) => a.kind === "agent").length,
        memories,
        messages,
        deadLetters: deadLetterRows.length,
        events,
        peers,
      },
    };
  }
}
