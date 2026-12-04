import { computed, signal } from "@preact/signals";
import { ApiError, createApiClient, detectBasePath } from "./api.js";
import { tacticalAudio } from "./audio.js";
import type {
  Agent,
  AgentDetailPayload,
  Capabilities,
  Credential,
  FederationPayload,
  InstancePayload,
  Memory,
  MemoryCandidate,
  OrgEvent,
  OverviewPayload,
  RelayMessage,
  SessionState,
  SkillAssignment,
  SoulEntry,
  WorkspaceState,
} from "./types.js";

export type ActiveTab = "overview" | "agents" | "memory" | "mail" | "activity" | "federation";

export interface ToastMessage {
  readonly id: number;
  readonly kind: "info" | "success" | "error";
  readonly text: string;
}

export const basePath = detectBasePath();
export const api = createApiClient(basePath);

export const sessionSig = signal<SessionState | null>(null);
export const capabilitiesSig = signal<Capabilities | null>(null);
export const loadingBootSig = signal<boolean>(true);
export const activeTabSig = signal<ActiveTab>("overview");
export const commandDeckOpenSig = signal<boolean>(false);
export const crtFxSig = signal<boolean>(true);
export const audioEnabledSig = signal<boolean>(false);
export const pollIntervalMsSig = signal<number>(15_000);
export const lastSyncAtSig = signal<string | null>(null);
export const toastsSig = signal<readonly ToastMessage[]>([]);

// Domain data signals
export const overviewSig = signal<OverviewPayload | null>(null);
export const agentsSig = signal<readonly Agent[]>([]);
export const selectedAgentIdSig = signal<string | null>(null);
export const agentDetailSig = signal<AgentDetailPayload | null>(null);
export const credentialsSig = signal<readonly Credential[]>([]);
export const memoriesSig = signal<readonly Memory[]>([]);
export const candidatesSig = signal<readonly MemoryCandidate[]>([]);
export const soulEntriesSig = signal<readonly SoulEntry[]>([]);
export const skillsSig = signal<readonly SkillAssignment[]>([]);
export const messagesSig = signal<readonly RelayMessage[]>([]);
export const eventsSig = signal<readonly OrgEvent[]>([]);
export const workspacesSig = signal<readonly WorkspaceState[]>([]);
export const federationSig = signal<FederationPayload | null>(null);
export const instanceSig = signal<InstancePayload | null>(null);

export const principalSig = computed(() =>
  sessionSig.value?.authenticated && sessionSig.value?.mapped
    ? (sessionSig.value.principal ?? null)
    : null,
);

export const isAdminSig = computed(() => principalSig.value?.admin === true);

let toastSeq = 1;
let sessionEpoch = 0;
let activePrincipalId: string | null = null;

/**
 * Reset all principal-scoped domain signals and advance the session epoch so
 * late responses started under a previous principal can never repopulate state.
 */
export function resetPrincipalScopedState(): void {
  sessionEpoch++;
  capabilitiesSig.value = null;
  overviewSig.value = null;
  agentsSig.value = [];
  selectedAgentIdSig.value = null;
  agentDetailSig.value = null;
  credentialsSig.value = [];
  memoriesSig.value = [];
  candidatesSig.value = [];
  soulEntriesSig.value = [];
  skillsSig.value = [];
  messagesSig.value = [];
  eventsSig.value = [];
  workspacesSig.value = [];
  federationSig.value = null;
  instanceSig.value = null;
  lastSyncAtSig.value = null;
  activeTabSig.value = "overview";
}

function applySessionState(next: SessionState): number {
  const nextPrincipalId = next.authenticated && next.mapped ? (next.principal?.id ?? null) : null;
  if (nextPrincipalId !== activePrincipalId) {
    resetPrincipalScopedState();
    activePrincipalId = nextPrincipalId;
  }
  sessionSig.value = next;
  api.setCsrfToken(next.csrfToken ?? null);
  return sessionEpoch;
}

