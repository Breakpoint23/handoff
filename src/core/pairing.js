import crypto from 'node:crypto';
import os from 'node:os';

/**
 * One-time runner pairing token utilities (FEAT-020).
 *
 * Security model:
 * - Raw tokens (`hpt_<43 base64url chars>`) are shown once at mint time and never
 *   stored in plaintext in PostgreSQL; only their SHA-256 hex digest + short prefix
 *   are persisted.
 * - Tokens are short-lived (5-60 min, default 15 min) and atomically consumed once.
 */

export const PAIRING_TOKEN_PREFIX = 'hpt_';
export const DEFAULT_PAIRING_TTL_MINUTES = 15;
export const MIN_PAIRING_TTL_MINUTES = 5;
export const MAX_PAIRING_TTL_MINUTES = 60;
export const DEFAULT_REPO_URL = 'https://github.com/Breakpoint23/handoff.git';
export const DEFAULT_REPO_BRANCH = 'v2';

export function normalizePairingTtlMinutes(value, fallback = DEFAULT_PAIRING_TTL_MINUTES) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_PAIRING_TTL_MINUTES, Math.min(MAX_PAIRING_TTL_MINUTES, Math.floor(n)));
}

export function hashPairingToken(rawToken) {
  const clean = String(rawToken || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex');
}

export function generatePairingToken() {
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = `${PAIRING_TOKEN_PREFIX}${secret}`;
  return {
    token,
    tokenHash: hashPairingToken(token),
    tokenPrefix: token.slice(0, 12),
  };
}

export function computePairingStatus(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return 'invalid';
  if (record.used_at) return 'used';
  if (record.revoked_at) return 'revoked';
  const expMs = record.expires_at ? Date.parse(record.expires_at) : 0;
  if (!Number.isFinite(expMs) || expMs <= nowMs) return 'expired';
  return 'active';
}

export function shellSingleQuote(value) {
  const str = String(value ?? '');
  return `'${str.replace(/'/g, "'\\''")}'`;
}

export function normalizeServerUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

export function buildPairingCommands({
  serverUrl,
  token,
  runnerName = '',
  installService = true,
} = {}) {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const cleanToken = String(token || '').trim();
  const cleanName = String(runnerName || '').trim();

  const serviceFlag = installService ? ' --install-service' : '';
  const nameFlag = cleanName ? ` --name ${shellSingleQuote(cleanName)}` : '';

  const installScriptUrl = `${cleanUrl}/api/pairing/install.sh`;
  const oneLineInstall = `curl -fsSL ${shellSingleQuote(installScriptUrl)} | bash -s -- --url ${shellSingleQuote(cleanUrl)} --token ${shellSingleQuote(cleanToken)}${nameFlag}${installService ? '' : ' --no-service'}`;
  const existingClonePair = `node bin/handoff.js pair ${shellSingleQuote(cleanToken)} --url ${shellSingleQuote(cleanUrl)}${nameFlag}${serviceFlag}`;
  const setupWizardCommand = `node bin/handoff.js setup --mode connect-runner --url ${shellSingleQuote(cleanUrl)} --pair ${shellSingleQuote(cleanToken)}${nameFlag}${serviceFlag}`;

  return {
    installScriptUrl,
    oneLineInstall,
    existingClonePair,
    setupWizardCommand,
  };
}

export function renderRunnerInstallScript({
  defaultRepoUrl = DEFAULT_REPO_URL,
  defaultBranch = DEFAULT_REPO_BRANCH,
} = {}) {
  return `#!/usr/bin/env bash
# Handoff v2 One-Line Host Runner Bootstrap & Pairing Installer (FEAT-020)
set -euo pipefail

SERVER_URL=""
PAIR_TOKEN=""
RUNNER_NAME=""
INSTALL_DIR="\${HANDOFF_INSTALL_DIR:-\$HOME/handoff}"
REPO_URL="\${HANDOFF_REPO_URL:-${defaultRepoUrl}}"
REPO_BRANCH="\${HANDOFF_REPO_BRANCH:-${defaultBranch}}"
INSTALL_SERVICE=1
SYNC_SKILLS=1

while [[ \$# -gt 0 ]]; do
  case "\$1" in
    --url)
      SERVER_URL="\${2:-}"
      shift 2
      ;;
    --token)
      PAIR_TOKEN="\${2:-}"
      shift 2
      ;;
    --name)
      RUNNER_NAME="\${2:-}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="\${2:-}"
      shift 2
      ;;
    --no-service)
      INSTALL_SERVICE=0
      shift
      ;;
    --no-sync-skills)
      SYNC_SKILLS=0
      shift
      ;;
    *)
      echo "Unknown option: \$1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "\$SERVER_URL" || -z "\$PAIR_TOKEN" ]]; then
  echo "Usage: curl -fsSL <server>/api/pairing/install.sh | bash -s -- --url <server-url> --token <pairing-token> [--name <runner-name>]" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required. Install Node.js 22+ and re-run this command." >&2
  exit 1
fi

NODE_MAJOR="\$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ "\$NODE_MAJOR" -lt 22 ]]; then
  echo "Error: Node.js 22+ is required (found \$(node -v))." >&2
  exit 1
fi

if [[ ! -d "\$INSTALL_DIR/.git" ]]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required to clone Handoff." >&2
    exit 1
  fi
  echo "[handoff-pair] Cloning Handoff (\$REPO_BRANCH) into \$INSTALL_DIR..."
  git clone --branch "\$REPO_BRANCH" --single-branch "\$REPO_URL" "\$INSTALL_DIR"
else
  echo "[handoff-pair] Reusing existing Handoff checkout at \$INSTALL_DIR"
fi

echo "[handoff-pair] Installing production dependencies..."
npm --prefix "\$INSTALL_DIR" ci --omit=dev

PAIR_ARGS=(pair "\$PAIR_TOKEN" --url "\$SERVER_URL")
if [[ -n "\$RUNNER_NAME" ]]; then
  PAIR_ARGS+=(--name "\$RUNNER_NAME")
fi
if [[ "\$INSTALL_SERVICE" -eq 1 ]]; then
  PAIR_ARGS+=(--install-service)
fi
if [[ "\$SYNC_SKILLS" -eq 0 ]]; then
  PAIR_ARGS+=(--no-sync-skills)
fi

echo "[handoff-pair] Redeeming one-time pairing token..."
node "\$INSTALL_DIR/bin/handoff.js" "\${PAIR_ARGS[@]}"

echo ""
echo "[handoff-pair] Running handoff doctor..."
node "\$INSTALL_DIR/bin/handoff.js" doctor || true
`;
}

export async function exchangePairingToken({
  serverUrl,
  token,
  runnerId = '',
  runnerName = '',
  hostname = os.hostname(),
  fetchFn = globalThis.fetch,
} = {}) {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const cleanToken = String(token || '').trim();
  if (!cleanUrl) {
    throw new Error('Server URL is required to exchange a pairing token.');
  }
  if (!cleanToken) {
    throw new Error('Pairing token is required.');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Fetch implementation is required.');
  }

  const res = await fetchFn(`${cleanUrl}/api/pairing-tokens/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: cleanToken,
      runnerId: String(runnerId || hostname || '').trim(),
      runnerName: String(runnerName || hostname || '').trim(),
      hostname: String(hostname || '').trim(),
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Pairing exchange failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || '';
    throw err;
  }

  return {
    ok: true,
    pairingId: data.pairingId || '',
    label: data.label || '',
    serverUrl: normalizeServerUrl(data.serverUrl || cleanUrl),
    runnerToken: String(data.runnerToken || ''),
    openMode: Boolean(data.openMode),
    redeemedAt: data.redeemedAt || new Date().toISOString(),
  };
}
