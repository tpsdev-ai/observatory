import { describe, expect, test } from "bun:test";
import { AdapterRegistry, buildCapabilities } from "../../src/server/core/adapters.js";
import {
  isHarperEnvLoopbackOnly,
  isLoopbackBindHost,
  isLoopbackPortSpec,
  loadConfig,
  normalizeBasePath,
  parseOAuthProviders,
} from "../../src/server/core/config.js";
import { resolveUiDistDir } from "../../src/server/core/handler.js";
import {
  derivePresenceStatus,
  projectPresence,
  summarizeSectors,
} from "../../src/server/core/presence.js";
import { createTestFlairHarness, TEST_CSRF_SECRET } from "../helpers/mock-flair.js";

describe("Config normalization and validation", () => {
  test("normalizeBasePath accepts valid prefixes and strips trailing slashes", () => {
    expect(normalizeBasePath(undefined)).toBe("/obs");
    expect(normalizeBasePath("/obs/")).toBe("/obs");
    expect(normalizeBasePath("console/v2/")).toBe("/console/v2");
  });

  test("normalizeBasePath rejects root, traversal, query strings, and invalid characters", () => {
    expect(() => normalizeBasePath("/")).toThrow();
    expect(() => normalizeBasePath("/obs/../admin")).toThrow();
    expect(() => normalizeBasePath("/obs?foo=bar")).toThrow();
    expect(() => normalizeBasePath("/obs#hash")).toThrow();
    expect(() => normalizeBasePath("/obs/bad space")).toThrow();
  });

  test("parseOAuthProviders infers configured providers and preserves exact providerConfigId casing", () => {
    expect(
      parseOAuthProviders({
        OAUTH_GITHUB_CLIENT_ID: "id",
        OAUTH_GITHUB_CLIENT_SECRET: "sec",
        OAUTH_GOOGLE_CLIENT_ID: "gid",
        OAUTH_GOOGLE_CLIENT_SECRET: "gsec",
      }),
    ).toEqual(["github", "google"]);

    expect(
      parseOAuthProviders({
        OBSERVATORY_OAUTH_PROVIDERS: "CorpOkta, github, bad provider!",
      }),
    ).toEqual(["CorpOkta", "github"]);
  });

  test("loadConfig requires explicit CSRF secret, explicit dev token, and parses Harper host:port loopback binds", () => {
    const validDevToken = "explicit-shared-dev-token-24-chars-min";
    expect(() => loadConfig({})).toThrow(/OBSERVATORY_CSRF_SECRET/);
    expect(() => loadConfig({ OBSERVATORY_CSRF_SECRET: "too-short" })).toThrow();
    expect(() =>
      loadConfig({
        OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "../admin",
        OBSERVATORY_DEV_LOCAL_TOKEN: validDevToken,
      }),
    ).toThrow();
    // Missing or short explicit OBSERVATORY_DEV_LOCAL_TOKEN must refuse to boot
    expect(() =>
      loadConfig({
        OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
      }),
    ).toThrow(/OBSERVATORY_DEV_LOCAL_TOKEN/);
    expect(() =>
      loadConfig({
        OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
        OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
        OBSERVATORY_DEV_LOCAL_TOKEN: "short-token",
      }),
    ).toThrow(/OBSERVATORY_DEV_LOCAL_TOKEN/);

    const cfg = loadConfig({
      OBSERVATORY_BASE_PATH: "/obs",
      OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
      OBSERVATORY_DEV_LOCAL_PRINCIPAL: "alice",
      OBSERVATORY_DEV_LOCAL_TOKEN: validDevToken,
      HTTP_PORT: "127.0.0.1:9926",
      PRESENCE_IDLE_THRESHOLD_MS: "60000",
      PRESENCE_OFFLINE_THRESHOLD_MS: "300000",
    });
    expect(cfg.basePath).toBe("/obs");
    expect(cfg.devLocalPrincipal).toBe("alice");
    expect(cfg.devLocalToken).toBe(validDevToken);
    expect(cfg.devLoopbackListenerOnly).toBe(true);
    expect(cfg.idleThresholdMs).toBe(60_000);
    expect(cfg.offlineThresholdMs).toBe(300_000);
    expect(cfg.csrfSecret).toBe(TEST_CSRF_SECRET);

    // Harper host:port bind parsing (bare port binds :: -> NOT loopback-only)
    expect(isLoopbackPortSpec("127.0.0.1:9926")).toBe(true);
    expect(isLoopbackPortSpec("[::1]:9926")).toBe(true);
    expect(isLoopbackPortSpec("localhost:9926")).toBe(true);
    expect(isLoopbackPortSpec("9926")).toBe(false);
    expect(isLoopbackPortSpec("0.0.0.0:9926")).toBe(false);
    expect(isHarperEnvLoopbackOnly({ HTTP_PORT: "127.0.0.1:9926" })).toBe(true);
    expect(isHarperEnvLoopbackOnly({ HTTP_PORT: "127.0.0.1:9926", HTTP_SECUREPORT: "9943" })).toBe(
      false,
    );
    expect(isHarperEnvLoopbackOnly({ HTTP_PORT: "9926" })).toBe(false);
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost("::")).toBe(false);
    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
  });

  test("loadConfig clamps offlineThresholdMs >= idleThresholdMs when idle threshold exceeds default 600s", () => {
    const cfg = loadConfig({
      OBSERVATORY_CSRF_SECRET: TEST_CSRF_SECRET,
      PRESENCE_IDLE_THRESHOLD_MS: "900000",
    });
    expect(cfg.idleThresholdMs).toBe(900_000);
    expect(cfg.offlineThresholdMs).toBe(900_000);
    expect(cfg.offlineThresholdMs).toBeGreaterThanOrEqual(cfg.idleThresholdMs);
  });

  test("resolveUiDistDir resolves dist/ui even when running from TypeScript source", () => {
    const dir = resolveUiDistDir();
    expect(dir.endsWith("/dist/ui") || dir.endsWith("\\dist\\ui")).toBe(true);
  });
});

