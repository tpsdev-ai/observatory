import { randomUUID } from "node:crypto";
import type { FlairServer } from "@tpsdev-ai/flair";
import {
  type LoadConfigOptions,
  loadConfig,
  type ObservatoryConfig,
} from "../../src/server/core/config.js";
import type { HttpRequestLike, OAuthTrustLevel } from "../../src/server/core/types.js";
import type { FlairCallContext } from "../../src/server/flair/context.js";
import {
  type FlairSearchQuery,
  HarperFlairGateway,
  type SyncLogReadOnlyTable,
} from "../../src/server/flair/gateway.js";

type LooseRecord = Record<string, unknown>;

function matchesQuery(row: LooseRecord, query?: FlairSearchQuery): boolean {
  if (!query?.conditions || query.conditions.length === 0) return true;
  const op = query.operator === "or" ? "or" : "and";
  const checks = query.conditions.map((c) => {
    const attr = c.attribute ?? c.search_attribute;
    const cmp = c.comparator ?? c.search_type ?? "equals";
    const expected = c.value !== undefined ? c.value : c.search_value;
    if (!attr) return true;
    const actual = row[attr];
    if (cmp === "contains") {
      if (Array.isArray(actual)) return actual.includes(expected);
      if (typeof actual === "string" && typeof expected === "string") {
        return actual.includes(expected);
      }
      return false;
    }
    return actual === expected;
  });
  return op === "or" ? checks.some(Boolean) : checks.every(Boolean);
}

export class MemoryHarperTable implements SyncLogReadOnlyTable {
  readonly rows = new Map<string, LooseRecord>();
  failReads = false;
  readonly #pkField: string;

  constructor(pkField = "id", initial: readonly LooseRecord[] = []) {
    this.#pkField = pkField;
    for (const row of initial) {
      const pk = String(row[pkField] ?? "");
      if (pk) this.rows.set(pk, structuredClone(row));
    }
  }

  async get(id: string): Promise<LooseRecord | null> {
    if (this.failReads) throw new Error("Simulated Harper table read failure");
    const hit = this.rows.get(id);
    return hit ? structuredClone(hit) : null;
  }

