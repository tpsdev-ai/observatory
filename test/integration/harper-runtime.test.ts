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

async function waitForHttp(url: string, timeoutMs: number, getLog: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status > 0 && res.status < 500) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for Harper at ${url}\n--- HARPER LOG ---\n${getLog()}`);
}

const FLAIR_TEST_SCHEMA = `
type Agent @table(database: "flair") @export {
  id: ID @primaryKey
  name: String!
  displayName: String
  kind: String @indexed
  role: String
  status: String @indexed
  admin: Boolean
  runtime: String
  publicKey: String!
  createdAt: String!
  updatedAt: String
}

type Credential @table(database: "flair") @export {
  id: ID @primaryKey
  principalId: String! @indexed
  kind: String! @indexed
  label: String
  status: String @indexed
  idpProvider: String
  idpSubject: String @indexed
  createdAt: String!
  updatedAt: String
}

type Presence @table(database: "flair") @export {
  agentId: ID @primaryKey
  lastHeartbeatAt: BigInt
  currentTask: String
  activity: String @indexed
  activityUpdatedAt: BigInt
  flairVersion: String
  harperVersion: String
}

type Memory @table(database: "flair") @export {
  id: ID @primaryKey
  agentId: String! @indexed
  content: String!
  visibility: String @indexed
  durability: String @indexed
  tags: [String]
  archived: Boolean
  createdAt: String!
  updatedAt: String
}

type OrgEvent @table(database: "flair") @export {
  id: ID @primaryKey
  authorId: String! @indexed
  kind: String! @indexed
  scope: String
  summary: String!
  detail: String
  targetIds: [String]
  entities: [String]
  createdAt: String!
}

type Message @table(database: "flair") @export {
  id: ID @primaryKey
  from: String @indexed
  to: String @indexed
  threadId: String @indexed
  seq: Int
  kind: String
  body: String
  state: String @indexed
  createdAt: String
  deliveredAt: String
  consumedAt: String
  signature: String
}
`;

const FLAIR_SEED_RESOURCE = `
import { databases } from "harper";

async function seedOnce() {
  const now = new Date().toISOString();
  const nowMs = Date.now();
  await databases.flair.Agent.put({
    id: "nathan",
    name: "Nathan",
    displayName: "Nathan Admin",
    kind: "human",
    role: "founder",
    status: "active",
    admin: true,
    runtime: "human",
    publicKey: "pub_test_key_never_leak",
    createdAt: now,
  });
  await databases.flair.Agent.put({
    id: "flint",
    name: "Flint",
    displayName: "Flint",
    kind: "agent",
    role: "architect",
    status: "active",
    admin: false,
    runtime: "claude-code",
    publicKey: "pub_flint_key",
    createdAt: now,
  });
  await databases.flair.Presence.put({
    agentId: "flint",
    lastHeartbeatAt: nowMs - 10_000,
    activity: "coding",
    currentTask: "Live Harper 5.3.6 integration test",
    flairVersion: "0.63.1",
    harperVersion: "5.3.6",
  });
  await databases.flair.Message.put({
    id: "msg_live_1",
    from: "flint",
    to: "nathan",
    threadId: "thr_live",
    seq: 1,
    kind: "message",
    body: "Live Harper integration relay ping",
    state: "delivered",
    createdAt: now,
    deliveredAt: now,
    signature: "sig_live_1",
  });
}

