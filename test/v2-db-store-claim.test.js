import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DbStore } from '../src/core/db-store.js';
import { evaluatePermissionRequest } from '../src/core/permission-policy.js';
import { checkPrMergeReadiness, parseRepoOwnerSlug } from '../src/core/git-delivery.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

function createMockClaimPool({
  sessionRow,
  itemRow,
  projectRow,
  harnessSettings = null,
  modelSettings = null,
} = {}) {
  const queries = [];
  let currentSession = { ...sessionRow };

  const client = {
    async query(sql, params = []) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, params: Array.isArray(params) ? [...params] : [] });

      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [] };
      }
      if (/^SELECT pg_advisory_xact_lock\(/i.test(normalized)) {
        return { rows: [{ pg_advisory_xact_lock: '' }] };
      }
      if (/^SELECT s\.\* FROM agent_sessions s/i.test(normalized)) {
        return { rows: [{ ...currentSession }] };
      }
      if (/^SELECT a\.id, a\.item_id, a\.project_slug/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^SELECT id, project_slug, type, title, code_branch FROM items WHERE id = ANY\(\$1::text\[\]\)$/i.test(normalized)) {
        return {
          rows:
            Array.isArray(params[0]) && params[0].includes(itemRow.id)
              ? [
                  {
                    id: itemRow.id,
                    project_slug: itemRow.project_slug,
                    type: itemRow.type,
                    title: itemRow.title,
                    code_branch: itemRow.code_branch,
                  },
                ]
              : [],
        };
      }
      if (/^SELECT slug, default_branch FROM projects WHERE slug = ANY\(\$1::text\[\]\)$/i.test(normalized)) {
        return {
          rows:
            Array.isArray(params[0]) && params[0].includes(projectRow.slug)
              ? [{ slug: projectRow.slug, default_branch: projectRow.default_branch }]
              : [],
        };
      }
      if (/^INSERT INTO runners/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^UPDATE agent_sessions SET status = 'running'/i.test(normalized)) {
        currentSession = {
          ...currentSession,
          status: 'running',
          runner_id: params[1],
          cwd: params[2],
          started_at: new Date('2026-12-25T17:45:00Z'),
          updated_at: new Date('2026-12-25T17:45:00Z'),
        };
        return { rows: [{ ...currentSession }] };
      }
      if (/^SELECT \* FROM items WHERE id = \$1$/i.test(normalized)) {
        return { rows: params[0] === itemRow.id ? [{ ...itemRow }] : [] };
      }
      if (/^SELECT \* FROM projects WHERE slug = \$1$/i.test(normalized)) {
        // Reproduce real Postgres behavior: WHERE slug = NULL/undefined returns 0 rows
        return {
          rows:
            typeof params[0] === 'string' && params[0] === projectRow.slug ? [{ ...projectRow }] : [],
        };
      }
      if (/^SELECT \* FROM messages WHERE item_id = \$1/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^SELECT value FROM app_settings WHERE key = \$1$/i.test(normalized)) {
        if (params[0] === 'harness_settings' && harnessSettings) {
          return { rows: [{ value: harnessSettings }] };
        }
        if (params[0] === 'model_settings' && modelSettings) {
          return { rows: [{ value: modelSettings }] };
        }
        return { rows: [] };
      }
      if (/^UPDATE agent_sessions SET model = \$2/i.test(normalized)) {
        currentSession = {
          ...currentSession,
          model: params[1],
          metadata: JSON.parse(params[2]),
          reasoning_effort: params[3],
          updated_at: new Date('2026-12-25T17:45:01Z'),
        };
        return { rows: [{ ...currentSession }] };
      }
      throw new Error(`Unexpected SQL in mock pool: ${normalized}`);
    },
    release() {},
  };

  return {
    queries,
    pool: {
      async connect() {
        return client;
      },
      async query(sql, params) {
        return client.query(sql, params);
      },
    },
  };
}

