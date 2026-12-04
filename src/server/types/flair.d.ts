declare module "@tpsdev-ai/flair" {
  export interface CallContext {
    request: Record<string, unknown>;
    [key: string]: unknown;
  }

  export class InProcessContextError extends Error {
    constructor(message: string);
  }

  export interface FlairResourceRegistry {
    get(name: string): { Resource?: unknown } | undefined;
    getMatch?(name: string): { Resource?: unknown } | undefined;
    keys(): IterableIterator<string>;
  }

  export interface FlairServer {
    resources: FlairResourceRegistry;
  }

  export interface MemoryWriteOptions {
    durability?: "standard" | "persistent" | "permanent" | "ephemeral";
    visibility?: "private" | "shared";
    tags?: string[];
    type?: string;
    id?: string;
  }

  export interface MemorySearchOptions {
    tags?: string[];
    limit?: number;
    type?: string;
    durability?: string;
    visibility?: string;
    since?: string;
    asOf?: string;
  }

  export interface RecallOptions {
    limit?: number;
    includeTrust?: boolean;
    abstain?: boolean;
    scoring?: "raw" | "composite";
    minScore?: number;
    since?: string;
    asOf?: string;
    tag?: string;
    subject?: string;
    subjects?: string[];
  }

  export interface MemoryRecord {
    id: string;
    agentId: string;
    content: string;
    durability: string;
    visibility: string;
    createdAt: string;
    updatedAt: string;
    [key: string]: unknown;
  }

  export interface SearchResult {
    id: string;
    content: string;
    score: number;
    agentId: string;
    [key: string]: unknown;
  }

  export interface AgentMemoryHandle {
    write(content: string, opts?: MemoryWriteOptions): Promise<MemoryRecord>;
    get(id: string): Promise<MemoryRecord | null>;
    search(opts?: MemorySearchOptions): Promise<MemoryRecord[]>;
  }

  export class AgentHandle {
    readonly agentId: string;
    constructor(server: FlairServer, agentId: string);
    readonly memory: AgentMemoryHandle;
    recall(query: string, opts?: RecallOptions): Promise<SearchResult[]>;
  }

  export class AdminHandle {
    readonly agentId: string;
    constructor(server: FlairServer, agentId: string);
    registerAgent(
      id: string,
      opts?: {
        publicKey?: string;
        displayName?: string;
        runtime?: string;
        admin?: boolean;
      },
    ): Promise<Record<string, unknown>>;
    readonly memory: {
      get(id: string): Promise<MemoryRecord | null>;
      write(asAgentId: string, content: string, opts?: MemoryWriteOptions): Promise<MemoryRecord>;
    };
  }

  export class InternalHandle {
    constructor(server: FlairServer);
    readonly agentTable: {
      put(record: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
  }

  export class Flair {
    constructor(server: FlairServer);
    as(agentId: string): AgentHandle;
    readonly admin: AdminHandle;
    readonly internal: InternalHandle;
  }

  export function agentContext(agentId: string): CallContext;
  export function adminContext(agentId: string): CallContext;
  export function internalContext(): CallContext;
  export function collectionResource<T = Record<string, unknown>>(
    Cls: unknown,
    context: CallContext,
  ): Promise<T>;
}

declare module "@tpsdev-ai/flair/server" {
  export {
    adminContext,
    agentContext,
    type CallContext,
    collectionResource,
    InProcessContextError,
    internalContext,
  } from "@tpsdev-ai/flair";
}