setTimeout(() => { void seedOnce().catch(() => {}); }, 250);
`;

describe("Real Harper v5.3.6 Co-Hosted Integration", () => {
  let rootDir = "";
  let child: ChildProcess | null = null;
  let httpPort = 0;
  let opsPort = 0;
  let baseUrl = "";
  let logs = "";

  beforeAll(async () => {
    if (!existsSync(join(REPO_ROOT, "dist", "server", "index.js"))) {
      throw new Error("dist/server/index.js missing — run bun run build before integration tests");
    }
    if (!existsSync(join(REPO_ROOT, "dist", "ui", "index.html"))) {
      throw new Error("dist/ui/index.html missing — run bun run build before integration tests");
    }

    httpPort = await findFreePort();
    opsPort = await findFreePort();
    baseUrl = `http://127.0.0.1:${httpPort}`;

    rootDir = mkdtempSync(join(tmpdir(), "obs-harper-int-"));
    const homeDir = join(rootDir, "home");
    const hdbDir = join(rootDir, "hdb");
    const componentsDir = join(hdbDir, "components");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(hdbDir, { recursive: true });

    const harperEnv = {
      ...process.env,
      HOME: homeDir,
      ROOTPATH: hdbDir,
      HTTP_PORT: String(httpPort),
      HTTP_THREADS: "1",
      OPERATIONSAPI_NETWORK_PORT: String(opsPort),
      AUTHENTICATION_AUTHORIZELOCAL: "false",
      AUTHENTICATION_ENABLESESSIONS: "true",
      HDB_ADMIN_USERNAME: "admin",
      HDB_ADMIN_PASSWORD: "integration-test-password-123",
      LOGGING_LEVEL: "warn",
      LOGGING_STDSTREAMS: "true",
      OBSERVATORY_BASE_PATH: "/obs",
      OBSERVATORY_OAUTH_PROVIDERS: "github",
      OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
      OBSERVATORY_DEV_LOCAL_PRINCIPAL: "nathan",
      OBSERVATORY_NO_AUTOSTART: "0",
    };

    // Bootstrap a complete valid Harper 5.3.6 instance in sandboxed HOME using Node.js.
    await new Promise<void>((resolveInstall, rejectInstall) => {
      const inst = spawn(
        "node",
        [
          HARPER_BIN,
          "install",
          `ROOTPATH=${hdbDir}`,
          `HTTP_PORT=${httpPort}`,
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

    // Place co-hosted flair-test + built tps-observatory directly in hdbDir/components.
    const flairDir = join(componentsDir, "flair-test");
    const obsDir = join(componentsDir, "tps-observatory");
    mkdirSync(join(flairDir, "schemas"), { recursive: true });
    mkdirSync(join(flairDir, "resources"), { recursive: true });
    mkdirSync(obsDir, { recursive: true });

    writeFileSync(
      join(flairDir, "config.yaml"),
      `name: flair-test\nrest: true\ngraphqlSchema:\n  files: schemas/*.graphql\njsResource:\n  files: resources/*.js\n`,
    );
    writeFileSync(join(flairDir, "schemas", "schema.graphql"), FLAIR_TEST_SCHEMA);
    writeFileSync(join(flairDir, "resources", "seed.js"), FLAIR_SEED_RESOURCE);

    cpSync(join(REPO_ROOT, "config.yaml"), join(obsDir, "config.yaml"));
    cpSync(join(REPO_ROOT, "package.json"), join(obsDir, "package.json"));
    cpSync(join(REPO_ROOT, "dist"), join(obsDir, "dist"), { recursive: true });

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

    await waitForHttp(`${baseUrl}/obs/api/auth/session`, 45_000, () => logs);
    const seedDeadline = Date.now() + 8_000;
    let lastStatus = 0;
    let lastBody = "";
    while (Date.now() < seedDeadline) {
      const r = await fetch(`${baseUrl}/obs/api/auth/session`);
      lastStatus = r.status;
      lastBody = await r.text();
      if (r.status === 200) {
        try {
          const data = JSON.parse(lastBody) as { authenticated?: boolean; mapped?: boolean };
          if (data.authenticated && data.mapped) break;
        } catch {
          // still warming up
        }
      }
      await new Promise((res) => setTimeout(res, 300));
    }
    if (lastStatus !== 200 || !lastBody.includes('"mapped":true')) {
      const hdbLogPath = join(hdbDir, "log", "hdb.log");
      const hdbLog = existsSync(hdbLogPath) ? readFileSync(hdbLogPath, "utf8").slice(-4000) : "";
      throw new Error(
        `Harper responded status=${lastStatus} body=${lastBody.slice(0, 500)}\n--- HDB.LOG ---\n${hdbLog}`,
      );
    }
  }, 60_000);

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

  test("serves built SPA under /obs with strict CSP and redirects /obs -> /obs/", async () => {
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
    const html = await htmlRes.text();
    expect(html).toContain('<div id="root"></div>');
  });

  test("enforces loopback dev-auth, rejects proxied X-Forwarded-For, enforces CSRF, and persists real Flair records", async () => {
    // 1. Proxied request on loopback is refused by loopback guard
    const proxied = await fetch(`${baseUrl}/obs/api/auth/session`, {
      headers: { "X-Forwarded-For": "198.51.100.77" },
    });
    const proxiedData = (await proxied.json()) as { authenticated: boolean };
    expect(proxiedData.authenticated).toBe(false);

    const proxiedOverview = await fetch(`${baseUrl}/obs/api/overview`, {
      headers: { "X-Forwarded-For": "198.51.100.77" },
    });
    expect(proxiedOverview.status).toBe(401);

    // 2. Direct loopback resolves dev principal + CSRF token
    const sessRes = await fetch(`${baseUrl}/obs/api/auth/session`);
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as {
      authenticated: boolean;
      mapped: boolean;
      authMode: string;
      csrfToken: string;
      principal: { id: string; admin: boolean };
    };
    expect(sess.authenticated).toBe(true);
    expect(sess.mapped).toBe(true);
    expect(sess.authMode).toBe("dev-loopback");
    expect(sess.principal.id).toBe("nathan");
    expect(sess.principal.admin).toBe(true);
    expect(sess.csrfToken.length).toBeGreaterThan(20);

    // 3. Overview reads real Harper databases.flair tables
    const ovRes = await fetch(`${baseUrl}/obs/api/overview`);
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      stats: { totalPrincipals: number; activeOnline: number };
      roster: Array<{ id: string }>;
    };
    expect(ov.stats.totalPrincipals).toBeGreaterThanOrEqual(2);
    expect(ov.stats.activeOnline).toBe(1);
    expect(ov.roster.some((r) => r.id === "flint")).toBe(true);

    // 4. Mutating without CSRF header -> 403
    const noCsrf = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({ content: "should fail without csrf" }),
    });
    expect(noCsrf.status).toBe(403);

    // 5. Mutating with valid CSRF + same-origin -> 201 and readable back
    const createMem = await fetch(`${baseUrl}/obs/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-TPS-CSRF": sess.csrfToken,
      },
      body: JSON.stringify({
        content: "Persisted live inside Harper 5.3.6 integration test",
        visibility: "org",
        durability: "permanent",
        tags: ["harper-live"],
      }),
    });
    expect(createMem.status).toBe(201);
    const created = (await createMem.json()) as { memory: { id: string; agentId: string } };
    expect(created.memory.agentId).toBe("nathan");

    const recall = await fetch(`${baseUrl}/obs/api/memories/recall`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-TPS-CSRF": sess.csrfToken,
      },
      body: JSON.stringify({ query: "Harper 5.3.6 integration", limit: 5 }),
    });
    expect(recall.status).toBe(200);
    const recallData = (await recall.json()) as { hits: Array<{ id: string }> };
    expect(recallData.hits.some((h) => h.id === created.memory.id)).toBe(true);

    // 6. Ack live relay message
    const ackRes = await fetch(`${baseUrl}/obs/api/messages/msg_live_1/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-TPS-CSRF": sess.csrfToken,
      },
      body: "{}",
    });
    expect(ackRes.status).toBe(200);
    const acked = (await ackRes.json()) as { message: { state: string } };
    expect(acked.message.state).toBe("consumed");

    // 7. Raw wire-level traversal probe (bypassing fetch() URL normalization) -> 400 (or 404), never leaks package.json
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
  });
});
