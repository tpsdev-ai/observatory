# TPS Observatory

Interactive, security-hardened control plane for **Flair** and **TPS** — co-hosted as a separate **Harper v5** component alongside `@tpsdev-ai/flair` on **Harper Fabric** or standalone local Harper.

Works **100% Flair-only** out of the box, with a progressive `ConsoleAdapter` seam so optional Bob, TPS CLI, office, and mailroom extensions light up automatically when present.

---

## Features

- **Sector Overview & Tactical Sector Radar**: Live Flair `Presence` grid with **server-derived staleness** (`active` / `idle` / `stale` / `offline`), interactive SVG sector radar, target-lock reticle, and slide-over Principal Dossier.
- **Command Deck (`⌘K` / `/`)**: Keyboard-first launcher across panels, principals, actions, and live Flair semantic memory recall.
- **Agents & Principals**: Searchable `Agent` directory, self-service credential revocation, and admin controls to register principals, activate/deactivate accounts, and link OAuth IdP identities (`Credential(kind: "idp")`).
- **Memory & Soul Bank**: Semantic recall (`SemanticSearch`), principal-scoped memory authoring/editing/archiving (matching Flair's durability-keyed visibility defaults), read-only `Soul` inspection (respecting Flair's operator-only write policy), admin `MemoryCandidate` promotion/rejection, and `OrgSkillAssignment` inspection.
- **Relay Mail**: Scoped Flair Relay `Message` threads (`from === self || to === self`, admin unfiltered), visible dead-letter filter, one-click `ACK / CONSUME`, and a clean `MessageSigner` seam for Phase 2 browser-side WebCrypto Ed25519 signing.
- **Activity & Workspaces**: Filterable `OrgEvent` timeline, event composer, and `WorkspaceState` branch/task snapshots.
- **Federation & Ops (Admin)**: Local `Instance` identity, `Peer` health, `SyncLog` audit trail, and `FederationRetry` queue.

---

## Security Model

- **Zero raw `@export` tables**: All browser traffic flows through the prefix-scoped BFF (`/obs/api/*`).
- **Fail-closed OAuth → Flair Principal mapping**: Authenticates via `@harperfast/oauth` sessions keyed strictly on exact verbatim `(session.oauth.providerConfigId, session.oauthUser.providerUserId)` (no case-folding, trimming, mutable username fallback, or untrusted provenance), re-verifying unambiguous active `Credential(kind: "idp")` + active `Agent` (`status === "active"` or omitted) + Flair's exact admin predicate (`role === "admin"` or `FLAIR_ADMIN_AGENTS`) on **every** request (`401` unauth, `403` unmapped/ambiguous/revoked/deactivated, `503` storage error).
- **Direct `@tpsdev-ai/flair` in-process integration**: Every read and write routes through `new Flair(server)` and Flair's registered resource classes using `@tpsdev-ai/flair`'s `agentContext` / `adminContext` / `collectionResource` — zero raw `databases.flair.*.put()`/`delete()` writes and zero Harper `super_user` context fabrication.
- **CSRF defense-in-depth**: Every mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) requires same-origin `Origin` + `Sec-Fetch-Site` validation and a constant-time verified session-bound `X-TPS-CSRF` HMAC token backed by a required `OBSERVATORY_CSRF_SECRET`.
- **Browser & transport hardening**: Strict CSP (`script-src 'self'`, zero `'unsafe-inline'`, zero remote CDNs), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on API responses, two-phase body size caps, prototype-pollution rejection, allowlist DTO redaction, principal-switch UI state reset, and a boot-time canonical static asset manifest (path traversal impossible by construction).

---

## Configuration

| Environment Variable | Default | Purpose |
|---|---|---|
| `OBSERVATORY_CSRF_SECRET` | **Required** (`>= 32` chars) | Shared HMAC secret across all Harper worker threads for session-bound CSRF tokens; component refuses to boot if unset or `< 32` chars |
| `OBSERVATORY_BASE_PATH` | `/obs` | Route mount prefix (must be non-root, e.g. `/obs` or `/console`) |
| `OBSERVATORY_OAUTH_PROVIDERS` | *(inferred from `OAUTH_*_CLIENT_ID`)* | Comma-separated `@harperfast/oauth` provider config IDs (exact case preserved) |
| `OBSERVATORY_DEV_LOCAL_PRINCIPAL` | *(unset / OFF)* | **Local dev only (non-admin principals only):** authenticates as this Flair principal **strictly** when Harper's `HTTP_PORT` (and any `HTTP_SECUREPORT`) is explicitly loopback-bound (e.g. `127.0.0.1:9926`), the request arrives directly on loopback with `localhost` Host, zero proxy headers, AND a matching `OBSERVATORY_DEV_LOCAL_TOKEN` |
| `OBSERVATORY_DEV_LOCAL_TOKEN` | **Required** when dev principal is set (`>= 24` chars) | Explicit shared token across all Harper workers presented via `X-TPS-Dev-Token` header or `tps_obs_dev_token` cookie (never logged) |
| `PRESENCE_IDLE_THRESHOLD_MS` | `90000` | Heartbeat age before a principal transitions to `idle` |
| `PRESENCE_OFFLINE_THRESHOLD_MS` | `600000` | Heartbeat age before a principal transitions to `stale` (clamped `>= idleThresholdMs`) |

---

## Development & Testing

```bash
bun install
bun run typecheck
bun run build

# Fast unit + adversarial security tests
bun run test

# Real Harper v5.3.6 + real @tpsdev-ai/flair + real @harperfast/oauth integration tests
bun run test:integration

# Real headless Chrome E2E + XSS verification (requires Chrome/Chromium)
bun run test:e2e

# Biome lint & format check
bun run lint
```
