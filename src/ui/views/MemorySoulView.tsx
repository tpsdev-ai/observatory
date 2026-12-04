import { useState } from "preact/hooks";
import { StatusBadge } from "../components/StatusBadge.js";
import {
  api,
  candidatesSig,
  formatRelativeTime,
  isAdminSig,
  memoriesSig,
  principalSig,
  pushToast,
  refreshMemoryBank,
  skillsSig,
  soulEntriesSig,
} from "../state/store.js";
import type { Memory } from "../state/types.js";

type SubView = "memories" | "soul" | "candidates" | "skills";
type MemoryDurability = "standard" | "persistent" | "permanent" | "ephemeral";
type MemoryVisibility = "shared" | "private";

/**
 * Matches Flair's `defaultVisibilityForDurability` (`resources/Memory.ts`):
 * permanent and persistent default to `"shared"`; standard and ephemeral default to `"private"`.
 */
function defaultVisibilityForDurability(durability: MemoryDurability): MemoryVisibility {
  return durability === "permanent" || durability === "persistent" ? "shared" : "private";
}

export function MemorySoulView() {
  const memories = memoriesSig.value;
  const soulEntries = soulEntriesSig.value;
  const candidates = candidatesSig.value;
  const skills = skillsSig.value;
  const isAdmin = isAdminSig.value;
  const selfId = principalSig.value?.id ?? "";

  const [sub, setSub] = useState<SubView>("memories");
  const [recallQuery, setRecallQuery] = useState("");
  const [recallResults, setRecallResults] = useState<readonly Memory[] | null>(null);
  const [recalling, setRecalling] = useState(false);

  // Create memory state — initialized from Flair's durability-keyed default ("standard" -> "private")
  const [showWrite, setShowWrite] = useState(false);
  const [memContent, setMemContent] = useState("");
  const [memDurability, setMemDurability] = useState<MemoryDurability>("standard");
  const [memVisibility, setMemVisibility] = useState<MemoryVisibility>(
    defaultVisibilityForDurability("standard"),
  );
  const [memTags, setMemTags] = useState("");

  // Edit memory state
  const [editingMem, setEditingMem] = useState<Memory | null>(null);
  const [editContent, setEditContent] = useState("");

  const visibleMemories = recallResults ?? memories;

  const runRecall = async (ev: Event) => {
    ev.preventDefault();
    const q = recallQuery.trim();
    if (!q) {
      setRecallResults(null);
      return;
    }
    setRecalling(true);
    try {
      const res = await api.post<{ hits: readonly Memory[] }>("/memories/recall", {
        query: q,
        limit: 20,
      });
      setRecallResults(res.hits);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Recall failed");
    } finally {
      setRecalling(false);
    }
  };

  const handleWriteMemory = async (ev: Event) => {
    ev.preventDefault();
    const tags = memTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      await api.post("/memories", {
        content: memContent.trim(),
        visibility: memVisibility,
        durability: memDurability,
        tags,
      });
      pushToast("success", "Memory stored in Flair");
      setMemContent("");
      setMemTags("");
      setShowWrite(false);
      setRecallResults(null);
      await refreshMemoryBank();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to write memory");
    }
  };

  const handleSaveEdit = async (ev: Event) => {
    ev.preventDefault();
    if (!editingMem) return;
    try {
      await api.patch(`/memories/${encodeURIComponent(editingMem.id)}`, {
        content: editContent.trim(),
      });
      pushToast("success", "Memory updated");
      setEditingMem(null);
      setRecallResults(null);
      await refreshMemoryBank();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to update memory");
    }
  };

  const handleArchiveMemory = async (id: string) => {
    try {
      await api.post(`/memories/${encodeURIComponent(id)}/archive`);
      pushToast("success", "Memory archived");
      setRecallResults(null);
      await refreshMemoryBank();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Archive failed");
    }
  };

  const handleCandidate = async (id: string, action: "promote" | "reject") => {
    try {
      await api.post(`/candidates/${encodeURIComponent(id)}/${action}`);
      pushToast("success", `Candidate ${action}d`);
      await refreshMemoryBank();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : `Candidate ${action} failed`);
    }
  };

  return (
    <>
      <header class="page-header">
        <div>
          <h1>MEMORY &amp; SOUL BANK</h1>
          <p class="page-subtitle">
            Semantic recall, scoped memory authoring, read-only soul inspection, and skill
            assignments.
          </p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-sm" onClick={() => void refreshMemoryBank()}>
            SYNC
          </button>
          <button
            type="button"
            id="btn-new-memory"
            class="btn btn-primary btn-sm"
            onClick={() => {
              setSub("memories");
              setShowWrite((v) => !v);
            }}
          >
            + WRITE MEMORY
          </button>
        </div>
      </header>

      <div class="subtabs">
        <button
          type="button"
          class={`tab-btn${sub === "memories" ? " active" : ""}`}
          onClick={() => setSub("memories")}
        >
          MEMORIES ({memories.length})
        </button>
        <button
          type="button"
          class={`tab-btn${sub === "soul" ? " active" : ""}`}
          onClick={() => setSub("soul")}
        >
          SOUL MATRIX ({soulEntries.length})
        </button>
        {isAdmin && (
          <button
            type="button"
            class={`tab-btn${sub === "candidates" ? " active" : ""}`}
            onClick={() => setSub("candidates")}
          >
            CANDIDATES ({candidates.filter((c) => c.status === "pending").length})
          </button>
        )}
        <button
          type="button"
          class={`tab-btn${sub === "skills" ? " active" : ""}`}
          onClick={() => setSub("skills")}
        >
          SKILLS ({skills.length})
        </button>
      </div>

      {sub === "memories" && (
        <>
          <section class="panel">
            <div class="panel-header">
              <h2 class="panel-title">SEMANTIC RECALL QUERY</h2>
              {recallResults && (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => {
                    setRecallQuery("");
                    setRecallResults(null);
                  }}
                >
                  CLEAR RECALL
                </button>
              )}
            </div>
            <form class="panel-body toolbar" onSubmit={(ev) => void runRecall(ev)}>
              <input
                id="memory-recall-input"
                type="search"
                class="input mono"
                style="flex: 1; min-width: 240px;"
                placeholder="Query Flair memory semantically (e.g. deploy schedule, auth model)..."
                value={recallQuery}
                onInput={(e) => setRecallQuery((e.target as HTMLInputElement).value)}
              />
              <button type="submit" class="btn btn-primary" disabled={recalling}>
                {recalling ? "SCANNING..." : "RUN RECALL"}
              </button>
            </form>
          </section>

          {showWrite && (
            <section class="panel">
              <div class="panel-header">
                <h2 class="panel-title">WRITE NEW MEMORY AS {selfId.toUpperCase()}</h2>
              </div>
              <form class="panel-body form-stack" onSubmit={(ev) => void handleWriteMemory(ev)}>
                <div class="field">
                  <label for="new-mem-content">CONTENT</label>
                  <textarea
                    id="new-mem-content"
                    class="textarea"
                    required
                    placeholder="Record durable knowledge, decisions, or receipts..."
                    value={memContent}
                    onInput={(e) => setMemContent((e.target as HTMLTextAreaElement).value)}
                  />
                </div>
                <div class="field-grid">
                  <div class="field">
                    <label for="new-mem-dur">DURABILITY</label>
                    <select
                      id="new-mem-dur"
                      class="select"
                      value={memDurability}
                      onChange={(e) => {
                        const next = (e.target as HTMLSelectElement).value as MemoryDurability;
                        setMemDurability(next);
                        setMemVisibility(defaultVisibilityForDurability(next));
                      }}
                    >
                      <option value="standard">Standard (defaults private)</option>
                      <option value="persistent">Persistent (defaults shared)</option>
                      <option value="permanent">Permanent (defaults shared)</option>
                      <option value="ephemeral">Ephemeral (private only)</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="new-mem-vis">VISIBILITY</label>
                    <select
                      id="new-mem-vis"
                      class="select"
                      value={memVisibility}
                      disabled={memDurability === "ephemeral"}
                      onChange={(e) =>
                        setMemVisibility((e.target as HTMLSelectElement).value as MemoryVisibility)
                      }
                    >
                      <option value="private">Private (owner only)</option>
                      <option value="shared">Shared (org-readable)</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="new-mem-tags">TAGS (COMMA-SEPARATED)</label>
                    <input
                      id="new-mem-tags"
                      class="input mono"
                      placeholder="ops, security, release"
                      value={memTags}
                      onInput={(e) => setMemTags((e.target as HTMLInputElement).value)}
                    />
                  </div>
                </div>
                <div class="toolbar">
                  <button type="submit" id="btn-submit-memory" class="btn btn-primary">
                    STORE MEMORY
                  </button>
                  <button type="button" class="btn" onClick={() => setShowWrite(false)}>
                    CANCEL
                  </button>
                </div>
              </form>
            </section>
          )}

          {editingMem && (
            <section class="panel">
              <div class="panel-header">
                <h2 class="panel-title">
                  EDIT MEMORY {"//"} {editingMem.id}
                </h2>
              </div>
              <form class="panel-body form-stack" onSubmit={(ev) => void handleSaveEdit(ev)}>
                <textarea
                  class="textarea"
                  required
                  value={editContent}
                  onInput={(e) => setEditContent((e.target as HTMLTextAreaElement).value)}
                />
                <div class="toolbar">
                  <button type="submit" class="btn btn-emerald">
                    SAVE CHANGES
                  </button>
                  <button type="button" class="btn" onClick={() => setEditingMem(null)}>
                    CANCEL
                  </button>
                </div>
              </form>
            </section>
          )}

          <section class="stack-list">
            {visibleMemories.length === 0 ? (
              <div class="empty-state">NO MEMORIES IN SCOPE</div>
            ) : (
              visibleMemories.map((m) => {
                const canMutate = isAdmin || m.agentId === selfId;
                return (
                  <article key={m.id} class="panel">
                    <div class="panel-header">
                      <div class="toolbar">
                        <span class="mono" style="color: var(--cyan); font-size: 12px;">
                          {m.agentId}
                        </span>
                        <StatusBadge status={m.visibility} />
                        <StatusBadge status={m.durability} />
                        {m.score !== undefined && (
                          <span class="badge emerald">RECALL {m.score.toFixed(2)}</span>
                        )}
                      </div>
                      <div class="toolbar">
                        <span class="mono text-dim">
                          {formatRelativeTime(m.updatedAt ?? m.createdAt)}
                        </span>
                        {canMutate && (
                          <>
                            <button
                              type="button"
                              class="btn btn-sm"
                              onClick={() => {
                                setEditingMem(m);
                                setEditContent(m.content);
                              }}
                            >
                              EDIT
                            </button>
                            <button
                              type="button"
                              class="btn btn-danger btn-sm"
                              onClick={() => void handleArchiveMemory(m.id)}
                            >
                              ARCHIVE
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <div class="panel-body stack-list">
                      <div class="item-body">{m.content}</div>
                      <div class="toolbar" style="justify-content: space-between;">
                        <div class="tag-list">
                          {m.tags.map((t) => (
                            <span key={t} class="tag">
                              #{t}
                            </span>
                          ))}
                        </div>
                        <span class="mono text-dim">
                          {m.id}
                          {m.provenance?.client ? ` · via ${m.provenance.client}` : ""}
                        </span>
                      </div>
                    </div>
                  </article>
                );
              })
            )}
          </section>
        </>
      )}

      {sub === "soul" && (
        <section class="stack-list">
          <div class="panel">
            <div class="panel-header">
              <h2 class="panel-title">SOUL MATRIX (READ-ONLY)</h2>
              <span class="badge">OPERATOR POLICY</span>
            </div>
            <div class="panel-body mono text-dim" style="font-size: 12px;">
              Flair restricts Soul writes to operator Basic auth or CLI workflows
              (soul_write_requires_operator). Entries below are displayed read-only.
            </div>
          </div>
          {soulEntries.length === 0 ? (
            <div class="empty-state">NO SOUL ENTRIES RECORDED</div>
          ) : (
            soulEntries.map((entry) => (
              <article key={entry.id} class="panel">
                <div class="panel-header">
                  <span class="mono" style="color: var(--cyan); font-size: 12px;">
                    {entry.agentId} {"//"} {entry.key}
                  </span>
                  <span class="mono text-dim">{formatRelativeTime(entry.updatedAt)}</span>
                </div>
                <div class="panel-body item-body">{entry.value}</div>
              </article>
            ))
          )}
        </section>
      )}

      {sub === "candidates" && isAdmin && (
        <section class="stack-list">
          {candidates.length === 0 ? (
            <div class="empty-state">NO MEMORY CANDIDATES IN QUEUE</div>
          ) : (
            candidates.map((c) => (
              <article key={c.id} class="panel">
                <div class="panel-header">
                  <div class="toolbar">
                    <span class="mono" style="color: var(--cyan);">
                      {c.agentId}
                    </span>
                    <StatusBadge status={c.status} />
                  </div>
                  {c.status === "pending" && (
                    <div class="toolbar">
                      <button
                        type="button"
                        class="btn btn-emerald btn-sm"
                        onClick={() => void handleCandidate(c.id, "promote")}
                      >
                        PROMOTE
                      </button>
                      <button
                        type="button"
                        class="btn btn-danger btn-sm"
                        onClick={() => void handleCandidate(c.id, "reject")}
                      >
                        REJECT
                      </button>
                    </div>
                  )}
                </div>
                <div class="panel-body stack-list">
                  <div class="item-body">{c.content}</div>
                  {c.reason && <div class="mono text-dim">REASON: {c.reason}</div>}
                </div>
              </article>
            ))
          )}
        </section>
      )}

      {sub === "skills" && (
        <section class="panel">
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>SKILL ID</th>
                  <th>ASSIGNED PRINCIPAL</th>
                  <th>SCOPE</th>
                  <th>STATUS</th>
                  <th>UPDATED</th>
                </tr>
              </thead>
              <tbody>
                {skills.length === 0 ? (
                  <tr>
                    <td colSpan={5}>
                      <div class="empty-state">NO ORG SKILL ASSIGNMENTS</div>
                    </td>
                  </tr>
                ) : (
                  skills.map((s) => (
                    <tr key={s.id}>
                      <td class="mono" style="color: var(--cyan);">
                        {s.skillId}
                      </td>
                      <td class="mono">{s.agentId}</td>
                      <td class="mono text-dim">{s.scope ?? "org"}</td>
                      <td>
                        <StatusBadge status={s.status ?? "active"} />
                      </td>
                      <td class="mono text-dim">{formatRelativeTime(s.updatedAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
