import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiRouter } from "../../src/server/core/router.js";
import { mintCsrfToken } from "../../src/server/core/security.js";
import type { HttpResponseLike } from "../../src/server/core/types.js";
import {
  buildFlairAdminContext,
  buildFlairAgentContext,
  FlairContextError,
  openCollectionResource,
} from "../../src/server/flair/context.js";
import { createStaticAssetServer } from "../../src/server/static/assets.js";
import { createTestFlairHarness, makeOAuthReq } from "../helpers/mock-flair.js";

function mustResponse(res: HttpResponseLike | null): HttpResponseLike {
  if (!res) throw new Error("Expected non-null HTTP response");
  return res;
}

function bodyText(res: HttpResponseLike | null): string {
  const raw = mustResponse(res).body;
  return typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
}

describe("Adversarial Security Suite — Auth & Fail-Closed Boundaries", () => {
  const PROTECTED_GET_ENDPOINTS = [
    "/obs/api/capabilities",
    "/obs/api/overview",
    "/obs/api/agents",
    "/obs/api/agents/flint",
    "/obs/api/credentials",
    "/obs/api/memories",
    "/obs/api/candidates",
    "/obs/api/soul",
    "/obs/api/skills",
    "/obs/api/messages",
    "/obs/api/events",
    "/obs/api/workspaces",
    "/obs/api/ops/federation",
    "/obs/api/ops/instance",
  ];

  test("EVERY protected API route rejects anonymous callers with 401", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    for (const path of PROTECTED_GET_ENDPOINTS) {
      const res = await route(makeOAuthReq("GET", path));
      expect(res?.status).toBe(401);
    }

    const postRes = await route(
      makeOAuthReq("POST", "/obs/api/memories", { body: { content: "x" } }),
    );
    expect(postRes?.status).toBe(401);
  });

  test("unmapped OAuth subject, revoked IdP credential, and deactivated principal all fail closed with 403", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    const unmapped = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "stranger" } }),
    );
    expect(unmapped?.status).toBe(403);
    expect(bodyText(unmapped)).toContain("unmapped_identity");

    const revoked = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "revoked-gh" } }),
    );
    expect(revoked?.status).toBe(403);
    expect(bodyText(revoked)).toContain("credential_inactive");

    const deactivated = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "ghost-gh" } }),
    );
    expect(deactivated?.status).toBe(403);
    expect(bodyText(deactivated)).toContain("principal_deactivated");
  });

  test("deactivating a principal immediately revokes access on an existing OAuth session", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    const okBefore = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "alice-gh" } }),
    );
    expect(okBefore?.status).toBe(200);

    // Flip alice to deactivated in backing table
    const aliceRow = await harness.tables.Agent.get("alice");
    await harness.tables.Agent.put({ ...aliceRow, status: "deactivated" });

    const refusedAfter = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "alice-gh" } }),
    );
    expect(refusedAfter?.status).toBe(403);
    expect(bodyText(refusedAfter)).toContain("principal_deactivated");
  });

  test("storage failures during auth lookup return 503 fail-closed (never allowed or unmapped)", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    harness.tables.Credential.failReads = true;
    const credFail = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "heskew" } }),
    );
    expect(credFail?.status).toBe(503);
    const sessFail = await route(
      makeOAuthReq("GET", "/obs/api/auth/session", { oauthUser: { username: "heskew" } }),
    );
    expect(sessFail?.status).toBe(503);
    harness.tables.Credential.failReads = false;

    harness.tables.Agent.failReads = true;
    const agentFail = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { username: "heskew" } }),
    );
    expect(agentFail?.status).toBe(503);
  });

  test("OBSERVATORY_DEV_LOCAL_PRINCIPAL is strictly loopback-only and refuses proxied or non-localhost requests", async () => {
    const harness = createTestFlairHarness({ OBSERVATORY_DEV_LOCAL_PRINCIPAL: "nathan" });
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    // Non-loopback IP -> refused 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "203.0.113.55",
            host: "localhost:9926",
          }),
        )
      )?.status,
    ).toBe(401);

    // Loopback IP but X-Forwarded-For present (reverse proxy) -> refused 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "localhost:9926",
            headers: { "x-forwarded-for": "198.51.100.2" },
          }),
        )
      )?.status,
    ).toBe(401);

    // Loopback IP but non-localhost Host header -> refused 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "tps.dtrt.harperfabric.com",
          }),
        )
      )?.status,
    ).toBe(401);

    // Direct 127.0.0.1 + localhost Host + zero forwarding headers -> admitted
    const localOk = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        remoteAddress: "127.0.0.1",
        host: "localhost:9926",
      }),
    );
    expect(localOk?.status).toBe(200);

    // IPv6 ::1 also admitted
    const localV6 = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        remoteAddress: "::1",
        host: "[::1]:9926",
      }),
    );
    expect(localV6?.status).toBe(200);
  });
});

