import { SafeLink, StatusBadge } from "../components/StatusBadge.js";
import {
  federationSig,
  formatRelativeTime,
  instanceSig,
  refreshFederation,
} from "../state/store.js";

export function FederationOpsView() {
  const fed = federationSig.value;
  const inst = instanceSig.value;

  return (
    <>
      <header class="page-header">
        <div>
          <h1>FEDERATION &amp; INSTANCE OPS</h1>
          <p class="page-subtitle">
            Administrator view of Flair instance identity, peer liveness, sync logs, and retry
            obligations.
          </p>
        </div>
        <div class="header-actions">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onClick={() => void refreshFederation()}
          >
            SYNC OPS
          </button>
        </div>
      </header>

      {inst && (
        <section class="kpi-strip">
          <div class="kpi-tile">
            <span class="kpi-label">PRINCIPALS</span>
            <span class="kpi-value cyan">{inst.counts.principals}</span>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">MEMORIES</span>
            <span class="kpi-value emerald">{inst.counts.memories}</span>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">MESSAGES</span>
            <span class="kpi-value">{inst.counts.messages}</span>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">DEAD LETTERS</span>
            <span class={`kpi-value${inst.counts.deadLetters > 0 ? " crimson" : ""}`}>
              {inst.counts.deadLetters}
            </span>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">EVENTS</span>
            <span class="kpi-value">{inst.counts.events}</span>
          </div>
          <div class="kpi-tile">
            <span class="kpi-label">PEERS</span>
            <span class="kpi-value amber">{inst.counts.peers}</span>
          </div>
        </section>
      )}

      <section class="grid-2">
        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">LOCAL INSTANCE IDENTITY</h2>
          </div>
          <div class="panel-body">
            {fed?.instance ? (
              <div class="code-block">
                {`INSTANCE ID: ${fed.instance.id}
NAME:        ${fed.instance.name ?? "—"}
ROLE:        ${fed.instance.role ?? "standalone"}
FLAIR:       ${fed.instance.flairVersion ?? "—"}
HARPER:      ${fed.instance.harperVersion ?? "—"}`}
              </div>
            ) : (
              <div class="empty-state">NO INSTANCE IDENTITY ROW PRESENT</div>
            )}
            {fed?.instance?.publicUrl && (
              <div class="mono text-dim" style="margin-top: 8px;">
                PUBLIC URL: <SafeLink href={fed.instance.publicUrl} />
              </div>
            )}
          </div>
        </article>

        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">FEDERATION PEERS ({fed?.peers.length ?? 0})</h2>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>PEER</th>
                  <th>STATUS</th>
                  <th>LAST SYNC</th>
                </tr>
              </thead>
              <tbody>
                {!fed || fed.peers.length === 0 ? (
                  <tr>
                    <td colSpan={3}>
                      <div class="empty-state">NO FEDERATION PEERS PAIRED</div>
                    </td>
                  </tr>
                ) : (
                  fed.peers.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <div class="mono">{p.name ?? p.id}</div>
                        {p.url && (
                          <div class="text-dim">
                            <SafeLink href={p.url} />
                          </div>
                        )}
                      </td>
                      <td>
                        <StatusBadge status={p.status} />
                      </td>
                      <td class="mono text-dim">{formatRelativeTime(p.lastSyncAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </article>
      </section>

      <section class="grid-2">
        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">SYNC AUDIT LOG ({fed?.syncLogs.length ?? 0})</h2>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>PEER</th>
                  <th>DIR</th>
                  <th>STATUS</th>
                  <th>MERGED / SKIPPED</th>
                  <th>WHEN</th>
                </tr>
              </thead>
              <tbody>
                {!fed || fed.syncLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5}>
                      <div class="empty-state">NO SYNC LOGS YET</div>
                    </td>
                  </tr>
                ) : (
                  fed.syncLogs.slice(0, 20).map((log) => (
                    <tr key={log.id}>
                      <td class="mono">{log.peerId}</td>
                      <td class="mono text-dim">{log.direction}</td>
                      <td>
                        <StatusBadge status={log.status} />
                      </td>
                      <td class="mono">
                        {log.recordCount} / {log.skippedCount}
                      </td>
                      <td class="mono text-dim">{formatRelativeTime(log.createdAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </article>

        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">FEDERATION RETRIES ({fed?.retries.length ?? 0})</h2>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>TABLE : RECORD</th>
                  <th>STATE</th>
                  <th>ATTEMPTS</th>
                  <th>REASON</th>
                </tr>
              </thead>
              <tbody>
                {!fed || fed.retries.length === 0 ? (
                  <tr>
                    <td colSpan={4}>
                      <div class="empty-state">RETRY QUEUE CLEAR</div>
                    </td>
                  </tr>
                ) : (
                  fed.retries.map((r) => (
                    <tr key={r.id}>
                      <td class="mono">
                        {r.table}:{r.recordId}
                      </td>
                      <td>
                        <StatusBadge status={r.state} />
                      </td>
                      <td class="mono">{r.attempts}</td>
                      <td class="mono text-dim">{r.lastReason ?? "—"}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </article>
      </section>
    </>
  );
}
