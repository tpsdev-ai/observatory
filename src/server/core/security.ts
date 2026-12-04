import { createHmac, timingSafeEqual } from "node:crypto";
import type { HttpRequestLike, HttpResponseLike } from "./types.js";

export const CSRF_HEADER_NAME = "x-tps-csrf";
export const DEV_TOKEN_HEADER_NAME = "x-tps-dev-token";
export const DEV_TOKEN_COOKIE_NAME = "tps_obs_dev_token";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

export function buildSecurityHeaders(opts: {
  readonly isApi: boolean;
  readonly contentType: string;
  readonly cacheControl?: string;
}): Record<string, string> {
  return {
    "Content-Type": opts.contentType,
    "Content-Security-Policy": STRICT_CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": opts.cacheControl ?? (opts.isApi ? "no-store" : "no-cache"),
  };
}

export function jsonResponse(
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): HttpResponseLike {
  return {
    status,
    headers: {
      ...buildSecurityHeaders({
        isApi: true,
        contentType: "application/json; charset=utf-8",
      }),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

export function getHeader(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return v[0];
      return v;
    }
  }
  return undefined;
}

function getCookie(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const raw = getHeader(headers, "cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

/**
 * Strict loopback check for OBSERVATORY_DEV_LOCAL_PRINCIPAL.
 * Refuses if:
 *  - remoteAddress is missing or not loopback (127.0.0.1 / ::1 / ::ffff:127.0.0.1)
 *  - ANY forwarding header is present (prevents proxy/Fabric bypass)
 *  - Host header is missing or not localhost / 127.0.0.1 / [::1] (with optional port)
 */
export function isLoopbackRequest(req: HttpRequestLike): boolean {
  const addr = (req.remoteAddress ?? "").trim();
  const isLoopbackAddr = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  if (!isLoopbackAddr) return false;

  // Reject any proxy-forwarded request outright — dev-loopback is strictly direct local socket only.
  if (
    getHeader(req.headers, "x-forwarded-for") !== undefined ||
    getHeader(req.headers, "forwarded") !== undefined ||
    getHeader(req.headers, "x-real-ip") !== undefined ||
    getHeader(req.headers, "cf-connecting-ip") !== undefined
  ) {
    return false;
  }

  const host = (getHeader(req.headers, "host") ?? "").trim().toLowerCase();
  if (!host) return false;
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host);
}

/**
 * Verify the per-boot token required for loopback local-dev auth.
 * Accepts X-TPS-Dev-Token header or tps_obs_dev_token cookie, compared in constant time.
 */
export function verifyDevLocalToken(req: HttpRequestLike, expectedToken: string | null): boolean {
  if (!expectedToken || expectedToken.length < 24) return false;
  const presented =
    getHeader(req.headers, DEV_TOKEN_HEADER_NAME)?.trim() ||
    getCookie(req.headers, DEV_TOKEN_COOKIE_NAME);
  if (!presented) return false;
  return safeEqualStrings(presented, expectedToken);
}

/**
 * Mint a deterministic, session-bound CSRF synchronizer token.
 * Derived with HMAC-SHA256 so it works cleanly across Harper worker threads
 * when OBSERVATORY_CSRF_SECRET is configured, and never leaks the session ID.
 */
export function mintCsrfToken(secret: string, sessionId: string): string {
  if (!secret || !sessionId) {
    throw new Error("mintCsrfToken requires non-empty secret and sessionId");
  }
  return createHmac("sha256", secret).update(`tps-obs-csrf-v1:${sessionId}`).digest("base64url");
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase();
}

export type CsrfCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Defense-in-depth CSRF verification for all mutating requests (POST/PUT/PATCH/DELETE):
 *  1. If Sec-Fetch-Site is present, it MUST be "same-origin".
 *  2. Origin (or Referer fallback) MUST be present and match the request Host.
 *  3. X-TPS-CSRF header MUST match mintCsrfToken(secret, sessionId) via constant-time compare.
 */
export function verifyCsrf(
  req: HttpRequestLike,
  opts: { readonly secret: string; readonly sessionId: string },
): CsrfCheckResult {
  const secFetchSite = getHeader(req.headers, "sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return { ok: false, reason: "cross-site fetch rejected" };
  }

  const host = getHeader(req.headers, "host");
  const origin = getHeader(req.headers, "origin")?.trim();
  const referer = getHeader(req.headers, "referer")?.trim();

  if (!host) {
    return { ok: false, reason: "missing host header" };
  }
  const expectedHost = normalizeHost(host);

  const sourceUrl = origin || referer;
  if (!sourceUrl || sourceUrl === "null") {
    return { ok: false, reason: "missing or null origin header" };
  }

  let parsedSource: URL;
  try {
    parsedSource = new URL(sourceUrl);
  } catch {
    return { ok: false, reason: "malformed origin header" };
  }

  if (parsedSource.protocol !== "http:" && parsedSource.protocol !== "https:") {
    return { ok: false, reason: "invalid origin scheme" };
  }
  if (normalizeHost(parsedSource.host) !== expectedHost) {
    return { ok: false, reason: "origin host mismatch" };
  }

  const presented = getHeader(req.headers, CSRF_HEADER_NAME)?.trim();
  if (!presented) {
    return { ok: false, reason: "missing CSRF token" };
  }

  const expected = mintCsrfToken(opts.secret, opts.sessionId);
  if (!safeEqualStrings(presented, expected)) {
    return { ok: false, reason: "invalid CSRF token" };
  }

  return { ok: true };
}

/**
 * Recursively reject prototype-pollution keys (__proto__, constructor, prototype).
 */
export function containsForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 16) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => containsForbiddenKey(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (containsForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

export type BodyParseResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status: 400 | 413 | 415; readonly error: string };

/**
 * Strict, bounded, prototype-pollution-safe JSON body parser.
 */
export function parseJsonBody(req: HttpRequestLike, maxBodyBytes: number): BodyParseResult {
  const contentType = getHeader(req.headers, "content-type")?.toLowerCase() ?? "";
  if (contentType && !contentType.includes("application/json")) {
    return { ok: false, status: 415, error: "Content-Type must be application/json" };
  }

  let parsed: unknown;
  if (req.rawBody !== undefined && req.rawBody !== null) {
    const rawBuf =
      typeof req.rawBody === "string" ? Buffer.from(req.rawBody, "utf8") : Buffer.from(req.rawBody);
    if (rawBuf.byteLength > maxBodyBytes) {
      return { ok: false, status: 413, error: `Request body exceeds ${maxBodyBytes} byte limit` };
    }
    const text = rawBuf.toString("utf8").trim();
    if (!text) {
      return { ok: true, data: {} };
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON payload" };
    }
  } else if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > maxBodyBytes) {
        return { ok: false, status: 413, error: `Request body exceeds ${maxBodyBytes} byte limit` };
      }
      const text = req.body.trim();
      if (!text) return { ok: true, data: {} };
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, status: 400, error: "Invalid JSON payload" };
      }
    } else {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, "utf8") > maxBodyBytes) {
        return { ok: false, status: 413, error: `Request body exceeds ${maxBodyBytes} byte limit` };
      }
      parsed = req.body;
    }
  } else {
    return { ok: true, data: {} };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "JSON body must be an object" };
  }
  if (containsForbiddenKey(parsed)) {
    return { ok: false, status: 400, error: "Forbidden property name in payload" };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

/**
 * Strip ASCII control chars (except newline/tab when multiline allowed) and cap length.
 */
export function sanitizeBoundedString(
  value: unknown,
  opts: { readonly maxLen: number; readonly multiline?: boolean; readonly required?: boolean },
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  if (value === undefined || value === null) {
    if (opts.required) return { ok: false, error: "required string missing" };
    return { ok: true, value: "" };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "expected a string" };
  }
  let cleaned = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) continue;
    if (code < 0x20) {
      if (opts.multiline && (code === 0x09 || code === 0x0a || code === 0x0d)) {
        cleaned += value[i];
      }
      continue;
    }
    cleaned += value[i];
  }
  const trimmed = cleaned.trim();
  if (opts.required && trimmed.length === 0) {
    return { ok: false, error: "string cannot be empty" };
  }
  if (trimmed.length > opts.maxLen) {
    return { ok: false, error: `exceeds maximum length of ${opts.maxLen}` };
  }
  return { ok: true, value: trimmed };
}

export function sanitizeStringArray(
  value: unknown,
  opts: { readonly maxItems: number; readonly maxItemLen: number },
):
  | { readonly ok: true; readonly value: string[] }
  | { readonly ok: false; readonly error: string } {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: "expected an array of strings" };
  if (value.length > opts.maxItems) {
    return { ok: false, error: `too many items (max ${opts.maxItems})` };
  }
  const out: string[] = [];
  for (const item of value) {
    const res = sanitizeBoundedString(item, { maxLen: opts.maxItemLen, required: true });
    if (!res.ok) return { ok: false, error: `invalid array item: ${res.error}` };
    if (!out.includes(res.value)) out.push(res.value);
  }
  return { ok: true, value: out };
}

export function isValidIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}

export function clampLimit(raw: string | null | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}