  async put(record: LooseRecord): Promise<LooseRecord> {
    const pk = String(record[this.#pkField] ?? "");
    if (!pk) throw new Error(`Missing primary key "${this.#pkField}"`);
    const copy = structuredClone(record);
    this.rows.set(pk, copy);
    return structuredClone(copy);
  }

  async patch(id: string, changes: LooseRecord): Promise<LooseRecord | null> {
    const hit = this.rows.get(id);
    if (!hit) return null;
    const merged: LooseRecord = { ...structuredClone(hit), ...structuredClone(changes) };
    this.rows.set(id, merged);
    return structuredClone(merged);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async *search(query?: FlairSearchQuery): AsyncIterable<LooseRecord> {
    if (this.failReads) throw new Error("Simulated Harper table scan failure");
    const matched: LooseRecord[] = [];
    for (const row of this.rows.values()) {
      if (!matchesQuery(row, query)) continue;
      matched.push(structuredClone(row));
    }
    if (query?.sort?.attribute) {
      const attr = query.sort.attribute;
      const desc = query.sort.descending === true;
      matched.sort((a, b) => {
        const av = String(a[attr] ?? "");
        const bv = String(b[attr] ?? "");
        return desc ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    const sliced = query?.limit !== undefined ? matched.slice(0, query.limit) : matched;
    for (const row of sliced) {
      yield row;
    }
  }
}

interface CtxAuth {
  readonly kind: "internal" | "agent" | "unauthenticated";
  readonly agentId?: string;
  readonly isAdmin: boolean;
}

function readCtxAuth(ctx: FlairCallContext | undefined): CtxAuth {
  if (!ctx) return { kind: "unauthenticated", isAdmin: false };
  if (ctx.__flairInternal === true) {
    return { kind: "internal", isAdmin: true };
  }
  const req = ctx.request;
  if (req && typeof req.tpsAgent === "string" && req.tpsAgent.trim().length > 0) {
    return {
      kind: "agent",
      agentId: req.tpsAgent.trim(),
      isAdmin: req.tpsAgentIsAdmin === true,
    };
  }
  return { kind: "unauthenticated", isAdmin: false };
}

function jsonResponse(status: number, body: LooseRecord): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function collectTable(
  table: MemoryHarperTable,
  query?: FlairSearchQuery,
): Promise<LooseRecord[]> {
  const out: LooseRecord[] = [];
  for await (const row of table.search(query)) {
    out.push(row);
  }
  return out;
}

function buildMockFlairServer(
  tables: TestFlairHarness["tables"],
  nowMs: () => number,
): FlairServer {
  const resources = new Map<string, { Resource: unknown }>();
  const nowIso = () => new Date(nowMs()).toISOString();

  class AgentResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    static async getResource(_target: unknown, ctx: FlairCallContext) {
      return new AgentResource(undefined, ctx);
    }
    static async get(id: string, _ctx?: FlairCallContext) {
      return tables.Agent.get(id);
    }
    static async search(query?: FlairSearchQuery, _ctx?: FlairCallContext) {
      return collectTable(tables.Agent, query);
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      return tables.Agent.put(body);
    }
    static async patch(id: string, changes: LooseRecord, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      const updated = await tables.Agent.patch(id, changes);
      return updated ?? jsonResponse(404, { error: "not_found" });
    }
  }

  class CredentialResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    static async getResource(_target: unknown, ctx: FlairCallContext) {
      return new CredentialResource(undefined, ctx);
    }
    static async get(id: string, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const row = await tables.Credential.get(id);
      if (!row) return null;
      if (!auth.isAdmin && row.principalId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      return row;
    }
    static async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.Credential, query);
      if (auth.isAdmin) return rows;
      return rows.filter((r) => r.principalId === auth.agentId);
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      if (body.kind === "idp" && !auth.isAdmin) {
        return jsonResponse(403, { error: "idp_mapping_admin_only" });
      }
      if (!auth.isAdmin && body.principalId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      return tables.Credential.put(body);
    }
    static async patch(id: string, changes: LooseRecord, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const existing = await tables.Credential.get(id);
      if (!existing) return jsonResponse(404, { error: "not_found" });
      if (!auth.isAdmin && (existing.principalId !== auth.agentId || existing.kind === "idp")) {
        return jsonResponse(403, { error: "idp_mapping_admin_only" });
      }
      return tables.Credential.patch(id, changes);
    }
    static async delete(id: string, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const existing = await tables.Credential.get(id);
      if (!existing) return jsonResponse(404, { error: "not_found" });
      if (!auth.isAdmin && (existing.principalId !== auth.agentId || existing.kind === "idp")) {
        return jsonResponse(403, { error: "idp_mapping_admin_only" });
      }
      return tables.Credential.delete(id);
    }
  }

  class PresenceResource {
    static async search(query?: FlairSearchQuery) {
      return collectTable(tables.Presence, query);
    }
    async get() {
      const rows = await collectTable(tables.Presence);
      return rows.map((r) => ({ ...r, id: r.agentId }));
    }
  }

  function canReadMemory(row: LooseRecord, auth: CtxAuth): boolean {
    if (auth.isAdmin) return true;
    if (!auth.agentId) return false;
    if (row.agentId === auth.agentId) return true;
    return row.visibility !== "private";
  }

  class MemoryResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    static async getResource(_target: unknown, ctx: FlairCallContext) {
      return new MemoryResource(undefined, ctx);
    }
    static async get(id: string, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const row = await tables.Memory.get(id);
      if (!row) return null;
      if (!canReadMemory(row, auth)) return jsonResponse(404, { error: "not_found" });
      return row;
    }
    static async getRecordCount() {
      return { recordCount: tables.Memory.rows.size };
    }
    static async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.Memory, query);
      return rows.filter((r) => canReadMemory(r, auth));
    }
    async search(query?: FlairSearchQuery) {
      return MemoryResource.search(query, this.#ctx);
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      if (auth.kind === "unauthenticated") return jsonResponse(401, { error: "unauthorized" });
      const agentId = typeof body.agentId === "string" ? body.agentId : auth.agentId;
      if (!auth.isAdmin && agentId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      const durability = body.durability ?? "standard";
      const defaultVis =
        durability === "permanent" || durability === "persistent" ? "shared" : "private";
      const visibility = body.visibility ?? defaultVis;
      if (visibility !== "shared" && visibility !== "private") {
        return jsonResponse(400, {
          error: "invalid_visibility",
          message: `Invalid visibility "${String(visibility)}". Must be "shared" or "private".`,
        });
      }
      if (durability === "ephemeral" && visibility !== "private") {
        return jsonResponse(400, {
          error: "ephemeral_must_be_private",
          message: "Ephemeral memories must have visibility='private'",
        });
      }
      const id = typeof body.id === "string" && body.id ? body.id : `mem_${randomUUID()}`;
      const record: LooseRecord = {
        id,
        agentId,
        content: String(body.content ?? ""),
        visibility,
        durability,
        tags: Array.isArray(body.tags) ? body.tags : [],
        archived: false,
        provenance: {
          source: "in-process",
          verified: { principalId: auth.agentId ?? "internal" },
        },
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      return tables.Memory.put(record);
    }
    static async patch(id: string, changes: LooseRecord, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const existing = await tables.Memory.get(id);
      if (!existing) return jsonResponse(404, { error: "not_found" });
      if (!auth.isAdmin && existing.agentId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      const nextVis = changes.visibility ?? existing.visibility ?? "shared";
      const nextDur = changes.durability ?? existing.durability ?? "standard";
      if (nextVis !== "shared" && nextVis !== "private") {
        return jsonResponse(400, { error: "invalid_visibility" });
      }
      if (nextDur === "ephemeral" && nextVis !== "private") {
        return jsonResponse(400, { error: "ephemeral_must_be_private" });
      }
      return tables.Memory.patch(id, { ...changes, updatedAt: nowIso() });
    }
  }

  class MemoryArchiveResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      const id = String(body.id ?? "");
      const existing = await tables.Memory.get(id);
      if (!existing) return jsonResponse(404, { error: "not_found" });
      if (!auth.isAdmin && existing.agentId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      const archived = body.action !== "restore";
      return tables.Memory.patch(id, { archived, updatedAt: nowIso() });
    }
  }

  class SemanticSearchResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      const q = String(body.q ?? "")
        .trim()
        .toLowerCase();
      const limit = Number(body.limit ?? 10);
      const tag = typeof body.tag === "string" ? body.tag : undefined;
      const terms = q.split(/\s+/).filter(Boolean);
      const rows = (await collectTable(tables.Memory)).filter((r) => {
        if (r.archived === true) return false;
        if (!canReadMemory(r, auth)) return false;
        if (tag && (!Array.isArray(r.tags) || !r.tags.includes(tag))) return false;
        return true;
      });
      const scored = rows
        .map((r) => {
          const hay =
            `${String(r.content ?? "")} ${Array.isArray(r.tags) ? r.tags.join(" ") : ""}`.toLowerCase();
          let score = 0;
          for (const t of terms) {
            if (hay.includes(t)) score += 1;
          }
          return { row: r, score };
        })
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((s) => ({ ...s.row, _score: s.score / Math.max(terms.length, 1) }));
      return { results: scored };
    }
  }

  const MemoryCandidateResource = {
    async get(id: string, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const row = await tables.MemoryCandidate.get(id);
      if (!row) return null;
      if (!auth.isAdmin && row.agentId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      return row;
    },
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.MemoryCandidate, query);
      if (auth.isAdmin) return rows;
      return rows.filter((r) => r.agentId === auth.agentId);
    },
    async patch(id: string, changes: LooseRecord, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      const existing = await tables.MemoryCandidate.get(id);
      if (!existing) return jsonResponse(404, { error: "not_found" });
      return tables.MemoryCandidate.patch(id, changes);
    },
  };

  class PromoteMemoryCandidateResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      const candidateId = String(body.candidateId ?? "");
      const cand = await tables.MemoryCandidate.get(candidateId);
      if (!cand) return jsonResponse(404, { error: "not_found" });
      if (cand.status !== "pending") {
        return jsonResponse(409, { error: "candidate_not_pending" });
      }
      const memId = `mem_promoted_${randomUUID().slice(0, 8)}`;
      await tables.Memory.put({
        id: memId,
        agentId: String(cand.agentId ?? auth.agentId ?? "system"),
        content: String(cand.claim ?? cand.content ?? ""),
        visibility: "shared",
        durability: String(cand.durability ?? "standard"),
        tags: Array.isArray(cand.tags) ? cand.tags : [],
        archived: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
      await tables.MemoryCandidate.patch(candidateId, {
        status: "promoted",
        promotedMemoryId: memId,
        reviewerId: String(body.reviewerId ?? auth.agentId ?? ""),
        reviewRationale: String(body.rationale ?? ""),
        decidedAt: nowIso(),
      });
      return { promoted: true, candidateId, memoryId: memId };
    }
  }

  class SoulResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    static async getResource(_target: unknown, ctx: FlairCallContext) {
      return new SoulResource(undefined, ctx);
    }
    static async get(id: string) {
      return tables.Soul.get(id);
    }
    static async search(query?: FlairSearchQuery) {
      return collectTable(tables.Soul, query);
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      // Matches Flair's real soul-write-policy.ts: agent/admin in-process contexts are refused.
      if (auth.kind !== "internal") {
        return jsonResponse(403, {
          error: "soul_write_requires_operator",
          message:
            "Soul writes require operator credentials; agent/admin in-process writes are refused by Flair policy",
        });
      }
      return tables.Soul.put({ ...body, updatedAt: nowIso() });
    }
    static async patch(id: string, changes: LooseRecord, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (auth.kind !== "internal") {
        return jsonResponse(403, {
          error: "soul_write_requires_operator",
          message:
            "Soul writes require operator credentials; agent/admin in-process writes are refused by Flair policy",
        });
      }
      return tables.Soul.patch(id, { ...changes, updatedAt: nowIso() });
    }
  }

