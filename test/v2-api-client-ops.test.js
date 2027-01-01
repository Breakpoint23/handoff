import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TOOL_ROOT } from '../src/core/config.js';
import {
  HandoffApiClient,
  isTransientRequestError,
  requestWithRetry,
} from '../src/core/api-client.js';
import {
  listProjects,
  listItems,
  getItemChat,
  getStatus,
  listProposals,
  proposeCreate,
  proposeUpdate,
  proposeDispatch,
  proposeMerge,
  dispatchItem,
} from '../src/core/handoff-ops.js';
import { resolveProjectPath } from '../src/core/repo-discovery.js';
import {
  HandoffApiClient as RunnerHandoffApiClient,
  isTransientRequestError as runnerIsTransientRequestError,
  requestWithRetry as runnerRequestWithRetry,
  resolveProjectPath as runnerResolveProjectPath,
} from '../src/core/runner.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(TOOL_ROOT, 'bin/handoff.js');

function createRecordingApi(responder = async () => ({ ok: true })) {
  const calls = [];
  const api = {
    async request(apiPath, opts = {}) {
      calls.push({ apiPath, method: opts.method || 'GET', body: opts.body ?? null });
      return responder(apiPath, opts);
    },
  };
  return { api, calls };
}

test('api-client: HandoffApiClient, retry helpers, and runner.js backward-compatible re-exports', async () => {
  assert.equal(RunnerHandoffApiClient, HandoffApiClient);
  assert.equal(runnerIsTransientRequestError, isTransientRequestError);
  assert.equal(runnerRequestWithRetry, requestWithRetry);
  assert.equal(runnerResolveProjectPath, resolveProjectPath);

  const received = [];
  const client = new HandoffApiClient({
    serverUrl: 'http://127.0.0.1:4567///',
    runnerToken: '  tok-abc  ',
    fetchImpl: async (url, init) => {
      received.push({ url, init });
      if (url.endsWith('/api/fail')) {
        return {
          ok: false,
          status: 422,
          json: async () => ({ error: 'Validation failed' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, echo: init.body ? JSON.parse(init.body) : null }),
      };
    },
  });

  const okRes = await client.request('/api/items', { method: 'POST', body: { hello: 'world' } });
  assert.deepEqual(okRes, { ok: true, echo: { hello: 'world' } });
  assert.equal(received[0].url, 'http://127.0.0.1:4567/api/items');
  assert.equal(received[0].init.headers.Authorization, 'Bearer tok-abc');
  assert.equal(received[0].init.headers['Content-Type'], 'application/json');

  await assert.rejects(
    () => client.request('/api/fail'),
    (err) => err.message === 'Validation failed' && err.status === 422
  );

  // Transient classification & retry behavior
  assert.equal(isTransientRequestError(Object.assign(new Error('503'), { status: 503 })), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('429'), { status: 429 })), true);
  assert.equal(isTransientRequestError(new Error('fetch failed')), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('400'), { status: 400 })), false);
  assert.equal(isTransientRequestError(null), false);

  let attempts = 0;
  const retryDelays = [];
  const retryVal = await requestWithRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('HTTP 502'), { status: 502 });
      return 'recovered';
    },
    {
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 200,
      sleepFn: async (ms) => retryDelays.push(ms),
    }
  );
  assert.equal(retryVal, 'recovered');
  assert.equal(attempts, 3);
  assert.deepEqual(retryDelays, [100, 150]);

  let nonTransientAttempts = 0;
  await assert.rejects(
    () =>
      requestWithRetry(
        async () => {
          nonTransientAttempts += 1;
          throw Object.assign(new Error('Bad Request'), { status: 400 });
        },
        { maxAttempts: 5, sleepFn: async () => {} }
      ),
    /Bad Request/
  );
  assert.equal(nonTransientAttempts, 1);
});

