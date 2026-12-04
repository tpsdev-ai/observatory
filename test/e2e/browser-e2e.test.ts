import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createConsoleHandler } from "../../src/server/core/handler.js";
import { createStaticAssetServer } from "../../src/server/static/assets.js";
import { createTestFlairHarness } from "../helpers/mock-flair.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const UI_DIST = join(REPO_ROOT, "dist", "ui");
const CHROME_BIN = "/usr/bin/google-chrome";
const SCREENSHOT_DIR = process.env.OBS_E2E_SCREENSHOT_DIR || "";

class CdpClient {
  readonly #ws: WebSocket;
  #seq = 1;
  readonly #pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.id !== undefined) {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
          else entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string } | undefined;
        this.pageErrors.push(details?.text ?? "Runtime exception");
      } else if (msg.method === "Runtime.consoleAPICalled") {
        const type = String(msg.params?.type ?? "");
        if (type === "error") {
          this.consoleErrors.push(JSON.stringify(msg.params?.args ?? []));
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error("Failed to open CDP websocket")), {
        once: true,
      });
    });
    const client = new CdpClient(ws);
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Page.bringToFront");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.#seq++;
    return new Promise((resolveCmd, rejectCmd) => {
      this.#pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval threw: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return (res.result as { value?: T } | undefined)?.value as T;
  }

  async waitForSelector(selector: string, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evalJs<boolean>(
        `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      );
      if (found) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    const bodyText = await this.evalJs<string>(`document.body.innerText.slice(0, 600)`);
    throw new Error(`Timed out waiting for selector "${selector}". Body:\n${bodyText}`);
  }

  async click(selector: string): Promise<void> {
    await this.waitForSelector(selector);
    await this.evalJs<void>(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  async screenshot(filePath: string): Promise<void> {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    const data = String(res.data ?? "");
    writeFileSync(filePath, Buffer.from(data, "base64"));
  }

  close(): void {
    this.#ws.close();
  }
}

async function readNodeBody(req: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Headless Chrome Browser E2E & XSS Security Verification", () => {
  let httpServer: Server | null = null;
  let chromeProc: ChildProcess | null = null;
  let chromeProfileDir = "";
  let baseUrl = "";
  let debugPort = 0;
  let activeSessionMode: "none" | "nathan" | "alice" = "nathan";

  beforeAll(async () => {
    if (!existsSync(CHROME_BIN)) {
      throw new Error(`Headless Chrome binary not found at ${CHROME_BIN}`);
    }
    if (!existsSync(join(UI_DIST, "index.html"))) {
      throw new Error("dist/ui/index.html missing — run bun run build before E2E tests");
    }

    const harness = createTestFlairHarness();
    const staticServer = createStaticAssetServer(UI_DIST, "/obs");
    const handle = createConsoleHandler({
      config: harness.config,
      flair: harness.gateway,
      staticServer,
      now: () => harness.nowMs,
    });

    httpServer = createServer(async (req, res) => {
      const method = req.method ?? "GET";
      const rawBody = method !== "GET" && method !== "HEAD" ? await readNodeBody(req) : undefined;
      const session =
        activeSessionMode === "nathan"
          ? {
              id: "e2e_sess_nathan",
              oauthUser: { providerUserId: "gh_uid_1001", username: "heskew" },
              oauth: {
                providerConfigId: "github",
                provider: "github",
                authTrust: "verified" as const,
              },
            }
          : activeSessionMode === "alice"
            ? {
                id: "e2e_sess_alice",
                oauthUser: { providerUserId: "gh_uid_2002", username: "alice-gh" },
                oauth: {
                  providerConfigId: "github",
                  provider: "github",
                  authTrust: "verified" as const,
                },
              }
            : undefined;

      const response = await handle({
        method,
        url: req.url ?? "/",
        headers: req.headers,
        remoteAddress: req.socket.remoteAddress,
        session,
        rawBody,
      });

      if (!response) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      res.writeHead(response.status, response.headers);
      res.end(response.body);
    });

    const server = httpServer;
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    chromeProfileDir = mkdtempSync(join(tmpdir(), "obs-chrome-e2e-"));
    const proc = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        `--user-data-dir=${chromeProfileDir}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    chromeProc = proc;

    debugPort = await new Promise<number>((resolvePort, rejectPort) => {
      let stderrBuf = "";
      const timeout = setTimeout(
        () => rejectPort(new Error(`Chrome startup timeout: ${stderrBuf}`)),
        15_000,
      );
      proc.stderr?.on("data", (d) => {
        stderrBuf += String(d);
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (m) {
          clearTimeout(timeout);
          resolvePort(Number(m[1]));
        }
      });
    });
  }, 30_000);

  afterAll(async () => {
    httpServer?.close();
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
    }
    if (chromeProfileDir) {
      rmSync(chromeProfileDir, { recursive: true, force: true });
    }
  });

  async function openPage(url: string): Promise<CdpClient> {
    const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await targetsRes.json()) as Array<{
      type: string;
      webSocketDebuggerUrl: string;
    }>;
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("No Chrome page target found");
    const cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.navigate", { url });
    return cdp;
  }

  test("unauthenticated browser renders OAuth LoginGate with GitHub auth link", async () => {
    activeSessionMode = "none";
    const cdp = await openPage(`${baseUrl}/obs/`);
    try {
      await cdp.waitForSelector("#oauth-login-github");
      const href = await cdp.evalJs<string>(
        `document.querySelector("#oauth-login-github").getAttribute("href")`,
      );
      expect(href).toContain("/oauth/github/login");
      expect(cdp.pageErrors).toEqual([]);
      expect(cdp.consoleErrors).toEqual([]);
    } finally {
      cdp.close();
    }
  }, 20_000);

  test("authenticated admin UI renders Tactical Sector Map, blocks XSS, supports interactive flows, and redacts secrets", async () => {
    activeSessionMode = "nathan";
    const cdp = await openPage(`${baseUrl}/obs/`);
    try {
      await cdp.waitForSelector(".radar-svg");
      await cdp.waitForSelector('[data-testid="identity-pill"]');

      // Verify zero XSS execution despite hostile <img onerror>/<script> payloads in Presence/Memory/Mail
      const xssFired = await cdp.evalJs<boolean>(`Boolean(window.__xssExecuted)`);
      expect(xssFired).toBe(false);

      // Verify radar rendered principal nodes
      const nodeCount = await cdp.evalJs<number>(`document.querySelectorAll(".radar-node").length`);
      expect(nodeCount).toBeGreaterThanOrEqual(5);

      if (SCREENSHOT_DIR) {
        mkdirSync(SCREENSHOT_DIR, { recursive: true });
        await cdp.screenshot(join(SCREENSHOT_DIR, "console-overview.png"));
      }

      // Open Command Deck and run live semantic recall
      await cdp.click("#btn-command-deck");
      await cdp.waitForSelector("#command-deck-input");
      await cdp.evalJs<void>(`document.querySelector("#command-deck-input").focus()`);
      await cdp.send("Input.insertText", { text: "deploy" });
      await cdp.click(".cmd-dialog .btn-primary");
      await new Promise((r) => setTimeout(r, 350));
      const recallText = await cdp.evalJs<string>(
        `document.querySelector(".cmd-dialog").innerText`,
      );
      expect(recallText).toContain("0200 UTC");
      // Close Command Deck via backdrop click
      await cdp.evalJs<void>(`document.querySelector(".cmd-backdrop").click()`);

      // Navigate to Memory & Soul and author a new memory
      await cdp.click("#nav-memory");
      await cdp.waitForSelector("#btn-new-memory");
      await cdp.click("#btn-new-memory");
      await cdp.waitForSelector("#new-mem-content");
      await cdp.evalJs<void>(`document.querySelector("#new-mem-content").focus()`);
      await cdp.send("Input.insertText", {
        text: "E2E verified memory written from headless Chrome",
      });
      await cdp.click("#btn-submit-memory");
      await new Promise((r) => setTimeout(r, 400));
      const memDom = await cdp.evalJs<string>(`document.body.innerText`);
      expect(memDom).toContain("E2E verified memory written from headless Chrome");
      if (SCREENSHOT_DIR) {
        await cdp.screenshot(join(SCREENSHOT_DIR, "console-memory.png"));
      }

      // Navigate to Relay Mail and ACK a message
      await cdp.click("#nav-mail");
      await cdp.waitForSelector("#btn-ack-message");
      await cdp.click("#btn-ack-message");
      await new Promise((r) => setTimeout(r, 350));
      const mailDom = await cdp.evalJs<string>(`document.body.innerText`);
      expect(mailDom).toContain("CONSUMED");

      // Navigate to Federation & Ops and verify javascript: URL is rendered inert (NOT an <a>)
      await cdp.click("#nav-federation");
      await new Promise((r) => setTimeout(r, 350));
      const evilAnchors = await cdp.evalJs<number>(
        `document.querySelectorAll('a[href^="javascript:"]').length`,
      );
      expect(evilAnchors).toBe(0);

      // Navigate to Agents and ensure secret tokenHash never appears anywhere in DOM
      await cdp.click("#nav-agents");
      await new Promise((r) => setTimeout(r, 350));
      const fullHtml = await cdp.evalJs<string>(`document.documentElement.innerHTML`);
      expect(fullHtml).not.toContain("SUPER_SECRET_HASH_DO_NOT_LEAK");

      expect(await cdp.evalJs<boolean>(`Boolean(window.__xssExecuted)`)).toBe(false);
      expect(cdp.pageErrors).toEqual([]);
      expect(cdp.consoleErrors).toEqual([]);
    } finally {
      cdp.close();
    }
  }, 30_000);

  test("non-admin principal UI hides admin ops nav/controls and never renders admin private memories", async () => {
    activeSessionMode = "alice";
    const cdp = await openPage(`${baseUrl}/obs/`);
    try {
      await cdp.waitForSelector('[data-testid="identity-pill"]');
      expect(await cdp.evalJs<boolean>(`Boolean(document.querySelector("#nav-federation"))`)).toBe(
        false,
      );
      await cdp.click("#nav-agents");
      await new Promise((r) => setTimeout(r, 250));
      expect(
        await cdp.evalJs<boolean>(`Boolean(document.querySelector("#btn-register-principal"))`),
      ).toBe(false);

      await cdp.click("#nav-memory");
      await new Promise((r) => setTimeout(r, 300));
      const domText = await cdp.evalJs<string>(`document.body.innerText`);
      expect(domText).not.toContain("PRIVATE_ADMIN_SECRET");
      expect(domText).toContain("PRIVATE_ALICE_SECRET");
      expect(cdp.pageErrors).toEqual([]);
      expect(cdp.consoleErrors).toEqual([]);
    } finally {
      cdp.close();
    }
  }, 20_000);
});
