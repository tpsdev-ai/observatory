import { useEffect, useRef, useState } from "preact/hooks";
import { tacticalAudio } from "../state/audio.js";
import {
  type ActiveTab,
  activeTabSig,
  agentsSig,
  api,
  commandDeckOpenSig,
  isAdminSig,
  navigateTab,
  openAgentDossier,
  pushToast,
  refreshTabData,
  toggleAudio,
  toggleCrtFx,
} from "../state/store.js";
import type { Memory } from "../state/types.js";

interface DeckAction {
  readonly id: string;
  readonly label: string;
  readonly category: string;
  readonly run: () => void;
}

export function CommandDeck() {
  if (!commandDeckOpenSig.value) return null;
  return <CommandDeckDialog />;
}

function CommandDeckDialog() {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [recallHits, setRecallHits] = useState<readonly Memory[]>([]);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const close = () => {
    commandDeckOpenSig.value = false;
    tacticalAudio.play("click");
  };

  const navTargets: Array<{ readonly tab: ActiveTab; readonly label: string }> = [
    { tab: "overview", label: "Jump // Sector Overview" },
    { tab: "agents", label: "Jump // Agents & Principals" },
    { tab: "memory", label: "Jump // Memory & Soul Bank" },
    { tab: "mail", label: "Jump // Relay Mail" },
    { tab: "activity", label: "Jump // Activity & Workspaces" },
    ...(isAdminSig.value
      ? [{ tab: "federation" as ActiveTab, label: "Jump // Federation & Ops (Admin)" }]
      : []),
  ];

  const baseActions: DeckAction[] = [
    ...navTargets.map((t) => ({
      id: `nav:${t.tab}`,
      label: t.label,
      category: "NAV",
      run: () => {
        navigateTab(t.tab);
        close();
      },
    })),
    ...agentsSig.value.map((a) => ({
      id: `agent:${a.id}`,
      label: `Inspect Principal // ${a.displayName} (${a.id})`,
      category: a.kind.toUpperCase(),
      run: () => {
        void openAgentDossier(a.id);
        close();
      },
    })),
    {
      id: "act:refresh",
      label: "Sync // Force telemetry refresh now",
      category: "CMD",
      run: () => {
        void refreshTabData(activeTabSig.value);
        pushToast("info", "Telemetry synced");
        close();
      },
    },
    {
      id: "act:crt",
      label: "HUD // Toggle CRT scanline FX",
      category: "HUD",
      run: () => {
        toggleCrtFx();
        close();
      },
    },
    {
      id: "act:audio",
      label: "HUD // Toggle tactical audio synth",
      category: "HUD",
      run: () => {
        toggleAudio();
        close();
      },
    },
  ];

  const qLower = query.trim().toLowerCase();
  const filtered = qLower
    ? baseActions.filter(
        (a) => a.label.toLowerCase().includes(qLower) || a.category.toLowerCase().includes(qLower),
      )
    : baseActions;

  const runSemanticRecall = async () => {
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const res = await api.post<{ hits: readonly Memory[] }>("/memories/recall", {
        query: q,
        limit: 6,
      });
      setRecallHits(res.hits);
      tacticalAudio.play("confirm");
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Semantic recall failed");
    } finally {
      setSearching(false);
    }
  };

  return (
    <div
      class="cmd-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Tactical Command Deck"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) close();
      }}
      onKeyDown={(ev) => {
        if (ev.key === "Escape") close();
      }}
    >
      <div class="cmd-dialog">
        <div class="cmd-input-row">
          <span class="cmd-prompt">&gt;_</span>
          <input
            ref={inputRef}
            id="command-deck-input"
            class="cmd-input"
            type="text"
            placeholder="Command, agent ID, or press Shift+Enter for Flair semantic recall..."
            value={query}
            onInput={(ev) => {
              setQuery((ev.target as HTMLInputElement).value);
              setSelectedIdx(0);
            }}
            onKeyDown={(ev) => {
              if (ev.key === "Escape") {
                close();
              } else if (ev.key === "ArrowDown") {
                ev.preventDefault();
                setSelectedIdx((i) => Math.min(filtered.length - 1, i + 1));
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (ev.key === "Enter" && ev.shiftKey) {
                ev.preventDefault();
                void runSemanticRecall();
              } else if (ev.key === "Enter") {
                ev.preventDefault();
                const target = filtered[selectedIdx];
                if (target) target.run();
                else if (query.trim()) void runSemanticRecall();
              }
            }}
          />
          {query.trim() && (
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled={searching}
              onClick={() => void runSemanticRecall()}
            >
              {searching ? "SCANNING..." : "RECALL"}
            </button>
          )}
        </div>

        <div class="cmd-results">
          {recallHits.length > 0 && (
            <div class="stack-list" style="padding: 4px 4px 10px;">
              <div class="nav-section-label">FLAIR SEMANTIC RECALL ({recallHits.length})</div>
              {recallHits.map((hit) => (
                <div key={hit.id} class="item-card">
                  <div class="item-card-top">
                    <span class="mono" style="color: var(--cyan); font-size: 11px;">
                      {hit.agentId} · {hit.visibility}
                    </span>
                    {hit.score !== undefined && (
                      <span class="badge emerald">SCORE {hit.score.toFixed(2)}</span>
                    )}
                  </div>
                  <div class="item-body">{hit.content}</div>
                </div>
              ))}
            </div>
          )}

          {filtered.slice(0, 12).map((act, idx) => (
            <button
              key={act.id}
              type="button"
              class={`cmd-item${idx === selectedIdx ? " selected" : ""}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={act.run}
            >
              <span>{act.label}</span>
              <span class="badge">{act.category}</span>
            </button>
          ))}

          {filtered.length === 0 && recallHits.length === 0 && (
            <div class="empty-state">
              NO DIRECT COMMAND MATCH — PRESS ENTER OR CLICK RECALL TO SEARCH FLAIR MEMORY
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
