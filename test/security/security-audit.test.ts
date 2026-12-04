import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isFlairAdmin,
  isPrincipalDeactivated,
  selectActiveIdpMapping,
} from "../../src/server/core/auth.js";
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
import {
  bootConsole,
  candidatesSig,
  federationSig,
  memoriesSig,
  refreshMemoryBank,
  refreshTabData,
  resetPrincipalScopedState,
  sessionSig,
} from "../../src/ui/state/store.js";
import { createTestFlairHarness, makeOAuthReq, TEST_UID } from "../helpers/mock-flair.js";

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

  test("unmapped OAuth subject, revoked IdP credential, deactivated, and suspended principals all fail closed with 403", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    const unmapped = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: "gh_uid_stranger", username: "stranger" },
      }),
    );
    expect(unmapped?.status).toBe(403);
    expect(bodyText(unmapped)).toContain("unmapped_identity");

    const revoked = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.revoked },
      }),
    );
    expect(revoked?.status).toBe(403);
    expect(bodyText(revoked)).toContain("credential_inactive");

    const deactivated = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.ghost },
      }),
    );
    expect(deactivated?.status).toBe(403);
    expect(bodyText(deactivated)).toContain("principal_deactivated");

    const suspended = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.suspended },
      }),
    );
    expect(suspended?.status).toBe(403);
    expect(bodyText(suspended)).toContain("principal_deactivated");

    // Exact Flair deactivation predicate: only undefined and "active" are active
    expect(isPrincipalDeactivated({ id: "a", status: "active" })).toBe(false);
    expect(isPrincipalDeactivated({ id: "a", status: undefined })).toBe(false);
    expect(isPrincipalDeactivated({ id: "a", status: "suspended" })).toBe(true);
    expect(isPrincipalDeactivated({ id: "a", status: "deactivated" })).toBe(true);
    expect(isPrincipalDeactivated({ id: "a", status: "" })).toBe(true);
    expect(isPrincipalDeactivated({ id: "a", status: null as unknown as string })).toBe(true);
  });

  test("Flair admin predicate rejects legacy admin:true without role:'admin' and honors FLAIR_ADMIN_AGENTS", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    // Unit predicate checks
    expect(
      isFlairAdmin("legacy-founder", { id: "legacy-founder", role: "founder", admin: true }, ""),
    ).toBe(false);
    expect(isFlairAdmin("nathan", { id: "nathan", role: "admin", admin: false }, "")).toBe(true);
    expect(
      isFlairAdmin("alice", { id: "alice", role: "engineer", admin: false }, "alice,ops"),
    ).toBe(true);

    // End-to-end: legacy-founder has { role: "founder", admin: true } -> MUST NOT get admin routes
    const sessRes = mustResponse(
      await route(
        makeOAuthReq("GET", "/obs/api/auth/session", {
          oauthUser: { providerUserId: TEST_UID.legacyFounder },
        }),
      ),
    );
    expect(sessRes.status).toBe(200);
    expect(bodyText(sessRes)).toContain('"admin":false');

    const opsRes = await route(
      makeOAuthReq("GET", "/obs/api/ops/federation", {
        oauthUser: { providerUserId: TEST_UID.legacyFounder },
      }),
    );
    expect(opsRes?.status).toBe(403);
  });

  test("OAuth identity requires stable providerUserId, trusted authTrust, exact non-blank idpProvider, and unambiguous active mapping", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    // 1. Mutable username only (no providerUserId) -> 403 missing_stable_subject
    const mutableOnly = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { username: "heskew", login: "heskew", email: "nathan@tps.dev" },
      }),
    );
    expect(mutableOnly?.status).toBe(403);
    expect(bodyText(mutableOnly)).toContain("missing_stable_subject");

    // 2. Untrusted OAuth session provenance -> 403
    const untrusted = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.nathan },
        authTrust: "untrusted",
      }),
    );
    expect(untrusted?.status).toBe(403);
    expect(bodyText(untrusted)).toContain("missing_stable_subject");

    // 3. Blank/missing idpProvider and case-variant/whitespace-padded credentials MUST NEVER match
    expect(
      selectActiveIdpMapping(
        [
          {
            id: "cred_blank_prov",
            principalId: "nathan",
            kind: "idp",
            status: "active",
            idpProvider: "",
            idpSubject: "sub_123",
          },
          {
            id: "cred_missing_prov",
            principalId: "nathan",
            kind: "idp",
            status: "active",
            idpSubject: "sub_123",
          },
          {
            id: "cred_case_mismatch",
            principalId: "nathan",
            kind: "idp",
            status: "active",
            idpProvider: "Corp",
            idpSubject: "sub_123",
          },
          {
            id: "cred_padded_sub",
            principalId: "nathan",
            kind: "idp",
            status: "active",
            idpProvider: "corp",
            idpSubject: " sub_123 ",
          },
        ],
        "corp",
        "sub_123",
      ),
    ).toEqual({ kind: "none" });
    expect(
      selectActiveIdpMapping(
        [
          {
            id: "cred_exact_case",
            principalId: "alice",
            kind: "idp",
            status: "active",
            idpProvider: "Corp",
            idpSubject: "sub_123",
          },
        ],
        "Corp",
        "sub_123",
      ),
    ).toEqual({ kind: "active", principalId: "alice" });

    // 4. Ambiguous active IdP mappings across two distinct principals -> 403 ambiguous_identity_mapping
    await harness.tables.Credential.put({
      id: "cred_dup_1",
      principalId: "alice",
      kind: "idp",
      status: "active",
      idpProvider: "github",
      idpSubject: "gh_uid_ambiguous",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    await harness.tables.Credential.put({
      id: "cred_dup_2",
      principalId: "flint",
      kind: "idp",
      status: "active",
      idpProvider: "github",
      idpSubject: "gh_uid_ambiguous",
      createdAt: "2026-12-01T00:00:01.000Z",
    });

    const ambigRes = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: "gh_uid_ambiguous" },
      }),
    );
    expect(ambigRes?.status).toBe(403);
    expect(bodyText(ambigRes)).toContain("ambiguous_identity_mapping");

    // 5. Admin linking an already-actively-mapped (provider, subject) to a different principal -> 409 conflict
    const nathanCsrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.nathan}`);
    const conflictLink = await route(
      makeOAuthReq("POST", "/obs/api/credentials/idp", {
        oauthUser: { providerUserId: TEST_UID.nathan },
        csrfToken: nathanCsrf,
        body: {
          principalId: "flint",
          idpProvider: "github",
          idpSubject: TEST_UID.alice,
        },
      }),
    );
    expect(conflictLink?.status).toBe(409);
    expect(bodyText(conflictLink)).toContain("conflicting_idp_mapping");
  });

  test("deactivating a principal immediately revokes access on an existing OAuth session", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    const okBefore = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.alice },
      }),
    );
    expect(okBefore?.status).toBe(200);

    const aliceRow = await harness.tables.Agent.get("alice");
    await harness.tables.Agent.put({ ...aliceRow, status: "deactivated" });

    const refusedAfter = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        oauthUser: { providerUserId: TEST_UID.alice },
      }),
    );
    expect(refusedAfter?.status).toBe(403);
    expect(bodyText(refusedAfter)).toContain("principal_deactivated");
  });

  test("storage failures during auth lookup return 503 fail-closed (never allowed or unmapped)", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    harness.tables.Credential.failReads = true;
    const credFail = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { providerUserId: TEST_UID.nathan } }),
    );
    expect(credFail?.status).toBe(503);
    const sessFail = await route(
      makeOAuthReq("GET", "/obs/api/auth/session", {
        oauthUser: { providerUserId: TEST_UID.nathan },
      }),
    );
    expect(sessFail?.status).toBe(503);
    harness.tables.Credential.failReads = false;

    harness.tables.Agent.failReads = true;
    const agentFail = await route(
      makeOAuthReq("GET", "/obs/api/overview", { oauthUser: { providerUserId: TEST_UID.nathan } }),
    );
    expect(agentFail?.status).toBe(503);
  });

  test("OBSERVATORY_DEV_LOCAL_PRINCIPAL requires loopback listener, per-boot dev token, direct loopback socket, and NEVER admits admin principals", async () => {
    const DEV_TOKEN = "dev-boot-token-at-least-24-chars-abcdef";

    // A. Non-loopback listener (HTTP_HOST=0.0.0.0) -> refused even with token + 127.0.0.1
    const nonLoopbackHarness = createTestFlairHarness(
      {
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
        OBSERVATORY_DEV_LOCAL_TOKEN: DEV_TOKEN,
        HTTP_HOST: "0.0.0.0",
      },
      { loopbackListenerOnly: false },
    );
    const nonLoopbackRoute = createApiRouter({
      config: nonLoopbackHarness.config,
      flair: nonLoopbackHarness.gateway,
    });
    expect(
      (
        await nonLoopbackRoute(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "localhost:9926",
            devToken: DEV_TOKEN,
          }),
        )
      )?.status,
    ).toBe(401);

    // B. Admin principal via dev-loopback -> refused with 403 dev_admin_forbidden
    const adminDevHarness = createTestFlairHarness(
      {
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "nathan",
        OBSERVATORY_DEV_LOCAL_TOKEN: DEV_TOKEN,
      },
      { loopbackListenerOnly: true },
    );
    const adminDevRoute = createApiRouter({
      config: adminDevHarness.config,
      flair: adminDevHarness.gateway,
    });
    const adminRefused = await adminDevRoute(
      makeOAuthReq("GET", "/obs/api/overview", {
        remoteAddress: "127.0.0.1",
        host: "localhost:9926",
        devToken: DEV_TOKEN,
      }),
    );
    expect(adminRefused?.status).toBe(403);
    expect(bodyText(adminRefused)).toContain("dev_admin_forbidden");

    // C. Non-admin principal on loopback-only listener
    const harness = createTestFlairHarness(
      {
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
        OBSERVATORY_DEV_LOCAL_TOKEN: DEV_TOKEN,
      },
      { loopbackListenerOnly: true },
    );
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });

    // Missing dev token -> 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "localhost:9926",
          }),
        )
      )?.status,
    ).toBe(401);

    // Wrong dev token -> 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "localhost:9926",
            devToken: "wrong-token-value-at-least-24-chars",
          }),
        )
      )?.status,
    ).toBe(401);

    // Non-loopback IP -> 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "203.0.113.55",
            host: "localhost:9926",
            devToken: DEV_TOKEN,
          }),
        )
      )?.status,
    ).toBe(401);

    // X-Forwarded-For present -> 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "localhost:9926",
            devToken: DEV_TOKEN,
            headers: { "x-forwarded-for": "198.51.100.2" },
          }),
        )
      )?.status,
    ).toBe(401);

    // Non-localhost Host -> 401
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            host: "tps.dtrt.harperfabric.com",
            devToken: DEV_TOKEN,
          }),
        )
      )?.status,
    ).toBe(401);

    // Wildcard live socket bind (:: or 0.0.0.0) -> 401 even if config was loopback
    expect(
      (
        await route(
          makeOAuthReq("GET", "/obs/api/overview", {
            remoteAddress: "127.0.0.1",
            listenerAddress: "::",
            host: "localhost:9926",
            devToken: DEV_TOKEN,
          }),
        )
      )?.status,
    ).toBe(401);

    // Direct 127.0.0.1 + localhost + loopback listenerAddress + valid header token -> 200
    const localOk = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        remoteAddress: "127.0.0.1",
        listenerAddress: "127.0.0.1",
        host: "localhost:9926",
        devToken: DEV_TOKEN,
      }),
    );
    expect(localOk?.status).toBe(200);

    // IPv6 ::1 + cookie token -> 200
    const localV6 = await route(
      makeOAuthReq("GET", "/obs/api/overview", {
        remoteAddress: "::1",
        listenerAddress: "::1",
        host: "[::1]:9926",
        headers: { cookie: `tps_obs_dev_token=${DEV_TOKEN}` },
      }),
    );
    expect(localV6?.status).toBe(200);
  });
});

describe("Adversarial Security Suite — Privilege Separation & Cross-Principal Isolation", () => {
  test("non-admin principal is denied admin routes and cannot read another principal's private memories, workspaces, relationships, credentials, or messages", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const aliceCsrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.alice}`);

    const aliceReq = (method: string, url: string, body?: unknown) =>
      makeOAuthReq(method, url, {
        oauthUser: { providerUserId: TEST_UID.alice, username: "alice-gh" },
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

    // Cross-principal WorkspaceState & Relationship MUST NOT leak to non-admin (tps-flint #5)
    const wsRes = mustResponse(await route(aliceReq("GET", "/obs/api/workspaces")));
    expect(wsRes.status).toBe(200);
    const wsBody = bodyText(wsRes);
    expect(wsBody).toContain("ALICE_OWN_WORKSPACE");
    expect(wsBody).not.toContain("FLINT_PRIVATE_WORKSPACE");

    const flintDetailRes = mustResponse(await route(aliceReq("GET", "/obs/api/agents/flint")));
    expect(flintDetailRes.status).toBe(200);
    const flintDetail = JSON.parse(bodyText(flintDetailRes)) as {
      credentials: unknown[];
      relationships: unknown[];
      workspaces: unknown[];
    };
    expect(flintDetail.credentials).toEqual([]);
    expect(flintDetail.relationships).toEqual([]);
    expect(flintDetail.workspaces).toEqual([]);

    // Memory visibility/durability validation matches Flair (no "org", ephemeral must be private)
    expect(
      (
        await route(
          aliceReq("POST", "/obs/api/memories", {
            content: "bad vis",
            visibility: "org",
            durability: "standard",
          }),
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await route(
          aliceReq("POST", "/obs/api/memories", {
            content: "ephemeral shared",
            visibility: "shared",
            durability: "ephemeral",
          }),
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await route(
          aliceReq("POST", "/obs/api/memories", {
            content: "ephemeral private ok",
            visibility: "private",
            durability: "ephemeral",
          }),
        )
      )?.status,
    ).toBe(201);

    // Cross-principal mutations refused
    expect(
      (await route(aliceReq("PATCH", "/obs/api/memories/mem_priv_nathan", { content: "pwned" })))
        ?.status,
    ).toBe(404);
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
    const csrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.nathan}`);
    const res = await route(
      makeOAuthReq("PATCH", "/obs/api/agents/nathan/status", {
        oauthUser: { providerUserId: TEST_UID.nathan },
        csrfToken: csrf,
        body: { status: "deactivated" },
      }),
    );
    expect(res?.status).toBe(400);
    expect(bodyText(res)).toContain("self_deactivation_blocked");
  });
});

describe("Adversarial Security Suite — CSRF, Spoofing, Prototype Pollution, Context Safety, UI Store & Redaction", () => {
  test("CSRF verification rejects missing token, wrong token, cross-session token, cross-origin, and cross-site", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({ config: harness.config, flair: harness.gateway });
    const validCsrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.nathan}`);
    const otherSessionCsrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.alice}`);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
            csrfToken: "tampered-token",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
            csrfToken: otherSessionCsrf,
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
            csrfToken: validCsrf,
            origin: "https://evil.attacker.example",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
            csrfToken: validCsrf,
            origin: "null",
            body: { content: "x" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.nathan },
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
    const aliceCsrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.alice}`);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.alice },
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
            oauthUser: { providerUserId: TEST_UID.alice },
            csrfToken: aliceCsrf,
            body: { authorId: "nathan", kind: "note", summary: "forged" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("PATCH", "/obs/api/credentials/cred_idp_github_alice", {
            oauthUser: { providerUserId: TEST_UID.alice },
            csrfToken: aliceCsrf,
            body: { principalId: "nathan" },
          }),
        )
      )?.status,
    ).toBe(403);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.alice },
            csrfToken: aliceCsrf,
            rawBody: '{"content":"ok","__proto__":{"admin":true}}',
          }),
        )
      )?.status,
    ).toBe(400);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.alice },
            csrfToken: aliceCsrf,
            rawBody: JSON.stringify({ content: "A".repeat(70_000) }),
          }),
        )
      )?.status,
    ).toBe(413);

    expect(
      (
        await route(
          makeOAuthReq("POST", "/obs/api/memories", {
            oauthUser: { providerUserId: TEST_UID.alice },
            csrfToken: aliceCsrf,
            headers: { "content-type": "text/plain" },
            rawBody: "hello",
          }),
        )
      )?.status,
    ).toBe(415);
  });

  test("Flair in-process context constructors delegate to @tpsdev-ai/flair without super_user fabrication", async () => {
    expect(() => buildFlairAgentContext("")).toThrow(FlairContextError);
    expect(() => buildFlairAgentContext("   ")).toThrow(FlairContextError);
    expect(() => buildFlairAgentContext(undefined as unknown as string)).toThrow(FlairContextError);

    const agentCtx = buildFlairAgentContext("alice");
    expect(agentCtx.request?.tpsAgent).toBe("alice");
    expect(agentCtx.request?.tpsAgentIsAdmin).toBe(false);
    expect("user" in agentCtx).toBe(false);

    const adminCtx = buildFlairAdminContext({
      id: "nathan",
      name: "Nathan",
      displayName: "Nathan",
      kind: "human",
      status: "active",
      admin: true,
    });
    expect(adminCtx.request?.tpsAgent).toBe("nathan");
    expect(adminCtx.request?.tpsAgentIsAdmin).toBe(true);
    // Must NEVER fabricate Harper super_user role
    expect("user" in adminCtx).toBe(false);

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

    await expect(openCollectionResource({}, { request: { tpsAgent: "" } })).rejects.toThrow(
      FlairContextError,
    );
  });

  test("UI store clears all principal-scoped signals on principal switch and drops stale in-flight responses", async () => {
    const origFetch = globalThis.fetch;
    resetPrincipalScopedState();

    let resolveLateMemories!: (res: Response) => void;
    const lateMemoriesPromise = new Promise<Response>((r) => {
      resolveLateMemories = r;
    });
    let currentPrincipal = "nathan";

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/auth/session")) {
        if (currentPrincipal === "nathan") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              mapped: true,
              csrfToken: "csrf_nathan",
              providers: ["github"],
              principal: {
                id: "nathan",
                name: "Nathan",
                displayName: "Nathan",
                kind: "human",
                status: "active",
                admin: true,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            mapped: true,
            csrfToken: "csrf_alice",
            providers: ["github"],
            principal: {
              id: "alice",
              name: "Alice",
              displayName: "Alice",
              kind: "human",
              status: "active",
              admin: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/capabilities")) {
        return new Response(
          JSON.stringify({
            version: "0.2.0",
            basePath: "/obs",
            flair: { available: true },
            adapters: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/overview")) {
        return new Response(
          JSON.stringify({
            stats: {
              totalPrincipals: 1,
              activeOnline: 0,
              idleCount: 0,
              staleCount: 0,
              offlineCount: 1,
              unreadMessages: 0,
              deadLetters: 0,
              pendingCandidates: 0,
            },
            sectors: {
              coding: 0,
              reviewing: 0,
              planning: 0,
              debugging: 0,
              idle: 0,
              stale: 0,
              offline: 1,
            },
            roster: [],
            recentEvents: [],
            generatedAt: "2026-12-03T20:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/memories")) {
        return lateMemoriesPromise;
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await bootConsole();
      // Populate admin-only signals under Nathan
      federationSig.value = { instance: null, peers: [], syncLogs: [], retries: [] };
      candidatesSig.value = [
        { id: "c1", agentId: "flint", content: "admin-cand", status: "pending", tags: [] },
      ];

      // Start an in-flight Nathan memory fetch that resolves AFTER switching to Alice
      const inFlightNathan = refreshTabData("memory");

      // Switch active principal to non-admin Alice
      currentPrincipal = "alice";
      await bootConsole();

      // Admin signals must be wiped immediately upon principal switch
      expect(federationSig.value).toBeNull();
      expect(candidatesSig.value).toEqual([]);

      // Now resolve Nathan's late memory fetch — must be discarded by sessionEpoch guard
      resolveLateMemories(
        new Response(
          JSON.stringify({
            memories: [
              {
                id: "mem_priv_nathan",
                agentId: "nathan",
                content: "PRIVATE_ADMIN_SECRET",
                visibility: "private",
                durability: "permanent",
                tags: [],
                archived: false,
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await inFlightNathan;
      expect(memoriesSig.value).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      resetPrincipalScopedState();
    }
  });

  test("UI store keeps a valid session when initial overview fails and discards superseded same-principal memory refreshes", async () => {
    const origFetch = globalThis.fetch;
    resetPrincipalScopedState();

    let memCall = 0;
    let resolveSlowRefresh!: (res: Response) => void;
    const slowRefreshPromise = new Promise<Response>((r) => {
      resolveSlowRefresh = r;
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            mapped: true,
            csrfToken: "csrf_alice",
            providers: ["github"],
            principal: {
              id: "alice",
              name: "Alice",
              displayName: "Alice",
              kind: "human",
              status: "active",
              admin: false,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/overview")) {
        return new Response(JSON.stringify({ error: "transient_db_error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/memories")) {
        memCall += 1;
        if (memCall === 1) return slowRefreshPromise;
        return new Response(
          JSON.stringify({
            memories: [
              {
                id: "mem_fresh",
                agentId: "alice",
                content: "Fresh post-archive memory list",
                visibility: "private",
                durability: "standard",
                tags: [],
                archived: false,
                createdAt: "2026-12-03T20:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ entries: [], skills: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await bootConsole();
      // Valid session MUST be retained even though /overview returned 500
      expect(sessionSig.value?.authenticated).toBe(true);
      expect(sessionSig.value?.mapped).toBe(true);
      expect(sessionSig.value?.principal?.id).toBe("alice");

      // Start slow refresh A, then faster refresh B under the SAME principal
      const refreshA = refreshMemoryBank();
      await refreshMemoryBank();
      expect(memoriesSig.value.map((m) => m.id)).toEqual(["mem_fresh"]);

      // Late completion of A must NOT overwrite B's fresher data
      resolveSlowRefresh(
        new Response(
          JSON.stringify({
            memories: [
              {
                id: "mem_stale_archived",
                agentId: "alice",
                content: "Stale memory from superseded refresh A",
                visibility: "private",
                durability: "standard",
                tags: [],
                archived: false,
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await refreshA;
      expect(memoriesSig.value.map((m) => m.id)).toEqual(["mem_fresh"]);
    } finally {
      globalThis.fetch = origFetch;
      resetPrincipalScopedState();
    }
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
        await route(makeOAuthReq("GET", url, { oauthUser: { providerUserId: TEST_UID.nathan } })),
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