describe("Server-side presence staleness derivation", () => {
  const thresholds = { idleThresholdMs: 90_000, offlineThresholdMs: 600_000 };
  const now = 1_700_000_000_000;

  test("derives active, idle, stale, and offline solely from heartbeat age", () => {
    expect(derivePresenceStatus(now - 10_000, "coding", now, thresholds).status).toBe("active");
    expect(derivePresenceStatus(now - 10_000, "idle", now, thresholds).status).toBe("idle");
    expect(derivePresenceStatus(now - 120_000, "coding", now, thresholds).status).toBe("idle");
    expect(derivePresenceStatus(now - 601_000, "coding", now, thresholds).status).toBe("stale");
    expect(derivePresenceStatus(null, "coding", now, thresholds).status).toBe("offline");
  });

  test("projectPresence handles BigInt timestamps and collapses activity to idle when stale", () => {
    const stale = projectPresence(
      {
        agentId: "sherlock",
        lastHeartbeatAt: BigInt(now - 900_000),
        activity: "debugging",
        currentTask: "x".repeat(400),
      },
      now,
      thresholds,
    );
    expect(stale?.status).toBe("stale");
    expect(stale?.activity).toBe("idle");
    expect(stale?.currentTask?.length).toBe(200);
  });

  test("summarizeSectors places idle-status agents into idle bucket even when last activity was non-idle", () => {
    const summary = summarizeSectors(
      [
        {
          agentId: "flint",
          status: "active",
          activity: "coding",
          currentTask: "build",
          lastHeartbeatAt: now - 5_000,
          activityUpdatedAt: now - 5_000,
          flairVersion: null,
          harperVersion: null,
          originatorInstanceId: null,
          ageMs: 5_000,
        },
        {
          agentId: "kern",
          status: "idle",
          activity: "reviewing",
          currentTask: "stalled review",
          lastHeartbeatAt: now - 180_000,
          activityUpdatedAt: now - 180_000,
          flairVersion: null,
          harperVersion: null,
          originatorInstanceId: null,
          ageMs: 180_000,
        },
        {
          agentId: "sherlock",
          status: "stale",
          activity: "idle",
          currentTask: null,
          lastHeartbeatAt: now - 900_000,
          activityUpdatedAt: now - 900_000,
          flairVersion: null,
          harperVersion: null,
          originatorInstanceId: null,
          ageMs: 900_000,
        },
      ],
      5,
    );
    expect(summary).toEqual({
      coding: 1,
      reviewing: 0,
      planning: 0,
      debugging: 0,
      idle: 1,
      stale: 1,
      offline: 2,
    });
  });
});

describe("Progressive ConsoleAdapter registry", () => {
  test("Flair-only mode works with zero adapters, failing/hanging adapters degrade cleanly", async () => {
    const harness = createTestFlairHarness();
    const registry = new AdapterRegistry({ detectTimeoutMs: 50 });

    const capsEmpty = await buildCapabilities(harness.config, harness.gateway, registry);
    expect(capsEmpty.flair.available).toBe(true);
    expect(capsEmpty.adapters).toEqual([]);

    registry.register({
      id: "bob-office",
      label: "Bob Office",
      version: "1.0.0",
      description: "Optional Bob runtime bridge",
      detect: () => true,
      getFeatures: () => ["cron", "channels"],
      handle: async () => null,
    });
    registry.register({
      id: "broken-detect",
      label: "Broken",
      version: "0.1.0",
      description: "Throws in detect",
      detect: () => {
        throw new Error("boom");
      },
      getFeatures: () => [],
      handle: async () => null,
    });
    registry.register({
      id: "broken-features",
      label: "Broken Features",
      version: "0.1.0",
      description: "Throws in getFeatures",
      detect: () => true,
      getFeatures: () => {
        throw new Error("features failed");
      },
      handle: async () => null,
    });
    registry.register({
      id: "hanging-adapter",
      label: "Hanging",
      version: "0.1.0",
      description: "Never resolves detect()",
      detect: () => new Promise<boolean>(() => {}),
      getFeatures: () => ["never"],
      handle: async () => null,
    });

    const capsWithAdapter = await buildCapabilities(harness.config, harness.gateway, registry);
    expect(capsWithAdapter.adapters).toHaveLength(1);
    expect(capsWithAdapter.adapters[0]?.id).toBe("bob-office");

    expect(() =>
      registry.register({
        id: "bob-office",
        label: "Dup",
        version: "1.0.0",
        description: "dup",
        detect: () => true,
        getFeatures: () => [],
        handle: async () => null,
      }),
    ).toThrow();
    expect(() =>
      registry.register({
        id: "../bad",
        label: "Bad",
        version: "1.0.0",
        description: "bad",
        detect: () => true,
        getFeatures: () => [],
        handle: async () => null,
      }),
    ).toThrow();
  });
});
