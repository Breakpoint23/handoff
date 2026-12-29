# Handoff v2 — Security & Work-Server Hardening Runbook

This runbook covers deploying Handoff v2 on corporate work servers, restricted VPS hosts, and untrusted networks using the fail-closed `HANDOFF_PROFILE=hardened` profile, the CIS-hardened Docker Compose overlay, systemd runner sandboxing, and `handoff doctor --security`.

---

## 1. Hardened Profile Architecture & Fail-Closed Invariants

Setting `HANDOFF_PROFILE=hardened` enforces a fail-closed security posture at server startup:

- **Fail-Closed Startup Validation:** The server refuses to boot (`HARDENED_CONFIG_INVALID`) unless:
  1. Web UI authentication is enabled (`HANDOFF_AUTH_PASSWORD_HASH` strongly preferred over plaintext `HANDOFF_AUTH_PASSWORD`).
  2. `HANDOFF_SESSION_SECRET` is set and at least **32 characters** long.
  3. `HANDOFF_RUNNER_TOKEN` is set, at least **32 characters** long, and distinct from `HANDOFF_SESSION_SECRET`.
- **Session & CSRF Hardening:** Cookies default to `HttpOnly; SameSite=Strict` (plus `Secure` over HTTPS), `HANDOFF_SESSION_TTL_HOURS=12`, and `HANDOFF_REQUIRE_CSRF_HEADERS=true` (`Origin` / `Referer` / `X-Handoff-CSRF` enforcement on state-changing routes).
- **Network & Proxy Defaults:** Bare-metal hosts default to `HANDOFF_HOST=127.0.0.1` and `HANDOFF_TRUST_PROXY=false` so spoofed `X-Forwarded-*` headers are ignored.
- **Role Separation:** Operator browser sessions and runner Bearer tokens (`HANDOFF_RUNNER_TOKEN`) are strictly segregated. Runner tokens cannot access 2FA, Web Terminal, pairing token management, agent-policy mutations, or global session revocation.
- **Structured Audit Logging:** `HANDOFF_SECURITY_AUDIT_LOG=true` emits single-line JSON records (`"audit":"handoff_security"`) for logins, failures, CSRF rejections, feature-disabled blocks, 2FA changes, and session revocations with all secrets/tokens automatically stripped.

---

## 2. CIS-Hardened Docker Compose Deployment

Use [`docker-compose.hardened.yml`](docker-compose.hardened.yml) as an overlay on top of [`docker-compose.yml`](docker-compose.yml) with [`.env.hardened.example`](.env.hardened.example).

### Setup Steps

```bash
# 1. Create a restricted env file (never commit .env.hardened)
cp .env.hardened.example .env.hardened
chmod 600 .env.hardened

# 2. Generate distinct high-entropy secrets (64 hex chars each)
openssl rand -hex 32   # -> POSTGRES_PASSWORD
openssl rand -hex 32   # -> HANDOFF_SESSION_SECRET
openssl rand -hex 32   # -> HANDOFF_RUNNER_TOKEN

# 3. Generate a scrypt operator password hash
node bin/handoff.js set-password --user admin
# Copy HANDOFF_AUTH_PASSWORD_HASH into .env.hardened wrapped in single quotes
# (or escape each `$` as `$$`) so Docker Compose does not interpolate `$salt$hash`.

# 4. Launch the CIS-hardened stack
docker compose -f docker-compose.yml -f docker-compose.hardened.yml --env-file .env.hardened up -d
```

### Enforced CIS Controls

| Service | Controls |
|---|---|
| `handoff` | Non-root `user: "node"`, `read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `tmpfs: [/tmp:size=64M]`, host port bound strictly to `127.0.0.1:3456:3456`, `HANDOFF_PROFILE=hardened`, `HANDOFF_AUTH_PASSWORD: ""` (hash required), zero insecure default secrets (`${VAR:?...}`). |
| `postgres` | Attached **only** to `handoff_internal` (`internal: true`, zero host ports published), `read_only: true`, `security_opt: [no-new-privileges:true]`, writable `tmpfs` mounts (`/tmp:size=64M`, `/var/run/postgresql:size=16M`), persistent `handoff_pgdata` volume, required `POSTGRES_PASSWORD`. |

> **Container bind vs. host loopback:** Inside the `handoff` container, `HANDOFF_HOST` is set to `0.0.0.0` so Docker's bridge forwarding works, while host exposure is locked to `127.0.0.1:${HANDOFF_HOST_PORT:-3456}:3456` on the `handoff_edge` network.

---

## 3. Network Access: SSH Tunnel & Reverse-Proxy TLS Termination

Never expose Handoff over unencrypted `http://` on a non-loopback network.

