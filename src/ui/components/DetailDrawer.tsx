import type { ComponentChildren } from "preact";
import { useEffect } from "preact/hooks";

export function DetailDrawer({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      class="backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
      onKeyDown={(ev) => {
        if (ev.key === "Escape") onClose();
      }}
    >
      <aside class="drawer">
        <div class="drawer-header">
          <div>
            <div class="panel-title">{title}</div>
            {subtitle && <div class="panel-meta">{subtitle}</div>}
          </div>
          <button type="button" class="btn btn-sm" onClick={onClose}>
            CLOSE [ESC]
          </button>
        </div>
        <div class="drawer-content">{children}</div>
      </aside>
    </div>
  );
}
