import { useEffect } from "preact/hooks";
import { AgentDossier } from "./components/AgentDossier.js";
import { CommandDeck } from "./components/CommandDeck.js";
import {
  type ActiveTab,
  activeTabSig,
  audioEnabledSig,
  bootConsole,
  capabilitiesSig,
  commandDeckOpenSig,
  crtFxSig,
  isAdminSig,
  lastSyncAtSig,
  loadingBootSig,
  logout,
  navigateTab,
  overviewSig,
  pollIntervalMsSig,
  principalSig,
  refreshTabData,
  sessionSig,
  toastsSig,
  toggleAudio,
  toggleCrtFx,
} from "./state/store.js";
import { ActivityWorkspacesView } from "./views/ActivityWorkspacesView.js";
import { AgentsView } from "./views/AgentsView.js";
import { FederationOpsView } from "./views/FederationOpsView.js";
import { LoginGate } from "./views/LoginGate.js";
import { MemorySoulView } from "./views/MemorySoulView.js";
import { OverviewView } from "./views/OverviewView.js";
import { RelayMailView } from "./views/RelayMailView.js";

export function App() {
  const loading = loadingBootSig.value;
  const principal = principalSig.value;
  const session = sessionSig.value;
  const tab = activeTabSig.value;
  const isAdmin = isAdminSig.value;
  const crt = crtFxSig.value;
  const audioOn = audioEnabledSig.value;
  const pollMs = pollIntervalMsSig.value;
  const caps = capabilitiesSig.value;
  const overview = overviewSig.value;
  const toasts = toastsSig.value;

  useEffect(() => {
    void bootConsole();
  }, []);

  useEffect(() => {
    document.body.classList.toggle("fx-crt", crt);
  }, [crt]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        commandDeckOpenSig.value = !commandDeckOpenSig.value;
      } else if (
        ev.key === "/" &&
        !commandDeckOpenSig.value &&
        !(ev.target instanceof HTMLInputElement) &&
        !(ev.target instanceof HTMLTextAreaElement) &&
        !(ev.target instanceof HTMLSelectElement)
      ) {
        ev.preventDefault();
        commandDeckOpenSig.value = true;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!principal || pollMs <= 0) return;
    const timer = window.setInterval(() => {
      void refreshTabData(activeTabSig.value);
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [principal, pollMs]);

  if (loading) {
    return (
      <main class="login-stage">
        <section class="login-terminal">
          <div class="brand-lockup">
            <div class="brand-mark">TPS</div>
            <div>
              <div class="brand-title">OBSERVATORY {"//"} HANDSHAKE</div>
              <div class="brand-sub">VERIFYING OAUTH SESSION &amp; PRINCIPAL MAPPING...</div>
            </div>
          </div>
        </section>
      </main>
    );
  }

  if (!principal) {
    return <LoginGate />;
  }

  const navItems: Array<{
    readonly id: ActiveTab;
    readonly code: string;
    readonly label: string;
    readonly badge?: number;
    readonly alert?: boolean;
  }> = [
    { id: "overview", code: "01", label: "Overview" },
    { id: "agents", code: "02", label: "Agents", badge: overview?.stats.totalPrincipals },
    { id: "memory", code: "03", label: "Memory & Soul" },
    {
      id: "mail",
      code: "04",
      label: "Relay Mail",
      badge: overview ? overview.stats.unreadInbox + overview.stats.deadLetters : undefined,
      alert: (overview?.stats.deadLetters ?? 0) > 0,
    },
    { id: "activity", code: "05", label: "Activity" },
  ];

  return (
    <div class="shell">
      <header class="topbar">
        <div class="brand-lockup">
          <div class="brand-mark">TPS</div>
          <div>
            <div class="brand-title">OBSERVATORY {"//"} CONTROL</div>
            <div class="brand-sub">
              FLAIR CORE {caps?.product.version ? `v${caps.product.version}` : ""} · SYNC{" "}
              {lastSyncAtSig.value ?? "—"}
            </div>
          </div>
        </div>

        <div class="topbar-controls">
          <button
            type="button"
            id="btn-command-deck"
            class="cmd-trigger"
            onClick={() => {
              commandDeckOpenSig.value = true;
            }}
          >
            <span>COMMAND DECK</span>
            <span class="kbd">⌘K</span>
          </button>

          <button
            type="button"
            class={`hud-chip${crt ? " active" : ""}`}
            onClick={toggleCrtFx}
            title="Toggle CRT phosphor scanline filter"
          >
            FX: {crt ? "CRT" : "CLEAN"}
          </button>

          <button
            type="button"
            class={`hud-chip${audioOn ? " active" : ""}`}
            onClick={toggleAudio}
            title="Toggle subtle WebAudio tactical cues"
          >
            SFX: {audioOn ? "ON" : "OFF"}
          </button>

          <select
            aria-label="Auto-refresh interval"
            class="hud-chip"
            value={String(pollMs)}
            onChange={(e) => {
              pollIntervalMsSig.value = Number((e.target as HTMLSelectElement).value);
            }}
          >
            <option value="5000">5S</option>
            <option value="15000">15S</option>
            <option value="30000">30S</option>
            <option value="0">PAUSED</option>
          </select>

          {session?.authMode === "dev-loopback" && (
            <span class="hud-chip warn" title="Loopback-only development authentication active">
              DEV LOOPBACK
            </span>
          )}

          <div class="identity-pill" data-testid="identity-pill">
            <span>{principal.displayName}</span>
            <span class={`identity-role${isAdmin ? " admin" : ""}`}>
              {isAdmin ? "ADMIN" : principal.kind}
            </span>
          </div>

          <button type="button" id="btn-logout" class="hud-chip" onClick={() => void logout()}>
            SIGN OUT
          </button>
        </div>
      </header>

      <nav class="sidebar" aria-label="Primary Console Navigation">
        <div>
          <div class="nav-section-label">FLAIR CORE</div>
          <div class="nav-list">
            {navItems.map((item) => (
              <button
                key={item.id}
                id={`nav-${item.id}`}
                type="button"
                class={`nav-btn${tab === item.id ? " active" : ""}`}
                onClick={() => navigateTab(item.id)}
              >
                <span>
                  <span class="nav-code">{item.code}</span> {item.label}
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span class={`nav-count${item.alert ? " alert" : ""}`}>{item.badge}</span>
                )}
              </button>
            ))}
          </div>

          {isAdmin && (
            <>
              <div class="nav-section-label">ADMIN OPS</div>
              <div class="nav-list">
                <button
                  id="nav-federation"
                  type="button"
                  class={`nav-btn${tab === "federation" ? " active" : ""}`}
                  onClick={() => navigateTab("federation")}
                >
                  <span>
                    <span class="nav-code">06</span> Federation &amp; Ops
                  </span>
                </button>
              </div>
            </>
          )}

          {caps && caps.adapters.length > 0 && (
            <>
              <div class="nav-section-label">TPS EXTENSIONS</div>
              <div class="nav-list">
                {caps.adapters.map((ad) => (
                  <div key={ad.id} class="nav-btn" style="cursor: default;">
                    <span>{ad.label}</span>
                    <span class="nav-count">{ad.version}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div class="sidebar-footer">
          <div>PRINCIPAL: {principal.id}</div>
          <div>AUTH: {(session?.authMode ?? "oauth").toUpperCase()}</div>
          <div>
            ADAPTERS:{" "}
            {caps?.adapters.length ? caps.adapters.map((a) => a.id).join(", ") : "FLAIR ONLY"}
          </div>
        </div>
      </nav>

      <main class="main">
        {tab === "overview" && <OverviewView />}
        {tab === "agents" && <AgentsView />}
        {tab === "memory" && <MemorySoulView />}
        {tab === "mail" && <RelayMailView />}
        {tab === "activity" && <ActivityWorkspacesView />}
        {tab === "federation" && isAdmin && <FederationOpsView />}
      </main>

      <CommandDeck />
      <AgentDossier />

      {toasts.length > 0 && (
        <div class="toast-rack" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} class={`toast ${t.kind}`}>
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
