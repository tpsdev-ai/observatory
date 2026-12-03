import { randomBytes, randomUUID } from "node:crypto";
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
  type HarperResourceClassLike,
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

export interface HarperTableLike {
  get(id: string): Promise<LooseRecord | null | undefined> | LooseRecord | null | undefined;
  put(record: LooseRecord): Promise<unknown> | unknown;
  patch?(id: string, fields: LooseRecord): Promise<unknown> | unknown;
  delete?(id: string): Promise<unknown> | unknown;
  search(query?: unknown): AsyncIterable<LooseRecord> | Iterable<LooseRecord>;
}

export interface HarperFlairTables {
  readonly Agent?: HarperTableLike;
  readonly Credential?: HarperTableLike;
  readonly Presence?: HarperTableLike;
  readonly Memory?: HarperTableLike;
  readonly MemoryCandidate?: HarperTableLike;
  readonly Soul?: HarperTableLike;
  readonly OrgSkillAssignment?: HarperTableLike;
  readonly Relationship?: HarperTableLike;
  readonly Message?: HarperTableLike;
  readonly OrgEvent?: HarperTableLike;
  readonly WorkspaceState?: HarperTableLike;
  readonly Instance?: HarperTableLike;
  readonly Peer?: HarperTableLike;
  readonly SyncLog?: HarperTableLike;
  readonly FederationRetry?: HarperTableLike;
}

export interface HarperResourcesMapLike {
  get(name: string): HarperResourceClassLike | undefined;
  has?(name: string): boolean;
}

export interface HarperFlairGatewayDeps {
  readonly getTables: () => HarperFlairTables | undefined;
  readonly getResources?: () => HarperResourcesMapLike | undefined;
  readonly config: ObservatoryConfig;
  readonly now?: () => number;
}

async function scanTable(
  table: HarperTableLike | undefined,
  maxRows = 2000,
): Promise<LooseRecord[]> {
  if (!table || typeof table.search !== "function") return [];
  const rows: LooseRecord[] = [];
  const iter = table.search();
  if (Symbol.asyncIterator in Object(iter)) {
    for await (const row of iter as AsyncIterable<LooseRecord>) {
      if (row && typeof row === "object") rows.push(row);
      if (rows.length >= maxRows) break;
    }
  } else if (Symbol.iterator in Object(iter)) {
    for (const row of iter as Iterable<LooseRecord>) {
      if (row && typeof row === "object") rows.push(row);
      if (rows.length >= maxRows) break;
    }
  }
  return rows;
}

function compareIsoDesc(a?: string, b?: string): number {
  return (b ?? "").localeCompare(a ?? "");
}

function canReadMemory(caller: ConsolePrincipal, row: LooseRecord): boolean {
  if (caller.admin) return true;
  const vis = typeof row.visibility === "string" ? row.visibility : "org";
  if (vis === "private") {
    return row.agentId === caller.id;
  }
  return true;
}

function canMutateOwned(caller: ConsolePrincipal, ownerId: unknown): boolean {
  if (caller.admin) return true;
  return typeof ownerId === "string" && ownerId === caller.id;
}

function requireTable(
  tables: HarperFlairTables | undefined,
  name: keyof HarperFlairTables,
): HarperTableLike {
  const table = tables?.[name];
  if (!table) {
    throw new ConsoleActionError(
      503,
      "flair_table_unavailable",
      `Flair table "${name}" is not available`,
    );
  }
  return table;
}

/**
 * Co-hosted Harper Flair gateway.
 *
 * Security design:
 *  - Every operation accepts the verified ConsolePrincipal and explicitly enforces
 *    ownership, visibility, and admin boundaries before reading or writing.
 *  - Uses Flair's in-process SemanticSearch / Memory / OrgEvent resources when
 *    registered on `server.resources` (via runtime-guarded FlairCallContext),
 *    preserving Flair's embeddings, originator stamps, and validation.
 *  - All outputs pass through allowlist DTO projectors so hashes/tokens/keys never leak.
 */
export class HarperFlairGateway implements FlairGateway {
  readonly #deps: HarperFlairGatewayDeps;