export function pushToast(kind: ToastMessage["kind"], text: string): void {
  const id = toastSeq++;
  toastsSig.value = [...toastsSig.value.slice(-3), { id, kind, text }];
  if (kind === "error") tacticalAudio.play("alert");
  else if (kind === "success") tacticalAudio.play("confirm");
  setTimeout(() => {
    toastsSig.value = toastsSig.value.filter((t) => t.id !== id);
  }, 4500);
}

export function toggleCrtFx(): void {
  crtFxSig.value = !crtFxSig.value;
  tacticalAudio.play("click");
}

export function toggleAudio(): void {
  const next = !audioEnabledSig.value;
  audioEnabledSig.value = next;
  tacticalAudio.setEnabled(next);
}

export function navigateTab(tab: ActiveTab): void {
  if (tab === "federation" && !isAdminSig.value) return;
  activeTabSig.value = tab;
  tacticalAudio.play("click");
  void refreshTabData(tab);
}

let overviewGen = 0;
let agentsGen = 0;
let memoryGen = 0;
let messagesGen = 0;
let activityGen = 0;
let federationGen = 0;

export async function bootConsole(): Promise<void> {
  loadingBootSig.value = true;
  let sess: SessionState;
  try {
    sess = await api.get<SessionState>("/auth/session");
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : "Failed to connect to Observatory API";
    applySessionState({
      authenticated: false,
      mapped: false,
      error: msg,
      code: err instanceof ApiError ? err.code : "network_error",
      providers: [],
      basePath,
    });
    loadingBootSig.value = false;
    return;
  }

  const epoch = applySessionState(sess);
  if (!sess.authenticated || !sess.mapped) {
    loadingBootSig.value = false;
    return;
  }

  const gen = ++overviewGen;
  try {
    const [caps, ov] = await Promise.all([
      api.get<Capabilities>("/capabilities"),
      api.get<OverviewPayload>("/overview"),
    ]);
    if (epoch !== sessionEpoch || gen !== overviewGen) return;
    capabilitiesSig.value = caps;
    overviewSig.value = ov;
    agentsSig.value = ov.roster;
    eventsSig.value = ov.recentEvents;
    lastSyncAtSig.value = new Date().toLocaleTimeString();
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    // Keep the accepted session so the operator can retry without being bounced to the login gate.
    const msg = err instanceof Error ? err.message : "Failed to load initial console overview";
    pushToast("error", msg);
  } finally {
    loadingBootSig.value = false;
  }
}

