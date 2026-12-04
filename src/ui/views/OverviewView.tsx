import { StatusBadge } from "../components/StatusBadge.js";
import { TacticalSectorMap } from "../components/TacticalSectorMap.js";
import {
  formatRelativeTime,
  navigateTab,
  openAgentDossier,
  overviewSig,
  refreshOverview,
} from "../state/store.js";

export function OverviewView() {
  const ov = overviewSig.value;
  if (!ov) {
    return <div class="empty-state">ACQUIRING SECTOR TELEMETRY...</div>;
  }

  return (
    <>
      <header class="page-header">
        <div>
          <h1>SECTOR OVERVIEW {"//"} LIVE TELEMETRY</h1>
          <p class="page-subtitle">
            Real-time Flair presence grid with server-derived staleness and activity feeds.
          </p>
        </div>
        <div class="header-actions">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onClick={() => void refreshOverview()}
          >
            SYNC NOW
          </button>
          <button type="button" class="btn btn-sm" onClick={() => navigateTab("memory")}>
            OPEN MEMORY BANK
          </button>
        </div>
      </header>

      <section class="kpi-strip" aria-label="System Vitals">
        <div class="kpi-tile">
          <span class="kpi-label">PRINCIPALS</span>
          <span class="kpi-value cyan">{ov.stats.totalPrincipals}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">ACTIVE</span>
          <span class="kpi-value emerald">{ov.stats.activeOnline}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">IDLE</span>
          <span class="kpi-value amber">{ov.stats.idleCount}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">STALE / MISSED</span>
          <span class={`kpi-value${ov.stats.staleCount > 0 ? " crimson" : ""}`}>
            {ov.stats.staleCount}
          </span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">UNREAD MAIL</span>
          <span class={`kpi-value${ov.stats.unreadInbox > 0 ? " cyan" : ""}`}>
            {ov.stats.unreadInbox}
          </span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">DEAD LETTERS</span>
          <span class={`kpi-value${ov.stats.deadLetters > 0 ? " crimson" : ""}`}>
            {ov.stats.deadLetters}
          </span>
        </div>
      </section>

      <section class="grid-split">
        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">TACTICAL SECTOR RADAR</h2>
            <span class="panel-meta">
              CODE {ov.sectors.coding} · REV {ov.sectors.reviewing} · PLAN {ov.sectors.planning} ·
              DBG {ov.sectors.debugging}
            </span>
          </div>
          <div class="panel-body">
            <TacticalSectorMap
              roster={ov.roster}
              onSelectAgent={(id) => void openAgentDossier(id)}
            />
          </div>
        </article>

        <div class="stack-list">
          <article class="panel">
            <div class="panel-header">
              <h2 class="panel-title">ACTIVE ROSTER</h2>
              <span class="panel-meta">{ov.roster.length} NODES</span>
            </div>
            <div class="panel-body stack-list">
              {ov.roster.length === 0 ? (
                <div class="empty-state">NO PRINCIPALS REGISTERED</div>
              ) : (
                ov.roster.slice(0, 8).map((agent) => (
                  <button
                    key={agent.id}
                    type="button"
                    class="item-card clickable"
                    style="text-align: left;"
                    onClick={() => void openAgentDossier(agent.id)}
                  >
                    <div class="item-card-top">
                      <span class="mono" style="font-weight: 600;">
                        {agent.displayName} <span class="text-dim">({agent.id})</span>
                      </span>
                      <div class="toolbar">
                        <StatusBadge status={agent.presence?.status ?? "offline"} />
                        {agent.presence?.activity && agent.presence.status === "active" && (
                          <StatusBadge status={agent.presence.activity} />
                        )}
                      </div>
                    </div>
                    <div class="mono text-dim truncate">
                      {agent.presence?.currentTask ?? agent.role ?? "STANDBY"}
                    </div>
                  </button>
                ))
              )}
            </div>
          </article>

          <article class="panel">
            <div class="panel-header">
              <h2 class="panel-title">LIVE EVENT STREAM</h2>
              <button type="button" class="btn btn-sm" onClick={() => navigateTab("activity")}>
                ALL EVENTS
              </button>
            </div>
            <div class="panel-body stack-list">
              {ov.recentEvents.length === 0 ? (
                <div class="empty-state">NO RECENT ORG EVENTS</div>
              ) : (
                ov.recentEvents.slice(0, 6).map((ev) => (
                  <div key={ev.id} class="item-card">
                    <div class="item-card-top">
                      <div class="toolbar">
                        <StatusBadge status={ev.kind} />
                        <span class="mono text-muted" style="font-size: 11px;">
                          {ev.authorId}
                        </span>
                      </div>
                      <span class="mono text-dim">{formatRelativeTime(ev.createdAt)}</span>
                    </div>
                    <div class="item-body">{ev.summary}</div>
                  </div>
                ))
              )}
            </div>
          </article>
        </div>
      </section>
    </>
  );
}