test('handoff-ops: covers all 10 pure-HTTP operations and guards', async () => {
  const { api, calls } = createRecordingApi();

  await listProjects(api);
  assert.deepEqual(calls.at(-1), { apiPath: '/api/projects', method: 'GET', body: null });

  await listItems(api);
  assert.deepEqual(calls.at(-1), { apiPath: '/api/items', method: 'GET', body: null });

  await listItems(api, {
    project: 'handoff',
    type: 'feature',
    status: 'todo',
    priority: 'high',
    q: 'mcp',
  });
  assert.equal(
    calls.at(-1).apiPath,
    '/api/items?project=handoff&type=feature&status=todo&priority=high&q=mcp'
  );

  await getItemChat(api, 'FEAT-059');
  assert.deepEqual(calls.at(-1), { apiPath: '/api/items/FEAT-059/chat', method: 'GET', body: null });
  await assert.rejects(() => getItemChat(api, ''), /Item ID is required/);

  await getStatus(api);
  assert.deepEqual(calls.at(-1), { apiPath: '/api/runners/dashboard', method: 'GET', body: null });

  await listProposals(api);
  assert.deepEqual(calls.at(-1), {
    apiPath: '/api/proposals?status=pending',
    method: 'GET',
    body: null,
  });
  await listProposals(api, { status: 'all' });
  assert.equal(calls.at(-1).apiPath, '/api/proposals?status=all');

  await assert.rejects(() => proposeCreate(api, {}), /title is required/);
  await proposeCreate(api, {
    project: 'handoff',
    type: 'feature',
    title: 'Add MCP',
    priority: 'high',
    labels: 'mcp,core',
    fromItemId: 'AGENT-HANDOFF',
    sessionId: 'sess-1',
  });
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).apiPath, '/api/proposals');
  assert.equal(calls.at(-1).body.mode, 'create');
  assert.equal(calls.at(-1).body.itemId, 'AGENT-HANDOFF');
  assert.equal(calls.at(-1).body.title, 'Add MCP');
  assert.equal(calls.at(-1).body.sessionId, 'sess-1');

  await assert.rejects(() => proposeUpdate(api, {}), /itemId is required/);
  await proposeUpdate(api, {
    itemId: 'FEAT-059',
    mode: 'approval',
    status: 'in_progress',
    appendNote: 'Needs input',
    author: 'agent:agy',
  });
  assert.equal(calls.at(-1).body.mode, 'approval');
  assert.equal(calls.at(-1).body.itemId, 'FEAT-059');
  assert.equal(calls.at(-1).body.appendNote, 'Needs input');

  await assert.rejects(() => proposeDispatch(api, {}), /targetItemId is required/);
  await proposeDispatch(api, {
    targetItemId: 'FEAT-059',
    fromItemId: 'AGENT-HANDOFF',
    action: 'orchestrate',
    deliveryPolicy: 'branch_only',
    targetRunnerId: '  runner-1  ',
  });
  assert.equal(calls.at(-1).body.mode, 'dispatch');
  assert.equal(calls.at(-1).body.itemId, 'AGENT-HANDOFF');
  assert.equal(calls.at(-1).body.targetItemId, 'FEAT-059');
  assert.equal(calls.at(-1).body.targetRunnerId, 'runner-1');
  assert.equal(calls.at(-1).body.deliveryPolicy, 'branch_only');

  // proposeMerge with and without optional changeMap
  await assert.rejects(() => proposeMerge(api, {}), /itemId is required/);
  await proposeMerge(api, {
    itemId: 'FEAT-059',
    codeBranch: 'feat/pre-mcp-modularization',
    targetBranch: 'v2',
    summary: 'Ready',
  });
  assert.equal('changeMap' in calls.at(-1).body, false);
  assert.equal(calls.at(-1).body.mode, 'merge');
  assert.equal(calls.at(-1).body.codeBranch, 'feat/pre-mcp-modularization');

  const sampleChangeMap = { filesChanged: 4, files: [] };
  await proposeMerge(api, {
    itemId: 'FEAT-059',
    codeBranch: 'feat/pre-mcp-modularization',
    targetBranch: 'v2',
    summary: 'Ready with map',
    changeMap: sampleChangeMap,
  });
  assert.deepEqual(calls.at(-1).body.changeMap, sampleChangeMap);

  // dispatchItem omits self-referencing fromItemId case-insensitively
  await assert.rejects(() => dispatchItem(api, {}), /itemId is required/);
  await dispatchItem(api, {
    itemId: 'FEAT-059',
    fromItemId: 'feat-059',
    action: 'work',
    message: 'Go',
  });
  assert.equal(calls.at(-1).apiPath, '/api/items/FEAT-059/dispatch');
  assert.equal(calls.at(-1).body.fromItemId, undefined);

  await dispatchItem(api, {
    itemId: 'FEAT-059',
    fromItemId: 'AGENT-HANDOFF',
    action: 'plan',
  });
  assert.equal(calls.at(-1).body.fromItemId, 'AGENT-HANDOFF');
});

