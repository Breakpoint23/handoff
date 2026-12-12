# Handoff v2

A **PostgreSQL-backed, Coolify-deployable AI Agent Workbench & Issue Tracker** with **live streaming chat**, **nested sub-agent visibility**, and **inline approval cards**.

> **Note on Branches:**
> - **`v2`** — PostgreSQL + Coolify Docker Compose + Live Streaming Agent/Sub-Agent Chat Workbench.
> - **`main`** — Legacy zero-dependency Git/Markdown + static GitHub Pages version (preserved untouched so GitHub Pages continues deploying from `main`).

---

## Architecture

- **Coolify Docker Compose Stack (`docker-compose.yml`):**
  - `postgres:16-alpine` — Persistent PostgreSQL database storing projects, items, chat threads, agent & sub-agent sessions, proposals, and runner telemetry.
  - `handoff` — Node 22 Web UI + REST API + Server-Sent Events (SSE) live streaming hub. Runs SQL migrations automatically on startup.
- **Host Agent Runner (`handoff runner` via `systemd`):**
  - Runs natively on your VPS (or laptop) where `agy` CLI, `~/.gemini/` auth, SSH keys, local project git clones, and project build/test toolchains live.
  - Connects outbound over HTTPS using `HANDOFF_RUNNER_TOKEN` (zero open inbound ports needed).
  - Spawns `agy --output-format stream-json`, streaming live assistant tokens, collapsible tool calls, nested sub-agent spawns (`invoke_subagent`), and inline approval cards into the item's chat in real time.

---

## Deploying on Coolify

1. In Coolify, create a **Docker Compose** resource pointing at this repository on branch **`v2`**.
2. Assign your domain to the `handoff` service (internal container port: **`3456`**).
3. Configure environment variables in Coolify (see [.env.example](.env.example)):
   - `POSTGRES_PASSWORD` — Strong random password
   - `HANDOFF_AUTH_USER` / `HANDOFF_AUTH_PASSWORD` — Web UI login credentials
   - `HANDOFF_SESSION_SECRET` — `openssl rand -hex 32`
   - `HANDOFF_RUNNER_TOKEN` — `openssl rand -hex 32`
4. Deploy! Coolify brings up `postgres` + `handoff`, runs `src/db/migrations/*.sql` automatically, and verifies `/api/health`.

---

## Connecting Your VPS Host Runner

On your VPS (or dev machine) where `agy` CLI and your project repos live:

```bash
git clone -b v2 git@github.com:Breakpoint23/handoff.git ~/handoff-v2
cd ~/handoff-v2
npm ci --omit=dev

# Map your local project workspaces
node bin/handoff.js map-project my-app ~/workspaces/my-app

# Configure & install the auto-restarting systemd runner + global agy skill
HANDOFF_SERVER_URL=https://handoff.yourdomain.com \
HANDOFF_RUNNER_TOKEN=<your-runner-token> \
./scripts/install-vps-service.sh install

./scripts/install-vps-service.sh status
```

---

## Local Development with Docker

```bash
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
```

Open `http://127.0.0.1:3456`.

### Migrating Existing Markdown Data (`./data`)

```bash
DATABASE_URL=postgresql://handoff:handoff_change_me@127.0.0.1:5439/handoff \
  node bin/handoff.js import-markdown ./data
```

---

## CLI Quick Reference

```bash
node bin/handoff.js projects [--json]
node bin/handoff.js init-project --name 'My App' --private --json
node bin/handoff.js init-project --name 'Existing Repo' --repo owner/repo --json
node bin/handoff.js init-project --name 'Local Prototype' --local-only --json
node bin/handoff.js provision-project <slug> [--private|--public|--local-only] [--repo owner/repo]
node bin/handoff.js map-project [<slug> <local-path> [--create] | --unmap <slug>]
node bin/handoff.js list [--project <slug>] [--status todo] [--json]
node bin/handoff.js show <ID>
node bin/handoff.js dispatch <ID> --action plan|work|orchestrate|merge|message --message "..."
node bin/handoff.js propose-update <ID> --status done --branch feat/fix --append-note "..."
node bin/handoff.js status
node bin/handoff.js runner --concurrency 2
```
