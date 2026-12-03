# TPS Observatory

Interactive, security-hardened control plane for **Flair** and **TPS** — co-hosted as a separate **Harper v5** component alongside `@tpsdev-ai/flair` on **Harper Fabric** or standalone local Harper.

Works **100% Flair-only** out of the box, with a progressive `ConsoleAdapter` seam so optional Bob, TPS CLI, office, and mailroom extensions light up automatically when present.

---

## Features

- **Sector Overview & Tactical Sector Radar**: Live Flair `Presence` grid with **server-derived staleness** (`active` / `idle` / `stale` / `offline`), interactive SVG sector radar, target-lock reticle, and slide-over Principal Dossier.
- **Command Deck (`⌘K` / `/`)**: Keyboard-first launcher across panels, principals, actions, and live Flair semantic memory recall.
- **Agents & Principals**: Searchable `Agent` directory, self-service credential revocation, and admin controls to register principals, activate/deactivate accounts, and link OAuth IdP identities (`Credential(kind: "idp")`).
- **Memory & Soul Bank**: Semantic recall (`SemanticSearch` with scoped fallback), principal-scoped memory authoring/editing/archiving, `Soul` entry editor, admin `MemoryCandidate` promotion/rejection, and `OrgSkillAssignment` inspection.
- **Relay Mail**: Scoped Flair Relay `Message` threads (`from === self || to === self`, admin unfiltered), visible dead-letter filter, one-click `ACK / CONSUME`, and a clean `MessageSigner` seam for Phase 2 browser-side WebCrypto Ed25519 signing.
- **Activity & Workspaces**: Filterable `OrgEvent` timeline, event composer, and `WorkspaceState` branch/task snapshots.
- **Federation & Ops (Admin)**: Local `Instance` identity, `Peer` health, `SyncLog` audit trail, and `FederationRetry` queue.

---

## Security Model

- **Zero raw `@export` tables**: All browser traffic flows through the prefix-scoped BFF (`/obs/api/*`).
- **Fail-closed OAuth → Flair Principal mapping**: Authenticates via `@harperfast/oauth` sessions and re-verifies `Credential(kind: "idp", status: "active")` + active `Agent` (`status !== "deactivated"`) on **every** request (`401` unauth, `403` unmapped/revoked/deactivated, `503` storage error).
- **Flair in-process context guards**: Runtime-enforced `buildFlairAgentContext()` / `buildFlairAdminContext()` throw on missing/blank IDs or non-admin calls so a bug can never fall through to Flair's unfiltered `internal` verdict.
- **CSRF defense-in-depth**: Every mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) requires same-origin `Origin` + `Sec-Fetch-Site` validation and a constant-time verified session-bound `X-TPS-CSRF` HMAC token.
- **Browser & transport hardening**: Strict CSP (`script-src 'self'`, zero `'unsafe-inline'`, zero remote CDNs), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on API responses, two-phase body size caps, prototype-pollution rejection, allowlist DTO redaction, and a boot-time canonical static asset manifest (path traversal impossible by construction).

---

## Configuration

| Environment Variable | Default | Purpose |
|---|---|---|
| `OBSERVATORY_BASE_PATH` | `/obs` | Route mount prefix (must be non-root, e.g. `/obs` or `/console`) |
| `OBSERVATORY_OAUTH_PROVIDERS` | *(inferred from `OAUTH_*_CLIENT_ID`)* | Comma-separated `@harperfast/oauth` provider IDs (e.g. `github,google`) |
| `OBSERVATORY_CSRF_SECRET` | *(random 32-byte boot secret)* | Shared >=32-char HMAC secret recommended for multi-worker Harper instances |
| `OBSERVATORY_DEV_LOCAL_PRINCIPAL` | *(unset / OFF)* | **Local dev only:** authenticates as this Flair principal **strictly** on direct loopback (`127.0.0.1` / `::1`) with `localhost` Host and zero proxy forwarding headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`) |
| `PRESENCE_IDLE_THRESHOLD_MS` | `90000` | Heartbeat age before a principal transitions to `idle` |
| `PRESENCE_OFFLINE_THRESHOLD_MS` | `600000` | Heartbeat age before a principal transitions to `stale` |

---

## Development & Testing

```bash
bun install
bun run typecheck
bun run build

# Fast unit + adversarial security tests
bun run test

# Real Harper v5.3.6 co-hosted integration tests
bun run test:integration

# Real headless Chrome E2E + XSS verification (requires Chrome/Chromium)
bun run test:e2e

# Biome lint & format check
bun run lint
```