test('BUG-006 SQL contract: DbStore.claimNextSession queries projects with session.project (not undefined) and returns project defaults', async () => {
  const now = new Date('2026-12-25T17:40:00Z');
  const { pool, queries } = createMockClaimPool({
    sessionRow: {
      id: 'sess-bug-006',
      item_id: 'BUG-006',
      project_slug: 'handoff',
      parent_session_id: null,
      runner_id: null,
      target_runner_id: '',
      harness: 'agy',
      external_session_id: '',
      agy_conversation_id: '',
      role: 'coordinator',
      model: '',
      reasoning_effort: '',
      action: 'orchestrate',
      user_message: 'dispatch',
      mode: 'auto',
      sandbox: false,
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      pid: null,
      exit_code: null,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
      num_turns: 0,
      duration_ms: 0,
      metadata: { delivery_policy: 'pr_approval' },
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    },
    itemRow: {
      id: 'BUG-006',
      project_slug: 'handoff',
      type: 'bug',
      title: 'Fix claimNextSession null project lookup',
      status: 'todo',
      priority: 'high',
      labels: ['bug'],
      author: 'user',
      code_branch: 'fix/bug-006',
      code_pr: '',
      chat_id: '',
      chat_model: '',
      chat_effort: '',
      chat_pref_harness: '',
      body: 'Fix null project lookup in DbStore.claimNextSession()',
      created_at: now,
      updated_at: now,
    },
    projectRow: {
      slug: 'handoff',
      name: 'Handoff',
      description: 'Handoff v2 workbench',
      repo: 'https://github.com/Breakpoint23/handoff',
      default_branch: 'v2',
      color: '#6366f1',
      default_harness: 'agy',
      default_model: 'gemini-3-pro',
      preferred_runner_id: '',
      created_at: now,
      updated_at: now,
    },
    harnessSettings: {
      defaultHarness: 'agy',
      defaultModel: '',
    },
    modelSettings: {
      byHarness: {
        agy: {
          effortByProject: {
            handoff: 'high',
          },
        },
      },
    },
  });

  const store = new DbStore(pool);
  const claimed = await store.claimNextSession({
    runnerId: 'runner-v2',
    projects: ['handoff'],
    harnesses: ['agy'],
    cwdByProject: { handoff: '/home/dev/github/handoff' },
  });

  assert.ok(claimed, 'claimNextSession must return a claimed payload');

  // Strict SQL contract: projects lookup must receive the real slug, never undefined
  const projectQuery = queries.find((q) => /^SELECT \* FROM projects WHERE slug = \$1$/i.test(q.sql));
  assert.ok(projectQuery, 'Must query projects table by slug');
  assert.deepEqual(projectQuery.params, ['handoff']);
  assert.notEqual(projectQuery.params[0], undefined);

  // Returned project & defaults must be populated
  assert.ok(claimed.project, 'claimed.project must NOT be null');
  assert.equal(claimed.project.slug, 'handoff');
  assert.equal(claimed.project.default_branch, 'v2');
  assert.equal(claimed.project.repo, 'https://github.com/Breakpoint23/handoff');
  assert.equal(claimed.project.default_harness, 'agy');
  assert.equal(claimed.project.default_model, 'gemini-3-pro');

  // Project-level model and effort defaults must resolve using claimed.project + session.project
  assert.equal(claimed.resolvedModels.model, 'gemini-3-pro');
  assert.equal(claimed.resolvedModels.source, 'project');
  assert.equal(claimed.resolvedModels.effort, 'high');
  assert.equal(claimed.resolvedModels.effortSource, 'project');
  assert.equal(claimed.session.model, 'gemini-3-pro');
  assert.equal(claimed.session.reasoning_effort, 'high');
  assert.equal(claimed.session.metadata.model_source, 'project');
  assert.equal(claimed.session.metadata.effort_source, 'project');
});

