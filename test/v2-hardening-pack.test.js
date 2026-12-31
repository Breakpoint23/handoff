import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSecurityDoctor, formatSecurityDoctorReport } from '../src/core/doctor.js';
import { getDefaultConfig } from '../src/core/config.js';
import { hashPassword } from '../src/core/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeCheckMap(report) {
  return new Map((report.checks || []).map((c) => [c.id, c]));
}

test('FEAT-064: docker-compose.hardened.yml and .env.hardened.example enforce CIS controls with zero insecure defaults', () => {
  const composePath = path.join(REPO_ROOT, 'docker-compose.hardened.yml');
  const envExamplePath = path.join(REPO_ROOT, '.env.hardened.example');
  const gitignorePath = path.join(REPO_ROOT, '.gitignore');

  assert.ok(fs.existsSync(composePath), 'docker-compose.hardened.yml must exist');
  assert.ok(fs.existsSync(envExamplePath), '.env.hardened.example must exist');

  const compose = fs.readFileSync(composePath, 'utf8');
  const envExample = fs.readFileSync(envExamplePath, 'utf8');
  const gitignore = fs.readFileSync(gitignorePath, 'utf8');

  // Extract service sections for targeted assertions
  const postgresSection = compose.slice(
    compose.indexOf('  postgres:'),
    compose.indexOf('  handoff:')
  );
  const handoffSection = compose.slice(
    compose.indexOf('\n  handoff:'),
    compose.indexOf('\nnetworks:')
  );
  const networksSection = compose.slice(compose.indexOf('\nnetworks:'));

  // Postgres CIS hardening & clean-boot mounts
  assert.match(postgresSection, /handoff_internal/);
  assert.doesNotMatch(postgresSection, /handoff_edge/);
  assert.match(postgresSection, /ports:\s*\[\]/);
  assert.match(postgresSection, /read_only:\s*true/);
  assert.match(postgresSection, /no-new-privileges:true/);
  assert.match(postgresSection, /\/tmp:size=64M/);
  assert.match(postgresSection, /\/var\/run\/postgresql:size=16M/);
  assert.match(postgresSection, /handoff_pgdata:\/var\/lib\/postgresql\/data/);
  assert.match(postgresSection, /POSTGRES_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?/);
  assert.doesNotMatch(postgresSection, /^\s*cap_drop:/m);

  // Handoff CIS hardening & loopback bind
  assert.match(handoffSection, /user:\s*["']?node["']?/);
  assert.match(handoffSection, /read_only:\s*true/);
  assert.match(handoffSection, /cap_drop:\s*\n\s*-\s*ALL/);
  assert.match(handoffSection, /no-new-privileges:true/);
  assert.match(handoffSection, /\/tmp:size=64M/);
  assert.match(handoffSection, /127\.0\.0\.1:\$\{HANDOFF_HOST_PORT:-3456\}:3456/);
  assert.match(handoffSection, /HANDOFF_PROFILE:\s*hardened/);
  assert.match(handoffSection, /HANDOFF_HOST:\s*0\.0\.0\.0/);
  assert.match(handoffSection, /HANDOFF_TRUST_PROXY:\s*\$\{HANDOFF_TRUST_PROXY:-false\}/);
  assert.match(handoffSection, /HANDOFF_SECURITY_AUDIT_LOG:\s*["']?true["']?/);
  assert.match(handoffSection, /HANDOFF_AUTH_PASSWORD:\s*""/);
  assert.match(handoffSection, /HANDOFF_AUTH_PASSWORD_HASH:\s*\$\{HANDOFF_AUTH_PASSWORD_HASH:\?/);
  assert.match(handoffSection, /HANDOFF_SESSION_SECRET:\s*\$\{HANDOFF_SESSION_SECRET:\?/);
  assert.match(handoffSection, /HANDOFF_RUNNER_TOKEN:\s*\$\{HANDOFF_RUNNER_TOKEN:\?/);
  assert.match(handoffSection, /handoff_edge/);
  assert.match(handoffSection, /handoff_internal/);

  // Zero insecure default passwords anywhere in hardened overlay
  assert.doesNotMatch(compose, /handoff_change_me/i);
  assert.doesNotMatch(compose, /change_me/i);

  // Internal-only DB network + edge bridge network
  assert.match(networksSection, /handoff_internal:\s*\n\s*internal:\s*true/);
  assert.match(networksSection, /handoff_edge:\s*\n\s*driver:\s*bridge/);

  // .env.hardened.example has required empty slots & generation instructions, zero default secrets
  assert.match(envExample, /^HANDOFF_PROFILE=hardened$/m);
  assert.match(envExample, /^HANDOFF_TRUST_PROXY=false$/m);
  assert.match(envExample, /^POSTGRES_PASSWORD=$/m);
  assert.match(envExample, /^HANDOFF_AUTH_PASSWORD_HASH=$/m);
  assert.match(envExample, /^HANDOFF_SESSION_SECRET=$/m);
  assert.match(envExample, /^HANDOFF_RUNNER_TOKEN=$/m);
  assert.match(envExample, /openssl rand -hex 32/);
  assert.match(envExample, /set-password/);
  assert.doesNotMatch(envExample, /change_me/i);

  // .env.hardened is gitignored
  assert.match(gitignore, /^\.env\.hardened$/m);
});

test('FEAT-064: scripts/install-vps-service.sh preserves standard installs and emits hardened systemd sandboxing', () => {
  const scriptPath = path.join(REPO_ROOT, 'scripts/install-vps-service.sh');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-vps-hardened-'));
  const fakeBin = path.join(tmpDir, 'bin');
  const fakeHome = path.join(tmpDir, 'home');
  const projectsDir = path.join(tmpDir, 'workspaces');
  const extraWs = path.join(tmpDir, 'extra-repos');
  const systemctlLog = path.join(tmpDir, 'systemctl.log');
  const nodeLog = path.join(tmpDir, 'node.log');

  try {
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config'), { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(extraWs, { recursive: true });

    // Stub systemctl, loginctl, and node so install script executes safely without touching host systemd
    const writeStub = (name, body) => {
      const p = path.join(fakeBin, name);
      fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    };
    writeStub('systemctl', `echo "$@" >> "${systemctlLog}"`);
    writeStub('loginctl', 'exit 0');
    writeStub('node', `echo "$@" >> "${nodeLog}"`);

    const baseEnv = {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: fakeHome,
      USER: 'testuser',
      HANDOFF_RUNNER_NAME: 'test-runner',
      HANDOFF_CONCURRENCY: '2',
      HANDOFF_POLL_MS: '2500',
    };
    const unitPath = path.join(fakeHome, '.config/systemd/user/handoff-runner.service');

    // 1. Standard install remains unchanged (no hardened directives)
    execFileSync('bash', [scriptPath, 'install'], { env: baseEnv, encoding: 'utf8' });
    const stdUnit = fs.readFileSync(unitPath, 'utf8');
    assert.match(stdUnit, /\[Service\]/);
    assert.match(stdUnit, /ExecStart=.*bin\/handoff\.js runner --concurrency 2 --poll-ms 2500/);
    assert.doesNotMatch(stdUnit, /HANDOFF_PROFILE=hardened/);
    assert.doesNotMatch(stdUnit, /ProtectSystem=strict/);
    assert.doesNotMatch(stdUnit, /NoNewPrivileges=yes/);
    assert.doesNotMatch(stdUnit, /UMask=0077/);
    assert.match(fs.readFileSync(nodeLog, 'utf8'), /sync-skills --home/);

    // 2. Hardened install via `--hardened` CLI flag
    execFileSync('bash', [scriptPath, 'install', '--hardened'], {
      env: {
        ...baseEnv,
        HANDOFF_PROJECTS_DIR: projectsDir,
        HANDOFF_WORKSPACE_ROOTS: `${projectsDir}, ${extraWs}, ~/custom-ws`,
      },
      encoding: 'utf8',
    });
    const hardenedUnit = fs.readFileSync(unitPath, 'utf8');
    assert.match(hardenedUnit, /^Environment=HANDOFF_PROFILE=hardened$/m);
    assert.match(hardenedUnit, /^Environment=HANDOFF_ENABLE_TERMINAL=false$/m);
    assert.match(hardenedUnit, /^Environment=HANDOFF_FEATURE_TERMINAL=false$/m);
    assert.match(hardenedUnit, /^Environment=HANDOFF_FEATURE_RUNNER_SELF_UPDATE=false$/m);
    assert.match(hardenedUnit, /^Environment=HANDOFF_FEATURE_REMOTE_RESTART=false$/m);
    assert.match(hardenedUnit, /^Environment=HANDOFF_FEATURE_PROVISIONING=false$/m);
    assert.match(hardenedUnit, /^NoNewPrivileges=yes$/m);
    assert.match(hardenedUnit, /^PrivateTmp=yes$/m);
    assert.match(hardenedUnit, /^ProtectSystem=strict$/m);
    assert.match(hardenedUnit, /^UMask=0077$/m);

    const rwLineMatch = hardenedUnit.match(/^ReadWritePaths=(.+)$/m);
    assert.ok(rwLineMatch, 'Hardened unit must include ReadWritePaths');
    const rwPaths = rwLineMatch[1].trim().split(/\s+/);
    assert.ok(rwPaths.includes(REPO_ROOT), 'ReadWritePaths includes REPO_ROOT');
    assert.ok(rwPaths.includes(path.join(REPO_ROOT, '.handoff-logs')), 'ReadWritePaths includes logs dir');
    assert.ok(rwPaths.includes(projectsDir), 'ReadWritePaths includes HANDOFF_PROJECTS_DIR');
    assert.ok(rwPaths.includes(extraWs), 'ReadWritePaths includes extra workspace root');
    assert.ok(rwPaths.includes(path.join(fakeHome, 'custom-ws')), 'ReadWritePaths expands ~/');
    assert.ok(rwPaths.includes(path.join(fakeHome, '.gemini')), 'ReadWritePaths includes existing ~/.gemini');
    assert.ok(rwPaths.includes(path.join(fakeHome, '.config')), 'ReadWritePaths includes existing ~/.config');
    assert.ok(!rwPaths.includes(path.join(fakeHome, '.local')), 'Non-existent ~/.local is omitted');
    // Deduplication: projectsDir appeared in both HANDOFF_PROJECTS_DIR and HANDOFF_WORKSPACE_ROOTS
    assert.equal(
      rwPaths.filter((p) => p === projectsDir).length,
      1,
      'ReadWritePaths must deduplicate repeated paths'
    );

    // 3. Hardened install via HANDOFF_PROFILE=hardened env var (without --hardened flag)
    fs.unlinkSync(unitPath);
    execFileSync('bash', [scriptPath, 'install'], {
      env: { ...baseEnv, HANDOFF_PROFILE: 'hardened' },
      encoding: 'utf8',
    });
    const envHardenedUnit = fs.readFileSync(unitPath, 'utf8');
    assert.match(envHardenedUnit, /^Environment=HANDOFF_PROFILE=hardened$/m);
    assert.match(envHardenedUnit, /^ProtectSystem=strict$/m);
    assert.match(envHardenedUnit, /^UMask=0077$/m);

    // 4. --hardened before action positional also works
    fs.unlinkSync(unitPath);
    execFileSync('bash', [scriptPath, '--hardened', 'install'], {
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.match(fs.readFileSync(unitPath, 'utf8'), /^ProtectSystem=strict$/m);

    // 5. Unknown argument exits non-zero
    assert.throws(() => {
      execFileSync('bash', [scriptPath, '--bogus'], { env: baseEnv, stdio: 'pipe' });
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-064: runSecurityDoctor accurately grades hardened-pass, standard-warn, and insecure-fail configurations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sec-doctor-'));
  const secureCfgPath = path.join(tmpDir, 'secure-config.json');
  const openCfgPath = path.join(tmpDir, 'open-config.json');

  try {
    fs.writeFileSync(secureCfgPath, '{}\n', { mode: 0o600 });
    fs.chmodSync(secureCfgPath, 0o600);
    fs.writeFileSync(openCfgPath, '{}\n', { mode: 0o644 });
    fs.chmodSync(openCfgPath, 0o644);

    // 1. Fully hardened configuration -> all 8 checks pass
    const hardenedCfg = {
      ...getDefaultConfig({ env: { HANDOFF_PROFILE: 'hardened' } }),
      runnerToken: 'r'.repeat(64),
      serverUrl: 'https://handoff.corp.example.com',
      auth: {
        ...getDefaultConfig({ env: { HANDOFF_PROFILE: 'hardened' } }).auth,
        passwordHash: hashPassword('StrongWorkServerPass!2026'),
        sessionSecret: 's'.repeat(64),
      },
    };
    const hardenedReport = runSecurityDoctor({
      config: hardenedCfg,
      configPath: secureCfgPath,
      platform: 'linux',
    });
    assert.equal(hardenedReport.ok, true);
    assert.equal(hardenedReport.mode, 'security');
    assert.equal(hardenedReport.profile, 'hardened');
    assert.equal(hardenedReport.status, 'pass');
    assert.equal(hardenedReport.summary.fail, 0);
    assert.equal(hardenedReport.summary.warn, 0);
    assert.equal(hardenedReport.summary.pass, 8);
    const hardenedMap = makeCheckMap(hardenedReport);
    assert.match(hardenedMap.get('features').detail, /All \d+ high-risk features disabled/);
    assert.equal(
      hardenedMap.get('features').detail,
      `All ${Object.keys(hardenedCfg.features).length} high-risk features disabled`
    );
    assert.equal(hardenedCfg.features.orphanAutoResumeReadOnly, false);

    // Selectively enabling orphanAutoResumeReadOnly in hardened profile produces a features warning
    const selectiveOrphanResumeReport = runSecurityDoctor({
      config: {
        ...hardenedCfg,
        features: { ...hardenedCfg.features, orphanAutoResumeReadOnly: true },
      },
      configPath: secureCfgPath,
      platform: 'linux',
    });
    const selectiveMap = makeCheckMap(selectiveOrphanResumeReport);
    assert.equal(selectiveMap.get('features').status, 'warn');
    assert.match(selectiveMap.get('features').detail, /orphanAutoResumeReadOnly/);
    const formattedHardened = formatSecurityDoctorReport(hardenedReport);
    assert.match(formattedHardened, /HARDENED/);
    assert.match(formattedHardened, /profile=hardened/);

    // 2. Standard configuration with plaintext password & strong secrets -> ok=true, status=warn
    const standardCfg = {
      ...getDefaultConfig({ env: {} }),
      runnerToken: 'a'.repeat(40),
      auth: {
        ...getDefaultConfig({ env: {} }).auth,
        password: 'StandardStrongPassword99',
        sessionSecret: 'b'.repeat(40),
      },
    };
    const stdReport = runSecurityDoctor({
      config: standardCfg,
      configPath: secureCfgPath,
      platform: 'linux',
    });
    const stdMap = makeCheckMap(stdReport);
    assert.equal(stdReport.ok, true);
    assert.equal(stdReport.profile, 'standard');
    assert.equal(stdReport.status, 'warn');
    assert.equal(stdReport.summary.fail, 0);
    assert.equal(stdMap.get('config_permissions').status, 'pass');
    assert.equal(stdMap.get('profile').status, 'warn');
    assert.equal(stdMap.get('web_auth').status, 'warn');
    assert.equal(stdMap.get('secrets').status, 'pass');
    assert.equal(stdMap.get('trust_proxy').status, 'pass');
    assert.equal(stdMap.get('features').status, 'warn');
    assert.equal(stdMap.get('bind_tls').status, 'warn');
    assert.equal(stdMap.get('session_audit').status, 'warn');
    assert.match(formatSecurityDoctorReport(stdReport), /WARNINGS PRESENT/);

    // 3. Insecure configuration -> fails permissions, auth, secrets, trust_proxy, bind_tls
    const insecureCfg = {
      ...getDefaultConfig({ env: {} }),
      host: '0.0.0.0',
      trustProxy: 'all',
      serverUrl: 'http://handoff.corp.example.com:3456',
      runnerToken: 'change_me_token',
      auth: {
        ...getDefaultConfig({ env: {} }).auth,
        password: '',
        passwordHash: '',
        sessionSecret: 'short',
      },
    };
    const failReport = runSecurityDoctor({
      config: insecureCfg,
      configPath: openCfgPath,
      platform: 'linux',
    });
    const failMap = makeCheckMap(failReport);
    assert.equal(failReport.ok, false);
    assert.equal(failReport.status, 'fail');
    assert.equal(failMap.get('config_permissions').status, 'fail');
    assert.match(failMap.get('config_permissions').hint, /chmod 600/);
    assert.equal(failMap.get('web_auth').status, 'fail');
    assert.equal(failMap.get('secrets').status, 'fail');
    assert.equal(failMap.get('trust_proxy').status, 'fail');
    assert.equal(failMap.get('bind_tls').status, 'fail');
    assert.match(formatSecurityDoctorReport(failReport), /ACTION REQUIRED/);

    // 4. Edge cases: trustProxy='private' warns, explicit CIDR passes, identical secrets fail,
    //    terminal.enabled warns even with features.terminal=false, win32 skips chmod check
    const edgeReport = runSecurityDoctor({
      config: {
        ...hardenedCfg,
        trustProxy: 'private',
        runnerToken: 'x'.repeat(40),
        auth: {
          ...hardenedCfg.auth,
          sessionSecret: 'x'.repeat(40),
        },
        terminal: { ...hardenedCfg.terminal, enabled: true },
      },
      configPath: openCfgPath,
      platform: 'win32',
    });
    const edgeMap = makeCheckMap(edgeReport);
    assert.equal(edgeMap.get('config_permissions').status, 'pass');
    assert.equal(edgeMap.get('trust_proxy').status, 'warn');
    assert.equal(edgeMap.get('secrets').status, 'fail');
    assert.match(edgeMap.get('secrets').detail, /distinct/i);
    assert.equal(edgeMap.get('features').status, 'warn');

    const cidrReport = runSecurityDoctor({
      config: { ...hardenedCfg, trustProxy: '172.18.0.2/32' },
      configPath: secureCfgPath,
      platform: 'linux',
    });
    assert.equal(makeCheckMap(cidrReport).get('trust_proxy').status, 'pass');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-064: CLI `handoff doctor --security --json` returns exit 0 on hardened config and exit 1 on insecure config', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cli-sec-'));
  const secureCfg = path.join(tmpDir, 'secure.json');
  const openCfg = path.join(tmpDir, 'open.json');
  const cliPath = path.join(REPO_ROOT, 'bin/handoff.js');

  try {
    fs.writeFileSync(secureCfg, '{}\n', { mode: 0o600 });
    fs.chmodSync(secureCfg, 0o600);
    fs.writeFileSync(openCfg, '{}\n', { mode: 0o644 });
    fs.chmodSync(openCfg, 0o644);

    // Hardened pass -> exit code 0
    const passStdout = execFileSync('node', [cliPath, 'doctor', '--security', '--json'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: tmpDir,
        HANDOFF_CONFIG_PATH: secureCfg,
        HANDOFF_PROFILE: 'hardened',
        HANDOFF_AUTH_PASSWORD_HASH: hashPassword('StrongCliTestPass!2026'),
        HANDOFF_SESSION_SECRET: 's'.repeat(64),
        HANDOFF_RUNNER_TOKEN: 'r'.repeat(64),
        HANDOFF_SERVER_URL: 'https://handoff.corp.example.com',
      },
    });
    const passJson = JSON.parse(passStdout);
    assert.equal(passJson.ok, true);
    assert.equal(passJson.mode, 'security');
    assert.equal(passJson.profile, 'hardened');
    assert.equal(passJson.status, 'pass');
    assert.equal(passJson.summary.fail, 0);

    // Insecure fail -> exit code 1 with JSON payload
    let exitCode = 0;
    let failStdout = '';
    try {
      execFileSync('node', [cliPath, 'doctor', '--security', '--json'], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: tmpDir,
          HANDOFF_CONFIG_PATH: openCfg,
          HANDOFF_PROFILE: 'standard',
          HANDOFF_TRUST_PROXY: 'all',
          HANDOFF_SERVER_URL: 'http://handoff.corp.example.com',
        },
      });
    } catch (err) {
      exitCode = err.status;
      failStdout = err.stdout || '';
    }
    assert.equal(exitCode, 1);
    const failJson = JSON.parse(failStdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.mode, 'security');
    assert.equal(failJson.status, 'fail');
    assert.ok(failJson.summary.fail >= 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-064: SECURITY.md documents corporate work-server runbook essentials', () => {
  const secPath = path.join(REPO_ROOT, 'SECURITY.md');
  assert.ok(fs.existsSync(secPath), 'SECURITY.md must exist');
  const md = fs.readFileSync(secPath, 'utf8');

  assert.match(md, /HANDOFF_PROFILE=hardened/);
  assert.match(md, /docker-compose\.hardened\.yml/);
  assert.match(md, /\.env\.hardened\.example/);
  assert.match(md, /ssh\s+.*-L\s+3456:127\.0\.0\.1:3456/);
  assert.match(md, /HANDOFF_TRUST_PROXY/);
  assert.match(md, /HANDOFF_ALLOWED_ORIGINS/);
  assert.match(md, /install-vps-service\.sh.*--hardened/);
  assert.match(md, /ProtectSystem=strict/);
  assert.match(md, /2FA|TOTP/);
  assert.match(md, /HANDOFF_FEATURE_TERMINAL/);
  assert.match(md, /HANDOFF_FEATURE_HANDS_ON_AGENTS/);
  assert.match(md, /handoff doctor --security/);
  assert.match(md, /allSessions/);
  assert.match(md, /\/api\/auth\/logout/);
  assert.match(md, /handoff_security/);
});