### Option A — Zero-Exposure SSH Tunnel (Recommended for Work Servers)

Keep `HANDOFF_TRUST_PROXY=false` and forward loopback port `3456` from your workstation:

```bash
ssh -N -L 3456:127.0.0.1:3456 <user>@<work-server>
```

Then browse to `http://127.0.0.1:3456`. No TLS certificate, public port, or reverse proxy is exposed on the corporate LAN.

### Option B — Reverse-Proxy TLS Termination (Caddy / Nginx)

Terminate HTTPS at a reverse proxy in front of `127.0.0.1:3456` and configure `.env.hardened`:

```dotenv
# Trust ONLY the exact reverse-proxy IP/CIDR (never `true`, `all`, or `*`; avoid `private` when possible)
HANDOFF_TRUST_PROXY=127.0.0.1/32
HANDOFF_ALLOWED_ORIGINS=https://handoff.corp.example.com
```

Ensure your proxy forwards `Host`, `X-Forwarded-Proto: https`, and `X-Forwarded-For` so Handoff sets `Secure` session cookies, enforces CSRF origin checks, and rate-limits real client IPs without allowing header spoofing.

---

## 4. Hardened Systemd Host Runner

Install the host runner daemon with systemd sandboxing enabled via `--hardened` (or `HANDOFF_PROFILE=hardened`):

```bash
HANDOFF_SERVER_URL=https://handoff.corp.example.com \
HANDOFF_RUNNER_TOKEN=<your-64-hex-token> \
HANDOFF_PROJECTS_DIR=/srv/workspaces \
HANDOFF_WORKSPACE_ROOTS=/srv/workspaces \
./scripts/install-vps-service.sh install --hardened
```

Hardened mode keeps standard installs unchanged when omitted, and when enabled adds:

- **Disabled runner surfaces:** `HANDOFF_PROFILE=hardened`, `HANDOFF_ENABLE_TERMINAL=false`, `HANDOFF_FEATURE_TERMINAL=false`, `HANDOFF_FEATURE_RUNNER_SELF_UPDATE=false`, `HANDOFF_FEATURE_REMOTE_RESTART=false`, `HANDOFF_FEATURE_PROVISIONING=false`.
- **Systemd sandboxing:** `NoNewPrivileges=yes`, `PrivateTmp=yes`, `ProtectSystem=strict`, `UMask=0077`, and deduplicated `ReadWritePaths=` scoped to the Handoff repo, `.handoff-logs`, `HANDOFF_PROJECTS_DIR`, `HANDOFF_WORKSPACE_ROOTS`, and existing agent CLI state directories (`~/.gemini`, `~/.config`, `~/.local`).
- **Config file permissions:** Ensure `.handoff-config.json` is mode `0600` (`chmod 600 .handoff-config.json`).

> **System unit note for `ProtectSystem=strict`:** Kernel mount-namespace directives (`ProtectSystem=strict`, `PrivateTmp=yes`) require system-unit privileges to take effect. For full filesystem sandboxing on a work server, install as a system unit (run as root so `/etc/systemd/system/handoff-runner.service` is written, optionally adding a drop-in override with a dedicated unprivileged `User=` / `Group=`) rather than an unprivileged `--user` unit.

---

## 5. Two-Factor Authentication (2FA / TOTP) Enrollment & Recovery Codes

1. Sign in to the Handoff Web UI with your operator account.
2. Open **Security Settings** and start TOTP enrollment (`POST /api/auth/2fa/enroll`) to scan the `otpauth://` QR code / secret in your authenticator app.
3. Confirm enrollment with a 6-digit TOTP code (`POST /api/auth/2fa/verify-enrollment`).
4. Immediately store the generated single-use **recovery codes** in an offline password manager.
5. If recovery codes are lost or nearly exhausted, regenerate a fresh set via **Security Settings** (`POST /api/auth/2fa/recovery-codes/regenerate`, requires current password + TOTP).

---

## 6. Feature-Flag Kill-Switch Matrix

All 7 high-risk surfaces default to **disabled** under `HANDOFF_PROFILE=hardened` (and **enabled** under `standard`). Each can be re-enabled individually if explicitly approved for your environment:

