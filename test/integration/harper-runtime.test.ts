import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const HARPER_BIN = join(REPO_ROOT, "node_modules", "harper", "dist", "bin", "harper.js");
const TEST_CSRF_SECRET = "integration-harper-csrf-secret-32-chars-minimum-9876543210";
const TEST_DEV_TOKEN = "integration-harper-dev-token-24-chars-minimum-abcdef";

async function findFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHttp(url: string, deadlineMs: number, getLog: () => string): Promise<void> {
  while (Date.now() < deadlineMs) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) break;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.min(remaining, 5_000)) });
      if (res.status > 0 && res.status < 500) return;
    } catch {
      // Server still booting or request timed out
    }
    await new Promise((r) => setTimeout(r, Math.min(400, Math.max(50, deadlineMs - Date.now()))));
  }
  throw new Error(`Timed out waiting for Harper at ${url}\n--- HARPER LOG ---\n${getLog()}`);
}

function extractCookieHeader(res: Response): string {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(res.headers)
      : [res.headers.get("set-cookie") ?? ""].filter(Boolean);
  return rawList
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

/**
 * Minimal test-only Harper component that:
 *  1. Seeds Flair's REAL tables once on boot (using valid Flair 0.63.1 schemas).
 *  2. Exposes POST /__test/oauth-session to populate a REAL Harper session with
 *     the exact `@harperfast/oauth@2.9.0` session schema (providerConfigId +
 *     providerUserId + authTrust) so integration tests exercise real Harper
 *     cookie sessions alongside real `@harperfast/oauth` routes.
 */
const TEST_HARNESS_RESOURCE = `
import { databases, server } from "harper";

let seeded = false;

async function seedRealFlair() {
  if (seeded) return;
  const db = databases?.flair;
  if (!db?.Agent) return;

  const now = new Date().toISOString();
  const nowMs = Date.now();
  const pubHex = (prefix) => prefix.padEnd(64, "a");

  await db.Agent.put({
    id: "nathan",
    name: "Nathan",
    displayName: "Nathan Admin",
    kind: "human",
    type: "human",
    role: "admin",
    status: "active",
    admin: true,
    runtime: "human",
    publicKey: pubHex("1111"),
    createdAt: now,
  });
  await db.Agent.put({
    id: "legacy-founder",
    name: "LegacyFounder",
    displayName: "Legacy Founder (Non-Admin Role)",
    kind: "human",
    type: "human",
    role: "founder",
    status: "active",
    admin: true, // Legacy flag WITHOUT role:"admin" — Flair MUST NOT treat as admin
    runtime: "human",
    publicKey: pubHex("2222"),
    createdAt: now,
  });
  await db.Agent.put({
    id: "alice",
    name: "Alice",
    displayName: "Alice Engineer",
    kind: "human",
    type: "human",
    role: "engineer",
    status: "active",
    admin: false,
    runtime: "human",
    publicKey: pubHex("3333"),
    createdAt: now,
  });
  await db.Agent.put({
    id: "flint",
    name: "Flint",
    displayName: "Flint",
    kind: "agent",
    type: "agent",
    role: "architect",
    status: "active",
    admin: false,
    runtime: "claude-code",
    publicKey: pubHex("4444"),
    createdAt: now,
  });
  await db.Agent.put({
    id: "suspended-bot",
    name: "SuspendedBot",
    displayName: "Suspended Bot",
    kind: "agent",
    type: "agent",
    role: "engineer",
    status: "suspended",
    admin: false,
    runtime: "bob",
    publicKey: pubHex("5555"),
    createdAt: now,
  });

  await db.Credential.put({
    id: "cred_idp_github_nathan",
    principalId: "nathan",
    kind: "idp",
    label: "GitHub Nathan",
    status: "active",
    idpProvider: "github",
    idpSubject: "gh_live_1001",
    createdAt: now,
  });
  await db.Credential.put({
    id: "cred_idp_github_legacy",
    principalId: "legacy-founder",
    kind: "idp",
    label: "GitHub Legacy",
    status: "active",
    idpProvider: "github",
    idpSubject: "gh_live_2002",
    createdAt: now,
  });
  await db.Credential.put({
    id: "cred_idp_github_alice",
    principalId: "alice",
    kind: "idp",
    label: "GitHub Alice",
    status: "active",
    idpProvider: "github",
    idpSubject: "gh_live_3003",
    createdAt: now,
  });
  await db.Credential.put({
    id: "cred_idp_github_suspended",
    principalId: "suspended-bot",
    kind: "idp",
    label: "GitHub Suspended",
    status: "active",
    idpProvider: "github",
    idpSubject: "gh_live_4004",
    createdAt: now,
  });
  await db.Credential.put({
    id: "cred_tok_nathan_secret",
    principalId: "nathan",
    kind: "bearer-token",
    label: "Nathan Secret Token",
    status: "active",
    tokenPrefix: "flair_at_",
    tokenHash: "LIVE_SUPER_SECRET_TOKEN_HASH",
    createdAt: now,
  });

  await db.Presence.put({
    agentId: "flint",
    lastHeartbeatAt: nowMs - 10_000,
    activity: "coding",
    currentTask: "Live real-Flair integration test",
    flairVersion: "0.63.1",
    harperVersion: "5.3.6",
  });

  await db.Memory.put({
    id: "mem_nathan_private",
    agentId: "nathan",
    content: "LIVE_ADMIN_PRIVATE_SECRET_MEMORY",
    visibility: "private",
    durability: "permanent",
    tags: ["secret"],
    archived: false,
    createdAt: now,
    updatedAt: now,
  });
  await db.Memory.put({
    id: "mem_flint_shared",
    agentId: "flint",
    content: "Shared deployment runbook for Harper 5.3.6 co-hosting.",
    visibility: "shared",
    durability: "permanent",
    tags: ["ops"],
    archived: false,
    createdAt: now,
    updatedAt: now,
  });

  await db.WorkspaceState.put({
    id: "ws_flint_live",
    agentId: "flint",
    ref: "feat/console-rework",
    provider: "git",
    phase: "implementing",
    summary: "FLINT_LIVE_PRIVATE_WORKSPACE",
    timestamp: now,
    createdAt: now,
  });
  await db.WorkspaceState.put({
    id: "ws_alice_live",
    agentId: "alice",
    ref: "feat/alice-live",
    provider: "git",
    phase: "testing",
    summary: "ALICE_LIVE_OWN_WORKSPACE",
    timestamp: now,
    createdAt: now,
  });

  await db.Relationship.put({
    id: "rel_flint_live",
    agentId: "flint",
    subject: "flint",
    predicate: "collaborates_with",
    object: "nathan",
    confidence: 0.9,
    createdAt: now,
    updatedAt: now,
  });

  await db.MemoryCandidate.put({
    id: "cand_live_1",
    agentId: "flint",
    claim: "Always route writes through Flair resources, never raw tables.",
    status: "pending",
    generatedAt: now,
  });

  await db.Soul.put({
    id: "nathan:voice",
    agentId: "nathan",
    key: "voice",
    value: "Security first.",
    createdAt: now,
    updatedAt: now,
  });

  await db.Message.put({
    id: "msg_live_nathan",
    from: "flint",
    to: "nathan",
    threadId: "thr_live_nathan",
    seq: 1,
    kind: "message",
    body: "LIVE_ADMIN_ONLY_RELAY_MSG",
    state: "delivered",
    createdAt: now,
    deliveredAt: now,
    signature: "sig_live_nathan",
  });
  await db.Message.put({
    id: "msg_live_alice",
    from: "flint",
    to: "alice",
    threadId: "thr_live_alice",
    seq: 1,
    kind: "message",
    body: "Hello Alice on live Flair relay",
    state: "delivered",
    createdAt: now,
    deliveredAt: now,
    signature: "sig_live_alice",
  });

  seeded = true;
}

server.http(
  async (req, next) => {
    const rawUrl = req._nodeRequest?.url ?? req.url ?? "/";
    if (rawUrl === "/__test/seed" && req.method === "POST") {
      try {
        await seedRealFlair();
        return {
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          body: JSON.stringify({ seeded }),
        };
      } catch (err) {
        return {
          status: 500,
          headers: new Headers({ "content-type": "application/json" }),
          body: JSON.stringify({ seeded: false, error: err instanceof Error ? err.message : String(err) }),
        };
      }
    }
    if (rawUrl === "/__test/oauth-session" && req.method === "POST") {
      let text = "";
      if (typeof req.body === "string") {
        text = req.body;
      } else if (req.body instanceof Uint8Array) {
        text = Buffer.from(req.body).toString("utf8");
      } else if (req.body && typeof req.body === "object" && Symbol.asyncIterator in Object(req.body)) {
        const chunks = [];
        for await (const chunk of req.body) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
        }
        text = Buffer.concat(chunks).toString("utf8");
      } else if (typeof req.text === "function") {
        text = await req.text();
      } else if (req.data) {
        text = typeof req.data === "string" ? req.data : JSON.stringify(req.data);
      }
      const payload = text ? JSON.parse(text) : {};
      const providerConfigId = payload.providerConfigId ?? "github";
      const sessionData = {
        user: payload.username ?? "oauth-user",
        oauthUser: {
          ...(payload.providerUserId !== undefined ? { providerUserId: payload.providerUserId } : {}),
          username: payload.username ?? "oauth-user",
          provider: providerConfigId,
        },
        oauth: {
          provider: providerConfigId,
          providerConfigId,
          providerType: "github",
          authTrust: payload.authTrust ?? "verified",
          lastRefreshed: Date.now(),
        },
      };
      if (req.session && typeof req.session.update === "function") {
        await req.session.update(sessionData);
      } else if (req.session) {
        Object.assign(req.session, sessionData);
      }
      return {
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: JSON.stringify({ ok: true, hasSession: Boolean(req.session) }),
      };
    }
    return next(req);
  },
  {
    name: "test-harness",
    urlPath: "/__test",
    after: "authentication",
    before: "rest",
  },
);
`;

describe("Real Harper v5.3.6 + Real @tpsdev-ai/flair@0.63.1 + Real @harperfast/oauth@2.9.0 Integration", () => {
  let rootDir = "";
  let hdbDir = "";
  let child: ChildProcess | null = null;
  let httpPort = 0;
  let opsPort = 0;
  let baseUrl = "";
  let logs = "";

  async function mintOAuthCookie(payload: {
    readonly providerUserId?: string;
    readonly username: string;
    readonly providerConfigId?: string;
    readonly authTrust?: string;
  }): Promise<string> {
    const res = await fetch(`${baseUrl}/__test/oauth-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    const cookie = extractCookieHeader(res);
    expect(cookie.length).toBeGreaterThan(0);
    return cookie;
  }

  beforeAll(async () => {
    if (!existsSync(join(REPO_ROOT, "dist", "server", "index.js"))) {
      throw new Error("dist/server/index.js missing — run bun run build before integration tests");
    }
    if (!existsSync(join(REPO_ROOT, "dist", "ui", "index.html"))) {
      throw new Error("dist/ui/index.html missing — run bun run build before integration tests");
    }

    const hookDeadline = Date.now() + 110_000;
    httpPort = await findFreePort();
    opsPort = await findFreePort();
    baseUrl = `http://127.0.0.1:${httpPort}`;

    rootDir = mkdtempSync(join(tmpdir(), "obs-real-flair-int-"));
    const homeDir = join(rootDir, "home");
    hdbDir = join(rootDir, "hdb");
    const componentsDir = join(hdbDir, "components");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(hdbDir, { recursive: true });

    // Strip any inherited FLAIR_ADMIN_AGENTS so the test controls admin fixtures deterministically.
    const { FLAIR_ADMIN_AGENTS: _inheritedAdminAgents, ...inheritedEnv } = process.env;
    const loopbackHttpPortSpec = `127.0.0.1:${httpPort}`;
    const harperEnv = {
      ...inheritedEnv,
      HOME: homeDir,
      ROOTPATH: hdbDir,
      // Real Harper 5.3.6 loopback-only bind syntax (threadServer.js:398-406)
      HTTP_PORT: loopbackHttpPortSpec,
      HTTP_THREADS: "1",
      OPERATIONSAPI_NETWORK_PORT: String(opsPort),
      AUTHENTICATION_AUTHORIZELOCAL: "false",
      AUTHENTICATION_ENABLESESSIONS: "true",
      HDB_ADMIN_USERNAME: "admin",
      HDB_ADMIN_PASSWORD: "integration-test-password-123",
      LOGGING_LEVEL: "warn",
      LOGGING_STDSTREAMS: "true",
      // Activate REAL @harperfast/oauth@2.9.0 GitHub provider inside Flair
      OAUTH_GITHUB_CLIENT_ID: "integration-gh-client-id",
      OAUTH_GITHUB_CLIENT_SECRET: "integration-gh-client-secret",
      OAUTH_GITHUB_REDIRECT_URI: `${baseUrl}/oauth`,
      // Observatory configuration
      OBSERVATORY_BASE_PATH: "/obs",
      OBSERVATORY_OAUTH_PROVIDERS: "github",
      OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
      OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
      OBSERVATORY_DEV_LOCAL_TOKEN: TEST_DEV_TOKEN,
      OBSERVATORY_NO_AUTOSTART: "0",
    };

    // 1. Bootstrap a fresh Harper 5.3.6 instance in sandboxed HOME.
    await new Promise<void>((resolveInstall, rejectInstall) => {
      const inst = spawn(
        "node",
        [
          HARPER_BIN,
          "install",
          `ROOTPATH=${hdbDir}`,
          `HTTP_PORT=${loopbackHttpPortSpec}`,
          `HTTP_THREADS=1`,
          `OPERATIONSAPI_NETWORK_PORT=${opsPort}`,
          `AUTHENTICATION_AUTHORIZELOCAL=false`,
          `AUTHENTICATION_ENABLESESSIONS=true`,
          `HDB_ADMIN_USERNAME=admin`,
          `HDB_ADMIN_PASSWORD=integration-test-password-123`,
          `LOGGING_STDSTREAMS=true`,
        ],
        { cwd: hdbDir, env: harperEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      inst.stdout?.on("data", (d) => {
        logs += String(d);
      });
      inst.stderr?.on("data", (d) => {
        logs += String(d);
      });
      inst.once("exit", (code) => {
        if (code === 0) resolveInstall();
        else rejectInstall(new Error(`harper install exited with ${code}\n${logs}`));
      });
    });

    const SKIP_PACKAGES = new Set(["harper", "harper-fabric-embeddings"]);
    function materializePackages(rootPkgs: readonly string[], destRootNodeModules: string): void {
      const copied = new Set<string>();
      const copyPkg = (
        pkgName: string,
        parentSrcDir: string | null,
        parentDstDir: string | null,
      ): void => {
        if (SKIP_PACKAGES.has(pkgName) || pkgName.startsWith("@types/")) return;

        // Resolve nested package-specific node_modules first (e.g. jwks-rsa/node_modules/jose@4.15.9)
        // before falling back to root node_modules, preserving the frozen lockfile graph.
        const nestedSrc = parentSrcDir ? join(parentSrcDir, "node_modules", pkgName) : null;
        const useNested = Boolean(nestedSrc && existsSync(join(nestedSrc, "package.json")));
        const srcDir =
          useNested && nestedSrc ? nestedSrc : join(REPO_ROOT, "node_modules", pkgName);
        const pkgJsonPath = join(srcDir, "package.json");
        if (!existsSync(pkgJsonPath)) {
          throw new Error(
            `Required runtime dependency "${pkgName}" missing package.json at ${pkgJsonPath}`,
          );
        }

        const dstDir =
          useNested && parentDstDir
            ? join(parentDstDir, "node_modules", pkgName)
            : join(destRootNodeModules, pkgName);
        if (copied.has(dstDir)) return;
        copied.add(dstDir);

        mkdirSync(join(dstDir, ".."), { recursive: true });
        cpSync(srcDir, dstDir, { recursive: true, dereference: true });

        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
          dependencies?: Record<string, string>;
        };
        for (const dep of Object.keys(pkg.dependencies ?? {})) {
          copyPkg(dep, srcDir, dstDir);
        }
      };
      for (const rootPkg of rootPkgs) copyPkg(rootPkg, null, null);
    }

    // 2. Mount REAL @tpsdev-ai/flair (which also mounts REAL @harperfast/oauth),
    //    built tps-observatory, and our tiny test-harness component.
    //    Harper's VM jsLoader enforces that every imported module physically lives
    //    inside the component's directory (no symlinks escaping the component root).
    const flairHostDir = join(componentsDir, "flair-host");
    const obsDir = join(componentsDir, "tps-observatory");
    const harnessDir = join(componentsDir, "test-harness");
    mkdirSync(flairHostDir, { recursive: true });
    mkdirSync(obsDir, { recursive: true });
    mkdirSync(join(harnessDir, "resources"), { recursive: true });

    materializePackages(
      ["@tpsdev-ai/flair", "@harperfast/oauth"],
      join(flairHostDir, "node_modules"),
    );
    writeFileSync(
      join(flairHostDir, "config.yaml"),
      `name: flair-host\n'@tpsdev-ai/flair':\n  package: '@tpsdev-ai/flair'\n`,
    );

    cpSync(join(REPO_ROOT, "config.yaml"), join(obsDir, "config.yaml"));
    cpSync(join(REPO_ROOT, "package.json"), join(obsDir, "package.json"));
    cpSync(join(REPO_ROOT, "dist"), join(obsDir, "dist"), { recursive: true });
    materializePackages(["@tpsdev-ai/flair"], join(obsDir, "node_modules"));

    writeFileSync(
      join(harnessDir, "config.yaml"),
      `name: test-harness\njsResource:\n  files: resources/*.js\n`,
    );
    writeFileSync(join(harnessDir, "resources", "harness.js"), TEST_HARNESS_RESOURCE);

    // 3. Start Harper 5.3.6
    child = spawn("node", [HARPER_BIN], {
      cwd: hdbDir,
      env: harperEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d) => {
      logs += String(d);
    });
    child.stderr?.on("data", (d) => {
      logs += String(d);
    });

    // Reserve at least 15s for seeding + failure diagnostics within the 120s hook budget.
    const readyDeadline = Math.min(Date.now() + 90_000, hookDeadline - 15_000);
    await waitForHttp(`${baseUrl}/obs/api/auth/session`, readyDeadline, () => {
      const hdbLogPath = join(hdbDir, "log", "hdb.log");
      const hdbLog = existsSync(hdbLogPath) ? readFileSync(hdbLogPath, "utf8").slice(-5000) : "";
      return `${logs}\n--- HDB.LOG ---\n${hdbLog}`;
    });

    // 4. Trigger seed on real Flair tables within the remaining shared hook budget.
    const seedDeadline = Math.min(Date.now() + 15_000, hookDeadline);
    let seededOk = false;
    let lastSeedStatus = 0;
    let lastSeedBody = "";
    while (Date.now() < seedDeadline) {
      const remaining = seedDeadline - Date.now();
      if (remaining <= 0) break;
      try {
        const seedRes = await fetch(`${baseUrl}/__test/seed`, {
          method: "POST",
          signal: AbortSignal.timeout(Math.min(remaining, 5_000)),
        });
        lastSeedStatus = seedRes.status;
        lastSeedBody = await seedRes.text();
        if (seedRes.status === 200) {
          const data = JSON.parse(lastSeedBody) as { seeded?: boolean };
          if (data.seeded) {
            seededOk = true;
            break;
          }
        }
      } catch (err) {
        lastSeedBody = String(err);
      }
      await new Promise((r) =>
        setTimeout(r, Math.min(300, Math.max(50, seedDeadline - Date.now()))),
      );
    }
    if (!seededOk) {
      const hdbLogPath = join(hdbDir, "log", "hdb.log");
      const hdbLog = existsSync(hdbLogPath) ? readFileSync(hdbLogPath, "utf8").slice(-5000) : "";
      throw new Error(
        `Real Flair seed failed (status=${lastSeedStatus} body=${lastSeedBody})\n--- LOGS ---\n${logs}\n--- HDB.LOG ---\n${hdbLog}`,
      );
    }
  }, 120_000);

  afterAll(async () => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          try {
            child?.kill("SIGKILL");
          } catch {
            // already dead
          }
          done();
        }, 4_000);
        child?.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("serves built SPA under /obs with strict CSP while co-existing with real @harperfast/oauth /oauth/github/login", async () => {
    const redir = await fetch(`${baseUrl}/obs`, { redirect: "manual" });
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe("/obs/");

    const htmlRes = await fetch(`${baseUrl}/obs/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(htmlRes.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await htmlRes.text()).toContain('<div id="root"></div>');

    // Verify REAL @harperfast/oauth@2.9.0 login route co-exists cleanly at /oauth/github/login
    const oauthLogin = await fetch(`${baseUrl}/oauth/github/login`, { redirect: "manual" });
    expect(oauthLogin.status).toBe(302);
    const location = oauthLogin.headers.get("location") ?? "";
    expect(location).toContain("github.com/login/oauth/authorize");
    expect(location).toContain("integration-gh-client-id");
  });

  test("enforces real OAuth cookie sessions, Flair admin/deactivation predicates, and dev-loopback token gate", async () => {
    // 1. Anonymous request (even from 127.0.0.1 without X-TPS-Dev-Token) -> 401
    expect((await fetch(`${baseUrl}/obs/api/overview`)).status).toBe(401);

    // 2. Hardened dev-loopback mode: requires X-TPS-Dev-Token and refuses X-Forwarded-For
    const proxiedDev = await fetch(`${baseUrl}/obs/api/overview`, {
      headers: {
        "X-TPS-Dev-Token": TEST_DEV_TOKEN,
        "X-Forwarded-For": "198.51.100.77",
      },
    });
    expect(proxiedDev.status).toBe(401);

    // Same /obs/api/overview endpoint succeeds with the same token and no forwarding header
    const directDevOverview = await fetch(`${baseUrl}/obs/api/overview`, {
      headers: { "X-TPS-Dev-Token": TEST_DEV_TOKEN },
    });
    expect(directDevOverview.status).toBe(200);

    const directDevSess = await fetch(`${baseUrl}/obs/api/auth/session`, {
      headers: { "X-TPS-Dev-Token": TEST_DEV_TOKEN },
    });
    expect(directDevSess.status).toBe(200);
    const devSess = (await directDevSess.json()) as {
      authenticated: boolean;
      mapped: boolean;
      authMode: string;
      principal: { id: string; admin: boolean };
    };
    expect(devSess.authenticated).toBe(true);
    expect(devSess.mapped).toBe(true);
    expect(devSess.authMode).toBe("dev-loopback");
    expect(devSess.principal.id).toBe("alice");
    expect(devSess.principal.admin).toBe(false);

    // 3. Real Harper OAuth cookie session with mutable username ONLY (no providerUserId) -> 403
    const mutableCookie = await mintOAuthCookie({ username: "heskew" });
    const mutableRes = await fetch(`${baseUrl}/obs/api/overview`, {
      headers: { Cookie: mutableCookie },
    });
    expect(mutableRes.status).toBe(403);
    expect(await mutableRes.text()).toContain("missing_stable_subject");

    // 4. Real Harper OAuth cookie session for suspended principal -> 403 principal_deactivated
    const suspendedCookie = await mintOAuthCookie({
      providerUserId: "gh_live_4004",
      username: "suspended-bot",
    });
    const suspendedRes = await fetch(`${baseUrl}/obs/api/overview`, {
      headers: { Cookie: suspendedCookie },
    });
    expect(suspendedRes.status).toBe(403);
    expect(await suspendedRes.text()).toContain("principal_deactivated");

    // 5. Real Harper OAuth cookie session for legacy-founder ({ role:"founder", admin:true }) -> NOT admin!
    const legacyCookie = await mintOAuthCookie({
      providerUserId: "gh_live_2002",
      username: "legacy-founder",
    });
    const legacySess = (await (
      await fetch(`${baseUrl}/obs/api/auth/session`, { headers: { Cookie: legacyCookie } })
    ).json()) as { principal: { id: string; admin: boolean } };
    expect(legacySess.principal.id).toBe("legacy-founder");
    expect(legacySess.principal.admin).toBe(false);
    expect(
      (await fetch(`${baseUrl}/obs/api/ops/federation`, { headers: { Cookie: legacyCookie } }))
        .status,
    ).toBe(403);
  });

  test("routes all reads/writes through REAL @tpsdev-ai/flair@0.63.1 resources with strict tenant isolation and policies", async () => {
    // ── Non-admin Alice via real Harper OAuth cookie session ──
    const aliceCookie = await mintOAuthCookie({
      providerUserId: "gh_live_3003",
      username: "alice",
    });
    const aliceSessRes = await fetch(`${baseUrl}/obs/api/auth/session`, {
      headers: { Cookie: aliceCookie },
    });
    expect(aliceSessRes.status).toBe(200);
    const aliceSess = (await aliceSessRes.json()) as {
      authenticated: boolean;
      mapped: boolean;
      authMode: string;
      csrfToken: string;
      principal: { id: string; admin: boolean };
    };
    expect(aliceSess.authMode).toBe("oauth");
    expect(aliceSess.principal.id).toBe("alice");
    expect(aliceSess.principal.admin).toBe(false);

    // Alice cannot read Nathan's private memory, Flint's workspace/relationship, or Nathan's messages
    const aliceMemsText = await (
      await fetch(`${baseUrl}/obs/api/memories`, { headers: { Cookie: aliceCookie } })
    ).text();
    expect(aliceMemsText).not.toContain("LIVE_ADMIN_PRIVATE_SECRET_MEMORY");
    expect(aliceMemsText).toContain("Shared deployment runbook");

    const aliceWsText = await (
      await fetch(`${baseUrl}/obs/api/workspaces`, { headers: { Cookie: aliceCookie } })
    ).text();
    expect(aliceWsText).toContain("ALICE_LIVE_OWN_WORKSPACE");
    expect(aliceWsText).not.toContain("FLINT_LIVE_PRIVATE_WORKSPACE");

    const aliceInspectFlint = (await (
      await fetch(`${baseUrl}/obs/api/agents/flint`, { headers: { Cookie: aliceCookie } })
    ).json()) as { credentials: unknown[]; relationships: unknown[]; workspaces: unknown[] };
    expect(aliceInspectFlint.credentials).toEqual([]);
    expect(aliceInspectFlint.relationships).toEqual([]);
    expect(aliceInspectFlint.workspaces).toEqual([]);

    const aliceMsgsText = await (
      await fetch(`${baseUrl}/obs/api/messages`, { headers: { Cookie: aliceCookie } })
    ).text();
    expect(aliceMsgsText).not.toContain("LIVE_ADMIN_ONLY_RELAY_MSG");
    expect(aliceMsgsText).toContain("Hello Alice on live Flair relay");

    // Alice writes a memory via REAL flair.as("alice").memory.write -> Flair validates visibility & defaults standard to private
    const badVis = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: aliceCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": aliceSess.csrfToken,
      },
      body: JSON.stringify({ content: "invalid org vis", visibility: "org" }),
    });
    expect(badVis.status).toBe(400);

    const aliceDefaultVisWrite = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: aliceCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": aliceSess.csrfToken,
      },
      body: JSON.stringify({
        content: "Alice standard memory with omitted visibility defaults to private in Flair",
        durability: "standard",
      }),
    });
    expect(aliceDefaultVisWrite.status).toBe(201);
    const aliceDefaultCreated = (await aliceDefaultVisWrite.json()) as {
      memory: { visibility: string };
    };
    expect(aliceDefaultCreated.memory.visibility).toBe("private");

    const aliceWrite = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: aliceCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": aliceSess.csrfToken,
      },
      body: JSON.stringify({
        content: "Alice live Flair facade memory for recall verification",
        visibility: "shared",
        durability: "standard",
        tags: ["live-flair"],
      }),
    });
    expect(aliceWrite.status).toBe(201);
    const aliceCreated = (await aliceWrite.json()) as { memory: { id: string; agentId: string } };
    expect(aliceCreated.memory.agentId).toBe("alice");

    // Alice recalls via REAL flair.as("alice").recall -> finds her memory, never Nathan's private secret
    const aliceRecall = await fetch(`${baseUrl}/obs/api/memories/recall`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: aliceCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": aliceSess.csrfToken,
      },
      body: JSON.stringify({ query: "Alice live Flair facade", limit: 5 }),
    });
    expect(aliceRecall.status).toBe(200);
    const aliceRecallText = await aliceRecall.text();
    expect(aliceRecallText).toContain(aliceCreated.memory.id);
    expect(aliceRecallText).not.toContain("LIVE_ADMIN_PRIVATE_SECRET_MEMORY");

    // Alice archives her own memory via REAL Flair MemoryArchive resource
    const aliceArch = await fetch(`${baseUrl}/obs/api/memories/${aliceCreated.memory.id}/archive`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: aliceCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": aliceSess.csrfToken,
      },
      body: "{}",
    });
    expect(aliceArch.status).toBe(200);
    expect(((await aliceArch.json()) as { memory: { archived: boolean } }).memory.archived).toBe(
      true,
    );

    // ── Admin Nathan via real Harper OAuth cookie session ──
    const nathanCookie = await mintOAuthCookie({
      providerUserId: "gh_live_1001",
      username: "nathan",
    });
    const nathanSess = (await (
      await fetch(`${baseUrl}/obs/api/auth/session`, { headers: { Cookie: nathanCookie } })
    ).json()) as { csrfToken: string; principal: { id: string; admin: boolean } };
    expect(nathanSess.principal.id).toBe("nathan");
    expect(nathanSess.principal.admin).toBe(true);

    // Mutating without CSRF -> 403 with CSRF-specific code
    const noCsrf = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: nathanCookie,
        Origin: baseUrl,
      },
      body: JSON.stringify({ content: "missing csrf" }),
    });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { code?: string }).code).toBe("csrf_failed");

    // Nathan reads credentials — verify credential IS returned and tokenHash NEVER leaks
    const nathanCredsRes = await fetch(`${baseUrl}/obs/api/credentials`, {
      headers: { Cookie: nathanCookie },
    });
    expect(nathanCredsRes.status).toBe(200);
    const nathanCredsText = await nathanCredsRes.text();
    const nathanCreds = JSON.parse(nathanCredsText) as { credentials: Array<{ id: string }> };
    expect(nathanCreds.credentials.some((c) => c.id === "cred_tok_nathan_secret")).toBe(true);
    expect(nathanCredsText).not.toContain("LIVE_SUPER_SECRET_TOKEN_HASH");

    // Nathan reads admin instance overview (using getRecordCount() fast path)
    const instRes = await fetch(`${baseUrl}/obs/api/ops/instance`, {
      headers: { Cookie: nathanCookie },
    });
    expect(instRes.status).toBe(200);
    const instData = (await instRes.json()) as { counts: { memories: number; messages: number } };
    expect(instData.counts.memories).toBeGreaterThanOrEqual(2);
    expect(instData.counts.messages).toBeGreaterThanOrEqual(2);

    // Nathan acks his message via REAL Flair MessageAck resource
    const ackRes = await fetch(`${baseUrl}/obs/api/messages/msg_live_nathan/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: nathanCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": nathanSess.csrfToken,
      },
      body: "{}",
    });
    expect(ackRes.status).toBe(200);
    expect(((await ackRes.json()) as { message: { state: string } }).message.state).toBe(
      "consumed",
    );

    // Nathan promotes candidate via REAL Flair PromoteMemoryCandidate resource
    const promoRes = await fetch(`${baseUrl}/obs/api/candidates/cand_live_1/promote`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: nathanCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": nathanSess.csrfToken,
      },
      body: JSON.stringify({ rationale: "Verified against real Flair 0.63.1" }),
    });
    expect(promoRes.status).toBe(200);
    expect(((await promoRes.json()) as { candidate: { status: string } }).candidate.status).toBe(
      "promoted",
    );

    // Soul is read-only in console (respecting Flair's soul_write_requires_operator policy)
    const soulWrite = await fetch(`${baseUrl}/obs/api/soul/principles`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: nathanCookie,
        Origin: baseUrl,
        "X-TPS-CSRF": nathanSess.csrfToken,
      },
      body: JSON.stringify({ value: "Should be gated by Flair soul write policy" }),
    });
    expect(soulWrite.status).toBe(403);
    expect(((await soulWrite.json()) as { code?: string }).code).toBe(
      "soul_write_requires_operator",
    );

    // Raw wire-level path traversal probe -> 400 or 404, never leaks package.json
    const rawTrav = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: httpPort,
          path: "/obs/%2e%2e/package.json",
          method: "GET",
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += String(chunk);
          });
          res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", rejectReq);
      req.end();
    });
    expect(rawTrav.status === 400 || rawTrav.status === 404).toBe(true);
    expect(rawTrav.body).not.toContain("@tpsdev-ai/observatory");
  }, 30_000);
});
