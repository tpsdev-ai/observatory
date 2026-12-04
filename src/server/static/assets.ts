import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { buildSecurityHeaders, getHeader } from "../core/security.js";
import type { HttpRequestLike, HttpResponseLike } from "../core/types.js";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export interface StaticAssetEntry {
  readonly urlPath: string;
  readonly contentType: string;
  readonly body: Buffer;
  readonly etag: string;
  readonly immutable: boolean;
}

export interface StaticAssetServer {
  readonly assetCount: number;
  serve(req: HttpRequestLike): HttpResponseLike | null;
}

/**
 * Recursively scan a built static UI directory at startup and materialize an
 * exact allowlist Map<urlPath, StaticAssetEntry>.
 *
 * Security property: user-supplied request paths are NEVER joined with a
 * filesystem path — serving is purely a constant-time Map lookup against
 * known built files, making path traversal (../, %2e%2e, null bytes, symlinks)
 * structurally impossible.
 */
export function createStaticAssetServer(uiDistDir: string, basePath: string): StaticAssetServer {
  const assets = new Map<string, StaticAssetEntry>();
  const rootAbs = resolve(uiDistDir);

  if (existsSync(rootAbs) && statSync(rootAbs).isDirectory()) {
    const walk = (dir: string, relPrefix: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        // Ignore symlinks to prevent escaping uiDistDir at build/load time.
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(dir, entry.name);
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(fullPath, relPath);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = extname(entry.name).toLowerCase();
        const contentType = MIME_BY_EXT[ext];
        if (!contentType) continue; // Only serve explicitly allowlisted web asset types.

        const body = readFileSync(fullPath);
        const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 24)}"`;
        const urlPath = `/${relPath}`;
        const immutable = urlPath.startsWith("/assets/");

        assets.set(urlPath, {
          urlPath,
          contentType,
          body,
          etag,
          immutable,
        });
      }
    };
    walk(rootAbs, "");
  }

  const indexAsset = assets.get("/index.html") ?? null;

  return {
    assetCount: assets.size,
    serve(req: HttpRequestLike): HttpResponseLike | null {
      const method = req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return null;
      }

      const rawUrlPath = req.url.split("?")[0]?.split("#")[0] ?? "";
      if (rawUrlPath !== basePath && !rawUrlPath.startsWith(`${basePath}/`)) {
        return null;
      }

      // Reject raw traversal tokens or null bytes BEFORE WHATWG URL collapses dot segments.
      if (
        rawUrlPath.includes("..") ||
        rawUrlPath.includes("\\") ||
        rawUrlPath.includes("\0") ||
        /%2e/i.test(rawUrlPath) ||
        /%2f/i.test(rawUrlPath) ||
        /%5c/i.test(rawUrlPath) ||
        /%00/i.test(rawUrlPath)
      ) {
        return {
          status: 400,
          headers: buildSecurityHeaders({
            isApi: false,
            contentType: "text/plain; charset=utf-8",
          }),
          body: "Invalid path",
        };
      }

      let parsed: URL;
      try {
        parsed = new URL(req.url, "http://localhost");
      } catch {
        return {
          status: 400,
          headers: buildSecurityHeaders({
            isApi: false,
            contentType: "text/plain; charset=utf-8",
          }),
          body: "Bad Request",
        };
      }

      const rawPathname = parsed.pathname;

      if (rawPathname === basePath) {
        return {
          status: 302,
          headers: {
            ...buildSecurityHeaders({
              isApi: false,
              contentType: "text/plain; charset=utf-8",
            }),
            Location: `${basePath}/`,
          },
          body: "",
        };
      }

      if (!rawPathname.startsWith(`${basePath}/`)) {
        return null;
      }

      const relPath = rawPathname.slice(basePath.length); // starts with "/"
      if (relPath === "/api" || relPath.startsWith("/api/")) {
        return null;
      }

      // Direct allowlisted static asset match.
      const direct = assets.get(relPath);
      if (direct) {
        return respondWithAsset(req, direct, method === "HEAD");
      }

      // If path looks like a missing static file (has an extension), return 404 rather than HTML.
      const lastSeg = relPath.split("/").pop() ?? "";
      if (lastSeg.includes(".")) {
        return {
          status: 404,
          headers: buildSecurityHeaders({
            isApi: false,
            contentType: "text/plain; charset=utf-8",
          }),
          body: "Not Found",
        };
      }

      // SPA history fallback for client-side routes under basePath.
      if (indexAsset) {
        return respondWithAsset(req, indexAsset, method === "HEAD");
      }

      return {
        status: 503,
        headers: buildSecurityHeaders({
          isApi: false,
          contentType: "text/plain; charset=utf-8",
        }),
        body: "Console UI bundle not built (run bun run build:ui)",
      };
    },
  };
}

function respondWithAsset(
  req: HttpRequestLike,
  asset: StaticAssetEntry,
  headOnly: boolean,
): HttpResponseLike {
  const cacheControl = asset.immutable ? "public, max-age=31536000, immutable" : "no-cache";
  const headers: Record<string, string> = {
    ...buildSecurityHeaders({
      isApi: false,
      contentType: asset.contentType,
      cacheControl,
    }),
    ETag: asset.etag,
  };

  const ifNoneMatch = getHeader(req.headers, "if-none-match")?.trim();
  if (ifNoneMatch && ifNoneMatch === asset.etag) {
    return { status: 304, headers, body: "" };
  }

  return {
    status: 200,
    headers,
    body: headOnly ? "" : asset.body,
  };
}
