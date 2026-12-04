/**
 * Core domain types, DTOs, and seams for the TPS Observatory Console.
 * Pure TypeScript — zero runtime imports from Harper so unit and adversarial
 * security tests run fast and deterministically.
 */

export type PrincipalKind = "human" | "agent";
export type PrincipalStatus = "active" | "deactivated";
export type PresenceStatus = "active" | "idle" | "stale" | "offline";
export type PresenceActivity = "coding" | "reviewing" | "planning" | "debugging" | "idle";
export type AuthMode = "oauth" | "dev-loopback";

export interface ConsolePrincipal {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly kind: PrincipalKind;
  readonly role?: string;
  readonly status: PrincipalStatus;
  readonly admin: boolean;
  readonly runtime?: string;
  readonly subjects?: readonly string[];
  readonly oauthProvider?: string;
  readonly oauthSubject?: string;
}

export type AuthVerdict =
  | {
      readonly kind: "authenticated";
      readonly principal: ConsolePrincipal;
      readonly sessionId: string;
      readonly authMode: AuthMode;
    }
  | {
      readonly kind: "unauthenticated";
      readonly status: 401;
      readonly code: "unauthenticated";
      readonly message: string;
    }
  | {
      readonly kind: "forbidden";
      readonly status: 403;
      readonly code:
        | "unmapped_identity"
        | "ambiguous_identity_mapping"
        | "missing_stable_subject"
        | "credential_inactive"
        | "principal_not_found"
        | "principal_deactivated"
        | "dev_auth_refused"
        | "dev_admin_forbidden";
      readonly message: string;
      readonly oauthProvider?: string;
      readonly oauthSubject?: string;
    }
  | {
      readonly kind: "unavailable";
      readonly status: 503;
      readonly code: "auth_store_unavailable";
      readonly message: string;
    };

export interface OAuthSessionUser {
  readonly providerUserId?: string | number;
  readonly provider?: string;
  readonly username?: string;
  readonly login?: string;
  readonly sub?: string;
  readonly id?: string | number;
  readonly email?: string;
  readonly name?: string;
}

export interface RequestSessionLike {
  readonly id?: string;
  readonly sessionId?: string;
  readonly oauthUser?: OAuthSessionUser;
  readonly oauth?: {
    readonly providerConfigId?: string;
    readonly providerType?: string;
    readonly provider?: string;
    readonly authTrust?: string;
    readonly expiresAt?: number;
  };
  delete?: () => Promise<void> | void;
}

export interface HttpRequestLike {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly remoteAddress?: string;
  readonly session?: RequestSessionLike;
  readonly rawBody?: string | Uint8Array | null;
  readonly body?: unknown;
}

export interface HttpResponseLike {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string | Uint8Array;
}

// ─── Safe DTO projections (allowlist-only; never expose tokens/hashes) ──────

export interface AgentDto {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly kind: PrincipalKind;
  readonly role?: string;
  readonly status: PrincipalStatus;
  readonly admin: boolean;
  readonly runtime?: string;
  readonly subjects?: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly presence?: PresenceDto;
}

export interface PresenceDto {
  readonly agentId: string;
  readonly status: PresenceStatus;
  readonly activity: PresenceActivity;
  readonly currentTask: string | null;
  readonly lastHeartbeatAt: number | null;
  readonly activityUpdatedAt: number | null;
  readonly flairVersion: string | null;
  readonly harperVersion: string | null;
  readonly originatorInstanceId: string | null;
  readonly ageMs: number | null;
}

export interface CredentialDto {
  readonly id: string;
  readonly principalId: string;
  readonly kind: string;
  readonly label?: string;
  readonly status: string;
  readonly tokenPrefix?: string;
  readonly idpProvider?: string;
  readonly idpSubject?: string;
  readonly idpEmail?: string;
  readonly createdAt?: string;
  readonly lastUsedAt?: string;
  readonly updatedAt?: string;
}

export interface RelationshipDto {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly kind: string;
  readonly weight?: number;
  readonly updatedAt?: string;
}

