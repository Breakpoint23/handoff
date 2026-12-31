import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../../server.js';
import { MemoryDbStore } from '../memory-db-store.js';

/**
 * Secret-isolated loopback QA sandbox entrypoint for Handoff v2 (FEAT-097).
 *
 * Security & Isolation Invariants:
 * 1. Fail closed unless `HANDOFF_QA_SANDBOX === '1'` and `HOST` is loopback (`127.0.0.1`, `localhost`, or `::1`).
 * 2. Isolates `process.env` BEFORE calling `createAppServer()` by stripping `DATABASE_URL` and stray
 *    `HANDOFF_*` variables and pinning `HANDOFF_CONFIG_PATH` to a guaranteed non-existent path inside
 *    `TMPDIR || os.tmpdir()`, so `resolveConfig()` / `loadConfig()` can never read `<TOOL_ROOT>/.handoff-config.json`.
 * 3. Runs strictly in-memory (`new MemoryDbStore()`, `pool: null`) with deterministic synthetic demo auth
 *    and fixtures so real operator-vs-runner auth, 2FA, Board, Proposals, and QA Workbench flows are exercisable.
 */

export const SANDBOX_LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_HOST_SET = new Set(SANDBOX_LOOPBACK_HOSTS);

export const SANDBOX_DEMO_AUTH = Object.freeze({
  username: 'qa-demo',
  password: 'qa-demo-password-only',
  sessionSecret: 'handoff-qa-sandbox-session-secret-0123456789abcdef',
  runnerToken: 'handoff-qa-sandbox-runner-token-only',
});

/**
 * Fail closed unless running inside an explicit QA sandbox bound to loopback.
 */
export function assertQaSandboxEnv(env = process.env) {
  if (String(env?.HANDOFF_QA_SANDBOX || '').trim() !== '1') {
    throw new Error(
      'Refusing to start Handoff QA sandbox entrypoint without HANDOFF_QA_SANDBOX=1.'
    );
  }

  const rawHost =
    env?.HOST !== undefined && String(env.HOST).trim() !== ''
      ? String(env.HOST).trim()
      : '127.0.0.1';
  const normalizedHost = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOST_SET.has(normalizedHost)) {
    throw new Error(
      `Refusing to start Handoff QA sandbox on non-loopback HOST="${rawHost}". Allowed: ${SANDBOX_LOOPBACK_HOSTS.join(', ')}.`
    );
  }

  const rawPort =
    env?.PORT !== undefined && String(env.PORT).trim() !== '' ? String(env.PORT).trim() : '0';
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid QA sandbox PORT="${rawPort}" (must be an integer 0..65535).`);
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid QA sandbox PORT="${rawPort}" (must be an integer 0..65535).`);
  }

  return { host: normalizedHost, port };
}

/**
 * Strip ambient database/Handoff secrets and force `HANDOFF_CONFIG_PATH` to a guaranteed
 * non-existent temp path so `loadConfig()` never reads `<TOOL_ROOT>/.handoff-config.json`.
 */
export function isolateSandboxEnv(
  targetEnv = process.env,
  { tmpDir = targetEnv?.TMPDIR || os.tmpdir() } = {}
) {
  delete targetEnv.DATABASE_URL;
  for (const key of Object.keys(targetEnv)) {
    if (key.startsWith('HANDOFF_') && key !== 'HANDOFF_QA_SANDBOX') {
      delete targetEnv[key];
    }
  }
  const safeTmpDir = String(tmpDir || os.tmpdir()).trim() || os.tmpdir();
  const configPath = path.join(
    safeTmpDir,
    `handoff-qa-isolated-${process.pid}-${crypto.randomUUID()}.json`
  );
  targetEnv.HANDOFF_CONFIG_PATH = configPath;
  return { configPath };
}

/**
 * Deterministic loopback demo config passed via `createAppServer({ customConfig })`.
 */
export function buildSandboxConfig({ host = '127.0.0.1', port = 0 } = {}) {
  return {
    profile: 'standard',
    host,
    port,
    databaseUrl: '',
    trustProxy: false,
    runnerToken: SANDBOX_DEMO_AUTH.runnerToken,
    auth: {
      username: SANDBOX_DEMO_AUTH.username,
      password: SANDBOX_DEMO_AUTH.password,
      passwordHash: '',
      sessionSecret: SANDBOX_DEMO_AUTH.sessionSecret,
      sessionTtlHours: 1,
      cookieSameSite: 'Lax',
      requireCsrfHeaders: false,
      allowedOrigins: [],
    },
    terminal: {
      enabled: true,
      requireHttps: false,
      stepUpGraceMinutes: 20,
    },
  };
}

/**
 * Populate synthetic demo fixtures (projects, items, proposals, QA snapshot) with zero real secrets.
 */
