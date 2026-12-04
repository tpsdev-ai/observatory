import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FlairServer } from "@tpsdev-ai/flair";
import { databases, server } from "harper";
import { isLoopbackBindHost, loadConfig } from "./core/config.js";
import { createConsoleHandler } from "./core/handler.js";
import { jsonResponse } from "./core/security.js";
import type { HttpRequestLike, RequestSessionLike } from "./core/types.js";
import { HarperFlairGateway, type SyncLogReadOnlyTable } from "./flair/gateway.js";

export { AdapterRegistry } from "./core/adapters.js";
export { loadConfig, normalizeBasePath } from "./core/config.js";
export { createConsoleHandler } from "./core/handler.js";
export { createApiRouter } from "./core/router.js";
export { HarperFlairGateway } from "./flair/gateway.js";
export { createStaticAssetServer } from "./static/assets.js";

interface HarperRawHeaders {
  get?(name: string): string | null | undefined;
  entries?(): IterableIterator<[string, string]>;
  forEach?(cb: (value: string, key: string) => void): void;
  [key: string]: unknown;
}

interface HarperRawRequest {
  method?: string;
  url?: string;
  originalPathname?: string;
  headers?: HarperRawHeaders;
  ip?: string;
  session?: RequestSessionLike;
  body?: unknown;
  data?: unknown;
  text?: () => Promise<string>;
  _nodeRequest?: {
    url?: string;
    socket?: {
      remoteAddress?: string;
    };
    headers?: Record<string, string | string[] | undefined>;
  };
}

function extractFullRequestUrl(raw: HarperRawRequest, basePath: string): string {
  // Prefer _nodeRequest.url: preserves unstripped mount path (/obs vs /obs/),
  // raw percent-encoded traversal sequences, and the exact query string.
  if (typeof raw._nodeRequest?.url === "string" && raw._nodeRequest.url.length > 0) {
    return raw._nodeRequest.url;
  }
  const strippedUrl = raw.url ?? "/";
  const qIdx = strippedUrl.indexOf("?");
  const query = qIdx >= 0 ? strippedUrl.slice(qIdx) : "";
  if (typeof raw.originalPathname === "string" && raw.originalPathname.length > 0) {
    return `${raw.originalPathname}${query}`;
  }
  if (strippedUrl === basePath || strippedUrl.startsWith(`${basePath}/`)) {
    return strippedUrl;
  }
  return `${basePath}${strippedUrl.startsWith("/") ? strippedUrl : `/${strippedUrl}`}`;
}

function resolvePackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const candidate of [
      join(here, "..", "..", "package.json"),
      join(here, "..", "package.json"),
    ]) {
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { version?: string };
        if (pkg.version) return pkg.version;
      }
    }
  } catch {
    // Ignore version read failures; fallback below.
  }
  return "0.2.0";
}

function detectLoopbackOnlyListener(srv: unknown): boolean {
  // Check explicit Harper server HTTP host binding first, then standard env vars.
  // Fails closed (false) if host is unset, 0.0.0.0, ::, or non-loopback.
  const cfgHost = (srv as { config?: { http?: { host?: unknown } } } | null | undefined)?.config
    ?.http?.host;
  if (typeof cfgHost === "string" && cfgHost.trim().length > 0) {
    return isLoopbackBindHost(cfgHost);
  }
  const envHost = process.env.HTTP_HOST ?? process.env.HARPER_HTTP_HOST;
  if (typeof envHost === "string" && envHost.trim().length > 0) {
    return isLoopbackBindHost(envHost);
  }
  return false;
}

