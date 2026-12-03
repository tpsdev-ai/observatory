import { useState } from "preact/hooks";
import { StatusBadge } from "../components/StatusBadge.js";
import {
  agentsSig,
  api,
  credentialsSig,
  formatRelativeTime,
  isAdminSig,
  openAgentDossier,
  pushToast,
  refreshAgents,
} from "../state/store.js";

export function AgentsView() {
  const agents = agentsSig.value;
  const creds = credentialsSig.value;
  const isAdmin = isAdminSig.value;

  const [filterKind, setFilterKind] = useState<"all" | "human" | "agent" | "deactivated">("all");
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [showLinkIdp, setShowLinkIdp] = useState(false);

  // Create principal form state
  const [newId, setNewId] = useState("");
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"agent" | "human">("agent");
  const [newRole, setNewRole] = useState("");
  const [newRuntime, setNewRuntime] = useState("");
  const [newAdmin, setNewAdmin] = useState(false);

  // Link IdP form state
  const [linkPrincipal, setLinkPrincipal] = useState("");
  const [linkProvider, setLinkProvider] = useState("github");
  const [linkSubject, setLinkSubject] = useState("");
  const [linkLabel, setLinkLabel] = useState("");

  const q = search.trim().toLowerCase();
  const filtered = agents.filter((a) => {
    if (filterKind === "human" && a.kind !== "human") return false;
    if (filterKind === "agent" && a.kind !== "agent") return false;
    if (filterKind === "deactivated" && a.status !== "deactivated") return false;
    if (q) {
      const hay = `${a.id} ${a.displayName} ${a.role ?? ""} ${a.runtime ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const handleCreatePrincipal = async (ev: Event) => {
    ev.preventDefault();
    try {
      await api.post("/agents", {
        id: newId.trim(),
        name: newName.trim(),
        kind: newKind,
        role: newRole.trim() || undefined,
        runtime: newRuntime.trim() || undefined,
        admin: newAdmin,
      });
      pushToast("success", `Registered principal ${newId.trim()}`);
      setNewId("");
      setNewName("");
      setNewRole("");
      setNewRuntime("");
      setNewAdmin(false);
      setShowCreate(false);
      await refreshAgents();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to register principal");
    }
  };

  const handleLinkIdp = async (ev: Event) => {
    ev.preventDefault();
    try {
      await api.post("/credentials/idp", {
        principalId: linkPrincipal.trim(),
        idpProvider: linkProvider.trim(),
        idpSubject: linkSubject.trim(),
        label: linkLabel.trim() || undefined,
      });
      pushToast("success", `Linked ${linkProvider}:${linkSubject} -> ${linkPrincipal}`);
      setLinkSubject("");
      setLinkLabel("");
      setShowLinkIdp(false);
      await refreshAgents();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to link IdP identity");
    }
  };

  const handleRevokeCred = async (credId: string) => {
    try {
      await api.patch(`/credentials/${encodeURIComponent(credId)}`, { status: "revoked" });
      pushToast("success", `Credential ${credId} revoked`);
      await refreshAgents();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to revoke credential");
    }
  };

  return (
    <>
      <header class="page-header">
        <div>
          <h1>AGENTS &amp; PRINCIPALS</h1>
          <p class="page-subtitle">
            Flair team directory, live presence heartbeats, and identity credentials.
          </p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-sm" onClick={() => void refreshAgents()}>
            SYNC
          </button>
          {isAdmin && (
            <>
              <button
                type="button"
                id="btn-register-principal"
                class="btn btn-primary btn-sm"
                onClick={() => {
                  setShowCreate((v) => !v);
                  setShowLinkIdp(false);
                }}
              >
                + REGISTER PRINCIPAL
              </button>
              <button
                type="button"
                id="btn-link-idp"
                class="btn btn-sm"
                onClick={() => {
                  setShowLinkIdp((v) => !v);
                  setShowCreate(false);
                }}
              >
                + LINK IDP LOGIN
              </button>
            </>
          )}
        </div>
      </header>

      {isAdmin && showCreate && (
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">REGISTER NEW FLAIR PRINCIPAL</h2>
          </div>
          <form class="panel-body form-stack" onSubmit={(ev) => void handleCreatePrincipal(ev)}>
            <div class="field-grid">
              <div class="field">
                <label for="new-agent-id">PRINCIPAL ID</label>
                <input
                  id="new-agent-id"
                  class="input mono"
                  required
                  placeholder="e.g. scout-01"
                  value={newId}
                  onInput={(e) => setNewId((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="new-agent-name">DISPLAY NAME</label>
                <input
                  id="new-agent-name"
                  class="input"
                  required
                  placeholder="e.g. Scout"
                  value={newName}
                  onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="new-agent-kind">KIND</label>
                <select
                  id="new-agent-kind"
                  class="select"
                  value={newKind}
                  onChange={(e) =>
                    setNewKind((e.target as HTMLSelectElement).value as "agent" | "human")
                  }
                >
                  <option value="agent">Agent</option>
                  <option value="human">Human</option>
                </select>
              </div>
              <div class="field">
                <label for="new-agent-role">ROLE</label>
                <input
                  id="new-agent-role"
                  class="input"
                  placeholder="e.g. engineer"
                  value={newRole}
                  onInput={(e) => setNewRole((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="new-agent-runtime">RUNTIME</label>
                <input
                  id="new-agent-runtime"
                  class="input"
                  placeholder="claude-code / bob / external"
                  value={newRuntime}
                  onInput={(e) => setNewRuntime((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>
            <label class="toolbar mono" style="font-size: 11px; cursor: pointer;">
              <input
                type="checkbox"
                checked={newAdmin}
                onChange={(e) => setNewAdmin((e.target as HTMLInputElement).checked)}
              />
              GRANT ADMIN AUTHORITY
            </label>
            <div class="toolbar">
              <button type="submit" class="btn btn-primary">
                CREATE PRINCIPAL
              </button>
              <button type="button" class="btn" onClick={() => setShowCreate(false)}>
                CANCEL
              </button>
            </div>
          </form>
        </section>
      )}

      {isAdmin && showLinkIdp && (
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">LINK OAUTH IDP SUBJECT TO PRINCIPAL</h2>
          </div>
          <form class="panel-body form-stack" onSubmit={(ev) => void handleLinkIdp(ev)}>
            <div class="field-grid">
              <div class="field">
                <label for="link-principal">PRINCIPAL ID</label>
                <select
                  id="link-principal"
                  class="select"
                  required
                  value={linkPrincipal}
                  onChange={(e) => setLinkPrincipal((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Select principal...</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.id} ({a.displayName})
                    </option>
                  ))}
                </select>
              </div>
              <div class="field">
                <label for="link-provider">PROVIDER</label>
                <input
                  id="link-provider"
                  class="input mono"
                  required
                  value={linkProvider}
                  onInput={(e) => setLinkProvider((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="link-subject">IDP SUBJECT (LOGIN)</label>
                <input
                  id="link-subject"
                  class="input mono"
                  required
                  placeholder="e.g. octocat"
                  value={linkSubject}
                  onInput={(e) => setLinkSubject((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label for="link-label">LABEL</label>
                <input
                  id="link-label"
                  class="input"
                  placeholder="Optional note"
                  value={linkLabel}
                  onInput={(e) => setLinkLabel((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>
            <div class="toolbar">
              <button type="submit" class="btn btn-primary">
                LINK IDENTITY
              </button>
              <button type="button" class="btn" onClick={() => setShowLinkIdp(false)}>
                CANCEL
              </button>
            </div>
          </form>
        </section>
      )}

      <section class="panel">
        <div class="panel-header">
          <div class="subtabs">
            {(["all", "agent", "human", "deactivated"] as const).map((k) => (
              <button
                key={k}
                type="button"
                class={`tab-btn${filterKind === k ? " active" : ""}`}
                onClick={() => setFilterKind(k)}
              >
                {k.toUpperCase()}
              </button>
            ))}
          </div>
          <input
            type="search"
            class="input mono"
            style="max-width: 240px; height: 30px;"
            placeholder="Filter ID, role, runtime..."
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>PRINCIPAL</th>
                <th>KIND</th>
                <th>PRESENCE</th>
                <th>CURRENT TASK</th>
                <th>ROLE / RUNTIME</th>
                <th>HEARTBEAT</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <div class="empty-state">NO PRINCIPALS MATCH CURRENT FILTER</div>
                  </td>
                </tr>
              ) : (
                filtered.map((a) => (
                  <tr key={a.id} class="clickable" onClick={() => void openAgentDossier(a.id)}>
                    <td>
                      <div class="mono" style="font-weight: 600;">
                        {a.displayName} {a.admin && <span class="badge amber">ADMIN</span>}
                      </div>
                      <div class="mono text-dim">{a.id}</div>
                    </td>
                    <td>
                      <StatusBadge status={a.kind} />
                    </td>
                    <td>
                      <div class="toolbar">
                        <StatusBadge
                          status={
                            a.status === "deactivated"
                              ? "deactivated"
                              : (a.presence?.status ?? "offline")
                          }
                        />
                        {a.presence?.status === "active" && (
                          <StatusBadge status={a.presence.activity} />
                        )}
                      </div>
                    </td>
                    <td class="truncate text-muted">{a.presence?.currentTask ?? "—"}</td>
                    <td class="mono text-dim">
                      {a.role ?? "—"} {a.runtime ? `/ ${a.runtime}` : ""}
                    </td>
                    <td class="mono text-dim">{formatRelativeTime(a.presence?.lastHeartbeatAt)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">
            {isAdmin ? "ALL INSTANCE CREDENTIALS" : "MY CREDENTIALS"} ({creds.length})
          </h2>
          <span class="panel-meta">SECRETS &amp; HASHES REDACTED</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>PRINCIPAL</th>
                <th>KIND</th>
                <th>IDENTITY / LABEL</th>
                <th>STATUS</th>
                <th>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {creds.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <div class="empty-state">NO CREDENTIALS FOUND</div>
                  </td>
                </tr>
              ) : (
                creds.map((c) => (
                  <tr key={c.id}>
                    <td class="mono text-dim">{c.id}</td>
                    <td class="mono">{c.principalId}</td>
                    <td>
                      <StatusBadge status={c.kind} />
                    </td>
                    <td class="mono text-muted">
                      {c.idpProvider ? `${c.idpProvider}:${c.idpSubject ?? ""}` : (c.label ?? "—")}
                    </td>
                    <td>
                      <StatusBadge status={c.status} />
                    </td>
                    <td>
                      {c.status === "active" ? (
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          onClick={() => void handleRevokeCred(c.id)}
                        >
                          REVOKE
                        </button>
                      ) : (
                        <span class="mono text-dim">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
