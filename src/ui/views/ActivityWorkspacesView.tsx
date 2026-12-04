import { useState } from "preact/hooks";
import { StatusBadge } from "../components/StatusBadge.js";
import {
  api,
  eventsSig,
  formatRelativeTime,
  principalSig,
  pushToast,
  refreshActivity,
  workspacesSig,
} from "../state/store.js";

export function ActivityWorkspacesView() {
  const events = eventsSig.value;
  const workspaces = workspacesSig.value;
  const selfId = principalSig.value?.id ?? "";

  const [sub, setSub] = useState<"events" | "workspaces">("events");
  const [kindFilter, setKindFilter] = useState("");
  const [showPublish, setShowPublish] = useState(false);

  const [evKind, setEvKind] = useState("note");
  const [evSummary, setEvSummary] = useState("");
  const [evDetail, setEvDetail] = useState("");
  const [evScope, setEvScope] = useState("");
  const [evEntities, setEvEntities] = useState("");

  const filteredEvents = kindFilter.trim()
    ? events.filter((e) => e.kind.toLowerCase().includes(kindFilter.trim().toLowerCase()))
    : events;

  const handlePublishEvent = async (ev: Event) => {
    ev.preventDefault();
    const entities = evEntities
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      await api.post("/events", {
        kind: evKind.trim(),
        summary: evSummary.trim(),
        detail: evDetail.trim() || undefined,
        scope: evScope.trim() || undefined,
        entities,
      });
      pushToast("success", "OrgEvent published");
      setEvSummary("");
      setEvDetail("");
      setEvEntities("");
      setShowPublish(false);
      await refreshActivity();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to publish event");
    }
  };

  return (
    <>
      <header class="page-header">
        <div>
          <h1>ACTIVITY &amp; WORKSPACES</h1>
          <p class="page-subtitle">
            Org-wide attention timeline, entity refs, and active agent workspace snapshots.
          </p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-sm" onClick={() => void refreshActivity()}>
            SYNC
          </button>
          <button
            type="button"
            id="btn-publish-event"
            class="btn btn-primary btn-sm"
            onClick={() => {
              setSub("events");
              setShowPublish((v) => !v);
            }}
          >
            + PUBLISH EVENT
          </button>
        </div>
      </header>

      <div class="subtabs">
        <button
          type="button"
          class={`tab-btn${sub === "events" ? " active" : ""}`}
          onClick={() => setSub("events")}
        >
          ORG EVENTS ({events.length})
        </button>
        <button
          type="button"
          class={`tab-btn${sub === "workspaces" ? " active" : ""}`}
          onClick={() => setSub("workspaces")}
        >
          WORKSPACES ({workspaces.length})
        </button>
      </div>

      {showPublish && sub === "events" && (
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">PUBLISH ORG EVENT AS {selfId.toUpperCase()}</h2>
          </div>
          <form class="panel-body form-stack" onSubmit={(ev) => void handlePublishEvent(ev)}>
            <div class="field-grid">
              <div class="field">
                <label for="ev-kind">EVENT KIND</label>
                <input
                  id="ev-kind"
                  class="input mono"
                  required
                  placeholder="note / deploy / task_update / blocker"
                  value={evKind}
                  onInput={(e) => setEvKind((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="ev-scope">SCOPE</label>
                <input
                  id="ev-scope"
                  class="input mono"
                  placeholder="Optional repo or channel"
                  value={evScope}
                  onInput={(e) => setEvScope((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="ev-entities">ENTITIES (COMMA-SEPARATED)</label>
                <input
                  id="ev-entities"
                  class="input mono"
                  placeholder="repo:tpsdev-ai/observatory"
                  value={evEntities}
                  onInput={(e) => setEvEntities((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>
            <div class="field">
              <label for="ev-summary">SUMMARY</label>
              <input
                id="ev-summary"
                class="input"
                required
                placeholder="One-line operational summary..."
                value={evSummary}
                onInput={(e) => setEvSummary((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="ev-detail">DETAIL (OPTIONAL)</label>
              <textarea
                id="ev-detail"
                class="textarea"
                value={evDetail}
                onInput={(e) => setEvDetail((e.target as HTMLTextAreaElement).value)}
              />
            </div>
            <div class="toolbar">
              <button type="submit" class="btn btn-primary">
                PUBLISH
              </button>
              <button type="button" class="btn" onClick={() => setShowPublish(false)}>
                CANCEL
              </button>
            </div>
          </form>
        </section>
      )}

      {sub === "events" && (
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">EVENT TIMELINE ({filteredEvents.length})</h2>
            <input
              type="search"
              class="input mono"
              style="max-width: 220px; height: 30px;"
              placeholder="Filter event kind..."
              value={kindFilter}
              onInput={(e) => setKindFilter((e.target as HTMLInputElement).value)}
            />
          </div>
          <div class="panel-body stack-list">
            {filteredEvents.length === 0 ? (
              <div class="empty-state">NO ORG EVENTS RECORDED</div>
            ) : (
              filteredEvents.map((ev) => (
                <div key={ev.id} class="item-card">
                  <div class="item-card-top">
                    <div class="toolbar">
                      <StatusBadge status={ev.kind} />
                      <span class="mono" style="color: var(--cyan); font-size: 12px;">
                        {ev.authorId}
                      </span>
                      {ev.scope && <span class="badge">{ev.scope}</span>}
                    </div>
                    <span class="mono text-dim">{formatRelativeTime(ev.createdAt)}</span>
                  </div>
                  <div class="item-body">{ev.summary}</div>
                  {ev.detail && <div class="mono text-dim">{ev.detail}</div>}
                  {ev.entities.length > 0 && (
                    <div class="tag-list">
                      {ev.entities.map((ent) => (
                        <span key={ent} class="tag">
                          {ent}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {sub === "workspaces" && (
        <section class="grid-2">
          {workspaces.length === 0 ? (
            <div class="empty-state" style="grid-column: 1 / -1;">
              NO WORKSPACE SNAPSHOTS RECORDED
            </div>
          ) : (
            workspaces.map((ws) => (
              <article key={ws.id} class="panel">
                <div class="panel-header">
                  <span class="mono" style="color: var(--cyan); font-size: 12px;">
                    {ws.agentId} {"//"} {ws.ref}
                  </span>
                  <div class="toolbar">
                    {ws.phase && <StatusBadge status={ws.phase} />}
                    <span class="badge">{ws.provider}</span>
                  </div>
                </div>
                <div class="panel-body stack-list">
                  {ws.summary && <div class="item-body">{ws.summary}</div>}
                  <div class="mono text-dim">
                    {ws.taskId ? `TASK ${ws.taskId} · ` : ""}
                    UPDATED {formatRelativeTime(ws.timestamp ?? ws.createdAt)}
                  </div>
                  {ws.filesChanged.length > 0 && (
                    <div class="code-block">{ws.filesChanged.slice(0, 12).join("\n")}</div>
                  )}
                </div>
              </article>
            ))
          )}
        </section>
      )}
    </>
  );
}