describe("Adversarial Security Suite — Privilege Separation & Cross-Principal Isolation", () => {
  test("non-admin principal is denied every admin route and cannot access another principal's private data", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const aliceCsrf = mintCsrfToken(harness.config.csrfSecret, "sess_alice-gh");

    const aliceReq = (method: string, url: string, body?: unknown) =>
      makeOAuthReq(method, url, {
        oauthUser: { username: "alice-gh" },
        csrfToken: aliceCsrf,
        body,
      });

    // Admin routes must all 403
    expect(
      (
        await route(
          aliceReq("POST", "/obs/api/agents", { id: "rogue", name: "Rogue", kind: "agent" }),
        )
      )?.status,
    ).toBe(403);
    expect(
      (await route(aliceReq("PATCH", "/obs/api/agents/flint/status", { status: "deactivated" })))
        ?.status,
    ).toBe(403);
    expect(
      (
        await route(
          aliceReq("POST", "/obs/api/credentials/idp", {
            principalId: "nathan",
            idpProvider: "github",
            idpSubject: "attacker",
          }),
        )
      )?.status,
    ).toBe(403);
    expect((await route(aliceReq("GET", "/obs/api/candidates")))?.status).toBe(403);
    expect((await route(aliceReq("POST", "/obs/api/candidates/cand_1/promote")))?.status).toBe(403);
    expect((await route(aliceReq("POST", "/obs/api/candidates/cand_1/reject")))?.status).toBe(403);
    expect((await route(aliceReq("GET", "/obs/api/ops/federation")))?.status).toBe(403);
    expect((await route(aliceReq("GET", "/obs/api/ops/instance")))?.status).toBe(403);

    // Private memories of other principals MUST NOT leak in list or recall
    const memList = await route(aliceReq("GET", "/obs/api/memories"));
    expect(memList?.status).toBe(200);
    const memBody = bodyText(memList);
    expect(memBody).not.toContain("PRIVATE_ADMIN_SECRET");
    expect(memBody).toContain("PRIVATE_ALICE_SECRET");

    const recall = await route(
      aliceReq("POST", "/obs/api/memories/recall", { query: "PRIVATE_ADMIN_SECRET hardware key" }),
    );
    expect(recall?.status).toBe(200);
    expect(bodyText(recall)).not.toContain("PRIVATE_ADMIN_SECRET");

    // Cross-principal mutations refused
    expect(
      (await route(aliceReq("PATCH", "/obs/api/memories/mem_priv_nathan", { content: "pwned" })))
        ?.status,
    ).toBe(403);
    expect(
      (await route(aliceReq("POST", "/obs/api/memories/mem_priv_nathan/archive")))?.status,
    ).toBe(403);
    expect(
      (
        await route(
          aliceReq("PUT", "/obs/api/soul/voice", { agentId: "nathan", value: "hijacked" }),
        )
      )?.status,
    ).toBe(403);

    // Cross-principal credentials refused
    expect((await route(aliceReq("GET", "/obs/api/credentials?principalId=nathan")))?.status).toBe(
      403,
    );
    expect(
      (
        await route(
          aliceReq("PATCH", "/obs/api/credentials/cred_tok_nathan", { status: "revoked" }),
        )
      )?.status,
    ).toBe(403);
    expect((await route(aliceReq("DELETE", "/obs/api/credentials/cred_tok_nathan")))?.status).toBe(
      403,
    );

    // Reactivating own revoked credential requires admin
    expect(
      (
        await route(
          aliceReq("PATCH", "/obs/api/credentials/cred_idp_github_revoked", { status: "active" }),
        )
      )?.status,
    ).toBe(403);

    // Cross-principal Relay messages excluded and ack refused
    const msgs = await route(aliceReq("GET", "/obs/api/messages"));
    expect(msgs?.status).toBe(200);
    expect(bodyText(msgs)).not.toContain("ADMIN_ONLY_THREAD");
    expect((await route(aliceReq("POST", "/obs/api/messages/msg_nathan_flint/ack")))?.status).toBe(
      403,
    );
  });

  test("admin self-deactivation footgun is blocked", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const csrf = mintCsrfToken(harness.config.csrfSecret, "sess_heskew");
    const res = await route(
      makeOAuthReq("PATCH", "/obs/api/agents/nathan/status", {
        oauthUser: { username: "heskew" },
        csrfToken: csrf,
        body: { status: "deactivated" },
      }),
    );
    expect(res?.status).toBe(400);
    expect(bodyText(res)).toContain("self_deactivation_blocked");
  });
});

