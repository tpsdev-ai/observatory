import {
  agentDetailSig,
  api,
  closeAgentDossier,
  formatRelativeTime,
  isAdminSig,
  openAgentDossier,
  principalSig,
  pushToast,
  refreshAgents,
  refreshOverview,
  selectedAgentIdSig,
} from "../state/store.js";
import { DetailDrawer } from "./DetailDrawer.js";
import { StatusBadge } from "./StatusBadge.js";

export function AgentDossier() {
  const selectedId = selectedAgentIdSig.value;
  const detail = agentDetailSig.value;
  const isAdmin = isAdminSig.value;
  const selfId = principalSig.value?.id;

  const toggleStatus = async () => {
    if (!detail) return;
    const next = detail.agent.status === "active" ? "deactivated" : "active";
    try {
      await api.patch(`/agents/${encodeURIComponent(detail.agent.id)}/status`, { status: next });
      pushToast("success", `Principal ${detail.agent.id} marked ${next}`);
      await Promise.all([openAgentDossier(detail.agent.id), refreshAgents(), refreshOverview()]);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Status update failed");
    }
  };

  const revokeCred = async (credId: string) => {
    if (!detail) return;
    try {
      await api.patch(`/credentials/${encodeURIComponent(credId)}`, { status: "revoked" });
      pushToast("success", `Credential ${credId} revoked`);
      await openAgentDossier(detail.agent.id);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to revoke credential");
    }
  };

  return (
    <DetailDrawer
      open={selectedId !== null}
      title={detail ? `DOSSIER // ${detail.agent.displayName}` : `LOADING // ${selectedId ?? ""}`}
      subtitle={
        detail ? `${detail.agent.id} · ${detail.agent.kind.toUpperCase()}` : "QUERYING FLAIR"
      }
      onClose={closeAgentDossier}
    >
      {!detail ? (
        <div class="empty-state">RETRIEVING PRINCIPAL TELEMETRY...</div>
      ) : (
        <>
          <div class="item-card">
            <div class="item-card-top">
              <div class="toolbar">
                <StatusBadge status={detail.agent.status} />
                {detail.agent.presence && <StatusBadge status={detail.agent.presence.status} />}
                {detail.agent.admin && <span class="badge amber">ADMIN</span>}
              </div>
              {isAdmin && detail.agent.id !== selfId && (
                <button
                  type="button"
                  class={`btn btn-sm ${detail.agent.status === "active" ? "btn-danger" : "btn-emerald"}`}
                  onClick={() => void toggleStatus()}
                >
                  {detail.agent.status === "active" ? "DEACTIVATE" : "REACTIVATE"}
                </button>
              )}
            </div>
            <div class="mono text-muted" style="font-size: 12px;">
              ROLE: {detail.agent.role ?? "UNASSIGNED"} · RUNTIME: {detail.agent.runtime ?? "N/A"}
            </div>
            {detail.agent.presence && (
              <div class="mono text-dim">
                ACTIVITY: {detail.agent.presence.activity.toUpperCase()} · TASK:{" "}
                {detail.agent.presence.currentTask ?? "STANDBY"} · LAST BEAT:{" "}
                {formatRelativeTime(detail.agent.presence.lastHeartbeatAt)}
              </div>
            )}
          </div>

          <section class="stack-list">
            <div class="panel-title">CREDENTIALS ({detail.credentials.length})</div>
            {detail.credentials.length === 0 ? (
              <div class="empty-state">
                {isAdmin || detail.agent.id === selfId
                  ? "NO CREDENTIALS RECORDED"
                  : "RESTRICTED TO OWNER OR ADMIN"}
              </div>
            ) : (
              detail.credentials.map((cred) => (
                <div key={cred.id} class="item-card">
                  <div class="item-card-top">
                    <span class="mono" style="font-size: 12px;">
                      {cred.kind.toUpperCase()} · {cred.label ?? cred.id}
                    </span>
                    <div class="toolbar">
                      <StatusBadge status={cred.status} />
                      {cred.status === "active" && (isAdmin || detail.agent.id === selfId) && (
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          onClick={() => void revokeCred(cred.id)}
                        >
                          REVOKE
                        </button>
                      )}
                    </div>
                  </div>
                  <div class="mono text-dim">
                    {cred.idpProvider
                      ? `IDP ${cred.idpProvider}:${cred.idpSubject ?? ""}`
                      : cred.id}
                    {cred.lastUsedAt ? ` · LAST USED ${formatRelativeTime(cred.lastUsedAt)}` : ""}
                  </div>
                </div>
              ))
            )}
          </section>

          <section class="stack-list">
            <div class="panel-title">WORKSPACES ({detail.workspaces.length})</div>
            {detail.workspaces.length === 0 ? (
              <div class="empty-state">NO WORKSPACE SNAPSHOTS</div>
            ) : (
              detail.workspaces.map((ws) => (
                <div key={ws.id} class="item-card">
                  <div class="item-card-top">
                    <span class="mono" style="color: var(--cyan); font-size: 12px;">
                      {ws.ref}
                    </span>
                    {ws.phase && <StatusBadge status={ws.phase} />}
                  </div>
                  {ws.summary && <div class="item-body">{ws.summary}</div>}
                  <div class="mono text-dim">
                    {ws.filesChanged.length} FILES ·{" "}
                    {formatRelativeTime(ws.timestamp ?? ws.createdAt)}
                  </div>
                </div>
              ))
            )}
          </section>

          <section class="stack-list">
            <div class="panel-title">RECENT EVENTS ({detail.recentEvents.length})</div>
            {detail.recentEvents.length === 0 ? (
              <div class="empty-state">NO RECENT EVENTS</div>
            ) : (
              detail.recentEvents.slice(0, 8).map((ev) => (
                <div key={ev.id} class="item-card">
                  <div class="item-card-top">
                    <StatusBadge status={ev.kind} />
                    <span class="mono text-dim">{formatRelativeTime(ev.createdAt)}</span>
                  </div>
                  <div class="item-body">{ev.summary}</div>
                </div>
              ))
            )}
          </section>
        </>
      )}
    </DetailDrawer>
  );
}