export interface MemoryDto {
  readonly id: string;
  readonly agentId: string;
  readonly content: string;
  readonly visibility: string;
  readonly durability: string;
  readonly tags: readonly string[];
  readonly archived: boolean;
  readonly score?: number;
  readonly provenance?: {
    readonly client?: string;
    readonly model?: string;
  };
  readonly originatorInstanceId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface MemoryCandidateDto {
  readonly id: string;
  readonly agentId: string;
  readonly content: string;
  readonly status: string;
  readonly durability?: string;
  readonly tags: readonly string[];
  readonly reason?: string;
  readonly createdAt?: string;
}

export interface SoulEntryDto {
  readonly id: string;
  readonly agentId: string;
  readonly key: string;
  readonly value: string;
  readonly updatedAt?: string;
}

export interface SkillAssignmentDto {
  readonly id: string;
  readonly agentId: string;
  readonly skillId: string;
  readonly scope?: string;
  readonly status?: string;
  readonly updatedAt?: string;
}

export interface MessageDto {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly threadId: string;
  readonly seq: number;
  readonly kind: string;
  readonly body: string;
  readonly inReplyTo?: string;
  readonly state: string;
  readonly failureReason?: string;
  readonly createdAt?: string;
  readonly deliveredAt?: string;
  readonly consumedAt?: string;
  readonly deadline?: string;
  readonly senderModel?: string;
  readonly senderProvider?: string;
  readonly signed: boolean;
}

export interface OrgEventDto {
  readonly id: string;
  readonly authorId: string;
  readonly kind: string;
  readonly scope?: string;
  readonly summary: string;
  readonly detail?: string;
  readonly refId?: string;
  readonly targetIds: readonly string[];
  readonly entities: readonly string[];
  readonly createdAt?: string;
  readonly expiresAt?: string;
}

export interface WorkspaceStateDto {
  readonly id: string;
  readonly agentId: string;
  readonly ref: string;
  readonly label?: string;
  readonly provider: string;
  readonly taskId?: string;
  readonly phase?: string;
  readonly summary?: string;
  readonly filesChanged: readonly string[];
  readonly entities: readonly string[];
  readonly timestamp?: string;
  readonly createdAt?: string;
}

export interface InstanceDto {
  readonly id: string;
  readonly name?: string;
  readonly role?: string;
  readonly publicUrl?: string;
  readonly flairVersion?: string;
  readonly harperVersion?: string;
  readonly createdAt?: string;
}

export interface PeerDto {
  readonly id: string;
  readonly name?: string;
  readonly url?: string;
  readonly status: string;
  readonly lastSyncAt?: string;
  readonly direction?: string;
  readonly updatedAt?: string;
}

export interface SyncLogDto {
  readonly id: string;
  readonly peerId: string;
  readonly direction: string;
  readonly recordCount: number;
  readonly skippedCount: number;
  readonly status: string;
  readonly error?: string;
  readonly durationMs?: number;
  readonly createdAt?: string;
}

export interface FederationRetryDto {
  readonly id: string;
  readonly table: string;
  readonly recordId: string;
  readonly state: string;
  readonly attempts: number;
  readonly lastReason?: string;
  readonly firstRefusedAt?: string;
  readonly lastAttemptAt?: string;
}

export interface CapabilitiesDto {
  readonly basePath: string;
  readonly product: {
    readonly name: string;
    readonly version: string;
  };
  readonly flair: {
    readonly available: boolean;
    readonly semanticSearch: boolean;
    readonly relayMessaging: boolean;
    readonly browserSigningSupported: boolean;
    readonly federation: boolean;
    readonly memoryCandidates: boolean;
    readonly workspaces: boolean;
    readonly skills: boolean;
  };
  readonly adapters: readonly AdapterCapabilityDto[];
}

export interface AdapterCapabilityDto {
  readonly id: string;
  readonly label: string;
  readonly version: string;
  readonly description: string;
  readonly features: readonly string[];
}

// ─── Storage / Gateway interfaces ───────────────────────────────────────────

export interface RawCredentialRecord {
  readonly id?: string;
  readonly principalId?: string;
  readonly kind?: string;
  readonly label?: string;
  readonly status?: string;
  readonly tokenHash?: string;
  readonly tokenPrefix?: string;
  readonly idpProvider?: string;
  readonly idpSubject?: string;
  readonly idpEmail?: string;
  readonly createdAt?: string;
  readonly lastUsedAt?: string;
  readonly updatedAt?: string;
}

export interface RawAgentRecord {
  readonly id?: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly kind?: string;
  readonly role?: string;
  readonly status?: string;
  readonly admin?: boolean;
  readonly runtime?: string;
  readonly subjects?: readonly string[];
  readonly publicKey?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface AuthLookupStore {
  findIdpCredentials(provider: string, subject: string): Promise<readonly RawCredentialRecord[]>;
  getAgent(agentId: string): Promise<RawAgentRecord | null>;
}

export interface MemoryQueryParams {
  readonly agentId?: string;
  readonly visibility?: string;
  readonly durability?: string;
  readonly tag?: string;
  readonly q?: string;
  readonly includeArchived?: boolean;
  readonly limit: number;
}

export type MemoryVisibility = "private" | "shared";
export type MemoryDurability = "permanent" | "persistent" | "standard" | "ephemeral";

export interface CreateMemoryInput {
  readonly content: string;
  readonly visibility: MemoryVisibility;
  readonly durability: MemoryDurability;
  readonly tags: readonly string[];
}

export interface UpdateMemoryInput {
  readonly content?: string;
  readonly visibility?: MemoryVisibility;
  readonly durability?: MemoryDurability;
  readonly tags?: readonly string[];
}

export interface RecallInput {
  readonly query: string;
  readonly limit: number;
  readonly tag?: string;
}

export interface CreateAgentInput {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly kind: PrincipalKind;
  readonly role?: string;
  readonly admin: boolean;
  readonly runtime?: string;
  readonly publicKey?: string;
}

export interface LinkIdpInput {
  readonly principalId: string;
  readonly idpProvider: string;
  readonly idpSubject: string;
  readonly idpEmail?: string;
  readonly label?: string;
}

export interface UpdateCredentialInput {
  readonly label?: string;
  readonly status?: "active" | "revoked";
}

export interface CreateEventInput {
  readonly kind: string;
  readonly summary: string;
  readonly detail?: string;
  readonly scope?: string;
  readonly refId?: string;
  readonly targetIds?: readonly string[];
  readonly entities?: readonly string[];
}

export interface MessageQueryParams {
  readonly box: "all" | "inbox" | "sent" | "deadletter";
  readonly threadId?: string;
  readonly limit: number;
}

export interface EventQueryParams {
  readonly kind?: string;
  readonly authorId?: string;
  readonly scope?: string;
  readonly entity?: string;
  readonly limit: number;
}

export interface WorkspaceQueryParams {
  readonly agentId?: string;
  readonly phase?: string;
  readonly limit: number;
}

/**
 * Typed gateway to the co-hosted Flair instance.
 * Every mutating or scoped operation takes the verified ConsolePrincipal
 * so authorization and Flair context binding are enforced centrally.
 */
export interface FlairGateway extends AuthLookupStore {
  probeCapabilities(): Promise<CapabilitiesDto["flair"]>;