  constructor(deps: HarperFlairGatewayDeps) {
    this.#deps = deps;
  }

  #tables(): HarperFlairTables | undefined {
    return this.#deps.getTables();
  }

  #resources(): HarperResourcesMapLike | undefined {
    return this.#deps.getResources?.();
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  async findIdpCredentials(
    provider: string,
    subject: string,
  ): Promise<readonly RawCredentialRecord[]> {
    const table = requireTable(this.#tables(), "Credential");
    const rows = await scanTable(table);
    const lowerProvider = provider.toLowerCase();
    return rows.filter((row) => {
      if (row.kind !== "idp") return false;
      if (String(row.idpSubject ?? "").trim() !== subject) return false;
      const rowProv = String(row.idpProvider ?? "")
        .trim()
        .toLowerCase();
      return !rowProv || !lowerProvider || rowProv === lowerProvider;
    }) as readonly RawCredentialRecord[];
  }

  async getAgent(agentId: string): Promise<RawAgentRecord | null> {
    const table = requireTable(this.#tables(), "Agent");
    const row = await table.get(agentId);
    if (!row || typeof row !== "object") return null;
    return row as RawAgentRecord;
  }

  async probeCapabilities(): Promise<CapabilitiesDto["flair"]> {
    const tables = this.#tables();
    const resources = this.#resources();
    const hasAgent = Boolean(tables?.Agent);
    return {
      available: hasAgent,
      semanticSearch: Boolean(resources?.get("SemanticSearch") || tables?.Memory),
      relayMessaging: Boolean(tables?.Message),
      browserSigningSupported: false, // Phase 2: browser WebCrypto Ed25519 signing seam
      federation: Boolean(tables?.Peer || tables?.SyncLog),
      memoryCandidates: Boolean(tables?.MemoryCandidate),
      workspaces: Boolean(tables?.WorkspaceState),
      skills: Boolean(tables?.OrgSkillAssignment),
    };
  }

  async listAgents(_caller: ConsolePrincipal): Promise<readonly AgentDto[]> {
    const rows = await scanTable(this.#tables()?.Agent);
    return rows
      .map(projectAgent)
      .filter((a): a is AgentDto => a !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getAgentDetail(caller: ConsolePrincipal, agentId: string) {
    const tables = this.#tables();
    const rawAgent = await tables?.Agent?.get(agentId);
    if (!rawAgent) return null;
    const baseAgent = projectAgent(rawAgent);
    if (!baseAgent) return null;

    const [rawPresence, credRows, relRows, eventRows, wsRows] = await Promise.all([
      Promise.resolve(tables?.Presence?.get(agentId)).catch(() => null),
      caller.admin || caller.id === agentId
        ? scanTable(tables?.Credential)
        : Promise.resolve<LooseRecord[]>([]),
      scanTable(tables?.Relationship),
      scanTable(tables?.OrgEvent),
      scanTable(tables?.WorkspaceState),
    ]);

    const presence =
      rawPresence && typeof rawPresence === "object"
        ? (projectPresence(rawPresence as RawPresenceRow, this.#now(), this.#deps.config) ??
          undefined)
        : undefined;

    const credentials = credRows
      .filter((c) => c.principalId === agentId)
      .map(projectCredential)
      .filter((c): c is CredentialDto => c !== null);

    const relationships = relRows
      .map(projectRelationship)
      .filter(
        (r): r is RelationshipDto => r !== null && (r.fromId === agentId || r.toId === agentId),
      );

    const recentEvents = eventRows
      .filter((e) => e.authorId === agentId)
      .map(projectOrgEvent)
      .filter((e): e is OrgEventDto => e !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt))
      .slice(0, 20);

    const workspaces = wsRows
      .filter((w) => w.agentId === agentId)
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
    const table = requireTable(this.#tables(), "Agent");
    const existing = await table.get(input.id);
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
      role: input.role,
      status: "active",
      admin: input.admin,
      runtime: input.runtime,
      publicKey: input.publicKey || "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const agentRes = openCollectionResource(this.#resources()?.get("Agent"), ctx);
    if (agentRes && typeof agentRes.post === "function") {
      await (agentRes.post as (b: LooseRecord, c: unknown) => Promise<unknown>)(record, ctx);
    } else {
      await table.put(record);
    }

    const saved = (await table.get(input.id)) ?? record;
    const projected = projectAgent(saved);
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
    buildFlairAdminContext(caller);
    const table = requireTable(this.#tables(), "Agent");
    const existing = await table.get(agentId);
    if (!existing) return null;
    const updated: LooseRecord = {
      ...existing,
      status,
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await table.put(updated);
    return projectAgent(updated);
  }

  async listPresence(_caller: ConsolePrincipal): Promise<readonly PresenceDto[]> {
    const rows = await scanTable(this.#tables()?.Presence);
    const nowMs = this.#now();
    return rows
      .map((row) => projectPresence(row as RawPresenceRow, nowMs, this.#deps.config))
      .filter((p): p is PresenceDto => p !== null)
      .sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  async listCredentials(
    caller: ConsolePrincipal,
    principalId?: string,
  ): Promise<readonly CredentialDto[]> {
    const effectiveOwner = caller.admin ? principalId : caller.id;
    const rows = await scanTable(this.#tables()?.Credential);
    return rows
      .filter((row) => !effectiveOwner || row.principalId === effectiveOwner)
      .map(projectCredential)
      .filter((c): c is CredentialDto => c !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt));
  }

  async linkIdpCredential(caller: ConsolePrincipal, input: LinkIdpInput): Promise<CredentialDto> {
    buildFlairAdminContext(caller);
    const agentTable = requireTable(this.#tables(), "Agent");
    const target = await agentTable.get(input.principalId);
    if (!target) {
      throw new ConsoleActionError(
        404,
        "principal_not_found",
        `Principal "${input.principalId}" does not exist`,
      );
    }

    const credTable = requireTable(this.#tables(), "Credential");
    const nowIso = new Date(this.#now()).toISOString();
    const id = `cred_idp_${input.idpProvider}_${randomBytes(6).toString("hex")}`;
    const record: LooseRecord = {
      id,
      principalId: input.principalId,
      kind: "idp",
      label: input.label ?? `${input.idpProvider}:${input.idpSubject}`,
      status: "active",
      idpProvider: input.idpProvider,
      idpSubject: input.idpSubject,
      idpEmail: input.idpEmail,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await credTable.put(record);
    const projected = projectCredential(record);
    if (!projected) {
      throw new ConsoleActionError(500, "credential_create_failed", "Failed to project credential");
    }
    return projected;
  }

  async updateCredential(
    caller: ConsolePrincipal,
    credentialId: string,
    input: UpdateCredentialInput,
  ): Promise<CredentialDto | null> {
    const table = requireTable(this.#tables(), "Credential");
    const existing = await table.get(credentialId);
    if (!existing) return null;
    if (!canMutateOwned(caller, existing.principalId)) {
      throw new ConsoleActionError(
        403,
        "forbidden",
        "Cannot modify another principal's credential",
      );
    }
    if (input.status === "active" && !caller.admin) {
      throw new ConsoleActionError(
        403,
        "admin_required",
        "Only administrators can reactivate credentials",
      );
    }
    const updated: LooseRecord = {
      ...existing,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await table.put(updated);
    return projectCredential(updated);
  }

  async deleteCredential(caller: ConsolePrincipal, credentialId: string): Promise<boolean> {
    const table = requireTable(this.#tables(), "Credential");
    const existing = await table.get(credentialId);
    if (!existing) return false;
    if (!canMutateOwned(caller, existing.principalId)) {
      throw new ConsoleActionError(
        403,
        "forbidden",
        "Cannot delete another principal's credential",
      );
    }
    if (typeof table.delete === "function") {
      await table.delete(credentialId);
    } else {
      await table.put({
        ...existing,
        status: "revoked",
        updatedAt: new Date(this.#now()).toISOString(),
      });
    }
    return true;
  }

  async listMemories(
    caller: ConsolePrincipal,
    params: MemoryQueryParams,
  ): Promise<readonly MemoryDto[]> {
    const rows = await scanTable(this.#tables()?.Memory);
    const qLower = params.q?.toLowerCase();
    return rows
      .filter((row) => canReadMemory(caller, row))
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
    const ctx = buildFlairContextForPrincipal(caller);
    const searchRes = openCollectionResource(this.#resources()?.get("SemanticSearch"), ctx);
    if (searchRes && typeof searchRes.post === "function") {
      try {
        const raw = await (searchRes.post as (b: LooseRecord, c: unknown) => Promise<unknown>)(
          {
            agentId: caller.id,
            q: input.query,
            limit: input.limit,
            ...(input.tag ? { tag: input.tag } : {}),
          },
          ctx,
        );
        const list = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as LooseRecord).results)
            ? ((raw as LooseRecord).results as unknown[])
            : [];
        if (list.length > 0) {
          return list
            .filter((item): item is LooseRecord => Boolean(item && typeof item === "object"))
            .filter((item) => canReadMemory(caller, item))
            .map(projectMemory)
            .filter((m): m is MemoryDto => m !== null)
            .slice(0, input.limit);
        }
      } catch {
        // Fall back cleanly to scoped lexical scoring when embeddings backend is unavailable.
      }
    }

    const terms = input.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const all = await this.listMemories(caller, {
      tag: input.tag,
      includeArchived: false,
      limit: 500,
    });
    const scored = all
      .map((mem) => {
        const hay = `${mem.content} ${mem.tags.join(" ")}`.toLowerCase();
        if (terms.length === 0) return { mem, score: 0 };
        let hits = 0;
        for (const term of terms) {
          if (hay.includes(term)) hits++;
        }
        const score = hits / terms.length;
        return { mem, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, input.limit)
      .map((x) => ({ ...x.mem, score: Number(x.score.toFixed(3)) }));

    return scored;
  }

  async createMemory(caller: ConsolePrincipal, input: CreateMemoryInput): Promise<MemoryDto> {
    const ctx = buildFlairContextForPrincipal(caller);
    const table = requireTable(this.#tables(), "Memory");
    const id = `mem_${randomUUID()}`;
    const nowIso = new Date(this.#now()).toISOString();
    const record: LooseRecord = {
      id,
      agentId: caller.id, // Always stamped from verified caller — never client-supplied.
      content: input.content,
      visibility: input.visibility,
      durability: input.durability,
      tags: [...input.tags],
      archived: false,
      provenance: {
        claimed: {
          client: "tps-observatory",
        },
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const memRes = openCollectionResource(this.#resources()?.get("Memory"), ctx);
    if (memRes && typeof memRes.post === "function") {
      const result = await (memRes.post as (b: LooseRecord, c: unknown) => Promise<unknown>)(
        record,
        ctx,
      );
      if (result && typeof result === "object") {
        const proj = projectMemory(result as LooseRecord);
        if (proj) return proj;
      }
    } else {
      await table.put(record);
    }

    const saved = (await table.get(id)) ?? record;
    const projected = projectMemory(saved);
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
    const table = requireTable(this.#tables(), "Memory");
    const existing = await table.get(memoryId);
    if (!existing) return null;
    if (!canMutateOwned(caller, existing.agentId)) {
      throw new ConsoleActionError(403, "forbidden", "Cannot modify another principal's memory");
    }
    const updated: LooseRecord = {
      ...existing,
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      ...(input.durability !== undefined ? { durability: input.durability } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await table.put(updated);
    return projectMemory(updated);
  }

  async archiveMemory(caller: ConsolePrincipal, memoryId: string): Promise<MemoryDto | null> {
    const table = requireTable(this.#tables(), "Memory");
    const existing = await table.get(memoryId);
    if (!existing) return null;
    if (!canMutateOwned(caller, existing.agentId)) {
      throw new ConsoleActionError(403, "forbidden", "Cannot archive another principal's memory");
    }
    const updated: LooseRecord = {
      ...existing,
      archived: true,
      status: "archived",
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await table.put(updated);
    return projectMemory(updated);
  }

  async listMemoryCandidates(caller: ConsolePrincipal): Promise<readonly MemoryCandidateDto[]> {
    buildFlairAdminContext(caller);
    const rows = await scanTable(this.#tables()?.MemoryCandidate);
    return rows
      .map(projectMemoryCandidate)
      .filter((c): c is MemoryCandidateDto => c !== null)
      .sort((a, b) => compareIsoDesc(a.createdAt, b.createdAt));
  }

  async promoteMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
  ): Promise<MemoryCandidateDto | null> {
    buildFlairAdminContext(caller);
    const candTable = requireTable(this.#tables(), "MemoryCandidate");
    const existing = await candTable.get(candidateId);
    if (!existing) return null;

    const nowIso = new Date(this.#now()).toISOString();
    const memTable = this.#tables()?.Memory;
    if (memTable && typeof existing.content === "string" && typeof existing.agentId === "string") {
      await memTable.put({
        id: `mem_${randomUUID()}`,
        agentId: existing.agentId,
        content: existing.content,
        visibility: "org",
        durability: typeof existing.durability === "string" ? existing.durability : "standard",
        tags: Array.isArray(existing.tags) ? existing.tags : [],
        archived: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    const updated: LooseRecord = { ...existing, status: "promoted", updatedAt: nowIso };
    await candTable.put(updated);
    return projectMemoryCandidate(updated);
  }

  async rejectMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
  ): Promise<MemoryCandidateDto | null> {
    buildFlairAdminContext(caller);
    const candTable = requireTable(this.#tables(), "MemoryCandidate");
    const existing = await candTable.get(candidateId);
    if (!existing) return null;
    const updated: LooseRecord = {
      ...existing,
      status: "rejected",
      updatedAt: new Date(this.#now()).toISOString(),
    };
    await candTable.put(updated);
    return projectMemoryCandidate(updated);
  }

  async listSoul(_caller: ConsolePrincipal, agentId?: string): Promise<readonly SoulEntryDto[]> {
    const rows = await scanTable(this.#tables()?.Soul);
    return rows
      .map(projectSoulEntry)
      .filter((s): s is SoulEntryDto => s !== null)
      .filter((s) => !agentId || s.agentId === agentId)
      .sort((a, b) => `${a.agentId}:${a.key}`.localeCompare(`${b.agentId}:${b.key}`));
  }

  async upsertSoulEntry(
    caller: ConsolePrincipal,
    targetAgentId: string,
    key: string,
    value: string,
  ): Promise<SoulEntryDto> {
    if (targetAgentId !== caller.id && !caller.admin) {
      throw new ConsoleActionError(403, "forbidden", "Cannot modify another principal's soul");
    }
    const table = requireTable(this.#tables(), "Soul");
    const id = `${targetAgentId}:${key}`;
    const existing = await table.get(id);
    const nowIso = new Date(this.#now()).toISOString();
    const record: LooseRecord = {
      ...(existing ?? {}),
      id,
      agentId: targetAgentId,
      key,
      value,
      createdAt: (existing?.createdAt as string | undefined) ?? nowIso,
      updatedAt: nowIso,
    };
    await table.put(record);
    const projected = projectSoulEntry(record);
    if (!projected) {
      throw new ConsoleActionError(500, "soul_write_failed", "Failed to save soul entry");
    }
    return projected;
  }

  async listSkills(
    _caller: ConsolePrincipal,
    agentId?: string,
  ): Promise<readonly SkillAssignmentDto[]> {
    const rows = await scanTable(this.#tables()?.OrgSkillAssignment);
    return rows
      .map(projectSkillAssignment)
      .filter((s): s is SkillAssignmentDto => s !== null)
      .filter((s) => !agentId || s.agentId === agentId || s.agentId === "*");
  }

  async listMessages(
    caller: ConsolePrincipal,
    params: MessageQueryParams,
  ): Promise<readonly MessageDto[]> {
    const rows = await scanTable(this.#tables()?.Message);
    return rows
      .filter((row) => caller.admin || row.from === caller.id || row.to === caller.id)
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
    const table = requireTable(this.#tables(), "Message");
    const existing = await table.get(messageId);
    if (!existing) return null;

    // Only the addressed recipient (or an admin) can ack a message.
    if (existing.to !== caller.id && !caller.admin) {
      throw new ConsoleActionError(
        403,
        "forbidden",
        "Only the recipient principal may acknowledge this message",
      );
    }

    // Consumed is absorbing per Flair Relay §12 P0-3.
    if (existing.state === "consumed") {
      return projectMessage(existing);
    }
    if (existing.state === "failed") {
      throw new ConsoleActionError(
        409,
        "message_dead_letter",
        "Cannot acknowledge a dead-lettered (failed) message",
      );
    }

    const nowIso = new Date(this.#now()).toISOString();
    const updated: LooseRecord = {
      ...existing,
      state: "consumed",
      consumedAt: nowIso,
      deliveredAt: (existing.deliveredAt as string | undefined) ?? nowIso,
    };
    await table.put(updated);
    return projectMessage(updated);
  }

  async listEvents(
    _caller: ConsolePrincipal,
    params: EventQueryParams,
  ): Promise<readonly OrgEventDto[]> {
    const rows = await scanTable(this.#tables()?.OrgEvent);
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
    const table = requireTable(this.#tables(), "OrgEvent");
    const id = `evt_${randomUUID()}`;
    const nowIso = new Date(this.#now()).toISOString();
    const record: LooseRecord = {
      id,
      authorId: caller.id, // Stamped from verified caller.
      kind: input.kind,
      summary: input.summary,
      detail: input.detail,
      scope: input.scope,
      refId: input.refId,
      targetIds: input.targetIds ? [...input.targetIds] : [],
      entities: input.entities ? [...input.entities] : [],
      createdAt: nowIso,
    };

    const eventRes = openCollectionResource(this.#resources()?.get("OrgEvent"), ctx);
    if (eventRes && typeof eventRes.post === "function") {
      await (eventRes.post as (b: LooseRecord, c: unknown) => Promise<unknown>)(record, ctx);
    } else {
      await table.put(record);
    }

    const saved = (await table.get(id)) ?? record;
    const projected = projectOrgEvent(saved);
    if (!projected) {
      throw new ConsoleActionError(500, "event_create_failed", "Failed to read created event");
    }
    return projected;
  }

  async listWorkspaces(
    _caller: ConsolePrincipal,
    params: WorkspaceQueryParams,
  ): Promise<readonly WorkspaceStateDto[]> {
    const rows = await scanTable(this.#tables()?.WorkspaceState);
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

  async getFederationOverview(caller: ConsolePrincipal) {
    buildFlairAdminContext(caller);
    const tables = this.#tables();
    const [instRows, peerRows, logRows, retryRows] = await Promise.all([
      scanTable(tables?.Instance, 10),
      scanTable(tables?.Peer, 200),
      scanTable(tables?.SyncLog, 200),
      scanTable(tables?.FederationRetry, 200),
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
    buildFlairAdminContext(caller);
    const tables = this.#tables();
    const [instRows, agentRows, memRows, msgRows, evtRows, peerRows] = await Promise.all([
      scanTable(tables?.Instance, 10),
      scanTable(tables?.Agent),
      scanTable(tables?.Memory),
      scanTable(tables?.Message),
      scanTable(tables?.OrgEvent),
      scanTable(tables?.Peer),
    ]);

    const agents = agentRows.map(projectAgent).filter((a): a is AgentDto => a !== null);
    const deadLetters = msgRows.filter((m) => m.state === "failed").length;

    return {
      instance: instRows[0] ? projectInstance(instRows[0]) : null,
      counts: {
        principals: agents.length,
        activePrincipals: agents.filter((a) => a.status === "active").length,
        humans: agents.filter((a) => a.kind === "human").length,
        agents: agents.filter((a) => a.kind === "agent").length,
        memories: memRows.length,
        messages: msgRows.length,
        deadLetters,
        events: evtRows.length,
        peers: peerRows.length,
      },
    };
  }
}