  const OrgSkillAssignmentResource = {
    async search(query?: FlairSearchQuery) {
      return collectTable(tables.OrgSkillAssignment, query);
    },
  };

  const RelationshipResource = {
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.Relationship, query);
      if (auth.isAdmin) return rows;
      return rows.filter((r) => r.agentId === auth.agentId);
    },
  };

  const MessageResource = {
    async get(id: string, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const row = await tables.Message.get(id);
      if (!row) return null;
      if (!auth.isAdmin && row.from !== auth.agentId && row.to !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      return row;
    },
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.Message, query);
      if (auth.isAdmin) return rows;
      return rows.filter((r) => r.from === auth.agentId || r.to === auth.agentId);
    },
  };

  class MessageAckResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      const id = String(body.id ?? "");
      const msg = await tables.Message.get(id);
      if (!msg) return jsonResponse(404, { error: "not_found" });
      if (msg.to !== auth.agentId) {
        return jsonResponse(403, {
          error: "not_recipient",
          message: "Only the message recipient can acknowledge delivery",
        });
      }
      return tables.Message.patch(id, { state: "consumed", consumedAt: nowIso() });
    }
  }

  class OrgEventResource {
    #ctx?: FlairCallContext;
    constructor(_target?: unknown, ctx?: FlairCallContext) {
      this.#ctx = ctx;
    }
    static async getResource(_target: unknown, ctx: FlairCallContext) {
      return new OrgEventResource(undefined, ctx);
    }
    static async get(id: string) {
      return tables.OrgEvent.get(id);
    }
    static async search(query?: FlairSearchQuery) {
      return collectTable(tables.OrgEvent, query);
    }
    async post(body: LooseRecord) {
      const auth = readCtxAuth(this.#ctx);
      if (!auth.isAdmin && body.authorId !== auth.agentId) {
        return jsonResponse(403, { error: "forbidden" });
      }
      return tables.OrgEvent.put({ ...body, createdAt: nowIso() });
    }
  }

  const WorkspaceStateResource = {
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      const rows = await collectTable(tables.WorkspaceState, query);
      if (auth.isAdmin) return rows;
      return rows.filter((r) => r.agentId === auth.agentId);
    },
  };

  const InstanceResource = {
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      return collectTable(tables.Instance, query);
    },
  };

  const PeerResource = {
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      return collectTable(tables.Peer, query);
    },
  };

  const FederationRetryResource = {
    async search(query?: FlairSearchQuery, ctx?: FlairCallContext) {
      const auth = readCtxAuth(ctx);
      if (!auth.isAdmin) return jsonResponse(403, { error: "admin_required" });
      return collectTable(tables.FederationRetry, query);
    },
  };

  resources.set("Agent", { Resource: AgentResource });
  resources.set("Credential", { Resource: CredentialResource });
  resources.set("Presence", { Resource: PresenceResource });
  resources.set("Memory", { Resource: MemoryResource });
  resources.set("MemoryArchive", { Resource: MemoryArchiveResource });
  resources.set("SemanticSearch", { Resource: SemanticSearchResource });
  resources.set("MemoryCandidate", { Resource: MemoryCandidateResource });
  resources.set("PromoteMemoryCandidate", { Resource: PromoteMemoryCandidateResource });
  resources.set("Soul", { Resource: SoulResource });
  resources.set("OrgSkillAssignment", { Resource: OrgSkillAssignmentResource });
  resources.set("Relationship", { Resource: RelationshipResource });
  resources.set("Message", { Resource: MessageResource });
  resources.set("MessageAck", { Resource: MessageAckResource });
  resources.set("OrgEvent", { Resource: OrgEventResource });
  resources.set("WorkspaceState", { Resource: WorkspaceStateResource });
  resources.set("Instance", { Resource: InstanceResource });
  resources.set("Peer", { Resource: PeerResource });
  resources.set("FederationRetry", { Resource: FederationRetryResource });

  return { resources } as unknown as FlairServer;
}

