import { loadConfig, type ObservatoryConfig } from "../../src/server/core/config.js";
import type { HttpRequestLike } from "../../src/server/core/types.js";
import {
  HarperFlairGateway,
  type HarperFlairTables,
  type HarperTableLike,
} from "../../src/server/flair/gateway.js";

type LooseRecord = Record<string, unknown>;

export class MemoryHarperTable implements HarperTableLike {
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
    return copy;
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async *search(): AsyncIterable<LooseRecord> {
    if (this.failReads) throw new Error("Simulated Harper table scan failure");
    for (const row of this.rows.values()) {
      yield structuredClone(row);
    }
  }
}

export interface TestFlairHarness {
  readonly nowMs: number;
  readonly config: ObservatoryConfig;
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

export function createTestFlairHarness(
  envOverrides?: Record<string, string | undefined>,
): TestFlairHarness {
  const nowMs = Date.parse("2026-12-03T20:00:00.000Z");
  const config = loadConfig({
    OBSERVATORY_BASE_PATH: "/obs",
    OBSERVATORY_OAUTH_PROVIDERS: "github",
    OBSERVATORY_CSRF_SECRET: "test-csrf-secret-at-least-32-characters-long-0123456789",
    ...envOverrides,
  });

  const tables = {
    Agent: new MemoryHarperTable("id", [
      {
        id: "nathan",
        name: "Nathan",
        displayName: "Nathan H",
        kind: "human",
        role: "founder",
        status: "active",
        admin: true,
        runtime: "human",
        publicKey: "aa11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900",
        createdAt: "2026-01-10T00:00:00.000Z",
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
    ]),
    Credential: new MemoryHarperTable("id", [
      {
        id: "cred_idp_github_nathan",
        principalId: "nathan",
        kind: "idp",
        label: "GitHub (heskew)",
        status: "active",
        idpProvider: "github",
        idpSubject: "heskew",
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
        idpSubject: "alice-gh",
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_revoked",
        principalId: "alice",
        kind: "idp",
        label: "Old revoked login",
        status: "revoked",
        idpProvider: "github",
        idpSubject: "revoked-gh",
        createdAt: "2026-02-12T00:00:00.000Z",
      },
      {
        id: "cred_idp_github_ghost",
        principalId: "ghost-bot",
        kind: "idp",
        label: "Deactivated bot login",
        status: "active",
        idpProvider: "github",
        idpSubject: "ghost-gh",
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
        id: "mem_org_1",
        agentId: "flint",
        content: "Deploy runs at 0200 UTC after green CI and audit gate.",
        visibility: "org",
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
        visibility: "org",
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
        content: "Always bind CSRF tokens to session ID with HMAC-SHA256.",
        status: "pending",
        durability: "permanent",
        tags: ["security"],
        reason: "Recurring review rule",
        createdAt: "2026-12-03T15:00:00.000Z",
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
        skillId: "harper-security-review",
        scope: "org",
        status: "active",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]),
    Relationship: new MemoryHarperTable("id", [
      {
        id: "rel_1",
        fromId: "flint",
        toId: "kern",
        kind: "reviewer",
        weight: 0.9,
        updatedAt: "2026-12-01T00:00:00.000Z",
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
        id: "ws_1",
        agentId: "flint",
        ref: "feat/console-rework",
        provider: "git",
        taskId: "obs-v2",
        phase: "implementing",
        summary: "Building Preact tactical console and Harper BFF",
        filesChanged: ["src/server/index.ts", "src/ui/app.tsx"],
        entities: ["repo:tpsdev-ai/observatory"],
        timestamp: "2026-12-03T19:45:00.000Z",
        createdAt: "2026-12-03T19:45:00.000Z",
      },
    ]),
    Instance: new MemoryHarperTable("id", [
      {
        id: "inst_rockit_hub",
        name: "rockit-hub",
        role: "hub",
        publicUrl: "https://flair.example.com",
        flairVersion: "0.63.1",
        harperVersion: "5.3.6",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]),
    Peer: new MemoryHarperTable("id", [
      {
        id: "peer_spoke_1",
        name: "anvil-spoke",
        url: "javascript:alert(1)", // Adversarial URL to verify SafeLink refuses non-http(s)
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

  const gateway = new HarperFlairGateway({
    getTables: () => tables as unknown as HarperFlairTables,
    config,
    now: () => nowMs,
  });

  return { nowMs, config, tables, gateway };
}

export function makeOAuthReq(
  method: string,
  url: string,
  opts?: {
    readonly oauthUser?: { readonly username: string };
    readonly provider?: string;
    readonly sessionId?: string;
    readonly csrfToken?: string;
    readonly origin?: string | null;
    readonly secFetchSite?: string;
    readonly host?: string;
    readonly remoteAddress?: string;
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
    ...(opts?.headers ?? {}),
  };

  return {
    method,
    url,
    headers,
    remoteAddress: opts?.remoteAddress ?? "203.0.113.10",
    session: opts?.oauthUser
      ? {
          id: opts.sessionId ?? `sess_${opts.oauthUser.username}`,
          oauthUser: opts.oauthUser,
          oauth: { provider: opts.provider ?? "github" },
        }
      : undefined,
    rawBody: opts?.rawBody,
    body: opts?.body,
  };
}
