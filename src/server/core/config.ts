export interface ObservatoryConfig {
  readonly basePath: string;
  readonly oauthProviders: readonly string[];
  readonly csrfSecret: string;
  readonly devLocalPrincipal: string | null;
  readonly devLocalToken: string | null;
  readonly devLoopbackListenerOnly: boolean;
  readonly idleThresholdMs: number;
  readonly offlineThresholdMs: number;
  readonly maxBodyBytes: number;
  readonly version: string;
}

const VALID_BASE_SEGMENT = /^[a-z0-9][a-z0-9_-]*$/i;
const VALID_PROVIDER = /^[a-z0-9][a-z0-9_-]*$/i;
const VALID_AGENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackBindHost(raw: string | undefined): boolean {
  if (!raw) return false;
  return LOOPBACK_BIND_HOSTS.has(raw.trim().toLowerCase());
}

/**
 * Harper 5.3.6 binds TCP ports via `HTTP_PORT` / `HTTP_SECUREPORT` using
 * `host:port` syntax (threadServer.js:398-408). A bare numeric port like `9926`
 * binds `{ host: '::', port: 9926 }` (all interfaces — NOT loopback-only).
 * Returns true iff the spec carries an explicit loopback host (`127.0.0.1`,
 * `::1`, `[::1]`, or `localhost`) and a valid numeric port.
 */
export function isLoopbackPortSpec(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) return false;
  const host = trimmed.slice(0, lastColon).replace(/[[\]]/g, "");
  const port = Number(trimmed.slice(lastColon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  return isLoopbackBindHost(host);
}

/**
 * Verify Harper's configured HTTP/HTTPS listeners are exclusively loopback-bound.
 * Fails closed (false) if no port spec is configured or if any configured HTTP
 * or HTTPS port binds a non-loopback or wildcard interface.
 */
export function isHarperEnvLoopbackOnly(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const specs = [env.HTTP_PORT, env.HTTP_SECUREPORT]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v && v.length > 0));
  if (specs.length === 0) return false;
  return specs.every((spec) => isLoopbackPortSpec(spec));
}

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
      // Preserve exact providerConfigId casing (matching @harperfast/oauth and Flair XAA).
      const p = part.trim();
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
  const clampedFallback = Math.min(Math.max(fallback, min), max);
  if (!raw) return clampedFallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return clampedFallback;
  }
  return n;
}

export interface LoadConfigOptions {
  readonly version?: string;
  readonly loopbackListenerOnly?: boolean;
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  versionOrOpts: string | LoadConfigOptions = "0.2.0",
): ObservatoryConfig {
  const opts: LoadConfigOptions =
    typeof versionOrOpts === "string" ? { version: versionOrOpts } : versionOrOpts;
  const version = opts.version ?? "0.2.0";
  const basePath = normalizeBasePath(env.OBSERVATORY_BASE_PATH);
  const oauthProviders = parseOAuthProviders(env);

  // Require an explicit shared secret across all Harper workers so CSRF tokens
  // never diverge between threads (tps-flint #8).
  const envCsrf = env.OBSERVATORY_CSRF_SECRET?.trim();
  if (!envCsrf || envCsrf.length < 32) {
    throw new Error(
      "OBSERVATORY_CSRF_SECRET is required and must be at least 32 characters (shared across Harper workers)",
    );
  }

  const rawDevPrincipal = env.OBSERVATORY_DEV_LOCAL_PRINCIPAL?.trim() || null;
  if (rawDevPrincipal && !VALID_AGENT_ID.test(rawDevPrincipal)) {
    throw new Error(`Invalid OBSERVATORY_DEV_LOCAL_PRINCIPAL: "${rawDevPrincipal}"`);
  }

  // Require one explicit shared dev token across all Harper workers whenever
  // dev-loopback mode is enabled — never generate per-worker tokens or log secrets.
  let devLocalToken: string | null = null;
  if (rawDevPrincipal) {
    const explicitDevToken = env.OBSERVATORY_DEV_LOCAL_TOKEN?.trim();
    if (!explicitDevToken || explicitDevToken.length < 24) {
      throw new Error(
        "OBSERVATORY_DEV_LOCAL_TOKEN is required (at least 24 characters) whenever OBSERVATORY_DEV_LOCAL_PRINCIPAL is set",
      );
    }
    devLocalToken = explicitDevToken;
  }

  const devLoopbackListenerOnly = opts.loopbackListenerOnly ?? isHarperEnvLoopbackOnly(env);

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
    csrfSecret: envCsrf,
    devLocalPrincipal: rawDevPrincipal,
    devLocalToken,
    devLoopbackListenerOnly,
    idleThresholdMs,
    offlineThresholdMs,
    maxBodyBytes,
    version,
  });
}
