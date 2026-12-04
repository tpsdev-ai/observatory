import { isFlairAdmin, isPrincipalDeactivated } from "../core/auth.js";
import type {
  AgentDto,
  CredentialDto,
  FederationRetryDto,
  InstanceDto,
  MemoryCandidateDto,
  MemoryDto,
  MessageDto,
  OrgEventDto,
  PeerDto,
  PrincipalKind,
  RawAgentRecord,
  RelationshipDto,
  SkillAssignmentDto,
  SoulEntryDto,
  SyncLogDto,
  WorkspaceStateDto,
} from "../core/types.js";

type LooseRecord = Record<string, unknown>;

function optStr(v: unknown, maxLen?: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  return maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function strArray(v: unknown, maxItems = 50, maxLen = 200): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim().slice(0, maxLen));
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function num(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "bigint") return Number(v);
  return fallback;
}

export function projectAgent(row: LooseRecord): AgentDto | null {
  const id = optStr(row.id);
  if (!id) return null;
  const kind: PrincipalKind = row.kind === "human" ? "human" : "agent";
  const name = optStr(row.name, 120) ?? id;
  const displayName = optStr(row.displayName, 120) ?? name;
  const agentRow = row as RawAgentRecord;
  return {
    id,
    name,
    displayName,
    kind,
    role: optStr(row.role, 120),
    status: isPrincipalDeactivated(agentRow) ? "deactivated" : "active",
    admin: isFlairAdmin(id, agentRow),
    runtime: optStr(row.runtime, 64),
    subjects: strArray(row.subjects, 30, 64),
    createdAt: optStr(row.createdAt, 64),
    updatedAt: optStr(row.updatedAt, 64),
  };
}

/**
 * Strictly allowlisted Credential projection.
 * NEVER exposes tokenHash, webauthnPublicKey, webauthnCredentialId, or raw secrets.
 */
export function projectCredential(row: LooseRecord): CredentialDto | null {
  const id = optStr(row.id);
  const principalId = optStr(row.principalId);
  const kind = optStr(row.kind);
  if (!id || !principalId || !kind) return null;
  return {
    id,
    principalId,
    kind,
    label: optStr(row.label, 120),
    status: optStr(row.status, 32) ?? "active",
    tokenPrefix: optStr(row.tokenPrefix, 16),
    idpProvider: optStr(row.idpProvider, 64),
    idpSubject: optStr(row.idpSubject, 160),
    idpEmail: optStr(row.idpEmail, 200),
    createdAt: optStr(row.createdAt, 64),
    lastUsedAt: optStr(row.lastUsedAt, 64),
    updatedAt: optStr(row.updatedAt, 64),
  };
}

export function projectRelationship(row: LooseRecord): RelationshipDto | null {
  const id = optStr(row.id);
  // Flair Relationship schema uses subject / predicate / object / confidence.
  const fromId =
    optStr(row.subject) ?? optStr(row.fromId) ?? optStr(row.agentId) ?? optStr(row.sourceId);
  const toId =
    optStr(row.object) ?? optStr(row.toId) ?? optStr(row.targetId) ?? optStr(row.otherId);
  if (!id || !fromId || !toId) return null;
  const weight =
    typeof row.confidence === "number"
      ? row.confidence
      : typeof row.weight === "number"
        ? row.weight
        : undefined;
  return {
    id,
    fromId,
    toId,
    kind: optStr(row.predicate, 64) ?? optStr(row.kind, 64) ?? optStr(row.type, 64) ?? "related",
    weight,
    updatedAt: optStr(row.updatedAt, 64) ?? optStr(row.createdAt, 64),
  };
}

