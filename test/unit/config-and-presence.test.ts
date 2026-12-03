import { describe, expect, test } from "bun:test";
import { AdapterRegistry, buildCapabilities } from "../../src/server/core/adapters.js";
import {
  loadConfig,
  normalizeBasePath,
  parseOAuthProviders,
} from "../../src/server/core/config.js";
import {
  derivePresenceStatus,
  projectPresence,
  summarizeSectors,
} from "../../src/server/core/presence.js";
import { createTestFlairHarness } from "../helpers/mock-flair.js";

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

  test("parseOAuthProviders infers configured providers and honors explicit override", () => {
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
        OBSERVATORY_OAUTH_PROVIDERS: "okta, github, bad provider!",
      }),
    ).toEqual(["okta", "github"]);
  });

  test("loadConfig enforces minimum CSRF secret length and valid dev principal id", () => {
    expect(() => loadConfig({ OBSERVATORY_CSRF_SECRET: "too-short" })).toThrow();
    expect(() => loadConfig({ OBSERVATORY_DEV_LOCAL_PRINCIPAL: "../admin" })).toThrow();

    const cfg = loadConfig({
      OBSERVATORY_BASE_PATH: "/obs",
      OBSERVATORY_DEV_LOCAL_PRINCIPAL: "nathan",
      PRESENCE_IDLE_THRESHOLD_MS: "60000",
      PRESENCE_OFFLINE_THRESHOLD_MS: "300000",
    });
    expect(cfg.basePath).toBe("/obs");
    expect(cfg.devLocalPrincipal).toBe("nathan");
    expect(cfg.idleThresholdMs).toBe(60_000);
    expect(cfg.offlineThresholdMs).toBe(300_000);
    expect(cfg.csrfSecret.length).toBeGreaterThanOrEqual(32);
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

  test("summarizeSectors counts each sector and accounts for principals without presence rows", () => {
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
      idle: 0,
      stale: 1,
      offline: 3,
    });
  });
});

describe("Progressive ConsoleAdapter registry", () => {
  test("Flair-only mode works with zero adapters and failing adapters degrade cleanly", async () => {
    const harness = createTestFlairHarness();
    const registry = new AdapterRegistry();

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
      id: "broken-adapter",
      label: "Broken",
      version: "0.1.0",
      description: "Throws in detect",
      detect: () => {
        throw new Error("boom");
      },
      getFeatures: () => [],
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