test('BUG-006 end-to-end delivery & readiness: claimed project.default_branch=v2 auto-allows gh pr create --base v2 and passes Readiness Check', async () => {
  const now = new Date('2026-12-25T17:42:00Z');
  const { pool } = createMockClaimPool({
    sessionRow: {
      id: 'sess-deliver-v2',
      item_id: 'BUG-006',
      project_slug: 'handoff',
      parent_session_id: null,
      runner_id: null,
      target_runner_id: '',
      harness: 'agy',
      external_session_id: '',
      agy_conversation_id: '',
      role: 'coordinator',
      model: '',
      reasoning_effort: '',
      action: 'orchestrate',
      user_message: 'dispatch',
      mode: 'auto',
      sandbox: false,
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      pid: null,
      exit_code: null,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
      num_turns: 0,
      duration_ms: 0,
      metadata: { delivery_policy: 'pr_approval' },
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    },
    itemRow: {
      id: 'BUG-006',
      project_slug: 'handoff',
      type: 'bug',
      title: 'Fix claimNextSession null project lookup',
      status: 'in_progress',
      priority: 'high',
      labels: ['bug'],
      author: 'user',
      code_branch: 'fix/bug-006',
      code_pr: '',
      chat_id: '',
      chat_model: '',
      chat_effort: '',
      chat_pref_harness: '',
      body: 'Body',
      created_at: now,
      updated_at: now,
    },
    projectRow: {
      slug: 'handoff',
      name: 'Handoff',
      description: '',
      repo: 'https://github.com/Breakpoint23/handoff',
      default_branch: 'v2',
      color: '#6366f1',
      default_harness: 'agy',
      default_model: '',
      preferred_runner_id: '',
      created_at: now,
      updated_at: now,
    },
  });

  const store = new DbStore(pool);
  const claimed = await store.claimNextSession({
    runnerId: 'runner-v2',
    cwdByProject: { handoff: '/home/dev/github/handoff' },
  });

  // Match runner.js deliveryContext construction from claimed.project
  const targetBranch =
    String(claimed.session?.metadata?.target_branch || claimed.project?.default_branch || 'main').trim() ||
    'main';
  assert.equal(targetBranch, 'v2');

  const deliveryContext = {
    approved: true,
    stageKey: 'stage-deliver',
    deliveryPolicy: 'pr_approval',
    targetBranch,
    sourceBranch: 'fix/bug-006',
    codePr: '',
    repoOwnerSlug: parseRepoOwnerSlug(claimed.project?.repo || ''),
  };
  assert.equal(deliveryContext.repoOwnerSlug, 'breakpoint23/handoff');

  const acpOptions = [
    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
  ];

  // 1. gh pr create --base v2 must auto-allow
  const allowDecision = evaluatePermissionRequest(
    {
      toolName: 'run_command',
      kind: 'execute',
      options: acpOptions,
      rawInput: {
        command: "gh pr create --base v2 --head fix/bug-006 --title 'BUG-006' --body 'Fix'",
      },
    },
    {
      isAgent: false,
      action: 'orchestrate',
      sandbox: false,
      readOnly: false,
      stageKey: 'stage-deliver',
      deliveryContext,
      cwd: '/home/dev/github/handoff',
    }
  );
  assert.equal(allowDecision.decision, 'allow');
  assert.equal(allowDecision.rule, 'delivery_approved_gh_pr_create');

  // 2. gh pr create --base main must be refused (delivery_base_mismatch)
  const mismatchDecision = evaluatePermissionRequest(
    {
      toolName: 'run_command',
      kind: 'execute',
      options: acpOptions,
      rawInput: {
        command: "gh pr create --base main --head fix/bug-006 --title 'BUG-006' --body 'Fix'",
      },
    },
    {
      isAgent: false,
      action: 'orchestrate',
      sandbox: false,
      readOnly: false,
      stageKey: 'stage-deliver',
      deliveryContext,
      cwd: '/home/dev/github/handoff',
    }
  );
  assert.equal(mismatchDecision.decision, 'ask');
  assert.equal(mismatchDecision.rule, 'delivery_base_mismatch');

  // 3. PR/Merge Readiness Check passes with targetBranch='v2' and fails if wrongly fallen back to 'main'
  const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
  const mockExecFn = (cmd, args) => {
    if (cmd === 'git' && args[0] === 'status') return { ok: true, stdout: '', stderr: '' };
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { ok: true, stdout: 'fix/bug-006\n', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { ok: true, stdout: `${headSha}\n`, stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--short') {
      return { ok: true, stdout: `${headSha.slice(0, 7)}\n`, stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--verify') {
      return { ok: true, stdout: `${headSha}\n`, stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      return {
        ok: true,
        stdout: JSON.stringify({
          url: 'https://github.com/Breakpoint23/handoff/pull/15',
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          headRefName: 'fix/bug-006',
          baseRefName: 'v2',
          headRefOid: headSha,
        }),
        stderr: '',
      };
    }
    return { ok: false, stdout: '', stderr: `Unexpected command: ${cmd} ${args.join(' ')}` };
  };

  const readinessOk = await checkPrMergeReadiness({
    cwd: '/home/dev/github/handoff',
    targetBranch: claimed.project.default_branch,
    sourceBranch: 'fix/bug-006',
    prUrl: 'https://github.com/Breakpoint23/handoff/pull/15',
    reviewerVerdict: 'APPROVE',
    reviewEnabled: true,
    ghAvailable: true,
    execFn: mockExecFn,
  });
  assert.equal(readinessOk.ready, true, `Expected readiness OK, got: ${readinessOk.summary}`);
  assert.equal(readinessOk.checks.prOpenAndMergeable, true);

  const readinessMainFallback = await checkPrMergeReadiness({
    cwd: '/home/dev/github/handoff',
    targetBranch: 'main',
    sourceBranch: 'fix/bug-006',
    prUrl: 'https://github.com/Breakpoint23/handoff/pull/15',
    reviewerVerdict: 'APPROVE',
    reviewEnabled: true,
    ghAvailable: true,
    execFn: mockExecFn,
  });
  assert.equal(readinessMainFallback.ready, false);
  assert.ok(
    readinessMainFallback.failures.some((f) => /base branch is "v2", expected "main"/i.test(f)),
    `Expected base branch mismatch failure, got: ${readinessMainFallback.failures.join('; ')}`
  );
});

test('BUG-006 runner loop integration: project.default_branch=v2 flows into HANDOFF_DEFAULT_BRANCH and runner prompt', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-v2-branch',
  });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug-006-runner-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      repo: 'https://github.com/Breakpoint23/handoff',
      default_branch: 'v2',
    });
    const item = await store.createItem({
      project: 'handoff',
      type: 'bug',
      title: 'Verify default_branch=v2 in runner',
      status: 'todo',
    });
    await store.enqueueSession({
      itemId: item.id,
      action: 'work',
      harness: 'claude',
      userMessage: 'Implement fix targeting v2',
    });

    let capturedEnv = null;
    let capturedPrompt = '';

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-v2-branch',
        runnerId: 'runner-v2-test',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'claude',
        installedIds: ['claude'],
        harnesses: createDefaultHarnessRegistry()
          .getStaticCatalog()
          .map((h) => ({ ...h, installed: true, authenticated: true })),
      }),
      detectGhFn: async () => ({ installed: true, authenticated: true, version: '2.50' }),
      spawnFn: async (opts) => {
        capturedEnv = opts.env;
        const pIdx = Array.isArray(opts.args) ? opts.args.indexOf('-p') : -1;
        capturedPrompt = String(
          opts.prompt || (pIdx !== -1 ? opts.args[pIdx + 1] : '') || opts.stdin || ''
        );
        return {
          ok: true,
          code: 0,
          externalSessionId: 'v2-runner-sess-1',
          response: 'Completed fix targeting v2.',
          numTurns: 1,
          durationMs: 25,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.ok(capturedEnv, 'spawnFn must receive run env');
    assert.equal(capturedEnv.HANDOFF_DEFAULT_BRANCH, 'v2');
    assert.match(capturedPrompt, /Default branch:\s*v2/i);
    assert.doesNotMatch(capturedPrompt, /Default branch:\s*main\b/i);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