export function projectMemory(row: LooseRecord): MemoryDto | null {
  const id = optStr(row.id);
  const agentId = optStr(row.agentId);
  if (!id || !agentId) return null;

  let provenance: MemoryDto["provenance"];
  const rawProv = row.provenance;
  if (rawProv && typeof rawProv === "object") {
    const provObj = rawProv as LooseRecord;
    const claimed =
      provObj.claimed && typeof provObj.claimed === "object"
        ? (provObj.claimed as LooseRecord)
        : provObj;
    const client = optStr(claimed.client, 64);
    const model = optStr(claimed.model, 80);
    if (client || model) {
      provenance = { client, model };
    }
  } else if (typeof rawProv === "string" && rawProv.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawProv) as LooseRecord;
      const claimed =
        parsed.claimed && typeof parsed.claimed === "object"
          ? (parsed.claimed as LooseRecord)
          : parsed;
      const client = optStr(claimed.client, 64);
      const model = optStr(claimed.model, 80);
      if (client || model) provenance = { client, model };
    } catch {
      // Ignore unparseable provenance strings cleanly.
    }
  }

  return {
    id,
    agentId,
    content: typeof row.content === "string" ? row.content : "",
    visibility: optStr(row.visibility, 32) ?? "shared",
    durability: optStr(row.durability, 32) ?? "standard",
    tags: strArray(row.tags, 30, 64),
    archived: row.archived === true || row.status === "archived",
    score: typeof row.score === "number" && Number.isFinite(row.score) ? row.score : undefined,
    provenance,
    originatorInstanceId: optStr(row.originatorInstanceId, 128),
    createdAt: optStr(row.createdAt, 64),
    updatedAt: optStr(row.updatedAt, 64),
  };
}

export function projectMemoryCandidate(row: LooseRecord): MemoryCandidateDto | null {
  const id = optStr(row.id);
  const agentId = optStr(row.agentId);
  if (!id || !agentId) return null;
  // Flair MemoryCandidate schema stores `claim`, `generatedAt`, `reviewRationale`, `scopeTag`.
  const content =
    typeof row.claim === "string" ? row.claim : typeof row.content === "string" ? row.content : "";
  const tags = strArray(row.tags, 20, 64);
  const scopeTag = optStr(row.scopeTag, 64);
  if (scopeTag && !tags.includes(scopeTag)) {
    tags.push(scopeTag);
  }
  return {
    id,
    agentId,
    content,
    status: optStr(row.status, 32) ?? "pending",
    durability: optStr(row.durability, 32),
    tags,
    reason: optStr(row.reviewRationale, 300) ?? optStr(row.reason, 300),
    createdAt: optStr(row.generatedAt, 64) ?? optStr(row.createdAt, 64),
  };
}

export function projectSoulEntry(row: LooseRecord): SoulEntryDto | null {
  const id = optStr(row.id);
  const agentId = optStr(row.agentId);
  const key = optStr(row.key, 128);
  if (!id || !agentId || !key) return null;
  return {
    id,
    agentId,
    key,
    value: typeof row.value === "string" ? row.value : "",
    updatedAt: optStr(row.updatedAt, 64) ?? optStr(row.createdAt, 64),
  };
}

export function projectSkillAssignment(row: LooseRecord): SkillAssignmentDto | null {
  const id = optStr(row.id);
  const agentId = optStr(row.agentId) ?? optStr(row.principalId) ?? "*";
  const skillId = optStr(row.skillName) ?? optStr(row.skillId) ?? optStr(row.skill) ?? id;
  if (!id || !skillId) return null;
  return {
    id,
    agentId,
    skillId,
    scope: optStr(row.priority, 64) ?? optStr(row.scope, 64),
    status: optStr(row.status, 32) ?? "active",
    updatedAt: optStr(row.updatedAt, 64) ?? optStr(row.createdAt, 64),
  };
}

export function projectMessage(row: LooseRecord): MessageDto | null {
  const id = optStr(row.id);
  const from = optStr(row.from);
  const to = optStr(row.to);
  if (!id || !from || !to) return null;
  return {
    id,
    from,
    to,
    threadId: optStr(row.threadId, 160) ?? id,
    seq: num(row.seq, 0),
    kind: optStr(row.kind, 32) ?? "message",
    body: typeof row.body === "string" ? row.body : "",
    inReplyTo: optStr(row.inReplyTo, 160),
    state: optStr(row.state, 32) ?? "submitted",
    failureReason: optStr(row.failureReason, 160),
    createdAt: optStr(row.createdAt, 64),
    deliveredAt: optStr(row.deliveredAt, 64),
    consumedAt: optStr(row.consumedAt, 64),
    deadline: optStr(row.deadline, 64),
    senderModel: optStr(row.senderModel, 80),
    senderProvider: optStr(row.senderProvider, 64),
    signed: typeof row.signature === "string" && row.signature.trim().length > 0,
  };
}

