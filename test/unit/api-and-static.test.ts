import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../../src/server/core/adapters.js";
import { createApiRouter } from "../../src/server/core/router.js";
import { jsonResponse, mintCsrfToken } from "../../src/server/core/security.js";
import type { HttpResponseLike } from "../../src/server/core/types.js";
import { createStaticAssetServer } from "../../src/server/static/assets.js";
import { createTestFlairHarness, makeOAuthReq, TEST_UID } from "../helpers/mock-flair.js";

function mustResponse(res: HttpResponseLike | null): HttpResponseLike {
  if (!res) throw new Error("Expected non-null HTTP response");
  return res;
}

function parseBody<T>(res: HttpResponseLike | null): T {
  const r = mustResponse(res);
  const str = typeof r.body === "string" ? r.body : Buffer.from(r.body).toString("utf8");
  return JSON.parse(str) as T;
}

describe("BFF API functional flows", () => {
  test("authenticated admin session flow, overview, agents, memory/recall, candidates, soul policy, mail ack, events, ops", async () => {
    const harness = createTestFlairHarness();
    const adapters = new AdapterRegistry();
    adapters.register({
      id: "bob",
      label: "Bob Office",
      version: "1.0.0",
      description: "Test adapter",
      detect: () => true,
      getFeatures: () => ["cron"],
      handle: async (subPath) => (subPath === "/ping" ? jsonResponse(200, { pong: true }) : null),
    });

    const route = createApiRouter({
      config: harness.config,
      flair: harness.gateway,
      adapters,
      now: () => harness.nowMs,
    });

    const nathanOAuth = { providerUserId: TEST_UID.nathan, username: "heskew" };

    // 1. Session handshake returns principal + CSRF token (never raw secrets)
    const sessRes = mustResponse(
      await route(makeOAuthReq("GET", "/obs/api/auth/session", { oauthUser: nathanOAuth })),
    );
    expect(sessRes.status).toBe(200);
    const sess = parseBody<{
      authenticated: boolean;
      mapped: boolean;
      csrfToken: string;
      principal: { id: string; admin: boolean };
    }>(sessRes);
    expect(sess.authenticated).toBe(true);
    expect(sess.mapped).toBe(true);
    expect(sess.principal.id).toBe("nathan");
    expect(sess.principal.admin).toBe(true);
    const csrf = sess.csrfToken;
    expect(csrf).toBe(mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.nathan}`));

    const nathanReq = (method: string, url: string, body?: unknown) =>
      makeOAuthReq(method, url, {
        oauthUser: nathanOAuth,
        csrfToken: csrf,
        body,
      });

    // 2. Capabilities
    const capsRes = mustResponse(await route(nathanReq("GET", "/obs/api/capabilities")));
    expect(capsRes.status).toBe(200);
    const caps = parseBody<{ flair: { available: boolean }; adapters: Array<{ id: string }> }>(
      capsRes,
    );
    expect(caps.flair.available).toBe(true);
    expect(caps.adapters.map((a) => a.id)).toEqual(["bob"]);

    // 3. Overview verifies server-derived staleness (flint active, kern idle, sherlock stale)
    const ovRes = mustResponse(await route(nathanReq("GET", "/obs/api/overview")));
    expect(ovRes.status).toBe(200);
    const ov = parseBody<{
      stats: { activeOnline: number; idleCount: number; staleCount: number; deadLetters: number };
      sectors: { coding: number; reviewing: number; idle: number; stale: number };
      roster: Array<{ id: string; presence?: { status: string } }>;
    }>(ovRes);
    expect(ov.stats.activeOnline).toBe(1);
    expect(ov.stats.idleCount).toBe(1);
    expect(ov.stats.staleCount).toBe(1);
    expect(ov.stats.deadLetters).toBe(1);
    expect(ov.sectors.coding).toBe(1);
    expect(ov.sectors.reviewing).toBe(0);
    expect(ov.sectors.idle).toBe(1);
    expect(ov.sectors.stale).toBe(1);
    expect(ov.roster.find((r) => r.id === "sherlock")?.presence?.status).toBe("stale");

    // 4. Register a new principal + deactivate/reactivate
    const createAgentRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/agents", {
          id: "scout-9",
          name: "Scout Nine",
          kind: "agent",
          role: "recon",
          runtime: "bob",
          admin: false,
        }),
      ),
    );
    expect(createAgentRes.status).toBe(201);
    const deactRes = mustResponse(
      await route(nathanReq("PATCH", "/obs/api/agents/scout-9/status", { status: "deactivated" })),
    );
    expect(deactRes.status).toBe(200);
    expect(parseBody<{ agent: { status: string } }>(deactRes).agent.status).toBe("deactivated");

    // 5. Link IdP credential + atomic partial patch + delete
    const linkRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/credentials/idp", {
          principalId: "scout-9",
          idpProvider: "github",
          idpSubject: "gh_uid_scout9",
          label: "Scout GH",
        }),
      ),
    );
    expect(linkRes.status).toBe(201);
    const credId = parseBody<{ credential: { id: string } }>(linkRes).credential.id;
    const patchCredRes = await route(
      nathanReq("PATCH", `/obs/api/credentials/${credId}`, {
        label: "Scout Updated",
        status: "revoked",
      }),
    );
    expect(patchCredRes?.status).toBe(200);
    const delCredRes = await route(nathanReq("DELETE", `/obs/api/credentials/${credId}`));
    expect(delCredRes?.status).toBe(200);

    // 6. Write memory (shared visibility), recall, edit, archive via MemoryArchive
    const writeMemRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/memories", {
          content: "Zero-trust OAuth gateway verified for Fabric deploys.",
          visibility: "shared",
          durability: "permanent",
          tags: ["security", "fabric"],
        }),
      ),
    );
    expect(writeMemRes.status).toBe(201);
    const createdMem = parseBody<{ memory: { id: string; agentId: string; visibility: string } }>(
      writeMemRes,
    ).memory;
    expect(createdMem.agentId).toBe("nathan");
    expect(createdMem.visibility).toBe("shared");

    const recallRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/memories/recall", { query: "Fabric zero-trust", limit: 5 }),
      ),
    );
    expect(recallRes.status).toBe(200);
    expect(
      parseBody<{ hits: Array<{ id: string }> }>(recallRes).hits.some(
        (h) => h.id === createdMem.id,
      ),
    ).toBe(true);

    const editMemRes = await route(
      nathanReq("PATCH", `/obs/api/memories/${createdMem.id}`, {
        content: "Updated zero-trust OAuth gateway note.",
      }),
    );
    expect(editMemRes?.status).toBe(200);
    const archRes = mustResponse(
      await route(nathanReq("POST", `/obs/api/memories/${createdMem.id}/archive`)),
    );
    expect(archRes.status).toBe(200);
    expect(parseBody<{ memory: { archived: boolean } }>(archRes).memory.archived).toBe(true);

    // 7. Promote memory candidate via Flair's PromoteMemoryCandidate with rationale
    const candList = await route(nathanReq("GET", "/obs/api/candidates"));
    expect(candList?.status).toBe(200);
    const promoRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/candidates/cand_1/promote", {
          rationale: "Verified in security review",
        }),
      ),
    );
    expect(promoRes.status).toBe(200);
    const promoted = parseBody<{ candidate: { status: string; reason?: string } }>(
      promoRes,
    ).candidate;
    expect(promoted.status).toBe("promoted");
    expect(promoted.reason).toBe("Verified in security review");

    // 8. Soul read & write — writes route through Flair's Soul resource which enforces soul_write_requires_operator (403)
    const soulGet = await route(nathanReq("GET", "/obs/api/soul"));
    expect(soulGet?.status).toBe(200);
    const soulPut = mustResponse(
      await route(
        nathanReq("PUT", "/obs/api/soul/principles", { value: "Verify every trust boundary." }),
      ),
    );
    expect(soulPut.status).toBe(403);
    expect(parseBody<{ code: string }>(soulPut).code).toBe("soul_write_requires_operator");

    const skillsRes = await route(nathanReq("GET", "/obs/api/skills"));
    expect(skillsRes?.status).toBe(200);
    const skills = parseBody<{ skills: Array<{ skillId: string }> }>(skillsRes).skills;
    expect(skills[0]?.skillId).toBe("harper-security-review");

    // 9. Relay message ack via Flair's MessageAck (recipient allowed; non-recipient refused)
    const ackRes = mustResponse(
      await route(nathanReq("POST", "/obs/api/messages/msg_nathan_flint/ack")),
    );
    expect(ackRes.status).toBe(200);
    expect(parseBody<{ message: { state: string } }>(ackRes).message.state).toBe("consumed");
    const nonRecipientAck = await route(nathanReq("POST", "/obs/api/messages/msg_dead_letter/ack"));
    expect(nonRecipientAck?.status).toBe(403);

    // 10. Events, workspaces, federation, instance ops, adapter dispatch
    const evtCreate = await route(
      nathanReq("POST", "/obs/api/events", {
        kind: "deploy",
        summary: "Rolled out Observatory v0.2.0",
        entities: ["repo:tpsdev-ai/observatory"],
      }),
    );
    expect(evtCreate?.status).toBe(201);
    expect((await route(nathanReq("GET", "/obs/api/workspaces")))?.status).toBe(200);
    expect((await route(nathanReq("GET", "/obs/api/ops/federation")))?.status).toBe(200);
    expect((await route(nathanReq("GET", "/obs/api/ops/instance")))?.status).toBe(200);

    const adRes = mustResponse(await route(nathanReq("GET", "/obs/api/adapters/bob/ping")));
    expect(adRes.status).toBe(200);
    expect(parseBody<{ pong: boolean }>(adRes).pong).toBe(true);

    // 11. Pass-through outside /obs/api
    expect(await route(nathanReq("GET", "/Memory/"))).toBeNull();
  });

  test("omitting visibility lets Flair apply durability-keyed defaults, getAgentDetail surfaces storage errors, and federation SyncLogs sort before truncating", async () => {
    const harness = createTestFlairHarness();
    const route = createApiRouter({
      config: harness.config,
      flair: harness.gateway,
      now: () => harness.nowMs,
    });
    const nathanOAuth = { providerUserId: TEST_UID.nathan, username: "heskew" };
    const csrf = mintCsrfToken(harness.config.csrfSecret, `sess_${TEST_UID.nathan}`);
    const nathanReq = (method: string, url: string, body?: unknown) =>
      makeOAuthReq(method, url, { oauthUser: nathanOAuth, csrfToken: csrf, body });

    // Standard durability with omitted visibility -> Flair defaults to "private"
    const stdRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/memories", {
          content: "Standard memory with no explicit visibility",
          durability: "standard",
        }),
      ),
    );
    expect(stdRes.status).toBe(201);
    expect(parseBody<{ memory: { visibility: string } }>(stdRes).memory.visibility).toBe("private");

    // Permanent durability with omitted visibility -> Flair defaults to "shared"
    const permRes = mustResponse(
      await route(
        nathanReq("POST", "/obs/api/memories", {
          content: "Permanent memory with no explicit visibility",
          durability: "permanent",
        }),
      ),
    );
    expect(permRes.status).toBe(201);
    expect(parseBody<{ memory: { visibility: string } }>(permRes).memory.visibility).toBe("shared");

    // Federation overview sorts SyncLog descending BEFORE truncating to 60 rows
    for (let i = 1; i <= 75; i++) {
      await harness.tables.SyncLog.put({
        id: `sync_bulk_${String(i).padStart(3, "0")}`,
        peerId: "peer_spoke_1",
        direction: "pull",
        recordCount: i,
        skippedCount: 0,
        status: "success",
        createdAt: `2026-12-03T18:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }
    const fedRes = mustResponse(await route(nathanReq("GET", "/obs/api/ops/federation")));
    expect(fedRes.status).toBe(200);
    const fed = parseBody<{ syncLogs: Array<{ id: string }> }>(fedRes);
    expect(fed.syncLogs).toHaveLength(60);
    // Original sync_1 (19:50) is newest, followed by sync_bulk_075 (18:01:15)
    expect(fed.syncLogs[0]?.id).toBe("sync_1");
    expect(fed.syncLogs[1]?.id).toBe("sync_bulk_075");

    // getAgentDetail propagates genuine sub-query failures instead of hiding them as empty arrays
    harness.tables.WorkspaceState.failReads = true;
    const detailFail = mustResponse(await route(nathanReq("GET", "/obs/api/agents/flint")));
    expect(detailFail.status).toBe(500);
    harness.tables.WorkspaceState.failReads = false;
  });
});

