import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticAssetServer, type StaticAssetServer } from "../static/assets.js";
import type { AdapterRegistry } from "./adapters.js";
import type { ObservatoryConfig } from "./config.js";
import { createApiRouter } from "./router.js";
import type { FlairGateway, HttpRequestLike, HttpResponseLike } from "./types.js";

export function resolveUiDistDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const rootParent = resolve(here, "..", "..");
  // Compiled layout: dist/server/core/handler.js -> dist/ui
  if (basename(rootParent) === "dist") {
    return resolve(rootParent, "ui");
  }
  // Source layout: src/server/core/handler.ts -> dist/ui
  return resolve(rootParent, "..", "dist", "ui");
}

export interface ConsoleHandlerOptions {
  readonly config: ObservatoryConfig;
  readonly flair: FlairGateway;
  readonly adapters?: AdapterRegistry;
  readonly staticServer?: StaticAssetServer;
  readonly now?: () => number;
}

/**
 * Pure, Harper-free unified HTTP request handler combining the authenticated
 * BFF API and the CSP-hardened allowlisted static UI server under `${config.basePath}`.
 * Returns `null` for any request outside `${config.basePath}` so sibling
 * Harper components (Flair, @harperfast/oauth) handle their own routes cleanly.
 */
export function createConsoleHandler(opts: ConsoleHandlerOptions) {
  const apiHandler = createApiRouter({
    config: opts.config,
    flair: opts.flair,
    adapters: opts.adapters,
    now: opts.now,
  });
  const staticServer =
    opts.staticServer ?? createStaticAssetServer(resolveUiDistDir(), opts.config.basePath);

  return async function handleConsoleRequest(
    req: HttpRequestLike,
  ): Promise<HttpResponseLike | null> {
    const apiRes = await apiHandler(req);
    if (apiRes) return apiRes;

    const staticRes = staticServer.serve(req);
    if (staticRes) return staticRes;

    return null;
  };
}
