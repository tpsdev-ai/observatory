import type { PresenceActivity, PresenceDto, PresenceStatus } from "./types.js";

const VALID_ACTIVITIES = new Set<PresenceActivity>([
  "coding",
  "reviewing",
  "planning",
  "debugging",
  "idle",
]);

export interface RawPresenceRow {
  readonly agentId?: string;
  readonly lastHeartbeatAt?: number | bigint | string | null;
  readonly currentTask?: string | null;
  readonly activity?: string | null;
  readonly activityUpdatedAt?: number | bigint | string | null;
  readonly flairVersion?: string | null;
  readonly harperVersion?: string | null;
  readonly originatorInstanceId?: string | null;
}

function toTimestampMs(value: number | bigint | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function normalizeActivity(raw: unknown): PresenceActivity {
  if (typeof raw === "string" && VALID_ACTIVITIES.has(raw as PresenceActivity)) {
    return raw as PresenceActivity;
  }
  return "idle";
}

/**
 * Derive live presence status server-side on every read so a missed heartbeat
 * immediately transitions active -> idle -> stale without relying on a stale stored string.
 */
export function derivePresenceStatus(
  lastHeartbeatAt: number | null,
  activity: PresenceActivity,
  nowMs: number,
  thresholds: { readonly idleThresholdMs: number; readonly offlineThresholdMs: number },
): { readonly status: PresenceStatus; readonly ageMs: number | null } {
  if (lastHeartbeatAt === null) {
    return { status: "offline", ageMs: null };
  }
  const ageMs = Math.max(0, nowMs - lastHeartbeatAt);
  if (ageMs > thresholds.offlineThresholdMs) {
    return { status: "stale", ageMs };
  }
  if (ageMs > thresholds.idleThresholdMs || activity === "idle") {
    return { status: "idle", ageMs };
  }
  return { status: "active", ageMs };
}

export function projectPresence(
  row: RawPresenceRow,
  nowMs: number,
  thresholds: { readonly idleThresholdMs: number; readonly offlineThresholdMs: number },
): PresenceDto | null {
  const agentId = typeof row.agentId === "string" ? row.agentId.trim() : "";
  if (!agentId) return null;

  const lastHeartbeatAt = toTimestampMs(row.lastHeartbeatAt);
  const activityUpdatedAt = toTimestampMs(row.activityUpdatedAt) ?? lastHeartbeatAt;
  const rawActivity = normalizeActivity(row.activity);
  const { status, ageMs } = derivePresenceStatus(lastHeartbeatAt, rawActivity, nowMs, thresholds);
  const activity: PresenceActivity =
    status === "stale" || status === "offline" ? "idle" : rawActivity;

  const currentTask =
    typeof row.currentTask === "string" && row.currentTask.trim().length > 0
      ? row.currentTask.trim().slice(0, 200)
      : null;

  return {
    agentId,
    status,
    activity,
    currentTask,
    lastHeartbeatAt,
    activityUpdatedAt,
    flairVersion: typeof row.flairVersion === "string" ? row.flairVersion.slice(0, 64) : null,
    harperVersion: typeof row.harperVersion === "string" ? row.harperVersion.slice(0, 64) : null,
    originatorInstanceId:
      typeof row.originatorInstanceId === "string" ? row.originatorInstanceId.slice(0, 128) : null,
    ageMs,
  };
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

export function summarizeSectors(
  presences: readonly PresenceDto[],
  totalAgents: number,
): SectorSummary {
  let coding = 0;
  let reviewing = 0;
  let planning = 0;
  let debugging = 0;
  let idle = 0;
  let stale = 0;
  let offline = 0;

  for (const p of presences) {
    if (p.status === "stale") {
      stale++;
    } else if (p.status === "offline") {
      offline++;
    } else if (p.status === "idle") {
      idle++;
    } else if (p.activity === "coding") {
      coding++;
    } else if (p.activity === "reviewing") {
      reviewing++;
    } else if (p.activity === "planning") {
      planning++;
    } else if (p.activity === "debugging") {
      debugging++;
    } else {
      idle++;
    }
  }

  const accounted = presences.length;
  if (totalAgents > accounted) {
    offline += totalAgents - accounted;
  }

  return { coding, reviewing, planning, debugging, idle, stale, offline };
}
