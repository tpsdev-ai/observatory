import { isSafeHttpUrl } from "../state/store.js";

export function StatusBadge({ status }: { readonly status: string }) {
  const s = status.toLowerCase();
  let tone = "";
  if (s === "active" || s === "online" || s === "consumed" || s === "success" || s === "promoted") {
    tone = "emerald";
  } else if (
    s === "coding" ||
    s === "reviewing" ||
    s === "planning" ||
    s === "debugging" ||
    s === "delivered" ||
    s === "submitted"
  ) {
    tone = "cyan";
  } else if (s === "idle" || s === "pending" || s === "partial" || s === "ephemeral") {
    tone = "amber";
  } else if (
    s === "stale" ||
    s === "failed" ||
    s === "revoked" ||
    s === "deactivated" ||
    s === "rejected"
  ) {
    tone = "crimson";
  }
  return <span class={`badge ${tone}`}>{status}</span>;
}

/**
 * Safe link renderer: strictly enforces http:/https: protocol so untrusted
 * URLs (javascript:, data:, vbscript:) can never become executable anchors.
 */
export function SafeLink({
  href,
  label,
}: {
  readonly href: string | undefined | null;
  readonly label?: string;
}) {
  if (!href) return null;
  if (!isSafeHttpUrl(href)) {
    return <span class="mono text-dim">{label ?? href}</span>;
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" class="mono">
      {label ?? href}
    </a>
  );
}