export async function seedSandboxStore(store) {
  const project = await store.createProject({
    name: 'Demo App',
    slug: 'demo-app',
    description: 'Synthetic loopback QA sandbox demo project',
    repo: 'https://example.invalid/demo/demo-app.git',
    default_branch: 'main',
    color: '#0ea5e9',
  });

  const featItem = await store.createItem({
    project: project.slug,
    type: 'feature',
    title: 'Add synthetic health check banner',
    status: 'in_progress',
    priority: 'medium',
    labels: ['qa-demo'],
    author: SANDBOX_DEMO_AUTH.username,
    body: 'Synthetic demo feature item for loopback QA sandbox verification.',
  });

  const bugItem = await store.createItem({
    project: project.slug,
    type: 'bug',
    title: 'Verify login error feedback on invalid credentials',
    status: 'todo',
    priority: 'high',
    labels: ['qa-demo', 'auth'],
    author: SANDBOX_DEMO_AUTH.username,
    body: 'Synthetic demo bug item for loopback QA sandbox verification.',
  });

  const proposalResult = await store.createProposal({
    mode: 'update',
    itemId: featItem.id,
    title: 'Move synthetic demo feature to review',
    summary: 'Synthetic pending proposal for Board & Proposals QA verification.',
    author: 'agent:qa-demo',
    payload: {
      status: 'review',
      append_note: 'Synthetic QA sandbox proposal ready for operator review.',
    },
  });

  await store.upsertQaProjectSnapshots('qa-sandbox-runner', [
    {
      projectSlug: project.slug,
      headSha: '0123456789abcdef0123456789abcdef01234567',
      defaultBranch: 'main',
      manifestPresent: true,
      manifestValid: true,
      schemaVersion: 2,
      detectedAdapter: 'node-http',
      manifestErrors: [],
      danglingCodePaths: [],
      treeSnapshot: {
        modules: [
          {
            id: 'core-app',
            name: 'Core App',
            description: 'Synthetic demo module for QA Workbench verification.',
            risk: 'medium',
            codePaths: ['src/index.js'],
            routes: ['/'],
            lenses: ['ui-theme-console-csp'],
            features: [
              {
                id: 'home',
                name: 'Home Page',
                route: '/',
                risk: 'medium',
                behaviors: [
                  {
                    id: 'renders-home',
                    title: 'Home page renders cleanly with HTTP 200',
                    kind: 'assertion',
                    partition: 'happy',
                    severity: 'blocker',
                    risk: 'medium',
                  },
                ],
              },
            ],
          },
        ],
      },
      changedPathsByModule: {},
      staleUnknownBase: false,
    },
  ]);

  return {
    project,
    items: [featItem, bugItem],
    proposal: proposalResult.proposal,
  };
}

function snapshotProcessEnv() {
  const saved = new Map();
  saved.set(
    'DATABASE_URL',
    Object.prototype.hasOwnProperty.call(process.env, 'DATABASE_URL')
      ? process.env.DATABASE_URL
      : undefined
  );
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('HANDOFF_')) {
      saved.set(key, process.env[key]);
    }
  }
  if (!saved.has('HANDOFF_CONFIG_PATH')) saved.set('HANDOFF_CONFIG_PATH', undefined);
  if (!saved.has('HANDOFF_QA_SANDBOX')) saved.set('HANDOFF_QA_SANDBOX', undefined);
  return saved;
}

function restoreProcessEnv(saved) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('HANDOFF_') && !saved.has(key)) {
      delete process.env[key];
    }
  }
  for (const [key, val] of saved.entries()) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

/**
 * Boot the secret-isolated loopback QA sandbox HTTP server.
 */
export async function startQaSandboxServer({ env = process.env } = {}) {
  const { host, port } = assertQaSandboxEnv(env);
  const customEnvPassed = env !== process.env;
  const savedEnv = customEnvPassed ? snapshotProcessEnv() : null;

  let restored = false;
  const restoreIfNeeded = () => {
    if (savedEnv && !restored) {
      restored = true;
      restoreProcessEnv(savedEnv);
    }
  };

  try {
    // Always isolate global process.env because resolveConfig() -> loadConfig() reads process.env
    // on startup and on every HTTP request.
    process.env.HANDOFF_QA_SANDBOX = '1';
    const { configPath } = isolateSandboxEnv(process.env, {
      tmpDir: env?.TMPDIR || os.tmpdir(),
    });

    const store = new MemoryDbStore();
    const fixtures = await seedSandboxStore(store);
    const sandboxConfig = buildSandboxConfig({ host, port });

    const server = createAppServer({
      store,
      pool: null,
      customConfig: sandboxConfig,
      runnerLivenessIntervalMs: 0,
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    if (savedEnv) {
      server.once('close', restoreIfNeeded);
    }

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const urlHost = host.includes(':') ? `[${host}]` : host;
    const baseUrl = `http://${urlHost}:${actualPort}`;

    return {
      server,
      store,
      fixtures,
      host,
      port: actualPort,
      baseUrl,
      configPath,
      auth: SANDBOX_DEMO_AUTH,
    };
  } catch (err) {
    restoreIfNeeded();
    throw err;
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const { server, baseUrl } = await startQaSandboxServer();
    console.log(`[handoff-qa-sandbox] listening on ${baseUrl}`);

    const shutdown = async () => {
      await Promise.race([
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        }),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 2000);
          timer.unref?.();
        }),
      ]);
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (err) {
    console.error(`[handoff-qa-sandbox] startup refused: ${err?.message || err}`);
    process.exit(1);
  }
}