export interface TestFlairHarness {
  readonly nowMs: number;
  readonly config: ObservatoryConfig;
  readonly server: FlairServer;
  readonly tables: {
    readonly Agent: MemoryHarperTable;
    readonly Credential: MemoryHarperTable;
    readonly Presence: MemoryHarperTable;
    readonly Memory: MemoryHarperTable;
    readonly MemoryCandidate: MemoryHarperTable;
    readonly Soul: MemoryHarperTable;
    readonly OrgSkillAssignment: MemoryHarperTable;
    readonly Relationship: MemoryHarperTable;
    readonly Message: MemoryHarperTable;
    readonly OrgEvent: MemoryHarperTable;
    readonly WorkspaceState: MemoryHarperTable;
    readonly Instance: MemoryHarperTable;
    readonly Peer: MemoryHarperTable;
    readonly SyncLog: MemoryHarperTable;
    readonly FederationRetry: MemoryHarperTable;
  };
  readonly gateway: HarperFlairGateway;
}

export const XSS_PAYLOAD = `<img src=x onerror="window.__xssExecuted=true"><script>window.__xssExecuted=true</script>`;

export const TEST_CSRF_SECRET = "test-csrf-secret-at-least-32-characters-long-0123456789";

export const TEST_UID = {
  nathan: "gh_uid_1001",
  alice: "gh_uid_2002",
  legacyFounder: "gh_uid_3003",
  revoked: "gh_uid_4004",
  ghost: "gh_uid_5005",
  suspended: "gh_uid_6006",
} as const;

