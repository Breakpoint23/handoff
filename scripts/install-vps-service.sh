#!/usr/bin/env bash
# Ubuntu 24.04 LTS / Linux VPS installer for Handoff v2 Host Agent Runner (systemd) + Global agy Skill.
#
# Usage:
#   HANDOFF_SERVER_URL=https://handoff.yourdomain.com \
#   HANDOFF_RUNNER_TOKEN=<your-token> \
#   ./scripts/install-vps-service.sh [install | update | status | logs | uninstall]
#
# Optional env vars:
#   HANDOFF_RUNNER_NAME=hostinger-vps
#   HANDOFF_CONCURRENCY=2
#   HANDOFF_POLL_MS=2500

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ACTION="${1:-install}"

RUNNER_NAME="${HANDOFF_RUNNER_NAME:-$(hostname)}"
CONCURRENCY="${HANDOFF_CONCURRENCY:-2}"
POLL_MS="${HANDOFF_POLL_MS:-2500}"
SERVER_URL="${HANDOFF_SERVER_URL:-}"
RUNNER_TOKEN="${HANDOFF_RUNNER_TOKEN:-}"

SERVICE_NAME="handoff-runner.service"
USE_SYSTEM_UNIT=0
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  USE_SYSTEM_UNIT=1
  UNIT_DIR="/etc/systemd/system"
else
  UNIT_DIR="$HOME/.config/systemd/user"
fi
UNIT_PATH="$UNIT_DIR/$SERVICE_NAME"

systemctl_cmd() {
  if [[ "$USE_SYSTEM_UNIT" -eq 1 ]]; then
    systemctl "$@"
  else
    systemctl --user "$@"
  fi
}

install_global_skill() {
  local skill_dir="$HOME/.gemini/config/skills/handoff"
  local skill_file="$skill_dir/SKILL.md"
  local cli_path="$REPO_ROOT/bin/handoff.js"
  mkdir -p "$skill_dir"

  cat > "$skill_file" <<EOF
---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's PostgreSQL-backed Handoff v2 workbench. Activate when the user asks
  to check open issues/tasks/backlog, report a bug or feature idea, or propose
  plans, status updates, and completion notes for review.
---

# Handoff v2 Tracker Skill

Handoff v2 stores items, live chats, sub-agent runs, and proposals in PostgreSQL behind the Coolify-hosted Handoff API.

## CLI Command
\`\`\`bash
node $cli_path <command> [options]
\`\`\`

## Standard Workflow
1. \`node $cli_path projects --json\`
2. \`node $cli_path list --project <slug> --json\`
3. \`node $cli_path show <ID>\`
4. Propose a new item:
   \`node $cli_path propose-create --project <slug> --type bug --title '...' --priority medium --status todo --body '...' --author agent:agy\`
5. Propose an update / completion summary (use single quotes, avoid backticks/shell expansions):
   \`node $cli_path propose-update <ID> --status done --branch <git-branch> --append-note 'Fixed in commit <sha>. Verified with <tests>.' --author agent:agy\`
6. When blocked mid-run:
   \`node $cli_path propose-update <ID> --mode approval --status in_progress --append-note 'NEEDS APPROVAL: <exact question & options>' --author agent:agy\`
7. Start & map a new project on the VPS (creates sibling dir, uses \`gh\` CLI for GitHub create/clone, registers in Handoff, and hot-reloads on the runner):
   - New private GitHub repo: \`node $cli_path init-project --name 'My App' --description 'Short summary' --private --json\`
   - Clone existing repo: \`node $cli_path init-project --name 'My App' --repo owner/repo --json\`
   - Local-only git repo: \`node $cli_path init-project --name 'My App' --local-only --json\`
   - Queue provisioning on remote VPS runner: \`node $cli_path init-project --name 'My App' --private --remote --json\`
   - Provision existing unmapped project: \`node $cli_path provision-project <slug> --json\`
EOF

  echo "[handoff-vps] Installed global agy skill at $skill_file"
}

do_install() {
  local node_bin
  node_bin="$(command -v node || true)"
  if [[ -z "$node_bin" ]]; then
    echo "Error: 'node' not found in PATH. Install Node.js 22+ first." >&2
    exit 1
  fi

  if [[ -n "$SERVER_URL" || -n "$RUNNER_TOKEN" ]]; then
    "$node_bin" "$REPO_ROOT/bin/handoff.js" configure \
      ${SERVER_URL:+--url "$SERVER_URL"} \
      ${RUNNER_TOKEN:+--token "$RUNNER_TOKEN"} \
      --name "$RUNNER_NAME"
  fi

  local agy_bin
  agy_bin="$(command -v agy || true)"
  local extra_paths=("$(dirname "$node_bin")" "$HOME/.local/bin" "/usr/local/bin" "/usr/bin" "/bin")
  if [[ -n "$agy_bin" ]]; then
    extra_paths=("$(dirname "$agy_bin")" "${extra_paths[@]}")
  fi
  local joined_path
  joined_path="$(IFS=:; echo "${extra_paths[*]}")"

  mkdir -p "$(dirname "$UNIT_PATH")" "$REPO_ROOT/.handoff-logs"

  cat > "$UNIT_PATH" <<EOF
[Unit]
Description=Handoff v2 Streaming AI Agent Host Runner
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_ROOT
Environment=HOME=$HOME
Environment=PATH=$joined_path
ExecStart=$node_bin $REPO_ROOT/bin/handoff.js runner --concurrency $CONCURRENCY --poll-ms $POLL_MS
Restart=always
RestartSec=5
StandardOutput=append:$REPO_ROOT/.handoff-logs/runner.log
StandardError=append:$REPO_ROOT/.handoff-logs/runner.log

[Install]
WantedBy=$([[ "$USE_SYSTEM_UNIT" -eq 1 ]] && echo "multi-user.target" || echo "default.target")
EOF

  if [[ "$USE_SYSTEM_UNIT" -eq 0 ]] && command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$USER" 2>/dev/null || true
  fi

  systemctl_cmd daemon-reload
  systemctl_cmd enable "$SERVICE_NAME"
  systemctl_cmd restart "$SERVICE_NAME"
  install_global_skill
  echo "[handoff-vps] Enabled and restarted $SERVICE_NAME (concurrency=$CONCURRENCY)"
}

do_status() {
  echo "=== systemd ($SERVICE_NAME) ==="
  systemctl_cmd status "$SERVICE_NAME" --no-pager || true
  echo ""
  echo "=== Handoff v2 Runner Status ==="
  node "$REPO_ROOT/bin/handoff.js" status || true
}

do_logs() {
  tail -n 60 -f "$REPO_ROOT/.handoff-logs/runner.log"
}

do_uninstall() {
  systemctl_cmd disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$UNIT_PATH"
  systemctl_cmd daemon-reload
  echo "[handoff-vps] Removed $SERVICE_NAME"
}

do_update() {
  git -C "$REPO_ROOT" pull --ff-only origin v2
  npm --prefix "$REPO_ROOT" ci --omit=dev
  install_global_skill
  systemctl_cmd restart "$SERVICE_NAME" 2>/dev/null || true
  do_status
}

case "$ACTION" in
  install)   do_install ;;
  update)    do_update ;;
  status)    do_status ;;
  logs)      do_logs ;;
  uninstall) do_uninstall ;;
  *)
    echo "Usage: $0 [install | update | status | logs | uninstall]"
    exit 1
    ;;
esac