| Feature Key | Environment Variable | `standard` | `hardened` | Scope / Risk Controlled |
|---|---|---|---|---|
| `terminal` | `HANDOFF_FEATURE_TERMINAL` | `true` | `false` | Browser interactive PTY Web Terminal (HTTP + WS + runner PTY bridge). Also keep `HANDOFF_ENABLE_TERMINAL=false`. |
| `pairing` | `HANDOFF_FEATURE_PAIRING` | `true` | `false` | One-time runner pairing tokens & remote `install.sh` bootstrap endpoint. |
| `runnerSelfUpdate` | `HANDOFF_FEATURE_RUNNER_SELF_UPDATE` | `true` | `false` | Remote `git pull` + `npm ci` runner self-update triggered from Web UI. |
| `remoteRestart` | `HANDOFF_FEATURE_REMOTE_RESTART` | `true` | `false` | Remote runner process restart requests from Web UI. |
| `provisioning` | `HANDOFF_FEATURE_PROVISIONING` | `true` | `false` | Remote git/GitHub repo creation, cloning, and workspace import via runner. |
| `directDispatch` | `HANDOFF_FEATURE_DIRECT_DISPATCH` | `true` | `false` | Runner/agent direct execution without human approval cards (coerces agent policy to `approval`). |
| `handsOnAgents` | `HANDOFF_FEATURE_HANDS_ON_AGENTS` | `true` | `false` | Unsandboxed write/edit execution on canonical Project/Workspace Agent channels (forces read-only Advisor sandbox). |

---

## 7. Automated Security Posture Audit (`handoff doctor --security`)

Run the offline security audit on your server or runner host (exit code `0` on pass/warn, `1` on any fail):

```bash
# Human-readable posture report
handoff doctor --security

# Machine-readable JSON for CI / compliance checks
handoff doctor --security --json
```

Checked controls:
1. `.handoff-config.json` POSIX file permissions (`0600`, no group/other bits).
2. `HANDOFF_PROFILE` (`hardened` vs `standard`).
3. Web authentication (`scrypt$` hash vs plaintext vs disabled).
4. `HANDOFF_SESSION_SECRET` and `HANDOFF_RUNNER_TOKEN` length (>= 32 chars), non-placeholder check, and distinctness.
5. `HANDOFF_TRUST_PROXY` safety (rejects `true`/`all`/`*`, warns on broad `private`).
6. All 7 high-risk feature kill-switches plus `HANDOFF_ENABLE_TERMINAL`.
7. Bind interface (`127.0.0.1` loopback) and transport TLS (`https://` for non-loopback `HANDOFF_SERVER_URL`).
8. Session hardening (`SameSite=Strict`, TTL <= 24h, CSRF headers, security audit log).

---

## 8. Secret Rotation & Incident Response

### Emergency Global Session Revocation (`allSessions`)

To immediately invalidate **all** active browser sessions, step-up graces, and Web Terminal tickets across all devices:

```bash
curl -X POST https://handoff.corp.example.com/api/auth/logout \
  -H "Cookie: handoff_session=<your-session-cookie>" \
  -H "Origin: https://handoff.corp.example.com" \
  -H "X-Handoff-CSRF: 1" \
  -H "Content-Type: application/json" \
  -d '{"allSessions": true}'
```

This increments `auth_session_epoch` in PostgreSQL, immediately rejecting every previously issued session cookie, clears active terminal tickets/step-up grace windows, and logs a `sessions_revoked_all` audit event.

### Rotating Secrets

1. **`HANDOFF_SESSION_SECRET`:** Generate a new secret (`openssl rand -hex 32`), update `.env.hardened`, and restart `handoff`. All existing browser cookies are invalidated immediately.
2. **`HANDOFF_RUNNER_TOKEN`:** Generate a new token (`openssl rand -hex 32`), update `.env.hardened` on the server and `.handoff-config.json` (via `handoff configure --token <new-token>`, mode `0600`) on every runner host, then restart both server and runners.
3. **`HANDOFF_AUTH_PASSWORD_HASH`:** Run `node bin/handoff.js set-password --user admin`, update `.env.hardened`, restart `handoff`, and revoke all sessions (`{"allSessions": true}`).
4. **`POSTGRES_PASSWORD`:** Update the PostgreSQL role password (`ALTER USER handoff WITH PASSWORD '...';`), update `POSTGRES_PASSWORD` in `.env.hardened`, and restart the Compose stack.

### Inspecting Security Audit Logs

Structured single-line JSON events are emitted to `handoff` stdout when `HANDOFF_SECURITY_AUDIT_LOG=true`:

```bash
docker compose -f docker-compose.yml -f docker-compose.hardened.yml logs handoff | grep '"audit":"handoff_security"'
```
