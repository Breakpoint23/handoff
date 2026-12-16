#!/usr/bin/env bash
# Ubuntu 24.04 LTS / Linux VPS installer for Handoff v2 Host Agent Runner (systemd) + Universal Harness Skill Sync.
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
  local node_bin
  node_bin="$(command -v node || true)"
  if [[ -z "$node_bin" ]]; then
    echo "[handoff-vps] Warning: 'node' not found; skipping universal harness skill sync." >&2
    return 0
  fi

  echo "[handoff-vps] Syncing Handoff skills & AGENTS.md instructions for all detected harnesses..."
  "$node_bin" "$REPO_ROOT/bin/handoff.js" sync-skills --home "$HOME"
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

  local extra_paths=("$(dirname "$node_bin")" "$HOME/.local/bin" "/usr/local/bin" "/usr/bin" "/bin")
  local candidate_bin candidate_dir
  for candidate_bin in agy opencode gemini claude codex aider goose amp; do
    candidate_dir="$(command -v "$candidate_bin" 2>/dev/null || true)"
    if [[ -n "$candidate_dir" ]]; then
      candidate_dir="$(dirname "$candidate_dir")"
      if [[ " ${extra_paths[*]} " != *" $candidate_dir "* ]]; then
        extra_paths=("$candidate_dir" "${extra_paths[@]}")
      fi
    fi
  done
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