test('repo-discovery: resolveProjectPath resolves config, local project repo, and sibling workspace roots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-resolve-path-'));
  const configDir = path.join(tmpDir, 'mapped-proj');
  const repoDir = path.join(tmpDir, 'direct-repo');
  const wsRoot = path.join(tmpDir, 'workspace');
  const siblingDir = path.join(wsRoot, 'my-service');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });

  try {
    assert.deepEqual(resolveProjectPath('alpha', null, { projectPaths: { alpha: configDir } }), {
      path: configDir,
      source: 'config',
    });
    assert.deepEqual(resolveProjectPath('beta', { repo: repoDir }, {}), {
      path: repoDir,
      source: 'project_repo',
    });
    assert.deepEqual(
      resolveProjectPath('my-service', { name: 'My Service', repo: 'https://github.com/org/my-service.git' }, {
        workspaceRoots: [wsRoot],
      }),
      {
        path: siblingDir,
        source: 'auto_sibling',
      }
    );
    assert.equal(resolveProjectPath('missing-proj', null, { workspaceRoots: [wsRoot] }), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('zero-bloat isolation: importing api-client/handoff-ops and running fast CLI commands never loads heavy modules or leaks stdout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-zero-bloat-'));
  const traceScript = path.join(tmpDir, 'register-trace.mjs');
  const traceFile = path.join(tmpDir, 'loaded-urls.log');
  const forbiddenFragments = [
    '/src/core/runner.js',
    '/src/core/acp-client.js',
    '/src/core/git-delivery.js',
    '/src/core/git-hygiene.js',
    '/src/core/stream-parser.js',
    '/src/core/db-store.js',
    '/node_modules/pg/',
  ];

  // Register an ESM resolve hook that records every resolved module URL to TRACE_FILE
  fs.writeFileSync(
    traceScript,
    `import { register } from 'node:module';
const loaderSource = \`
import fs from 'node:fs';
const traceFile = process.env.HANDOFF_MODULE_TRACE_FILE;
export async function resolve(specifier, context, nextResolve) {
  const res = await nextResolve(specifier, context);
  if (traceFile && res?.url) {
    fs.appendFileSync(traceFile, res.url + '\\\\n');
  }
  return res;
}
\`;
register('data:text/javascript,' + encodeURIComponent(loaderSource), import.meta.url);
`,
    'utf8'
  );

  const readTrace = () => {
    if (!fs.existsSync(traceFile)) return [];
    return fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean);
  };
  const assertNoForbiddenModules = (loadedUrls, label) => {
    assert.ok(loadedUrls.length > 0, `${label} expected ESM trace hook to capture loaded modules`);
    assert.ok(
      loadedUrls.some((u) => u.endsWith('/src/core/api-client.js')),
      `${label} expected api-client.js in trace`
    );
    assert.ok(
      loadedUrls.some((u) => u.endsWith('/src/core/handoff-ops.js')),
      `${label} expected handoff-ops.js in trace`
    );
    for (const frag of forbiddenFragments) {
      const hit = loadedUrls.find((u) => u.includes(frag));
      assert.equal(hit, undefined, `${label} unexpectedly loaded forbidden module: ${hit}`);
    }
  };

  // Local mock HTTP server for CLI subcommand execution
  const serverRequests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      serverRequests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.startsWith('/api/items?') || req.url === '/api/items') {
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'FEAT-059',
                type: 'feature',
                status: 'todo',
                priority: 'high',
                project: 'handoff',
                title: 'Pre-MCP Foundation',
              },
            ],
          })
        );
        return;
      }
      if (req.url === '/api/items/FEAT-059/chat') {
        res.end(
          JSON.stringify({
            item: {
              id: 'FEAT-059',
              type: 'feature',
              status: 'todo',
              priority: 'high',
              project: 'handoff',
              title: 'Pre-MCP Foundation',
              labels: [],
              body: 'Details',
            },
            messages: [],
          })
        );
        return;
      }
      if (req.url === '/api/proposals' && req.method === 'POST') {
        res.end(
          JSON.stringify({
            proposal: { id: 'prop-1', title: body?.title || 'Proposal', mode: body?.mode },
          })
        );
        return;
      }
      if (req.url === '/api/items/FEAT-059/dispatch' && req.method === 'POST') {
        res.end(JSON.stringify({ session: { id: 'sess-99' }, item: { id: 'FEAT-059' } }));
        return;
      }
      if (req.url === '/api/agent-bus/notify' && req.method === 'POST') {
        res.end(
          JSON.stringify({
            message: { id: 12 },
            provenance: { target_item_id: 'FEAT-059', correlation_id: 'corr-1' },
          })
        );
        return;
      }
      if (req.url === '/api/runners/dashboard') {
        res.end(
          JSON.stringify({
            runners: {
              onlineRunners: 1,
              runners: [],
              active: [],
              queued: [],
              recent: [],
              totals: { todayTokens: 0, todayRuns: 0, totalTokens: 0, runs: 0, cacheReadTokens: 0 },
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const mockServerUrl = `http://127.0.0.1:${port}`;
  const fakeConfigPath = path.join(tmpDir, '.handoff-config.json');
  fs.writeFileSync(
    fakeConfigPath,
    JSON.stringify({ serverUrl: mockServerUrl, runnerToken: 'tok-test' }),
    'utf8'
  );

  try {
    // 1. Direct ESM import of api-client.js and handoff-ops.js: zero stdout, zero heavy modules
    fs.writeFileSync(traceFile, '', 'utf8');
    const importCheck = await execFileAsync(
      process.execPath,
      [
        '--import',
        traceScript,
        '--input-type=module',
        '-e',
        `import * as api from ${JSON.stringify(path.join(TOOL_ROOT, 'src/core/api-client.js'))};
         import * as ops from ${JSON.stringify(path.join(TOOL_ROOT, 'src/core/handoff-ops.js'))};
         if (typeof api.HandoffApiClient !== 'function' || typeof ops.listItems !== 'function') process.exit(2);`,
      ],
      {
        env: { ...process.env, HANDOFF_MODULE_TRACE_FILE: traceFile },
      }
    );
    assert.equal(importCheck.stdout, '', 'Importing api-client.js & handoff-ops.js must emit zero stdout');
    assertNoForbiddenModules(readTrace(), 'import api-client/handoff-ops');

    // 2. Fast CLI commands via bin/handoff.js never load heavy modules
    const cliCases = [
      { label: 'list', args: ['list', '--project', 'handoff'], expectStdout: /FEAT-059/ },
      { label: 'show', args: ['show', 'FEAT-059'], expectStdout: /FEAT-059 — Pre-MCP Foundation/ },
      {
        label: 'propose-create',
        args: ['propose-create', '--project', 'handoff', '--title', 'New Ticket'],
        expectStdout: /Submitted create proposal prop-1/,
      },
      {
        label: 'dispatch',
        args: ['dispatch', 'FEAT-059', '--action', 'plan', '--profile', 'fast'],
        expectStdout: /Queued plan session sess-99 for FEAT-059/,
      },
      {
        label: 'propose-dispatch',
        args: ['propose-dispatch', 'FEAT-059', '--action', 'orchestrate', '--pipeline-profile', 'thorough'],
        expectStdout: /Submitted dispatch proposal prop-1 for FEAT-059/,
      },
      {
        label: 'notify',
        args: ['notify', 'FEAT-059', 'Status note'],
        env: { HANDOFF_SESSION_ID: 'sess-caller-1' },
        expectStdout: /Sent peer note \(#12\) to FEAT-059/,
      },
      {
        label: 'status --json',
        args: ['status', '--json'],
        expectStdout: /"onlineRunners": 1/,
      },
    ];

    for (const tc of cliCases) {
      fs.writeFileSync(traceFile, '', 'utf8');
      const res = await execFileAsync(
        process.execPath,
        ['--import', traceScript, CLI_PATH, ...tc.args],
        {
          env: {
            ...process.env,
            HANDOFF_CONFIG_PATH: fakeConfigPath,
            HANDOFF_SERVER_URL: mockServerUrl,
            HANDOFF_RUNNER_TOKEN: 'tok-test',
            HANDOFF_MODULE_TRACE_FILE: traceFile,
            ...(tc.env || {}),
          },
        }
      );
      assert.match(res.stdout, tc.expectStdout, `Unexpected stdout for handoff ${tc.label}`);
      assertNoForbiddenModules(readTrace(), `bin/handoff.js ${tc.label}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-112: handoff-ops, CLI --profile/--pipeline-profile, and public/js/api.js forward pipelineProfile', async () => {
  const { api, calls } = createRecordingApi();

  await dispatchItem(api, {
    itemId: 'FEAT-112',
    action: 'orchestrate',
    pipelineProfile: 'fast',
  });
  assert.equal(calls.at(-1).apiPath, '/api/items/FEAT-112/dispatch');
  assert.equal(calls.at(-1).body.pipelineProfile, 'fast');

  await proposeDispatch(api, {
    targetItemId: 'FEAT-112',
    fromItemId: 'AGENT-HANDOFF',
    action: 'orchestrate',
    pipelineProfile: 'thorough',
  });
  assert.equal(calls.at(-1).apiPath, '/api/proposals');
  assert.equal(calls.at(-1).body.mode, 'dispatch');
  assert.equal(calls.at(-1).body.pipelineProfile, 'thorough');

  // Verify public/js/api.js exports dispatchItem and forwards pipelineProfile across endpoints
  const { api: webApi } = await import('../public/js/api.js');
  const seenFetches = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seenFetches.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await webApi.dispatchItem('FEAT-112', { action: 'orchestrate', pipelineProfile: 'fast' });
    assert.equal(seenFetches.at(-1).url, './api/items/FEAT-112/dispatch');
    assert.equal(seenFetches.at(-1).body.pipelineProfile, 'fast');

    await webApi.sendItemMessage('FEAT-112', { action: 'orchestrate', pipelineProfile: 'standard' });
    assert.equal(seenFetches.at(-1).url, './api/items/FEAT-112/messages');
    assert.equal(seenFetches.at(-1).body.pipelineProfile, 'standard');

    await webApi.approveProposal('prop-112', { pipelineProfile: 'thorough' });
    assert.equal(seenFetches.at(-1).url, './api/proposals/prop-112/approve');
    assert.equal(seenFetches.at(-1).body.pipelineProfile, 'thorough');
  } finally {
    globalThis.fetch = origFetch;
  }
});
