# Handoff v2 — Agent & Contributor Guide

Handoff v2 is a **PostgreSQL-backed AI agent workbench, issue tracker, and live streaming chat hub** (Node 22 ESM, zero build step, single production dependency: `pg`).

> **Branch Policy:** Active v2 development happens on **`v2`** via short-lived `feat/*` or `fix/*` branches. Never commit directly to `main` (legacy static GitHub Pages branch) or push unverified changes straight to `v2`.

---

## Architecture Overview

1. **Server (`src/server.js`)** — HTTP API, cookie/session auth + bearer runner token auth, Server-Sent Events (`src/core/sse-hub.js`), static serving for `public/`, and automatic SQL migrations on startup.
2. **Database (`src/db/`, `src/core/db-store.js`)** — PostgreSQL 16 via `pg`. Ordered, advisory-locked SQL migrations live in `src/db/migrations/NNN_*.sql` and run automatically via `src/db/migrate.js`.
3. **Host Runner (`src/core/runner.js`)** — Runs on the dev machine/VPS where local git clones and AI agent CLIs live. Polls `/api/runner/claim`, executes sessions via ACP (`src/core/acp-client.js`) or `stream-json` (`src/core/stream-parser.js`), streams batched events to `/api/runner/sessions/:id/events`, relays interactive permission approvals, and sends heartbeats every 20s.
4. **CLI (`bin/handoff.js`)** — Commands for `projects`, `init-project`, `provision-project`, `map-project`, `list`, `show`, `dispatch`, `propose-create`, `propose-update`, `propose-dispatch`, `status`, `runner`, and `migrate`.
5. **Web UI (`public/`)** — Vanilla HTML/CSS/ESM (`public/index.html`, `public/js/api.js`, `public/js/app.js`, `public/js/markdown-core.js`, `public/js/markdown-preview.js`, `public/styles.css`).

---

## Key Files Map

| Area | Path | Responsibility |
|---|---|---|
| HTTP & SSE API | `src/server.js`, `src/core/sse-hub.js`, `src/core/auth.js` | REST endpoints, SSE broadcast, login & runner token auth |
| Data Access | `src/core/db-store.js`, `src/db/migrations/*.sql` | Projects, items, messages, sessions, proposals, permissions, provisioning, `app_settings` |
| Config | `src/core/config.js` | `.handoff-config.json` + env var precedence (`HANDOFF_*`) |
| Runner Loop | `src/core/runner.js` | Heartbeat, project mapping hot-reload, session claiming, event batching |
| Agent Transports | `src/core/acp-client.js`, `src/core/stream-parser.js` | ACP JSON-RPC stdio client & NDJSON stream parser |
| Prompts & Agents | `src/core/project-agent.js`, `src/core/orchestrator.js` | Project/Workspace Agent snapshots & multi-stage orchestrator prompts |
| Provisioning | `src/core/project-provisioner.js` | Local git / `gh` repo creation, cloning, and workspace mapping |
| Tests | `test/*.test.js`, `test/helpers/memory-db-store.js` | Node built-in `node --test` suites using shared in-memory store |

---

## Verification Commands

Run these before committing any change:

```bash
# Full test suite (~3-4s, no external Postgres required)
npm test

# Syntax check all JS files
find src bin public/js test -name '*.js' -print0 | xargs -0 -n1 node --check
```

---

## Development Conventions (Keep It Agent-Friendly)

1. **Migrations are append-only:** Never edit already-applied SQL files in `src/db/migrations/`. Add the next numbered migration (`004_<slug>.sql`) using idempotent guards (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`) so re-runs are safe.
2. **Use the shared test store:** All unit/integration tests that mock `DbStore` must import `MemoryDbStore` from `test/helpers/memory-db-store.js` instead of duplicating in-memory store classes. When adding a new `DbStore` method or schema column, update both `src/core/db-store.js` and `test/helpers/memory-db-store.js` together.
3. **Keep modules small & cohesive:** Avoid growing `src/server.js`, `src/core/db-store.js`, `src/core/runner.js`, or `public/js/app.js` further — extract new domains into focused modules (e.g., `src/core/harnesses/`, `src/core/quota.js`, `src/routes/`, `public/js/modules/`).
4. **Canonical Agent Channels:** Projects automatically have a hidden `type = 'agent'` item (`AGENT-WORKSPACE` for `general`, `AGENT-<SLUG>` for others). Always preserve `type <> 'agent'` filtering on normal board/list queries and `deleteProject` empty checks.
5. **Secrets hygiene:** Never commit `.handoff-config.json`, `.env`, `.handoff-logs/`, or real tokens/passwords.
6. **Dependency injection in runner/server:** Keep subprocess spawning, `fetch`, and filesystem helpers injectable via options so new features stay unit-testable without live network or external CLIs.
