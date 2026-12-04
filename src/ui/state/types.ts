export type PrincipalKind = "human" | "agent";
export type PrincipalStatus = "active" | "deactivated";
export type PresenceStatus = "active" | "idle" | "stale" | "offline";
export type PresenceActivity = "coding" | "reviewing" | "planning" | "debugging" | "idle";

export interface OAuthProviderLink {
  readonly id: string;
  readonly label: string;
  readonly loginUrl: string;
}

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

export interface SessionState {
  readonly authenticated: boolean;
  readonly mapped: boolean;
  readonly authMode?: "oauth" | "dev-loopback";
  readonly principal?: ConsolePrincipal;
  readonly csrfToken?: string;
  readonly code?: string;
  readonly error?: string;
  readonly oauthProvider?: string;
  readonly oauthSubject?: string;
  readonly providers: readonly OAuthProviderLink[];
  readonly basePath: string;
}

export interface AdapterCapability {
  readonly id: string;
  readonly label: string;
  readonly version: string;
  readonly description: string;
  readonly features: readonly string[];
}

export interface Capabilities {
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
  readonly adapters: readonly AdapterCapability[];
}

export interface Presence {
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

export interface Agent {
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
  readonly presence?: Presence;
}

export interface Credential {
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

export interface Relationship {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly kind: string;
  readonly weight?: number;
  readonly updatedAt?: string;
}

export interface Memory {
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

export interface MemoryCandidate {
  readonly id: string;
  readonly agentId: string;
  readonly content: string;
  readonly status: string;
  readonly durability?: string;
  readonly tags: readonly string[];
  readonly reason?: string;
  readonly createdAt?: string;
}

export interface SoulEntry {
  readonly id: string;
  readonly agentId: string;
  readonly key: string;
  readonly value: string;
  readonly updatedAt?: string;
}

export interface SkillAssignment {
  readonly id: string;
  readonly agentId: string;
  readonly skillId: string;
  readonly scope?: string;
  readonly status?: string;
  readonly updatedAt?: string;
}

export interface RelayMessage {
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

export interface OrgEvent {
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

export interface WorkspaceState {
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

export interface SectorSummary {
  readonly coding: number;
  readonly reviewing: number;
  readonly planning: number;
  readonly debugging: number;
  readonly idle: number;
  readonly stale: number;
  readonly offline: number;
}

export interface OverviewPayload {
  readonly generatedAt: string;
  readonly sectors: SectorSummary;
  readonly stats: {
    readonly totalPrincipals: number;
    readonly activeOnline: number;
    readonly idleCount: number;
    readonly staleCount: number;
    readonly recentEvents: number;
    readonly unreadInbox: number;
    readonly deadLetters: number;
  };
  readonly roster: readonly Agent[];
  readonly recentEvents: readonly OrgEvent[];
  readonly adapters: readonly AdapterCapability[];
}

export interface AgentDetailPayload {
  readonly agent: Agent;
  readonly credentials: readonly Credential[];
  readonly relationships: readonly Relationship[];
  readonly recentEvents: readonly OrgEvent[];
  readonly workspaces: readonly WorkspaceState[];
}

export interface FederationPayload {
  readonly instance: {
    readonly id: string;
    readonly name?: string;
    readonly role?: string;
    readonly publicUrl?: string;
    readonly flairVersion?: string;
    readonly harperVersion?: string;
  } | null;
  readonly peers: readonly {
    readonly id: string;
    readonly name?: string;
    readonly url?: string;
    readonly status: string;
    readonly lastSyncAt?: string;
    readonly direction?: string;
  }[];
  readonly syncLogs: readonly {
    readonly id: string;
    readonly peerId: string;
    readonly direction: string;
    readonly recordCount: number;
    readonly skippedCount: number;
    readonly status: string;
    readonly error?: string;
    readonly durationMs?: number;
    readonly createdAt?: string;
  }[];
  readonly retries: readonly {
    readonly id: string;
    readonly table: string;
    readonly recordId: string;
    readonly state: string;
    readonly attempts: number;
    readonly lastReason?: string;
    readonly firstRefusedAt?: string;
  }[];
}

export interface InstancePayload {
  readonly instance: FederationPayload["instance"];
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
}
