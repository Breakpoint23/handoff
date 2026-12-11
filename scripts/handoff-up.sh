#!/usr/bin/env bash
# Idempotent startup script for Handoff watcher + Antigravity Remote Control.
# Safe to run manually after booting Fedora OR to call from ~/.bashrc:
#   ~/Documents/Github/handoff/scripts/handoff-up.sh start --quiet
#
# Usage:
#   ./scripts/handoff-up.sh [start [--quiet] | stop | status | logs]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PID_FILE="$REPO_ROOT/.handoff-watcher.pid"
LOG_DIR="$REPO_ROOT/.handoff-logs"
WATCHER_LOG="$LOG_DIR/watcher.log"

INSTANCE_NAME="${HANDOFF_INSTANCE_NAME:-fedora}"
WATCH_INTERVAL="${HANDOFF_WATCH_INTERVAL:-30}"
WATCH_CONCURRENCY="${HANDOFF_CONCURRENCY:-2}"

ACTION="${1:-start}"
QUIET=0
if [[ "${2:-}" == "--quiet" || "${1:-}" == "--quiet" ]]; then
  QUIET=1
  [[ "${1:-}" == "--quiet" ]] && ACTION="start"
fi

say() {
  if [[ "$QUIET" -eq 0 ]]; then
    echo "$@"
  fi
}

watcher_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

start_all() {
  mkdir -p "$LOG_DIR"

  # 1. Start Antigravity Remote Control (--session stops cleanly on logout/reboot to Windows)
  if command -v agy >/dev/null 2>&1; then
    if agy remote-control status 2>/dev/null | grep -qiE "running|active|connected"; then
      say "[handoff-up] agy remote-control already running."
    else
      if agy remote-control start --session --name "$INSTANCE_NAME" >/dev/null 2>&1; then
        say "[handoff-up] Started agy remote-control (name: $INSTANCE_NAME, session-scoped)."
      else
        say "[handoff-up] Warning: could not start agy remote-control (run 'agy remote-control status' to inspect)."
      fi
    fi
  else
    say "[handoff-up] Warning: 'agy' not found in PATH — skipping remote-control."
  fi

  # 2. Start Handoff watcher (single-instance via PID file, no local web server)
  if watcher_running; then
    say "[handoff-up] Handoff watcher already running (PID $(cat "$PID_FILE"))."
  else
    nohup node "$REPO_ROOT/bin/handoff.js" watch --interval "$WATCH_INTERVAL" --concurrency "$WATCH_CONCURRENCY" >> "$WATCHER_LOG" 2>&1 < /dev/null &
    local pid=$!
    echo "$pid" > "$PID_FILE"
    say "[handoff-up] Started Handoff watcher (PID $pid, interval ${WATCH_INTERVAL}s, maxConcurrency ${WATCH_CONCURRENCY})."
    say "[handoff-up] Logs: $WATCHER_LOG"
  fi
}

stop_all() {
  if watcher_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    kill "$pid" 2>/dev/null || true
    rm -f "$PID_FILE"
    echo "[handoff-up] Stopped Handoff watcher (PID $pid)."
  else
    rm -f "$PID_FILE"
    echo "[handoff-up] Handoff watcher is not running."
  fi

  if command -v agy >/dev/null 2>&1; then
    agy remote-control stop >/dev/null 2>&1 || true
    echo "[handoff-up] Stopped agy remote-control."
  fi
}

show_status() {
  node "$REPO_ROOT/bin/handoff.js" status || true
  echo ""
  if command -v agy >/dev/null 2>&1; then
    echo "[handoff-up] agy remote-control:"
    agy remote-control status || true
  else
    echo "[handoff-up] agy: not found in PATH"
  fi
}

show_logs() {
  if [[ -f "$WATCHER_LOG" ]]; then
    tail -n 60 -f "$WATCHER_LOG"
  else
    echo "[handoff-up] No watcher log yet at $WATCHER_LOG"
  fi
}

case "$ACTION" in
  start)  start_all ;;
  stop)   stop_all ;;
  status) show_status ;;
  logs)   show_logs ;;
  *)
    echo "Usage: $0 [start [--quiet] | stop | status | logs]"
    exit 1
    ;;
esac