export async function refreshOverview(): Promise<void> {
  if (!principalSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++overviewGen;
  const ov = await api.get<OverviewPayload>("/overview");
  if (epoch !== sessionEpoch || gen !== overviewGen) return;
  overviewSig.value = ov;
  agentsSig.value = ov.roster;
  eventsSig.value = ov.recentEvents;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function refreshAgents(): Promise<void> {
  if (!principalSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++agentsGen;
  const [agentsRes, credsRes] = await Promise.all([
    api.get<{ agents: readonly Agent[] }>("/agents"),
    api.get<{ credentials: readonly Credential[] }>("/credentials"),
  ]);
  if (epoch !== sessionEpoch || gen !== agentsGen) return;
  agentsSig.value = agentsRes.agents;
  credentialsSig.value = credsRes.credentials;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function openAgentDossier(agentId: string): Promise<void> {
  const epoch = sessionEpoch;
  selectedAgentIdSig.value = agentId;
  agentDetailSig.value = null;
  tacticalAudio.play("lock");
  try {
    const detail = await api.get<AgentDetailPayload>(`/agents/${encodeURIComponent(agentId)}`);
    if (epoch !== sessionEpoch) return;
    if (selectedAgentIdSig.value === agentId) {
      agentDetailSig.value = detail;
    }
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    pushToast("error", err instanceof Error ? err.message : "Failed to load principal dossier");
  }
}

export function closeAgentDossier(): void {
  selectedAgentIdSig.value = null;
  agentDetailSig.value = null;
  tacticalAudio.play("click");
}

export async function refreshMemoryBank(filters?: {
  readonly agentId?: string;
  readonly visibility?: string;
  readonly durability?: string;
  readonly tag?: string;
  readonly q?: string;
  readonly includeArchived?: boolean;
}): Promise<void> {
  if (!principalSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++memoryGen;
  const isCurrent = () => epoch === sessionEpoch && gen === memoryGen;
  const tasks: Promise<unknown>[] = [
    api.get<{ memories: readonly Memory[] }>("/memories", filters).then((r) => {
      if (isCurrent()) memoriesSig.value = r.memories;
    }),
    api.get<{ entries: readonly SoulEntry[] }>("/soul").then((r) => {
      if (isCurrent()) soulEntriesSig.value = r.entries;
    }),
    api.get<{ skills: readonly SkillAssignment[] }>("/skills").then((r) => {
      if (isCurrent()) skillsSig.value = r.skills;
    }),
  ];
  if (isAdminSig.value) {
    tasks.push(
      api.get<{ candidates: readonly MemoryCandidate[] }>("/candidates").then((r) => {
        if (isCurrent()) candidatesSig.value = r.candidates;
      }),
    );
  }
  await Promise.all(tasks);
  if (!isCurrent()) return;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function refreshMessages(
  box: "all" | "inbox" | "sent" | "deadletter" = "all",
): Promise<void> {
  if (!principalSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++messagesGen;
  const res = await api.get<{ messages: readonly RelayMessage[] }>("/messages", { box });
  if (epoch !== sessionEpoch || gen !== messagesGen) return;
  messagesSig.value = res.messages;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function refreshActivity(): Promise<void> {
  if (!principalSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++activityGen;
  const [evRes, wsRes] = await Promise.all([
    api.get<{ events: readonly OrgEvent[] }>("/events"),
    api.get<{ workspaces: readonly WorkspaceState[] }>("/workspaces"),
  ]);
  if (epoch !== sessionEpoch || gen !== activityGen) return;
  eventsSig.value = evRes.events;
  workspacesSig.value = wsRes.workspaces;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function refreshFederation(): Promise<void> {
  if (!isAdminSig.value) return;
  const epoch = sessionEpoch;
  const gen = ++federationGen;
  const [fed, inst] = await Promise.all([
    api.get<FederationPayload>("/ops/federation"),
    api.get<InstancePayload>("/ops/instance"),
  ]);
  if (epoch !== sessionEpoch || gen !== federationGen) return;
  federationSig.value = fed;
  instanceSig.value = inst;
  lastSyncAtSig.value = new Date().toLocaleTimeString();
}

export async function refreshTabData(tab: ActiveTab): Promise<void> {
  const epoch = sessionEpoch;
  try {
    if (tab === "overview") await refreshOverview();
    else if (tab === "agents") await refreshAgents();
    else if (tab === "memory") await refreshMemoryBank();
    else if (tab === "mail") await refreshMessages();
    else if (tab === "activity") await refreshActivity();
    else if (tab === "federation") await refreshFederation();
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      void bootConsole();
      return;
    }
    pushToast("error", err instanceof Error ? err.message : "Sync failed");
  }
}

export async function logout(): Promise<void> {
  try {
    const res = await api.post<{ ok: boolean; oauthLogoutUrl: string | null }>("/auth/logout");
    api.setCsrfToken(null);
    if (res.oauthLogoutUrl && sessionSig.value?.authMode === "oauth") {
      await fetch(res.oauthLogoutUrl, { method: "POST", credentials: "same-origin" }).catch(
        () => {},
      );
    }
  } catch {
    // Proceed to refresh session state even if server logout errors.
  }
  resetPrincipalScopedState();
  activePrincipalId = null;
  await bootConsole();
}

export function formatRelativeTime(isoOrMs: string | number | null | undefined): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === "") return "—";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "—";
  const diffMs = Math.max(0, Date.now() - ts);
  if (diffMs < 5_000) return "JUST NOW";
  if (diffMs < 60_000) return `${Math.round(diffMs / 1000)}S AGO`;
  if (diffMs < 3_600_000) return `${Math.round(diffMs / 60_000)}M AGO`;
  if (diffMs < 86_400_000) return `${Math.round(diffMs / 3_600_000)}H AGO`;
  return `${Math.round(diffMs / 86_400_000)}D AGO`;
}

export function isSafeHttpUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
