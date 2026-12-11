# Handoff

A lightweight, zero-dependency Web UI + CLI for logging feature requests and bugs across all your projects — backed by plain Markdown files in a **separate private Git repository**, with **PR / branch-based AI agent proposals** and one-click Approve/Reject in the UI.

Runs in **two modes automatically**:
1. **Local Mode (`npm start`)** — Talks to the local Node server & local Git clone of your private data repo.
2. **Hosted Static / Mobile Mode (GitHub Pages or Cloudflare Pages)** — Pure static app with **zero server data**. Unlock on any device (phone, tablet, laptop) with a Fine-Grained GitHub PAT stored only in browser `localStorage`; the browser talks directly to `api.github.com`.

---

## Quick Start (Local)

```bash
npm start
```

Open `http://127.0.0.1:3456` in your browser. Default local data is initialized in `./data` (gitignored so private items are never committed to this repo).

---

## Hosting Privately for Phone & Multi-Device Access ($0)

Keep your **app repo** and your **private data repo** separate:
- **App repo** (`handoff`): public (or private on Cloudflare Pages) — contains only empty UI code, zero personal data.
- **Data repo** (e.g. `yourname/trackr-data`): **private GitHub repo** holding `projects.json` and `items/<project>/<ID>.md`.

### Option A: Deploy to GitHub Pages (Included Workflow)
1. Push this repo to GitHub on branch `main`.
2. In your GitHub repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. The included [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml) deploys `public/` automatically.
4. Open `https://<username>.github.io/handoff/` on your phone or laptop.

### Option B: Deploy to Cloudflare Pages
1. Connect this repo in Cloudflare Pages (works with public **or** private app repos).
2. **Build command:** *(leave empty)* · **Build output directory:** `public`.
3. *(Optional)* Add **Cloudflare Access** in front of the domain for login gating even before the Unlock screen.

### Unlocking on Any Device (and Installing as a Mobile App)
1. Create a **Fine-Grained Personal Access Token** on GitHub:
   - **Repository access:** Only select repositories → pick your private **`trackr-data`** repo
   - **Permissions:** `Contents: Read and write`, `Pull requests: Read and write`
2. Open your hosted URL and enter `yourname/trackr-data`, branch (`main`), and your token.
3. On iOS Safari / Android Chrome, tap **Share → Add to Home Screen** (PWA manifest & icon included).
4. On shared computers, click **⚙ Settings → Lock / Forget Token** to wipe the PAT from browser storage.

> **Tip:** Preview Hosted/Cloud Mode locally anytime by opening `http://127.0.0.1:3456/?mode=github`.

---

## Connecting Local Mode to `trackr-data`

1. Clone your private `trackr-data` repo locally (e.g. `~/Documents/Github/trackr-data`).
2. Open **⚙ Settings** in the local Web UI and set:
   - **Data Repo Path:** `/home/you/Documents/Github/trackr-data`
   - **GitHub Repo:** `yourname/trackr-data`
   - **Fine-Grained PAT** *(for GitHub PR discovery & merging)*
3. Click **Save** and **↻ Sync**. Local config is stored in `.handoff-config.json` (gitignored, `0600` permissions).

---

## AI Agent Workflow (Pull + Propose + Approve)

Any AI agent or harness can read your tracker and propose changes without touching `main`:

```bash
# 1. Sync latest items
node bin/handoff.js sync

# 2. List open items for a project
node bin/handoff.js list --project my-app --json

# 3. Propose a new bug or feature (creates a proposal/* branch & optional GitHub PR)
node bin/handoff.js propose-create \
  --project my-app \
  --type bug \
  --title "Fix crash on empty input" \
  --priority high \
  --body "Reproduced when submitting blank search." \
  --author "agent" \
  --push --pr

# 4. Propose an update to an existing item (optionally linking a code branch/PR and clearing any user dispatch)
node bin/handoff.js propose-update BUG-001 \
  --status done \
  --branch feat/fix-empty-input \
  --clear-dispatch \
  --append-note "Fixed in commit abc1234" \
  --author "agent" \
  --push --pr
```

Pending GitHub Pull Requests (and local `proposal/*` branches in local mode) appear in Handoff's **Agent Proposals** tab with visual field-by-field diffs and one-click **Approve & Merge** or **Reject** buttons.

---

## Centralized Agent Dispatch & Local Watcher

You can send work directives, follow-up messages, or **Approve & Merge** signals to your coding agents from any device (including the hosted GitHub Pages UI) **without** giving Handoff PAT access to your source-code repositories:

1. Open any item in Handoff and use the **✦ Agent Dispatch** panel (**Start Work**, **Approve & Merge**, or **Send Message**). Handoff writes a unique `dispatch_id` and directive into your private `trackr-data` repo.
2. On your development machine, optionally map project slugs to local repo paths (sibling repos are also auto-detected):
   ```bash
   node bin/handoff.js map-project my-app ~/Documents/Github/my-app
   ```
3. Run the local watcher (uses your machine's existing SSH keys to act on project repos):
   ```bash
   # Preview pending dispatches without running agents
   node bin/handoff.js watch --once --dry-run

   # Run continuously (polls every 30s, logs saved to .handoff-logs/)
   npm run watch
   ```

---

## Always-On Linux VPS Setup (Ubuntu 24.04 LTS)

To run `handoff watch` and `agy remote-control` 24/7 on a VPS (no open inbound firewall ports needed):

1. **Install Node.js 22+, Git, and `agy` CLI**, then run `agy login`.
2. **Add a VPS SSH key to GitHub** (`ssh-keygen -t ed25519`) with access to `trackr-data` and your project repos.
3. **Clone `handoff`, your private `trackr-data` into `handoff/data`, and separate dev clones** of your apps (e.g. `~/workspaces/my-app` — keep agent clones separate from live production folders!):
   ```bash
   git clone git@github.com:Breakpoint23/handoff.git ~/handoff
   git clone git@github.com:<you>/trackr-data.git ~/handoff/data
   node ~/handoff/bin/handoff.js map-project my-app ~/workspaces/my-app
   ```
4. **Set a login password (recommended when exposing via HTTPS)**, configure `~/handoff/.handoff-config.json` (`githubRepo`, Fine-Grained PAT scoped to `trackr-data`, and `"autoPush": true`), and add your scoped `~/.gemini/antigravity-cli/settings.json` allowlist:
   ```bash
   node ~/handoff/bin/handoff.js set-password --user admin
   ```
5. **Install the auto-restarting `systemd` services (`handoff-server` + `handoff-watcher`) + global `agy` skill + boot-persistent Remote Control:**
   ```bash
   ~/handoff/scripts/install-vps-service.sh install
   ~/handoff/scripts/install-vps-service.sh status
   ```
   - Point Coolify/Traefik (or Caddy/Nginx) HTTPS reverse proxy at `http://127.0.0.1:3456` (or set `HANDOFF_HOST=0.0.0.0` if proxying from a Dockerized Traefik container with UFW blocking external port 3456).
   - Set `HANDOFF_ENABLE_SERVER=0` if you only want the watcher on the VPS while keeping the GitHub Pages UI.
   - **GitHub Pages fallback keeps working identically** whenever you aren't using the VPS!
   *(Remember to stop any watcher on your desktop PC so only the VPS executes dispatches!)*