  listAgents(caller: ConsolePrincipal): Promise<readonly AgentDto[]>;
  getAgentDetail(
    caller: ConsolePrincipal,
    agentId: string,
  ): Promise<{
    readonly agent: AgentDto;
    readonly credentials: readonly CredentialDto[];
    readonly relationships: readonly RelationshipDto[];
    readonly recentEvents: readonly OrgEventDto[];
    readonly workspaces: readonly WorkspaceStateDto[];
  } | null>;
  createAgent(caller: ConsolePrincipal, input: CreateAgentInput): Promise<AgentDto>;
  setAgentStatus(
    caller: ConsolePrincipal,
    agentId: string,
    status: PrincipalStatus,
  ): Promise<AgentDto | null>;

  listPresence(caller: ConsolePrincipal): Promise<readonly PresenceDto[]>;

  listCredentials(
    caller: ConsolePrincipal,
    principalId?: string,
  ): Promise<readonly CredentialDto[]>;
  linkIdpCredential(caller: ConsolePrincipal, input: LinkIdpInput): Promise<CredentialDto>;
  updateCredential(
    caller: ConsolePrincipal,
    credentialId: string,
    input: UpdateCredentialInput,
  ): Promise<CredentialDto | null>;
  deleteCredential(caller: ConsolePrincipal, credentialId: string): Promise<boolean>;