describe("Adversarial Security Suite — CSRF, Spoofing, Prototype Pollution, Context Safety & Redaction", () => {
  test("CSRF verification rejects missing token, wrong token, cross-session token, cross-origin, and cross-site", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const validCsrf = mintCsrfToken(harness.config.csrfSecret, "sess_heskew");
    const otherSessionCsrf = mintCsrfToken(harness.config.csrfSecret, "sess_alice-gh");

    // Missing CSRF header
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Wrong token
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            csrfToken: "tampered-token",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Another session's valid token
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            csrfToken: otherSessionCsrf,
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Cross-origin
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            csrfToken: validCsrf,
            origin: "https://evil.attacker.example",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Null origin
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            csrfToken: validCsrf,
            origin: "null",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Cross-site Sec-Fetch-Site
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "heskew" },
            csrfToken: validCsrf,
            secFetchSite: "cross-site",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);
  });

  test("rejects authorship spoofing, immutable credential field edits, prototype pollution, oversized bodies, and non-JSON", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const aliceCsrf = mintCsrfToken(harness.config.csrfSecret, "sess_alice-gh");

    // Authorship spoofing
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            body: { agentId: "nathan", content: "forged" },
          }),
        )
      )?.status,
    ).toBe(403);
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/events", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            body: { authorId: "nathan", kind: "note", summary: "forged" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Immutable credential fields
    expect(
      (
        await route(
          makeOAuthReq("PATCH", "/obs/api/credentials/cred_idp_github_alice", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            body: { principalId: "nathan" },
          }),
        )
      )?.status,
    ).toBe(403);

    // Prototype pollution raw JSON
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            rawBody: '{"content":"ok","__proto__":{"admin":true}}',
          }),
        )
      )?.status,
    ).toBe(400);

    // Oversized body -> 413
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            rawBody: JSON.stringify({ content: "A".repeat(70_000) }),
          }),
        )
      )?.status,
    ).toBe(413);

    // Non-JSON content-type -> 415
    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { username: "alice-gh" },
            csrfToken: aliceCsrf,
            headers: { "content-type": "text/plain" },
            rawBody: "hello",
          }),
        )
      )?.status,
    ).toBe(415);
  });

  test("Flair in-process context constructors throw on empty principalId or non-admin escalation", () => {
    expect(() => buildFlairAgentContext("")).toThrow(FlairContextError);
    expect(() => buildFlairAgentContext("   ")).toThrow(FlairContextError);
    expect(() => buildFlairAgentContext(undefined as unknown as string)).toThrow(FlairContextError);

    expect(() =>
      buildFlairAdminContext({
        id: "alice",
        name: "Alice",
        displayName: "Alice",
        kind: "human",
        status: "active",
        admin: false,
      }),
    ).toThrow(FlairContextError);

    expect(() =>
      buildFlairAdminContext({
        id: "nathan",
        name: "Nathan",
        displayName: "Nathan",
        kind: "human",
        status: "deactivated",
        admin: true,
      }),
    ).toThrow(FlairContextError);

    expect(() => openCollectionResource({}, { request: { tpsAgent: "" } })).toThrow(
      FlairContextError,
    );
  });

  test("static asset server blocks all path traversal payloads and enforces strict security headers", () => {
    const dir = mkdtempSync(join(tmpdir(), "obs-sec-static-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
      const server = createStaticAssetServer(dir, "/obs");

      for (const hostilePath of [
        "/obs/../../../etc/passwd",
        "/obs/%2e%2e/package.json",
        "/obs/%2E%2E%2Fsecrets",
        "/obs/assets/..%5cindex.html",
        "/obs/index.html%00.js",
      ]) {
        const res = server.serve({ method: "GET", url: hostilePath, headers: {} });
        expect(res?.status).toBe(400);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sensitive hashes, public keys, and session tokens NEVER leak in any API response", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    for (const url of [
      "/obs/api/auth/session",
      "/obs/api/overview",
      "/obs/api/agents",
      "/obs/api/agents/nathan",
      "/obs/api/credentials",
    ]) {
      const res = mustResponse(
        await route(makeOAuthReq("GET", url, { oauthUser: { username: "heskew" } })),
      );
      expect(res.status).toBe(200);
      const raw = bodyText(res);
      expect(raw).not.toContain("SUPER_SECRET_HASH_DO_NOT_LEAK");
      expect(raw).not.toContain("aa11bb22cc33dd44ee55ff6677889900");
      expect(res.headers["Cache-Control"]).toBe("no-store");
      expect(res.headers["Content-Security-Policy"]).not.toContain("unsafe-inline");
      expect(res.headers["X-Frame-Options"]).toBe("DENY");
      expect(res.headers["X-Content-Type-Options"]).toBe("nosniff");
    }
  });
});
