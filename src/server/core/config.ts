import { randomBytes } from "node:crypto";

export interface ObservatoryConfig {
  readonly basePath: string;
  readonly oauthProviders: readonly string[];
  readonly csrfSecret: string;
  readonly devLocalPrincipal: string | null;
  readonly idleThresholdMs: number;
  readonly offlineThresholdMs: number;
  readonly maxBodyBytes: number;
  readonly version: string;
}

const VALID_BASE_SEGMENT = /^[a-z0-9][a-z0-9_-]*$/i;
const VALID_PROVIDER = /^[a-z0-9][a-z0-9_-]*$/i;
const VALID_AGENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Normalize and validate OBSERVATORY_BASE_PATH.
 * Rejects path traversal, query strings, slashes-only, or invalid characters.
 * Always returns a single-or-multi-segment leading-slash path without trailing slash (e.g. "/obs").
 */
export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? "/obs").trim();
  if (!trimmed || trimmed === "/") {
    throw new Error("OBSERVATORY_BASE_PATH must be a non-root prefix such as /obs");
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("..")) {
    throw new Error(`Invalid OBSERVATORY_BASE_PATH: "${trimmed}"`);
  }
  const segments = trimmed.replace(/^\/+|\/+$/g, "").split("/");
  if (segments.length === 0 || segments.some((seg) => !VALID_BASE_SEGMENT.test(seg))) {
    throw new Error(`Invalid OBSERVATORY_BASE_PATH segments: "${trimmed}"`);
  }
  return `/${segments.join("/")}`;
}

export function parseOAuthProviders(env: Readonly<Record<string, string | undefined>>): string[] {
  const explicit = env.OBSERVATORY_OAUTH_PROVIDERS?.trim();
  if (explicit) {
    const out: string[] = [];
    for (const part of explicit.split(",")) {
      const p = part.trim().toLowerCase();
      if (p && VALID_PROVIDER.test(p) && !out.includes(p)) {
        out.push(p);
      }
    }
    return out;
  }

  // Infer configured providers from standard @harperfast/oauth environment variables.
  const inferred: string[] = [];
  if (env.OAUTH_GITHUB_CLIENT_ID && env.OAUTH_GITHUB_CLIENT_SECRET) {
    inferred.push("github");
  }
  if (env.OAUTH_GOOGLE_CLIENT_ID && env.OAUTH_GOOGLE_CLIENT_SECRET) {
    inferred.push("google");
  }
  if (env.OAUTH_AZURE_CLIENT_ID && env.OAUTH_AZURE_CLIENT_SECRET) {
    inferred.push("azure");
  }
  if (env.OAUTH_AUTH0_CLIENT_ID && env.OAUTH_AUTH0_CLIENT_SECRET) {
    inferred.push("auth0");
  }
  if (env.OAUTH_OKTA_CLIENT_ID && env.OAUTH_OKTA_CLIENT_SECRET) {
    inferred.push("okta");
  }
  if (env.OAUTH_OIDC_CLIENT_ID && env.OAUTH_OIDC_CLIENT_SECRET) {
    inferred.push("oidc");
  }
  return inferred;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return fallback;
  }
  return n;
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  version = "0.2.0",
): ObservatoryConfig {
  const basePath = normalizeBasePath(env.OBSERVATORY_BASE_PATH);
  const oauthProviders = parseOAuthProviders(env);

  const envCsrf = env.OBSERVATORY_CSRF_SECRET?.trim();
  if (envCsrf && envCsrf.length < 32) {
    throw new Error("OBSERVATORY_CSRF_SECRET must be at least 32 characters when explicitly set");
  }
  const csrfSecret = envCsrf || randomBytes(32).toString("hex");

  const rawDevPrincipal = env.OBSERVATORY_DEV_LOCAL_PRINCIPAL?.trim() || null;
  if (rawDevPrincipal && !VALID_AGENT_ID.test(rawDevPrincipal)) {
    throw new Error(`Invalid OBSERVATORY_DEV_LOCAL_PRINCIPAL: "${rawDevPrincipal}"`);
  }

  const idleThresholdMs = parsePositiveInt(
    env.PRESENCE_IDLE_THRESHOLD_MS,
    90_000,
    5_000,
    86_400_000,
  );
  const offlineThresholdMs = parsePositiveInt(
    env.PRESENCE_OFFLINE_THRESHOLD_MS,
    600_000,
    idleThresholdMs,
    86_400_000,
  );
  const maxBodyBytes = parsePositiveInt(env.OBSERVATORY_MAX_BODY_BYTES, 65_536, 1_024, 1_048_576);

  return Object.freeze({
    basePath,
    oauthProviders: Object.freeze(oauthProviders),
    csrfSecret,
    devLocalPrincipal: rawDevPrincipal,
    idleThresholdMs,
    offlineThresholdMs,
    maxBodyBytes,
    version,
  });
}