function extractHeaders(raw: HarperRawRequest): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  const nodeHeaders = raw._nodeRequest?.headers;
  if (nodeHeaders && typeof nodeHeaders === "object") {
    for (const [k, v] of Object.entries(nodeHeaders)) {
      out[k.toLowerCase()] = v;
    }
  }
  const h = raw.headers;
  if (!h || typeof h !== "object") return out;

  if (typeof h.entries === "function") {
    for (const [k, v] of h.entries()) {
      out[k.toLowerCase()] = v;
    }
  } else if (typeof h.forEach === "function") {
    h.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else {
    for (const [k, v] of Object.entries(h)) {
      if (typeof v === "string" || Array.isArray(v)) {
        out[k.toLowerCase()] = v as string | string[];
      }
    }
  }
  return out;
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds ${limit} byte limit`);
    this.name = "BodyTooLargeError";
  }
}

/**
 * Two-phase hard-capped request body reader (matching Flair's /mcp body guard).
 */
async function readRequestBodyCapped(
  raw: HarperRawRequest,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  maxBytes: number,
): Promise<string | undefined> {
  const method = (raw.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return undefined;
  }

  const rawContentLen = headers["content-length"];
  const lenStr = Array.isArray(rawContentLen) ? rawContentLen[0] : rawContentLen;
  if (lenStr !== undefined) {
    const declared = Number(lenStr);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new Error("Invalid Content-Length header");
    }
    if (declared > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }

  if (typeof raw.body === "string") {
    if (Buffer.byteLength(raw.body, "utf8") > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    return raw.body;
  }

  if (raw.body instanceof Uint8Array) {
    if (raw.body.byteLength > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    return Buffer.from(raw.body).toString("utf8");
  }

  if (raw.body && typeof raw.body === "object" && Symbol.asyncIterator in Object(raw.body)) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of raw.body as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  if (typeof raw.text === "function") {
    const text = await raw.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    return text;
  }

  if (raw.data !== undefined && raw.data !== null) {
    const text = typeof raw.data === "string" ? raw.data : JSON.stringify(raw.data);
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    return text;
  }

  return undefined;
}

/**
 * Synchronous Harper v5 component registration.
 * Must register `server.http` synchronously during Harper's VM jsResource load.
 */
function registerHarperComponent(): void {
  if (process.env.OBSERVATORY_NO_AUTOSTART === "1") {
    return;
  }

  const srv = server as unknown as FlairServer & {
    http?: (
      listener: (
        request: HarperRawRequest,
        nextLayer: (req: HarperRawRequest) => unknown,
      ) => unknown,
      options?: {
        readonly name?: string;
        readonly urlPath?: string;
        readonly before?: string;
        readonly after?: string;
      },
    ) => void;
  };
  if (!srv || typeof srv.http !== "function") {
    return;
  }

  const dbs = databases as unknown as { flair?: { SyncLog?: SyncLogReadOnlyTable } };
  const config = loadConfig(process.env, {
    version: resolvePackageVersion(),
    loopbackListenerOnly: detectLoopbackOnlyListener(srv),
  });
  if (
    config.devLocalPrincipal &&
    config.devLoopbackListenerOnly &&
    !process.env.OBSERVATORY_DEV_LOCAL_TOKEN
  ) {
    console.error(
      `[tps-observatory] local dev-loopback mode armed for non-admin principal "${config.devLocalPrincipal}" (present X-TPS-Dev-Token: ${config.devLocalToken})`,
    );
  }

  const flair = new HarperFlairGateway({
    server: srv,
    getSyncLogTable: () => dbs?.flair?.SyncLog,
    config,
  });
  const handle = createConsoleHandler({ config, flair });

  srv.http(
    async (rawReq, nextLayer) => {
      const headers = extractHeaders(rawReq);
      let rawBody: string | undefined;
      try {
        rawBody = await readRequestBodyCapped(rawReq, headers, config.maxBodyBytes);
      } catch (err) {
        const errRes =
          err instanceof BodyTooLargeError
            ? jsonResponse(413, { error: err.message, code: "body_too_large" })
            : jsonResponse(400, { error: "Invalid request body", code: "invalid_body" });
        return {
          status: errRes.status,
          headers: new Headers(errRes.headers),
          body: errRes.body,
        };
      }

      const normalizedReq: HttpRequestLike = {
        method: rawReq.method ?? "GET",
        url: extractFullRequestUrl(rawReq, config.basePath),
        headers,
        remoteAddress: rawReq._nodeRequest?.socket?.remoteAddress ?? rawReq.ip,
        session: rawReq.session,
        rawBody,
        body: rawReq.data,
      };

      const res = await handle(normalizedReq);
      if (res) {
        return {
          status: res.status,
          headers: new Headers(res.headers),
          body: res.body,
        };
      }
      return nextLayer(rawReq);
    },
    {
      name: "tps-observatory",
      urlPath: config.basePath,
      after: "authentication",
      before: "rest",
    },
  );
}

registerHarperComponent();
