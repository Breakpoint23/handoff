#!/usr/bin/env bash
# Ubuntu 24.04 LTS / Linux VPS installer for Handoff Watcher (systemd) + Global agy Skill.
#
# Usage:
#   ./scripts/install-vps-service.sh [install | status | logs | uninstall]
#
# Optional env vars:
#   HANDOFF_INSTANCE_NAME=hostinger-vps   (name shown in agy Remote Control)
#   HANDOFF_CONCURRENCY=2                 (parallel projects)
#   HANDOFF_WATCH_INTERVAL=30             (poll interval in seconds)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ACTION="${1:-install}"

INSTANCE_NAME="${HANDOFF_INSTANCE_NAME:-hostinger-vps}"
WATCH_CONCURRENCY="${HANDOFF_CONCURRENCY:-2}"
WATCH_INTERVAL="${HANDOFF_WATCH_INTERVAL:-30}"

SERVICE_NAME="handoff-watcher.service"
USE_SYSTEM_UNIT=0
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  USE_SYSTEM_UNIT=1
  UNIT_PATH="/etc/systemd/system/$SERVICE_NAME"
else
  UNIT_PATH="$HOME/.config/systemd/user/$SERVICE_NAME"
fi

systemctl_cmd() {
  if [[ "$USE_SYSTEM_UNIT" -eq 1 ]]; then
    systemctl "$@"
  else
    systemctl --user "$@"
  fi
}

journalctl_cmd() {
  if [[ "$USE_SYSTEM_UNIT" -eq 1 ]]; then
    journalctl "$@"
  else
    journalctl --user "$@"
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
  in the user's centralized Handoff tracker. Activate when the user asks to check
  open issues/tasks/backlog, report a bug or feature idea, sync with Handoff, or
  propose plans, status updates, and completion notes for review.
---

# Handoff Tracker Skill

Handoff stores bugs and feature requests across all projects as Markdown files in the user's private tracker repository. Agents **read** approved items from \`main\` and **propose** all creations or updates via \`proposal/*\` branches + GitHub Pull Requests so the user can review and approve them in the Handoff UI.

## CLI Command
\`\`\`bash
node "$cli_path" <command> [options]
\`\`\`

## Standard Workflow
1. **Sync latest tracker state first:**
   \`node "$cli_path" sync\`
2. **Identify current project slug:**
   \`node "$cli_path" projects --json\`
3. **Read open items, details, and pending proposals:**
   - \`node "$cli_path" list --project <slug> --json\`
   - \`node "$cli_path" show <ID>\`
   - \`node "$cli_path" proposals --json\`
4. **Propose a new bug or feature** (NEVER push directly to \`main\`):
   \`node "$cli_path" propose-create --project <slug> --type bug --title "..." --priority medium --status todo --body "..." --author "agent:agy" --push --pr\`
5. **Propose an update to an existing item:**
   \`node "$cli_path" propose-update <ID> --status done --branch "<git-branch>" --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "Fixed in commit <sha>. Verified with <tests>." --author "agent:agy" --push --pr\`

## Handling User Dispatches & Mid-Run Approvals
- **\`plan\` (default — DO NOT edit code yet):** Explore read-only and propose a concise implementation plan + open questions for user approval before touching files.
- **\`work\`:** Approved to implement (single agent) on a feature/fix branch, run tests, and submit \`propose-update\`.
- **\`orchestrate\`:** Opt-in multi-agent pipeline (optional \`flash\` explorer -> branch implementation -> independent \`flash\` diff reviewer, max 1 fix loop) -> submit summary via \`propose-update\`.
- **\`merge\`:** Approved to merge \`code_branch\` in the local project repo — verify tests/status, merge & push (never force-push \`main\`), and report completion via \`propose-update\`.
- **\`message\`:** Carry out the user's instruction or answer their question and report back via \`propose-update\`.
- **When blocked / needing approval mid-run:** Stop cleanly without guessing and call:
  \`node "$cli_path" propose-update <ID> --status in_progress --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "NEEDS APPROVAL: <exact question & options>" --author "agent:agy" --push --pr\`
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
Description=Handoff AI Agent Dispatch Watcher
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_ROOT
Environment=HOME=$HOME
Environment=PATH=$joined_path
ExecStart=$node_bin $REPO_ROOT/bin/handoff.js watch --interval $WATCH_INTERVAL --concurrency $WATCH_CONCURRENCY
Restart=always
RestartSec=5
StandardOutput=append:$REPO_ROOT/.handoff-logs/watcher.log
StandardError=append:$REPO_ROOT/.handoff-logs/watcher.log

[Install]
WantedBy=$([[ "$USE_SYSTEM_UNIT" -eq 1 ]] && echo "multi-user.target" || echo "default.target")
EOF

  echo "[handoff-vps] Wrote systemd unit: $UNIT_PATH"

  if [[ "$USE_SYSTEM_UNIT" -eq 0 ]] && command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$USER" 2>/dev/null || echo "[handoff-vps] Note: run 'sudo loginctl enable-linger $USER' so the service starts at boot without an active SSH session."
  fi

  systemctl_cmd daemon-reload
  systemctl_cmd enable --now "$SERVICE_NAME"
  echo "[handoff-vps] Enabled and started $SERVICE_NAME (concurrency=$WATCH_CONCURRENCY, interval=${WATCH_INTERVAL}s)"

  install_global_skill

  if [[ -n "$agy_bin" ]]; then
    if "$agy_bin" remote-control status 2>/dev/null | grep -qiE "running|active|connected"; then
      echo "[handoff-vps] agy remote-control already running."
    else
      if "$agy_bin" remote-control start --name "$INSTANCE_NAME"; then
        echo "[handoff-vps] Started boot-persistent agy remote-control (name: $INSTANCE_NAME)."
      else
        echo "[handoff-vps] Warning: could not start agy remote-control. Make sure you ran 'agy login' first."
      fi
    fi
  else
    echo "[handoff-vps] Note: 'agy' CLI not found yet — install & run 'agy login', then run: agy remote-control start --name $INSTANCE_NAME"
  fi
}

do_status() {
  echo "=== systemd ($SERVICE_NAME) ==="
  systemctl_cmd status "$SERVICE_NAME" --no-pager || true
  echo ""
  echo "=== Handoff Watcher Status ==="
  node "$REPO_ROOT/bin/handoff.js" status || true
  echo ""
  if command -v agy >/dev/null 2>&1; then
    echo "=== agy remote-control ==="
    agy remote-control status || true
  fi
}

do_logs() {
  if [[ -f "$REPO_ROOT/.handoff-logs/watcher.log" ]]; then
    tail -n 60 -f "$REPO_ROOT/.handoff-logs/watcher.log"
  else
    journalctl_cmd -u "$SERVICE_NAME" -n 60 -f
  fi
}

do_uninstall() {
  systemctl_cmd disable --now "$SERVICE_NAME" 2>/dev/null || true
  rm -f "$UNIT_PATH"
  systemctl_cmd daemon-reload
  echo "[handoff-vps] Removed $SERVICE_NAME"
}

case "$ACTION" in
  install)   do_install ;;
  status)    do_status ;;
  logs)      do_logs ;;
  uninstall) do_uninstall ;;
  *)
    echo "Usage: $0 [install | status | logs | uninstall]"
    exit 1
    ;;
esac