describe("Hardened static asset server", () => {
  test("serves allowlisted assets, handles ETag 304, SPA fallback, 404s missing files, and passes through non-basePath URLs", () => {
    const dir = mkdtempSync(join(tmpdir(), "obs-static-"));
    try {
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
      writeFileSync(join(dir, "assets", "app.js"), "console.log('ok');");
      writeFileSync(join(dir, "secret.env"), "SHOULD_NOT_BE_SERVED=1");

      const server = createStaticAssetServer(dir, "/obs");
      expect(server.assetCount).toBe(2);

      const redir = server.serve({ method: "GET", url: "/obs", headers: {} });
      expect(redir?.status).toBe(302);
      expect(redir?.headers.Location).toBe("/obs/");

      const idx = mustResponse(server.serve({ method: "GET", url: "/obs/", headers: {} }));
      expect(idx.status).toBe(200);
      expect(idx.headers["Content-Security-Policy"]).toContain("script-src 'self'");
      expect(idx.headers["X-Frame-Options"]).toBe("DENY");
      expect(idx.headers["Cache-Control"]).toBe("no-cache");

      const etag = idx.headers.ETag ?? "";
      expect(etag.length).toBeGreaterThan(0);
      const notMod = server.serve({
        method: "GET",
        url: "/obs/",
        headers: { "if-none-match": etag },
      });
      expect(notMod?.status).toBe(304);

      const js = server.serve({ method: "GET", url: "/obs/assets/app.js", headers: {} });
      expect(js?.status).toBe(200);
      expect(js?.headers["Cache-Control"]).toContain("immutable");

      const spa = server.serve({ method: "GET", url: "/obs/agents/flint", headers: {} });
      expect(spa?.status).toBe(200);
      expect(spa?.headers["Content-Type"]).toContain("text/html");

      const missing = server.serve({ method: "GET", url: "/obs/secret.env", headers: {} });
      expect(missing?.status).toBe(404);

      expect(server.serve({ method: "GET", url: "/AdminDashboard", headers: {} })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