export function createTestFlairHarness(
  envOverrides?: Record<string, string | undefined>,
  configOpts?: LoadConfigOptions,
): TestFlairHarness {
  const nowMs = Date.parse("2026-12-03T20:00:00.000Z");
  const config = loadConfig(
    {
      OBSERVATORY_BASE_PATH: "/obs",
      OBSERVATORY_OAUTH_PROVIDERS: "github",
      OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
      ...envOverrides,
    },
    configOpts,
  );

  const tables = {
    Agent: new MemoryHarperTable("id", [
      {
        id: "nathan",
        name: "Nathan",
        displayName: "Nathan H",
        kind: "human",
        role: "admin",
        status: "active",
        admin: true,
        runtime: "human",
        publicKey: "aa11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-10T00:00:00.000Z",
      },
      {
        id: "legacy-founder",
        name: "LegacyFounder",
        displayName: "Legacy Founder (Non-Admin Role)",
        kind: "human",
        role: "founder",
        status: "active",
        admin: true, // Legacy flag WITHOUT role:"admin" — Flair does NOT treat this as admin
        runtime: "human",
        publicKey: "1111bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-11T00:00:00.000Z",
      },
      {
        id: "alice",
        name: "Alice",
        displayName: "Alice Operator",
        kind: "human",
        role: "engineer",
        status: "active",
        admin: false,
        runtime: "human",
        publicKey: "bb11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "flint",
        name: "Flint",
        displayName: "Flint",
        kind: "agent",
        role: "architect",
        status: "active",
        admin: false,
        runtime: "claude-code",
        publicKey: "cc11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-12T00:00:00.000Z",
      },
      {
        id: "kern",
        name: "Kern",
        displayName: "Kern",
        kind: "agent",
        role: "reviewer",
        status: "active",
        admin: false,
        runtime: "bob",
        publicKey: "dd11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-15T00:00:00.000Z",
      },
      {
        id: "sherlock",
        name: "Sherlock",
        displayName: "Sherlock",
        kind: "agent",
        role: "security",
        status: "active",
        admin: false,
        runtime: "bob",
        publicKey: "ee11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-16T00:00:00.000Z",
      },
      {
        id: "ghost-bot",
        name: "Ghost",
        displayName: "Deactivated Ghost",
        kind: "agent",
        role: "retired",
        status: "deactivated",
        admin: false,
        publicKey: "ff11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-20T00:00:00.000Z",
      },
      {
        id: "suspended-bot",
        name: "Suspended",
        displayName: "Suspended Bot",
        kind: "agent",
        role: "engineer",
        status: "suspended",
        admin: false,
        publicKey: "9911bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-21T00:00:00.000Z",
      },
    ]),
    Credential: new MemoryHarperTable("id", [
      {
        id: "cred_idp_github_nathan",
        principalId: "nathan",
        kind: "idp",
        label: "GitHub (heskew)",
        status: "active",
        idpProvider: "github",
        idpSubject: TEST_UID.nathan,
        idpEmail: "nathan@tps.dev",
        createdAt: "2026-02-10T00:00:00.000Z",
      },
      {
        id: "cred_tok_nathan",
        principalId: "nathan",
        kind: "bearer-token",
        label: "CI Token",
        status: "active",
        tokenPrefix: "flair_at_",
        tokenHash: "SUPER_SECRET_HASH_DO_NOT_LEAK",
        createdAt: "2026-02-11T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_alice",
        principalId: "alice",
        kind: "idp",
        label: "GitHub (alice-gh)",
        status: "active",
        idpProvider: "github",
        idpSubject: TEST_UID.alice,
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_tok_alice",
        principalId: "alice",
        kind: "bearer-token",
        label: "Alice Personal Token",
        status: "active",
        tokenPrefix: "flair_at_",
        tokenHash: "ALICE_TOKEN_HASH_SECRET",
        createdAt: "2026-02-12T01:00:00.000Z",
      },
      {
        id: "cred_idp_github_legacy",
        principalId: "legacy-founder",
        kind: "idp",
        label: "GitHub (legacy-founder)",
        status: "active",
        idpProvider: "github",
        idpSubject: TEST_UID.legacyFounder,
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_revoked",
        principalId: "alice",
        kind: "idp",
        label: "Old revoked login",
        status: "revoked",
        idpProvider: "github",
        idpSubject: TEST_UID.revoked,
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_ghost",
        principalId: "ghost-bot",
        kind: "idp",
        label: "Deactivated bot login",
        status: "active",
        idpProvider: "github",
        idpSubject: TEST_UID.ghost,
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_suspended",
        principalId: "suspended-bot",
        kind: "idp",
        label: "Suspended bot login",
        status: "active",
        idpProvider: "github",
        idpSubject: TEST_UID.suspended,
        createdAt: "2026-02-12T00:00:00.000Z",
      },
    ]),
    Presence: new MemoryHarperTable("agentId", [
      {
        agentId: "flint",
        lastHeartbeatAt: nowMs - 15_000, // 15s ago -> active
        activity: "coding",
        currentTask: "Reworking observatory console",
        flairVersion: "0.63.1",
        harperVersion: "5.3.6",
      },
      {
        agentId: "kern",
        lastHeartbeatAt: nowMs - 180_000, // 3m ago -> idle (>90s, <600s)
        activity: "reviewing",
        currentTask: `Auditing payload ${XSS_PAYLOAD}`,
        flairVersion: "0.63.1",
        harperVersion: "5.3.6",
      },
      {
        agentId: "sherlock",
        lastHeartbeatAt: nowMs - 900_000, // 15m ago -> stale (>600s)
        activity: "debugging",
        currentTask: "Investigating replay guard",
      },
    ]),
    Memory: new MemoryHarperTable("id", [
      {
        id: "mem_shared_1",
        agentId: "flint",
        content: "Deploy runs at 0200 UTC after green CI and audit gate.",
        visibility: "shared",
        durability: "permanent",
        tags: ["ops", "deploy"],
        archived: false,
        provenance: { claimed: { client: "claude-code", model: "claude-opus" } },
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
      },
      {
        id: "mem_priv_nathan",
        agentId: "nathan",
        content: "PRIVATE_ADMIN_SECRET: rotating root hardware key next week",
        visibility: "private",
        durability: "permanent",
        tags: ["security"],
        archived: false,
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
      {
        id: "mem_priv_alice",
        agentId: "alice",
        content: "PRIVATE_ALICE_SECRET: personal scratch notes",
        visibility: "private",
        durability: "standard",
        tags: ["notes"],
        archived: false,
        createdAt: "2026-12-02T12:00:00.000Z",
        updatedAt: "2026-12-02T12:00:00.000Z",
      },
      {
        id: "mem_xss",
        agentId: "kern",
        content: `Security test memory: ${XSS_PAYLOAD}`,
        visibility: "shared",
        durability: "standard",
        tags: ["xss-test"],
        archived: false,
        createdAt: "2026-12-03T12:00:00.000Z",
        updatedAt: "2026-12-03T12:00:00.000Z",
      },
    ]),
    MemoryCandidate: new MemoryHarperTable("id", [
      {
        id: "cand_1",
        agentId: "flint",
        claim: "Always bind CSRF tokens to session ID with HMAC-SHA256.",
        status: "pending",
        durability: "permanent",
        tags: ["security"],
        scopeTag: "observatory",
        generatedAt: "2026-12-03T15:00:00.000Z",
      },
    ]),
    Soul: new MemoryHarperTable("id", [
      {
        id: "nathan:voice",
        agentId: "nathan",
        key: "voice",
        value: "Direct, technical, security-first.",
        updatedAt: "2026-12-01T09:00:00.000Z",
      },
      {
        id: "alice:voice",
        agentId: "alice",
        key: "voice",
        value: "Concise and thorough.",
        updatedAt: "2026-12-01T09:00:00.000Z",
      },
    ]),
    OrgSkillAssignment: new MemoryHarperTable("id", [
      {
        id: "skill_1",
        agentId: "flint",
        skillName: "harper-security-review",
        priority: 10,
        status: "active",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]),
    Relationship: new MemoryHarperTable("id", [
      {
        id: "rel_flint_1",
        agentId: "flint",
        subject: "flint",
        predicate: "reviews_with",
        object: "kern",
        confidence: 0.9,
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "rel_alice_1",
        agentId: "alice",
        subject: "alice",
        predicate: "maintains",
        object: "observatory",
        confidence: 0.95,
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    ]),
    Message: new MemoryHarperTable("id", [
      {
        id: "msg_nathan_flint",
        from: "flint",
        to: "nathan",
        threadId: "thr_ops_1",
        seq: 1,
        kind: "message",
        body: "ADMIN_ONLY_THREAD: Fabric rollout ready for signoff.",
        state: "delivered",
        createdAt: "2026-12-03T18:00:00.000Z",
        deliveredAt: "2026-12-03T18:00:01.000Z",
        signature: "ed25519-sig-bytes",
      },
      {
        id: "msg_for_alice",
        from: "kern",
        to: "alice",
        threadId: "thr_alice_1",
        seq: 1,
        kind: "message",
        body: `Please inspect PR #42 ${XSS_PAYLOAD}`,
        state: "delivered",
        createdAt: "2026-12-03T18:30:00.000Z",
        deliveredAt: "2026-12-03T18:30:01.000Z",
        signature: "ed25519-sig-alice",
      },
      {
        id: "msg_dead_letter",
        from: "alice",
        to: "sherlock",
        threadId: "thr_dead_1",
        seq: 1,
        kind: "message",
        body: "Deadline expired delivery test",
        state: "failed",
        failureReason: "deadline",
        createdAt: "2026-12-02T10:00:00.000Z",
        signature: "ed25519-sig-dead",
      },
    ]),
    OrgEvent: new MemoryHarperTable("id", [
      {
        id: "evt_1",
        authorId: "flint",
        kind: "pr_opened",
        scope: "tpsdev-ai/observatory",
        summary: "Opened clean-slate TPS console rework PR",
        entities: ["repo:tpsdev-ai/observatory"],
        targetIds: ["nathan"],
        createdAt: "2026-12-03T19:30:00.000Z",
      },
    ]),
    WorkspaceState: new MemoryHarperTable("id", [
      {
        id: "ws_flint_1",
        agentId: "flint",
        ref: "feat/console-rework",
        provider: "git",
        taskId: "obs-v2",
        phase: "implementing",
        summary: "FLINT_PRIVATE_WORKSPACE: Building Preact tactical console and Harper BFF",
        filesChanged: ["src/server/index.ts", "src/ui/app.tsx"],
        entities: ["repo:tpsdev-ai/observatory"],
        timestamp: "2026-12-03T19:45:00.000Z",
        createdAt: "2026-12-03T19:45:00.000Z",
      },
      {
        id: "ws_alice_1",
        agentId: "alice",
        ref: "feat/alice-branch",
        provider: "git",
        taskId: "alice-task",
        phase: "testing",
        summary: "ALICE_OWN_WORKSPACE: Testing console UX",
        filesChanged: ["src/ui/app.tsx"],
        entities: ["repo:tpsdev-ai/observatory"],
        timestamp: "2026-12-03T19:50:00.000Z",
        createdAt: "2026-12-03T19:50:00.000Z",
      },
    ]),
    Instance: new MemoryHarperTable("id", [
      {
        id: "inst_rockit_hub",
        name: "rockit-hub",
        role: "hub",
        fabricEndpoint: "https://flair.example.com",
        flairVersion: "0.63.1",
        harperVersion: "5.3.6",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]),
    Peer: new MemoryHarperTable("id", [
      {
        id: "peer_spoke_1",
        name: "anvil-spoke",
        endpoint: "javascript:alert(1)", // Adversarial URL to verify SafeLink refuses non-http(s)
        status: "active",
        lastSyncAt: "2026-12-03T19:50:00.000Z",
        direction: "pull",
      },
    ]),
    SyncLog: new MemoryHarperTable("id", [
      {
        id: "sync_1",
        peerId: "peer_spoke_1",
        direction: "pull",
        recordCount: 14,
        skippedCount: 0,
        status: "success",
        durationMs: 42,
        createdAt: "2026-12-03T19:50:00.000Z",
      },
    ]),
    FederationRetry: new MemoryHarperTable("id", [
      {
        id: "retry_1",
        table: "Memory",
        recordId: "mem_999",
        state: "pending",
        attempts: 2,
        lastReason: "peer_timeout",
        firstRefusedAt: "2026-12-03T19:40:00.000Z",
      },
    ]),
  };

  const server = buildMockFlairServer(tables, () => nowMs);
  const gateway = new HarperFlairGateway({
    server,
    config,
    getSyncLogTable: () => tables.SyncLog,
    now: () => nowMs,
  });

  return { nowMs, config, server, tables, gateway };
}

export function makeOAuthReq(
  method: string,
  url: string,
  opts?: {
    readonly oauthUser?: {
      readonly providerUserId?: string | number;
      readonly username?: string;
      readonly login?: string;
      readonly email?: string;
    };
    readonly providerConfigId?: string;
    readonly provider?: string;
    readonly authTrust?: OAuthTrustLevel;
    readonly sessionId?: string;
    readonly csrfToken?: string;
    readonly devToken?: string;
    readonly origin?: string | null;
    readonly secFetchSite?: string;
    readonly host?: string;
    readonly remoteAddress?: string;
    readonly listenerAddress?: string;
    readonly headers?: Record<string, string>;
    readonly rawBody?: string;
    readonly body?: unknown;
  },
): HttpRequestLike {
  const host = opts?.host ?? "flair.example.com";
  const headers: Record<string, string> = {
    host,
    ...(opts?.body !== undefined || opts?.rawBody !== undefined
      ? { "content-type": "application/json" }
      : {}),
    ...(opts?.origin !== undefined && opts.origin !== null
      ? { origin: opts.origin }
      : opts?.origin === undefined && method !== "GET" && method !== "HEAD"
        ? { origin: `https://${host}` }
        : {}),
    ...(opts?.secFetchSite ? { "sec-fetch-site": opts.secFetchSite } : {}),
    ...(opts?.csrfToken ? { "x-tps-csrf": opts.csrfToken } : {}),
    ...(opts?.devToken ? { "x-tps-dev-token": opts.devToken } : {}),
    ...(opts?.headers ?? {}),
  };

  const sessionKey = String(opts?.oauthUser?.providerUserId ?? opts?.oauthUser?.username ?? "anon");

  return {
    method,
    url,
    headers,
    remoteAddress: opts?.remoteAddress ?? "203.0.113.10",
    ...(opts?.listenerAddress !== undefined ? { listenerAddress: opts.listenerAddress } : {}),
    session: opts?.oauthUser
      ? {
          id: opts.sessionId ?? `sess_${sessionKey}`,
          oauthUser: opts.oauthUser,
          oauth: {
            providerConfigId: opts.providerConfigId ?? opts.provider ?? "github",
            provider: opts.provider ?? opts.providerConfigId ?? "github",
            ...(opts.authTrust ? { authTrust: opts.authTrust } : { authTrust: "verified" }),
          },
        }
      : undefined,
    rawBody: opts?.rawBody,
    body: opts?.body,
  };
}