export function projectOrgEvent(row: LooseRecord): OrgEventDto | null {
  const id = optStr(row.id);
  const authorId = optStr(row.authorId);
  const kind = optStr(row.kind);
  if (!id || !authorId || !kind) return null;
  return {
    id,
    authorId,
    kind,
    scope: optStr(row.scope, 120),
    summary: typeof row.summary === "string" ? row.summary : "",
    detail: optStr(row.detail, 4000),
    refId: optStr(row.refId, 160),
    targetIds: strArray(row.targetIds, 25, 64),
    entities: strArray(row.entities, 25, 120),
    createdAt: optStr(row.createdAt, 64),
    expiresAt: optStr(row.expiresAt, 64),
  };
}

export function projectWorkspaceState(row: LooseRecord): WorkspaceStateDto | null {
  const id = optStr(row.id);
  const agentId = optStr(row.agentId);
  if (!id || !agentId) return null;
  return {
    id,
    agentId,
    ref: optStr(row.ref, 200) ?? "HEAD",
    label: optStr(row.label, 120),
    provider: optStr(row.provider, 64) ?? "git",
    taskId: optStr(row.taskId, 120),
    phase: optStr(row.phase, 64),
    summary: optStr(row.summary, 1000),
    filesChanged: strArray(row.filesChanged, 100, 260),
    entities: strArray(row.entities, 25, 120),
    timestamp: optStr(row.timestamp, 64),
    createdAt: optStr(row.createdAt, 64),
  };
}

export function projectInstance(row: LooseRecord): InstanceDto | null {
  const id = optStr(row.id);
  if (!id) return null;
  return {
    id,
    name: optStr(row.name, 120),
    role: optStr(row.role, 32),
    publicUrl: optStr(row.fabricEndpoint, 256) ?? optStr(row.publicUrl, 256),
    flairVersion: optStr(row.flairVersion, 64),
    harperVersion: optStr(row.harperVersion, 64),
    createdAt: optStr(row.createdAt, 64),
  };
}

export function projectPeer(row: LooseRecord): PeerDto | null {
  const id = optStr(row.id);
  if (!id) return null;
  return {
    id,
    name: optStr(row.name, 120),
    url: optStr(row.endpoint, 256) ?? optStr(row.url, 256),
    status: optStr(row.status, 32) ?? "unknown",
    lastSyncAt: optStr(row.lastSyncAt, 64),
    direction: optStr(row.direction, 32) ?? optStr(row.role, 32),
    updatedAt: optStr(row.updatedAt, 64),
  };
}

export function projectSyncLog(row: LooseRecord): SyncLogDto | null {
  const id = optStr(row.id);
  const peerId = optStr(row.peerId);
  if (!id || !peerId) return null;
  return {
    id,
    peerId,
    direction: optStr(row.direction, 32) ?? "push",
    recordCount: num(row.recordCount, 0),
    skippedCount: num(row.skippedCount, 0),
    status: optStr(row.status, 32) ?? "unknown",
    error: optStr(row.error, 400),
    durationMs: typeof row.durationMs === "number" ? row.durationMs : undefined,
    createdAt: optStr(row.createdAt, 64),
  };
}

export function projectFederationRetry(row: LooseRecord): FederationRetryDto | null {
  const id = optStr(row.id);
  const table = optStr(row.table);
  const recordId = optStr(row.recordId);
  if (!id || !table || !recordId) return null;
  return {
    id,
    table,
    recordId,
    state: optStr(row.state, 32) ?? "pending",
    attempts: num(row.attempts, 0),
    lastReason: optStr(row.lastReason, 160),
    firstRefusedAt: optStr(row.firstRefusedAt, 64),
    lastAttemptAt: optStr(row.lastAttemptAt, 64),
  };
}
