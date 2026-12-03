import { useState } from "preact/hooks";
import { StatusBadge } from "../components/StatusBadge.js";
import { unavailableBrowserSigner } from "../state/signer.js";
import {
  api,
  formatRelativeTime,
  isAdminSig,
  messagesSig,
  principalSig,
  pushToast,
  refreshMessages,
} from "../state/store.js";
import type { RelayMessage } from "../state/types.js";

type Box = "all" | "inbox" | "sent" | "deadletter";

export function RelayMailView() {
  const messages = messagesSig.value;
  const selfId = principalSig.value?.id ?? "";
  const isAdmin = isAdminSig.value;

  const [box, setBox] = useState<Box>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const selected: RelayMessage | null =
    messages.find((m) => m.id === selectedId) ?? messages[0] ?? null;

  const switchBox = (next: Box) => {
    setBox(next);
    void refreshMessages(next);
  };

  const handleAck = async (msg: RelayMessage) => {
    try {
      await api.post(`/messages/${encodeURIComponent(msg.id)}/ack`);
      pushToast("success", `Message ${msg.id} acknowledged (consumed)`);
      await refreshMessages(box);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : "Failed to acknowledge message");
    }
  };

  const deadCount = messages.filter((m) => m.state === "failed").length;

  return (
    <>
      <header class="page-header">
        <div>
          <h1>RELAY MAIL {"//"} POINT-TO-POINT</h1>
          <p class="page-subtitle">
            Flair Relay signed threads with explicit delivery, consumption acknowledgements, and
            visible dead-letters.
          </p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-sm" onClick={() => void refreshMessages(box)}>
            SYNC MAIL
          </button>
        </div>
      </header>

      <div class="subtabs">
        {(["all", "inbox", "sent", "deadletter"] as const).map((b) => (
          <button
            key={b}
            type="button"
            class={`tab-btn${box === b ? " active" : ""}`}
            onClick={() => switchBox(b)}
          >
            {b === "deadletter"
              ? `DEAD LETTERS${deadCount > 0 ? ` (${deadCount})` : ""}`
              : b.toUpperCase()}
          </button>
        ))}
      </div>

      <section class="grid-split">
        <article class="panel">
          <div class="panel-header">
            <h2 class="panel-title">THREAD QUEUE ({messages.length})</h2>
            <span class="panel-meta">{isAdmin ? "ADMIN UNFILTERED" : `SCOPED: ${selfId}`}</span>
          </div>
          <div class="panel-body stack-list">
            {messages.length === 0 ? (
              <div class="empty-state">NO RELAY MESSAGES IN THIS BOX</div>
            ) : (
              messages.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  class={`item-card clickable${selected?.id === m.id ? " selected" : ""}`}
                  style="text-align: left;"
                  onClick={() => setSelectedId(m.id)}
                >
                  <div class="item-card-top">
                    <span class="mono" style="font-size: 12px;">
                      <strong style="color: var(--cyan);">{m.from}</strong> →{" "}
                      <strong>{m.to}</strong>
                    </span>
                    <div class="toolbar">
                      {m.signed && <span class="badge emerald">ED25519</span>}
                      <StatusBadge status={m.state} />
                    </div>
                  </div>
                  <div class="item-body truncate">{m.body}</div>
                  <div class="mono text-dim">
                    THREAD {m.threadId} · SEQ #{m.seq} · {formatRelativeTime(m.createdAt)}
                  </div>
                </button>
              ))
            )}
          </div>
        </article>

        <div class="stack-list">
          <article class="panel">
            <div class="panel-header">
              <h2 class="panel-title">MESSAGE INSPECTOR</h2>
              {selected &&
                (selected.to === selfId || isAdmin) &&
                selected.state !== "consumed" &&
                selected.state !== "failed" && (
                  <button
                    type="button"
                    id="btn-ack-message"
                    class="btn btn-emerald btn-sm"
                    onClick={() => void handleAck(selected)}
                  >
                    ACK / CONSUME
                  </button>
                )}
            </div>
            <div class="panel-body stack-list">
              {!selected ? (
                <div class="empty-state">SELECT A MESSAGE TO INSPECT ENVELOPE</div>
              ) : (
                <>
                  <div class="toolbar">
                    <StatusBadge status={selected.state} />
                    <span class={`badge ${selected.signed ? "emerald" : "amber"}`}>
                      {selected.signed ? "ED25519 SIGNED" : "UNSIGNED"}
                    </span>
                    <span class="badge">{selected.kind}</span>
                  </div>
                  <div class="code-block">
                    {`ID:        ${selected.id}
FROM:      ${selected.from}
TO:        ${selected.to}
THREAD:    ${selected.threadId} (seq #${selected.seq})
CREATED:   ${selected.createdAt ?? "—"}
DELIVERED: ${selected.deliveredAt ?? "—"}
CONSUMED:  ${selected.consumedAt ?? "—"}${selected.failureReason ? `\nFAILURE:   ${selected.failureReason}` : ""}`}
                  </div>
                  <div class="item-card">
                    <div class="panel-meta">PAYLOAD BODY</div>
                    <div class="item-body">{selected.body}</div>
                  </div>
                </>
              )}
            </div>
          </article>

          <article class="panel">
            <div class="panel-header">
              <h2 class="panel-title">COMPOSE {"//"} CLIENT SIGNER SEAM</h2>
              <span class="badge amber">PHASE 2</span>
            </div>
            <div class="panel-body stack-list">
              <p class="text-muted" style="margin: 0; font-size: 12px;">
                {unavailableBrowserSigner.reason}
              </p>
              <div class="mono text-dim">
                SIGNER STATUS:{" "}
                {unavailableBrowserSigner.available ? "READY" : "AWAITING BROWSER ED25519 KEYPAIR"}
              </div>
            </div>
          </article>
        </div>
      </section>
    </>
  );
}