  listMemories(caller: ConsolePrincipal, params: MemoryQueryParams): Promise<readonly MemoryDto[]>;
  recallMemories(caller: ConsolePrincipal, input: RecallInput): Promise<readonly MemoryDto[]>;
  createMemory(caller: ConsolePrincipal, input: CreateMemoryInput): Promise<MemoryDto>;
  updateMemory(
    caller: ConsolePrincipal,
    memoryId: string,
    input: UpdateMemoryInput,
  ): Promise<MemoryDto | null>;
  archiveMemory(caller: ConsolePrincipal, memoryId: string): Promise<MemoryDto | null>;

  listMemoryCandidates(caller: ConsolePrincipal): Promise<readonly MemoryCandidateDto[]>;
  promoteMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
    rationale?: string,
  ): Promise<MemoryCandidateDto | null>;
  rejectMemoryCandidate(
    caller: ConsolePrincipal,
    candidateId: string,
    rationale?: string,
  ): Promise<MemoryCandidateDto | null>;

  listSoul(caller: ConsolePrincipal, agentId?: string): Promise<readonly SoulEntryDto[]>;
  upsertSoulEntry(
    caller: ConsolePrincipal,
    targetAgentId: string,
    key: string,
    value: string,
  ): Promise<SoulEntryDto>;

  listSkills(caller: ConsolePrincipal, agentId?: string): Promise<readonly SkillAssignmentDto[]>;

  listMessages(
    caller: ConsolePrincipal,
    params: MessageQueryParams,
  ): Promise<readonly MessageDto[]>;
  ackMessage(caller: ConsolePrincipal, messageId: string): Promise<MessageDto | null>;

  listEvents(caller: ConsolePrincipal, params: EventQueryParams): Promise<readonly OrgEventDto[]>;
  createEvent(caller: ConsolePrincipal, input: CreateEventInput): Promise<OrgEventDto>;

  listWorkspaces(
    caller: ConsolePrincipal,
    params: WorkspaceQueryParams,
  ): Promise<readonly WorkspaceStateDto[]>;

  getFederationOverview(caller: ConsolePrincipal): Promise<{
    readonly instance: InstanceDto | null;
    readonly peers: readonly PeerDto[];
    readonly syncLogs: readonly SyncLogDto[];
    readonly retries: readonly FederationRetryDto[];
  }>;

  getInstanceOverview(caller: ConsolePrincipal): Promise<{
    readonly instance: InstanceDto | null;
    readonly counts: {
      readonly principals: number;
      readonly activePrincipals: number;
      readonly humans: number;
      readonly agents: number;
      readonly memories: number;
      readonly messages: number;
      readonly deadLetters: number;
      readonly events: number;
      readonly peers: number;
    };
  }>;
}

/**
 * Progressive extension seam for optional TPS / Bob / CLI adapters.
 * Adapters only activate when detect() returns true, keeping Flair-only
 * deployments clean and dependency-free.
 */
export interface ConsoleAdapter {
  readonly id: string;
  readonly label: string;
  readonly version: string;
  readonly description: string;
  detect(): Promise<boolean> | boolean;
  getFeatures(): readonly string[];
  handle(
    subPath: string,
    req: HttpRequestLike,
    caller: ConsolePrincipal,
  ): Promise<HttpResponseLike | null>;
}
