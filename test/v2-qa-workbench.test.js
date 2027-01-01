import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import { DbStore } from '../src/core/db-store.js';
import { dispatchBugHunt } from '../src/core/handoff-ops.js';
import { buildBugHuntPrompt, QA_LENSES } from '../src/core/qa/prompts.js';
import { runBugHuntSession } from '../src/core/qa/bug-hunt-runner.js';
import { runCrossHarnessOrchestration } from '../src/core/cross-harness-orchestrator.js';
import {
  collectProjectQaSnapshot,
  createQaSnapshotSyncer,
} from '../src/core/qa/snapshot-sync.js';
import {
  QA_TREE_APPLY_MODES,
  computeQaFindingFingerprint,
  normalizeQaTelemetryPayload,
  validateDeepenModuleTarget,
  buildQaTreeApplyTicket,
} from '../src/core/qa/workbench.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { hashPassword } from '../src/core/auth.js';

const V2_MANIFEST = {
  schemaVersion: 2,
  runtime: {
    adapter: 'node-http',
    entry: 'src/server.js',
    portEnvVar: 'PORT',
    hostEnvVar: 'HOST',
  },
  readiness: { method: 'GET', path: '/api/health', expectedStatus: [200], timeoutMs: 5000, intervalMs: 100 },
  tempDataEnvVar: 'APP_DATA_DIR',
  env: {},
  surfaces: {
    uiRoutes: ['/login', '/billing'],
    apiSpecPath: '',
    criticalJourneys: [
      {
        name: 'Auth: Login',
        route: '/login',
        severity: 'blocker',
        assertions: ['Valid credentials create a session cookie'],
      },
      {
        name: 'Billing: Checkout',
        route: '/billing',
        severity: 'blocker',
        assertions: ['Checkout displays invoice summary'],
      },
    ],
    intendedBehaviors: ['Rate limiter intentionally returns 429 after 10 bad logins'],
    stubbedCapabilities: ['Stripe webhook calls are stubbed in QA sandbox'],
    notTestable: ['External email delivery'],
  },
  tree: {
    modules: [
      {
        id: 'auth',
        name: 'Authentication',
        risk: 'high',
        codePaths: ['src/auth'],
        routes: ['/login'],
        lenses: ['api-auth-sse-fuzzer'],
        features: [
          {
            id: 'login',
            name: 'Login',
            route: '/login',
            risk: 'high',
            behaviors: [
              {
                id: 'valid-login',
                title: 'Valid credentials create a session cookie',
                kind: 'assertion',
                partition: 'happy',
                severity: 'blocker',
                risk: 'high',
                route: '/login',
              },
            ],
          },
        ],
      },
      {
        id: 'billing',
        name: 'Billing',
        risk: 'medium',
        codePaths: ['src/billing'],
        routes: ['/billing'],
        lenses: ['ui-theme-console-csp'],
        features: [
          {
            id: 'checkout',
            name: 'Checkout',
            route: '/billing',
            risk: 'medium',
            behaviors: [
              {
                id: 'invoice-summary',
                title: 'Checkout displays invoice summary',
                kind: 'assertion',
                partition: 'happy',
                severity: 'blocker',
                risk: 'medium',
                route: '/billing',
              },
            ],
          },
        ],
      },
    ],
  },
  mcpServers: [],
  plugins: ['smoke', 'http-probe'],
};

function createFakeAcpRegistry(turnHandler) {
  const base = createDefaultHarnessRegistry();
  const agy = base.get('agy');
  const fakeAgy = {
    ...agy,
    id: 'agy',
    transports: ['acp'],
    defaultTransport: 'acp',
    runTurn: turnHandler,
  };
  return {
    has: (id) => id === 'agy',
    get: (id) => (id === 'agy' ? fakeAgy : null),
    list: () => [fakeAgy],
  };
}

function makeTempGitRepo(prefix = 'handoff-qa-snap-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'qa-test@handoff.local');
  git('config', 'user.name', 'QA Test');
  return { dir, git };
}

test('FEAT-095 migration 011_qa_workbench.sql is idempotent and declares all 4 QA tables, FKs, and indexes', () => {
  const sql = fs.readFileSync(
    path.resolve('src/db/migrations/011_qa_workbench.sql'),
    'utf8'
  );
  for (const table of ['qa_runs', 'qa_project_state', 'qa_findings', 'qa_tree_comments']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, 'i'));
  }
  const cascadeMatches = sql.match(/REFERENCES projects\(slug\) ON UPDATE CASCADE ON DELETE CASCADE/g) || [];
  assert.equal(cascadeMatches.length, 4, 'All 4 QA tables must cascade delete/update from projects(slug)');
  assert.match(sql, /UNIQUE\s*\(project_slug,\s*fingerprint\)/i);
  assert.match(sql, /last_qa_run_id UUID REFERENCES qa_runs\(id\) ON DELETE SET NULL/i);
  assert.match(sql, /apply_item_id TEXT REFERENCES items\(id\) ON DELETE SET NULL/i);
  assert.match(sql, /idx_qa_tree_comments_apply_item/i);
  assert.match(sql, /idx_qa_tree_comments_apply_proposal/i);

  // Verify src/routes/qa.js stays 100% Docker-safe (zero fs or child_process imports)
  const qaRouteSrc = fs.readFileSync(path.resolve('src/routes/qa.js'), 'utf8');
  assert.doesNotMatch(qaRouteSrc, /from\s+['"]node:fs['"]|from\s+['"]fs['"]|child_process/);
});

test('FEAT-095 store parity (MemoryDbStore): fingerprint deduplication, default-branch SHA isolation, and deleteProject cascade', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo', default_branch: 'v2' });

  // 1. Bug hunt finishing BEFORE first snapshot sync still upserts qa_project_state & advances last_qa_sha
  const agentItem = await store.ensureProjectAgent('demo');
  const fullRun = await store.recordQaRunFromSession({
    session: { id: '11111111-1111-4111-8111-111111111111', project: 'demo', item_id: agentItem.id, status: 'completed' },
    item: agentItem,
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaSummary: 'Found login 500 error',
      qaHeadSha: 'aaaa1111111',
      qaBranch: 'v2',
      qaScopeModuleIds: [],
      qaLenses: ['api-auth-sse-fuzzer'],
      qaObservedTools: ['qa_http_probe'],
      qaCounts: { total: 1, blockers: 1, inconveniences: 0, silenced: 0 },
      qaBlockers: [
        {
          title: 'Login endpoint returns 500',
          tool: 'qa_http_probe',
          route: '/login',
          evidence: 'POST /login returned HTTP 500',
          repro: 'POST /login with empty JSON body',
          moduleId: 'auth',
          featureId: 'login',
          nodeId: 'auth/login/valid-login',
        },
      ],
      qaInconveniences: [],
    },
  });

  assert.ok(fullRun?.run);
  assert.equal(fullRun.findings.length, 1);
  assert.equal(fullRun.findings[0].repro, 'POST /login with empty JSON body');
  assert.equal(fullRun.findings[0].module_id, 'auth');
  assert.equal(fullRun.findings[0].node_id, 'auth/login/valid-login');
  assert.equal(fullRun.state.last_qa_sha, 'aaaa1111111');
  assert.deepEqual(fullRun.state.module_qa_shas, {});
  assert.equal(fullRun.state.last_qa_run_id, fullRun.run.id);

  // 2. SKIPPED verdict must NOT persist a qa_runs row or change SHAs
  const skippedRes = await store.recordQaRunFromSession({
    session: { id: '22222222-2222-4222-8222-222222222222', project: 'demo', item_id: agentItem.id, status: 'completed' },
    orchestration: { qaMode: 'stage_qa', qaVerdict: 'SKIPPED' },
  });
  assert.equal(skippedRes, null);

  // 3. Failed/ERROR bug_hunt must persist run but NEVER advance last_qa_sha
  await store.recordQaRunFromSession({
    session: { id: '33333333-3333-4333-8333-333333333333', project: 'demo', item_id: agentItem.id, status: 'failed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'ERROR',
      qaHeadSha: 'bbbb2222222',
      qaBranch: 'v2',
      qaScopeModuleIds: [],
    },
  });
  assert.equal((await store.getQaProjectState('demo')).last_qa_sha, 'aaaa1111111');

  // 4. Module-scoped default-branch bug_hunt preserves last_qa_sha and updates ONLY module_qa_shas[auth]
  await store.upsertQaProjectSnapshots('runner-1', [
    {
      projectSlug: 'demo',
      headSha: 'cccc3333333',
      defaultBranch: 'v2',
      manifestPresent: true,
      manifestValid: true,
      schemaVersion: 2,
      detectedAdapter: 'node-http',
      treeSnapshot: { modules: V2_MANIFEST.tree.modules },
      changedPathsByModule: { auth: ['src/auth/login.js'], billing: ['src/billing/pay.js'] },
      staleUnknownBase: false,
    },
  ]);
  const modRun = await store.recordQaRunFromSession({
    session: { id: '44444444-4444-4444-8444-444444444444', project: 'demo', item_id: agentItem.id, status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'cccc3333333',
      qaBranch: 'v2',
      qaScopeModuleIds: ['auth'],
      qaLenses: ['api-auth-sse-fuzzer'],
    },
  });
  assert.equal(modRun.state.last_qa_sha, 'aaaa1111111', 'Module sweep must preserve global last_qa_sha');
  assert.equal(modRun.state.module_qa_shas.auth, 'cccc3333333');
  assert.deepEqual(modRun.state.changed_paths_by_module.auth, []);
  assert.deepEqual(modRun.state.changed_paths_by_module.billing, ['src/billing/pay.js']);

  // 5. Feature-branch stage_qa persists run & deduplicates finding, NEVER overwrites last_qa_sha / module_qa_shas
  const featItem = await store.createItem({
    project: 'demo',
    type: 'feature',
    title: 'Feature work',
    code_branch: 'feat/new-auth',
  });
  // Mark existing finding as reverify_requested first to verify repeat detection reopens it
  await store.triageQaFinding('demo', fullRun.findings[0].id, {
    action: 'reverify',
    qaPluginsEnabled: true,
  });
  assert.equal((await store.listQaFindings('demo'))[0].status, 'reverify_requested');

  const stageQaRes = await store.recordQaRunFromSession({
    session: { id: '55555555-5555-4555-8555-555555555555', project: 'demo', item_id: featItem.id, status: 'completed' },
    item: featItem,
    orchestration: {
      qaMode: 'stage_qa',
      qaVerdict: 'FAIL',
      qaHeadSha: 'dddd4444444',
      qaBranch: 'feat/new-auth',
      qaScopeModuleIds: ['auth'],
      qaBlockers: [
        {
          title: 'Login endpoint returns 500',
          tool: 'qa_http_probe',
          route: '/login',
          evidence: 'Updated evidence from stage-qa',
          repro: 'Updated repro steps',
          moduleId: 'auth',
          featureId: 'login',
          nodeId: 'auth/login/valid-login',
        },
      ],
    },
  });
  assert.equal(stageQaRes.state.last_qa_sha, 'aaaa1111111', 'stage_qa must never corrupt last_qa_sha');
  assert.equal(stageQaRes.state.module_qa_shas.auth, 'cccc3333333', 'stage_qa must never corrupt module_qa_shas');
  const findingsAfter = await store.listQaFindings('demo');
  assert.equal(findingsAfter.length, 1, 'Duplicate fingerprint must upsert instead of creating second row');
  assert.equal(findingsAfter[0].status, 'open', 'Reproduced reverify_requested finding must reopen to open');
  assert.equal(findingsAfter[0].evidence, 'Updated evidence from stage-qa');

  // Dismissed finding stays dismissed when seen again
  await store.triageQaFinding('demo', findingsAfter[0].id, { action: 'dismiss', note: 'Known wonky env' });
  await store.recordQaRunFromSession({
    session: { id: '66666666-6666-4666-8666-666666666666', project: 'demo', item_id: featItem.id, status: 'completed' },
    item: featItem,
    orchestration: {
      qaMode: 'stage_qa',
      qaVerdict: 'FAIL',
      qaHeadSha: 'eeee5555555',
      qaBranch: 'feat/new-auth',
      qaBlockers: [
        {
          title: 'Login endpoint returns 500',
          tool: 'qa_http_probe',
          route: '/login',
          evidence: 'Seen again',
          moduleId: 'auth',
          featureId: 'login',
          nodeId: 'auth/login/valid-login',
        },
      ],
    },
  });
  assert.equal((await store.listQaFindings('demo'))[0].status, 'dismissed');

  // 6. deleteProject cascades QA tables cleanly once non-agent items are removed
  await store.deleteItem(featItem.id);
  await store.createQaTreeComment('demo', { nodeId: 'auth', comment: 'Add SSO check' });
  await store.deleteProject('demo');
  assert.equal(await store.getQaProjectState('demo'), null);
  assert.equal((await store.listQaRuns('demo')).length, 0);
  assert.equal((await store.listQaFindings('demo')).length, 0);
  assert.equal((await store.listQaTreeComments('demo')).length, 0);
});

test('FEAT-095 race-free qa_tree_comments lifecycle across apply, concurrent comment, approve, autoClose, reject, wont_fix, and delete', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Alpha', slug: 'alpha', default_branch: 'main' });

  // Path A: Direct item apply + concurrent comment + merge autoCloseMergedItems -> applied with applied_session_id
  const c1 = await store.createQaTreeComment('alpha', {
    nodeId: 'auth/login',
    nodePath: 'Authentication / Login',
    comment: 'Add boundary assertion for locked accounts',
  });
  const c2 = await store.createQaTreeComment('alpha', {
    nodeId: 'billing',
    nodePath: 'Billing',
    comment: 'Cover empty cart state',
  });

  const apply1 = await store.applyQaTreeChange('alpha', {
    mode: 'apply_comments',
    commentIds: [c1.id],
    dispatchNow: true,
    author: 'operator',
  });
  assert.equal(apply1.mode, 'item');
  assert.ok(apply1.item);
  assert.ok(apply1.session);
  assert.equal(apply1.session.action, 'orchestrate');
  assert.equal(apply1.session.metadata.delivery_policy, 'pr_approval');
  assert.equal(apply1.comments.length, 1);
  assert.equal(apply1.comments[0].status, 'applying');
  assert.equal(apply1.comments[0].apply_item_id, apply1.item.id);

  // Concurrent comment created while apply1 is in-flight stays open
  const cConcurrent = await store.createQaTreeComment('alpha', {
    nodeId: 'auth',
    comment: 'New comment added during in-flight PR',
  });
  assert.equal(cConcurrent.status, 'open');
  assert.equal(cConcurrent.apply_item_id, null);

  // Deleting an applying comment fails with 409; re-applying an applying comment fails with 409
  await assert.rejects(
    () => store.deleteQaTreeComment('alpha', c1.id),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => store.applyQaTreeChange('alpha', { mode: 'apply_comments', commentIds: [c1.id] }),
    (err) => err.status === 409
  );

  // Merge auto-close transitions ONLY c1 -> applied (with applied_session_id), leaving c2 & cConcurrent open
  const mergeSess = await store.enqueueSession({
    itemId: apply1.item.id,
    action: 'merge',
    message: 'Merge tree update',
    metadata: { source_branch: 'feat/qa-tree', target_branch: 'main' },
  });
  const closeRes = await store.autoCloseMergedItems({
    sessionId: mergeSess.session.id,
    note: 'Merged cleanly',
  });
  assert.equal(closeRes.closedItems.length, 1);

  const afterClose = new Map((await store.listQaTreeComments('alpha')).map((c) => [c.id, c]));
  assert.equal(afterClose.get(c1.id).status, 'applied');
  assert.equal(afterClose.get(c1.id).applied_session_id, mergeSess.session.id);
  assert.equal(afterClose.get(c2.id).status, 'open');
  assert.equal(afterClose.get(cConcurrent.id).status, 'open');

  // Path B: Proposal flow -> approve promotes apply_proposal_id -> apply_item_id; wont_fix reverts to open
  const applyProp = await store.applyQaTreeChange('alpha', {
    mode: 'apply_comments',
    commentIds: [c2.id],
    createProposalOnly: true,
  });
  assert.equal(applyProp.mode, 'proposal');
  assert.ok(applyProp.proposal);
  assert.equal(applyProp.comments[0].status, 'applying');
  assert.equal(applyProp.comments[0].apply_proposal_id, applyProp.proposal.id);
  assert.equal(applyProp.comments[0].apply_item_id, null);

  const approved = await store.approveProposal(applyProp.proposal.id, { author: 'operator' });
  assert.ok(approved.item);
  const c2Promoted = (await store.listQaTreeComments('alpha')).find((c) => c.id === c2.id);
  assert.equal(c2Promoted.status, 'applying');
  assert.equal(c2Promoted.apply_item_id, approved.item.id);

  // Marking item wont_fix reverts c2 back to open
  await store.updateItem(approved.item.id, { status: 'wont_fix' });
  const c2RevertedWontFix = (await store.listQaTreeComments('alpha')).find((c) => c.id === c2.id);
  assert.equal(c2RevertedWontFix.status, 'open');
  assert.equal(c2RevertedWontFix.apply_item_id, null);
  assert.equal(c2RevertedWontFix.apply_proposal_id, null);

  // Path C: Rejecting a create proposal reverts bound applying comment back to open
  const applyProp2 = await store.applyQaTreeChange('alpha', {
    mode: 'apply_comments',
    commentIds: [c2.id],
    createProposalOnly: true,
  });
  await store.rejectProposal(applyProp2.proposal.id, { note: 'Not needed yet' });
  const c2AfterReject = (await store.listQaTreeComments('alpha')).find((c) => c.id === c2.id);
  assert.equal(c2AfterReject.status, 'open');
  assert.equal(c2AfterReject.apply_proposal_id, null);

  // Path D: Deleting an apply item reverts bound applying comment back to open
  const applyDel = await store.applyQaTreeChange('alpha', {
    mode: 'apply_comments',
    commentIds: [c2.id],
    dispatchNow: false,
  });
  await store.deleteItem(applyDel.item.id);
  const c2AfterDelete = (await store.listQaTreeComments('alpha')).find((c) => c.id === c2.id);
  assert.equal(c2AfterDelete.status, 'open');
  assert.equal(c2AfterDelete.apply_item_id, null);
});

test('FEAT-095 DbStore SQL contract covers QA snapshot upsert, run persistence, FOR UPDATE apply, and comment lifecycle queries', async () => {
  const executed = [];
  const commentUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const propUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const fakeClient = {
    async query(sql, params = []) {
      const norm = String(sql || '').replace(/\s+/g, ' ').trim();
      executed.push({ sql: norm, params: [...params] });

      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('SELECT * FROM projects WHERE slug = $1')) {
        return {
          rows: [{ slug: 'alpha', name: 'Alpha', default_branch: 'main', repo: '', color: '#6366f1' }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT slug, default_branch FROM projects')) {
        return { rows: [{ slug: 'alpha', default_branch: 'main' }], rowCount: 1 };
      }
      if (norm.startsWith('SELECT * FROM qa_project_state WHERE project_slug = $1')) {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('INSERT INTO qa_project_state')) {
        return {
          rows: [
            {
              project_slug: params[0],
              runner_id: 'runner-1',
              head_sha: 'abc1234',
              default_branch: 'main',
              manifest_present: true,
              manifest_valid: true,
              schema_version: 2,
              detected_adapter: 'node-http',
              manifest_errors: [],
              dangling_code_paths: [],
              tree_snapshot: {},
              changed_paths_by_module: {},
              stale_unknown_base: false,
              last_qa_sha: params[2] || '',
              module_qa_shas: {},
              last_qa_run_id: null,
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT * FROM qa_tree_comments WHERE project_slug = $1')) {
        return {
          rows: [
            {
              id: commentUuid,
              project_slug: 'alpha',
              node_id: 'auth',
              node_path: 'Auth',
              comment: 'Tighten boundary test',
              status: 'open',
              apply_item_id: null,
              apply_proposal_id: null,
              applied_session_id: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (
        norm.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)') ||
        (norm.startsWith('SELECT i.*') && norm.includes('FROM items i'))
      ) {
        return {
          rows: [
            {
              id: params[0] === 'FEAT-001' ? 'FEAT-001' : 'AGENT-ALPHA',
              project_slug: 'alpha',
              type: params[0] === 'FEAT-001' ? 'feature' : 'agent',
              title: 'Alpha Item',
              status: 'todo',
              priority: 'medium',
              labels: [],
              author: 'user',
              body: '',
              code_branch: '',
              code_pr: '',
              chat_id: '',
              chat_harness: '',
              chat_pref_harness: '',
              chat_model: '',
              chat_effort: '',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('INSERT INTO messages')) {
        return { rows: [{ id: 1, item_id: params[0], content: params[4], metadata: {}, created_at: new Date() }], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO proposals')) {
        return {
          rows: [
            {
              id: propUuid,
              item_id: params[1],
              session_id: null,
              message_id: 1,
              mode: 'create',
              title: params[5],
              summary: params[6],
              author: params[7],
              payload: JSON.parse(params[8]),
              status: 'pending',
              decision_note: '',
              created_at: new Date(),
              resolved_at: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('UPDATE qa_tree_comments')) {
        return {
          rows: [
            {
              id: commentUuid,
              project_slug: 'alpha',
              node_id: 'auth',
              node_path: 'Auth',
              comment: 'Tighten boundary test',
              status: 'applying',
              apply_item_id: null,
              apply_proposal_id: propUuid,
              applied_session_id: null,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('DELETE FROM items WHERE LOWER(id) = LOWER($1)')) {
        return { rows: [{ id: params[0] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const db = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });

  // 1. Atomic applyQaTreeChange(mode: 'apply_comments', createProposalOnly: true) uses FOR UPDATE
  const applyRes = await db.applyQaTreeChange('alpha', {
    mode: 'apply_comments',
    commentIds: [commentUuid],
    createProposalOnly: true,
  });
  assert.equal(applyRes.mode, 'proposal');
  assert.equal(applyRes.comments[0].status, 'applying');
  assert.ok(
    executed.some((q) => q.sql.includes('FROM qa_tree_comments') && q.sql.includes('FOR UPDATE')),
    'applyQaTreeChange must lock candidate open comments with FOR UPDATE'
  );
  assert.ok(
    executed.some((q) => q.sql.startsWith("UPDATE qa_tree_comments SET status = 'applying', apply_proposal_id = $2")),
    'applyQaTreeChange must bind locked comments to apply_proposal_id'
  );

  // 2. deleteItem reverts applying comments BEFORE DELETE FROM items inside a transaction
  executed.length = 0;
  await db.deleteItem('FEAT-001');
  const revertIdx = executed.findIndex((q) =>
    q.sql.includes("UPDATE qa_tree_comments SET status = 'open', apply_item_id = NULL")
  );
  const deleteIdx = executed.findIndex((q) => q.sql.startsWith('DELETE FROM items'));
  assert.ok(revertIdx !== -1 && deleteIdx !== -1 && revertIdx < deleteIdx, 'Must revert applying comments before DELETE FROM items');
});

test('FEAT-095 module-scoped bug-hunt prompt, handoff-ops, and unified bug-hunt + stage-qa telemetry (capturing SHA pre-fix)', async () => {
  // 1. Prompt filtering preserves global guardrails while scoping routes & journeys to selected module
  const prompt = buildBugHuntPrompt({
    project: { slug: 'demo', name: 'Demo' },
    session: { id: 'sess-1' },
    manifest: V2_MANIFEST,
    sandbox: { url: 'http://127.0.0.1:4111', adapter: 'node-http' },
    moduleIds: ['auth'],
    lenses: ['api-auth-sse-fuzzer'],
  });
  assert.match(prompt, /Scoped Functionality Tree Modules/);
  assert.match(prompt, /`\/login`/);
  assert.doesNotMatch(prompt, /Checkout displays invoice summary/);
  assert.match(prompt, /Rate limiter intentionally returns 429/);
  assert.match(prompt, /Stripe webhook calls are stubbed/);
  assert.match(prompt, /External email delivery/);
  assert.match(prompt, /API \/ Auth \/ SSE Boundary Fuzzer/);
  assert.doesNotMatch(prompt, /UI \/ Theme \/ Console \/ CSP Critic/);

  // 2. dispatchBugHunt forwards qa_modules and qa_lenses in metadata
  let capturedBody = null;
  const fakeApi = {
    request: async (_p, opts) => {
      capturedBody = opts.body;
      return { session: { id: 's-1' }, item: { id: 'AGENT-DEMO' } };
    },
  };
  await dispatchBugHunt(fakeApi, {
    projectSlug: 'demo',
    modules: ['auth', 'billing', 'auth'],
    lenses: 'api-auth-sse-fuzzer',
  });
  assert.deepEqual(capturedBody.metadata, {
    qa_mode: 'bug-hunt',
    qa_modules: ['auth', 'billing'],
    qa_lenses: ['api-auth-sse-fuzzer'],
  });

  // 3. runBugHuntSession emits unified telemetry with repro + moduleId/featureId/nodeId
  const bugHuntRegistry = createFakeAcpRegistry(async (opts) => {
    opts.onEvents?.([
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'handoff-qa__qa_http_probe',
        metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/login' } },
      },
    ]);
    return {
      ok: true,
      code: 0,
      response: [
        'Verified login issue.',
        '```qa-verdict',
        JSON.stringify({
          verdict: 'FAIL',
          summary: 'Login returns 500 on empty body.',
          executedJourneys: ['Auth: Login'],
          findings: [
            {
              title: 'Login 500 on empty JSON',
              tier: 'blocker',
              tool: 'qa_http_probe',
              route: '/login',
              moduleId: 'auth',
              featureId: 'login',
              nodeId: 'auth/login/valid-login',
              evidence: 'qa_http_probe POST /login -> HTTP 500 Internal Server Error',
              repro: 'curl -X POST http://127.0.0.1/login -d "{}"',
            },
          ],
        }),
        '```',
      ].join('\n'),
    };
  });

  const bhRes = await runBugHuntSession({
    session: {
      id: 'sess-bh-1',
      project: 'demo',
      harness: 'agy',
      metadata: { qa_mode: 'bug-hunt', qa_modules: ['auth'], qa_lenses: ['api-auth-sse-fuzzer'] },
    },
    item: { id: 'AGENT-DEMO', project: 'demo', type: 'agent' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    registry: bugHuntRegistry,
    harnessDetectionCache: { installedIds: ['agy'] },
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: V2_MANIFEST }),
    bootQaSandboxFn: async () => ({ url: 'http://127.0.0.1:4123', adapter: 'node-http', teardown: async () => {} }),
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
    execFileSyncFn: (_cmd, args) => (args[1] === 'HEAD' ? 'deadbeef1234' : 'v2'),
  });

  assert.equal(bhRes.ok, true);
  assert.equal(bhRes.orchestrationMeta.qaMode, 'bug_hunt');
  assert.equal(bhRes.orchestrationMeta.qaVerdict, 'FAIL');
  assert.equal(bhRes.orchestrationMeta.qaSummary, 'Login returns 500 on empty body.');
  assert.equal(bhRes.orchestrationMeta.qaHeadSha, 'deadbeef1234');
  assert.equal(bhRes.orchestrationMeta.qaBranch, 'v2');
  assert.deepEqual(bhRes.orchestrationMeta.qaScopeModuleIds, ['auth']);
  assert.deepEqual(bhRes.orchestrationMeta.qaLenses, ['api-auth-sse-fuzzer']);
  assert.equal(bhRes.orchestrationMeta.qaBlockers.length, 1);
  assert.equal(bhRes.orchestrationMeta.qaBlockers[0].repro, 'curl -X POST http://127.0.0.1/login -d "{}"');
  assert.equal(bhRes.orchestrationMeta.qaBlockers[0].nodeId, 'auth/login/valid-login');

  // 4. runCrossHarnessOrchestration emits unified stage_qa telemetry AND captures qaHeadSha BEFORE stage-qa-fix-1
  let currentSha = 'sha-before-qa-fix';
  const orchRegistry = createFakeAcpRegistry(async (opts) => {
    const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || '';
    if (stage === 'stage-review') {
      return { ok: true, code: 0, response: 'APPROVE' };
    }
    if (stage === 'stage-qa') {
      opts.onEvents?.([
        {
          type: 'message',
          kind: 'tool_call',
          senderName: 'handoff-qa__qa_http_probe',
          metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/login' } },
        },
      ]);
      return {
        ok: true,
        code: 0,
        response: [
          '```qa-verdict',
          JSON.stringify({
            verdict: 'FAIL',
            summary: 'Stage QA caught auth regression.',
            executedJourneys: ['Auth: Login'],
            findings: [
              {
                title: 'Auth cookie missing HttpOnly',
                tier: 'blocker',
                tool: 'qa_http_probe',
                route: '/login',
                moduleId: 'auth',
                featureId: 'login',
                nodeId: 'auth/login/valid-login',
                evidence: 'Set-Cookie header omitted HttpOnly flag on POST /login',
                repro: 'POST /login with demo credentials',
              },
            ],
          }),
          '```',
        ].join('\n'),
      };
    }
    if (stage === 'stage-qa-fix-1') {
      currentSha = 'sha-after-qa-fix';
      return { ok: true, code: 0, response: 'Fixed HttpOnly cookie flag and committed locally.' };
    }
    return { ok: true, code: 0, response: `Completed ${stage}` };
  });

  const stageTarget = {
    harness: 'agy',
    model: 'test-model',
    transport: 'acp',
    command: 'agy',
    adapter: orchRegistry.get('agy'),
    enabled: true,
  };
  const orchRes = await runCrossHarnessOrchestration({
    pipeline: {
      engine: 'runner',
      maxReviewCycles: 1,
      stages: {
        plan: { ...stageTarget, enabled: false },
        explore: { ...stageTarget, enabled: false },
        implement: stageTarget,
        review: stageTarget,
        qa: stageTarget,
      },
    },
    session: {
      id: 'sess-orch-1',
      item_id: 'FEAT-095',
      project: 'demo',
      harness: 'agy',
      action: 'orchestrate',
      metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
    },
    item: { id: 'FEAT-095', project: 'demo', title: 'Auth update', body: 'Plan exists\n#### Proposed Plan\n1. Do it' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    inspectRepoStateFn: async () => ({ branch: 'feat/auth-fix', headSha: currentSha, prUrl: '' }),
    collectGitDiffPathsFn: () => ({ ok: true, paths: ['src/auth/login.js'] }),
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: V2_MANIFEST }),
    bootQaSandboxFn: async () => ({ url: 'http://127.0.0.1:4124', adapter: 'node-http', teardown: async () => {} }),
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
    runVerificationGateFn: async () => ({
      status: 'skipped',
      ok: true,
      passed: false,
      skipped: true,
      skippedReason: 'stubbed in QA workbench test',
      results: [],
      matchedAcceptanceIds: [],
      unmatchedAcceptanceIds: [],
      evidenceMarkdown: '',
    }),
  });

  assert.equal(orchRes.ok, true);
  assert.equal(orchRes.orchestrationMeta.qaMode, 'stage_qa');
  assert.equal(orchRes.orchestrationMeta.qaVerdict, 'FAIL');
  assert.equal(orchRes.orchestrationMeta.qaHeadSha, 'sha-before-qa-fix', 'Must capture SHA before stage-qa-fix-1 mutates commits');
  assert.equal(orchRes.orchestrationMeta.qaBranch, 'feat/auth-fix');
  assert.deepEqual(orchRes.orchestrationMeta.qaScopeModuleIds, ['auth']);
  assert.equal(orchRes.orchestrationMeta.qaBlockers.length, 1);
  assert.equal(orchRes.orchestrationMeta.qaBlockers[0].repro, 'POST /login with demo credentials');
  assert.equal(orchRes.orchestrationMeta.qaBlockers[0].nodeId, 'auth/login/valid-login');
});

test('FEAT-095 snapshot-sync collects unconfigured repos, ancestor-checked TIA diffs, rebased/pruned SHAs, and change-gates uploads', async () => {
  // 1. Unconfigured existing Node repo -> manifestPresent: false, detectedAdapter: 'node-http'
  const unconf = makeTempGitRepo('handoff-qa-unconf-');
  try {
    fs.mkdirSync(path.join(unconf.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(unconf.dir, 'package.json'), '{"name":"unconf"}\n');
    fs.writeFileSync(path.join(unconf.dir, 'src/server.js'), 'console.log("/api/health");\n');
    unconf.git('add', '.');
    unconf.git('commit', '-m', 'init');

    const snap = collectProjectQaSnapshot({ slug: 'unconf', cwd: unconf.dir, defaultBranch: 'main' });
    assert.equal(snap.manifestPresent, false);
    assert.equal(snap.manifestValid, false);
    assert.equal(snap.detectedAdapter, 'node-http');
    assert.ok(snap.headSha.length >= 7);
  } finally {
    fs.rmSync(unconf.dir, { recursive: true, force: true });
  }

  // 2. Configured v2 repo with ancestor check, per-module changedPathsByModule, and pruned/unknown baseSha
  const repo = makeTempGitRepo('handoff-qa-v2-');
  try {
    fs.mkdirSync(path.join(repo.dir, '.handoff'), { recursive: true });
    fs.mkdirSync(path.join(repo.dir, 'src/auth'), { recursive: true });
    fs.mkdirSync(path.join(repo.dir, 'src/billing'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'src/server.js'), 'export default {};\n');
    fs.writeFileSync(path.join(repo.dir, 'src/auth/login.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(repo.dir, 'src/billing/pay.js'), 'export const v = 1;\n');
    fs.writeFileSync(
      path.join(repo.dir, '.handoff/qa.json'),
      JSON.stringify(
        {
          schemaVersion: 2,
          runtime: { adapter: 'node-http', entry: 'src/server.js' },
          readiness: { method: 'GET', path: '/api/health', expectedStatus: [200] },
          tree: V2_MANIFEST.tree,
          plugins: ['smoke'],
        },
        null,
        2
      )
    );
    repo.git('add', '.');
    repo.git('commit', '-m', 'base');
    const baseSha = repo.git('rev-parse', 'HEAD');

    // Modify only src/auth/login.js in commit 2
    fs.writeFileSync(path.join(repo.dir, 'src/auth/login.js'), 'export const v = 2;\n');
    repo.git('add', 'src/auth/login.js');
    repo.git('commit', '-m', 'update auth');
    const headSha = repo.git('rev-parse', 'HEAD');

    const snapValid = collectProjectQaSnapshot({
      slug: 'v2app',
      cwd: repo.dir,
      defaultBranch: 'main',
      baseline: { last_qa_sha: baseSha, module_qa_shas: {} },
    });
    assert.equal(snapValid.manifestPresent, true);
    assert.equal(snapValid.manifestValid, true);
    assert.equal(snapValid.schemaVersion, 2);
    assert.equal(snapValid.staleUnknownBase, false);
    assert.deepEqual(snapValid.changedPathsByModule.auth, ['src/auth/login.js']);
    assert.deepEqual(snapValid.changedPathsByModule.billing, []);
    // FEAT-101: collectProjectQaSnapshot attaches bounded completeness inside treeSnapshot
    assert.ok(snapValid.treeSnapshot.completeness, 'treeSnapshot.completeness must be populated');
    assert.equal(typeof snapValid.treeSnapshot.completeness.completenessPct, 'number');
    assert.ok(snapValid.treeSnapshot.completeness.totals);
    assert.ok(Array.isArray(snapValid.treeSnapshot.completeness.unmappedFiles));
    assert.ok(Array.isArray(snapValid.treeSnapshot.completeness.uncoveredRoutes));
    assert.ok(Array.isArray(snapValid.treeSnapshot.completeness.uncoveredUiSurfaces));
    assert.ok(Array.isArray(snapValid.treeSnapshot.completeness.uncoveredCliAndMcp));
    assert.ok(Array.isArray(snapValid.treeSnapshot.completeness.shallowCatchAllModules));
    assert.ok(snapValid.treeSnapshot.completeness.unmappedFiles.includes('src/server.js'));

    // Rebased / pruned non-existent SHA degrades cleanly to staleUnknownBase = true without calling git diff
    const snapUnknown = collectProjectQaSnapshot({
      slug: 'v2app',
      cwd: repo.dir,
      defaultBranch: 'main',
      baseline: { last_qa_sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', module_qa_shas: {} },
    });
    assert.equal(snapUnknown.staleUnknownBase, true);
    assert.equal(snapUnknown.headSha, headSha);

    // Change-gated syncer skips unchanged second call and uploads on force: true
    let postCount = 0;
    const mockClient = {
      request: async (url, opts = {}) => {
        if (url === '/api/runner/qa-baselines') {
          return { ok: true, baselines: { v2app: { default_branch: 'main', last_qa_sha: baseSha, module_qa_shas: {} } } };
        }
        if (url === '/api/runner/qa-snapshots' && opts.method === 'POST') {
          postCount += 1;
          return { ok: true, updatedCount: opts.body.snapshots.length };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    };
    const syncer = createQaSnapshotSyncer({
      client: mockClient,
      runnerId: 'runner-1',
      getCwdByProject: () => ({ v2app: repo.dir, general: repo.dir }),
      getProjects: () => [{ slug: 'v2app', default_branch: 'main' }],
    });
    const r1 = await syncer.sync();
    assert.equal(r1.synced, 1);
    assert.equal(postCount, 1);
    const r2 = await syncer.sync();
    assert.equal(r2.synced, 0);
    assert.equal(r2.skipped, 1);
    assert.equal(postCount, 1);
    const r3 = await syncer.sync({ force: true });
    assert.equal(r3.synced, 1);
    assert.equal(postCount, 2);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('FEAT-095 QA HTTP API: auth/runner isolation, qaPlugins kill-switch, runner snapshot & completion persistence, triage, and all 4 tree/apply modes', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'WebApp', slug: 'webapp', default_branch: 'main' });
  await store.createProject({ name: 'LegacyApp', slug: 'legacy', default_branch: 'main' });

  const runnerToken = 'test-runner-secret-token-12345';
  const adminPassword = 'super-secure-password-123';
  const passwordHash = hashPassword(adminPassword);

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      passwordHash,
      sessionSecret: 'test-session-secret-0123456789abcdef',
      requireCsrfHeaders: false,
    },
    profile: 'standard',
    features: { qaPlugins: true },
  });

  try {
    // Login as operator
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('handoff_session='));

    const opHeaders = { Cookie: cookie, 'Content-Type': 'application/json' };
    const runnerHeaders = { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' };

    // 1. Runner token is rejected (403) on operator QA routes; unauthenticated gets 401 on runner endpoints
    assert.equal((await fetch(`${baseUrl}/api/qa/overview`, { headers: runnerHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/projects/webapp/qa`, { headers: runnerHeaders })).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/webapp/qa/bug-hunt`, { method: 'POST', headers: runnerHeaders, body: '{}' })).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/api/runner/qa-baselines`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/runner/qa-snapshots`, { method: 'POST', body: '{}' })).status,
      401
    );

    // 2. Runner syncs snapshots via POST /api/runner/qa-snapshots
    const snapRes = await fetch(`${baseUrl}/api/runner/qa-snapshots`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        runnerId: 'runner-main',
        snapshots: [
          {
            projectSlug: 'webapp',
            headSha: '1111aaa',
            defaultBranch: 'main',
            manifestPresent: true,
            manifestValid: true,
            schemaVersion: 2,
            detectedAdapter: 'node-http',
            danglingCodePaths: [{ nodeId: 'auth', codePath: 'src/old-auth.js', reason: 'missing' }],
            treeSnapshot: { schemaVersion: 2, modules: V2_MANIFEST.tree.modules },
            changedPathsByModule: { auth: ['src/auth/login.js'], billing: [] },
            staleUnknownBase: false,
          },
          {
            projectSlug: 'legacy',
            headSha: '2222bbb',
            defaultBranch: 'main',
            manifestPresent: false,
            manifestValid: false,
            schemaVersion: 0,
            detectedAdapter: 'python-uvicorn',
          },
        ],
      }),
    });
    assert.equal(snapRes.status, 200);
    const snapJson = await snapRes.json();
    assert.equal(snapJson.updatedCount, 2);

    // GET /api/runner/qa-baselines returns synced baselines
    const baseRes = await fetch(`${baseUrl}/api/runner/qa-baselines`, { headers: runnerHeaders });
    assert.equal(baseRes.status, 200);
    const baseJson = await baseRes.json();
    assert.equal(baseJson.baselines.webapp.head_sha, '1111aaa');

    // 3. Operator views GET /api/qa/overview and GET /api/projects/webapp/qa
    const ovRes = await fetch(`${baseUrl}/api/qa/overview`, { headers: opHeaders });
    assert.equal(ovRes.status, 200);
    const ovJson = await ovRes.json();
    assert.equal(ovJson.qaPluginsEnabled, true);
    const webOv = ovJson.projects.find((p) => p.project.slug === 'webapp');
    const legOv = ovJson.projects.find((p) => p.project.slug === 'legacy');
    assert.equal(webOv.onboardingStatus, 'ready');
    assert.equal(webOv.staleness.summary.stale, 1);
    assert.equal(legOv.onboardingStatus, 'unconfigured');
    assert.equal(legOv.state.detected_adapter, 'python-uvicorn');

    // 4. Operator triggers module-scoped bug hunt via POST /api/projects/webapp/qa/bug-hunt
    const bhDispatchRes = await fetch(`${baseUrl}/api/projects/webapp/qa/bug-hunt`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ modules: ['auth'], lenses: ['api-auth-sse-fuzzer'], prompt: 'Focus on login CSRF' }),
    });
    assert.equal(bhDispatchRes.status, 201);
    const bhDispatch = await bhDispatchRes.json();
    assert.equal(bhDispatch.targetItemId, 'QA-WEBAPP');
    assert.equal(bhDispatch.session.item_id, 'QA-WEBAPP');
    assert.equal(bhDispatch.session.metadata.qa_mode, 'bug-hunt');
    assert.deepEqual(bhDispatch.session.metadata.qa_modules, ['auth']);
    assert.deepEqual(bhDispatch.session.metadata.qa_lenses, ['api-auth-sse-fuzzer']);

    // Simulate runner completing the bug-hunt session with a blocker finding -> persists qa_runs + qa_findings
    const completeRes = await fetch(
      `${baseUrl}/api/runner/sessions/${bhDispatch.session.id}/complete`,
      {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          finalMessage: 'Bug hunt finished.',
          metadata: {
            orchestration: {
              qaMode: 'bug_hunt',
              qaVerdict: 'FAIL',
              qaSummary: 'CSRF check missing on /login',
              qaHeadSha: '1111aaa',
              qaBranch: 'main',
              qaScopeModuleIds: ['auth'],
              qaLenses: ['api-auth-sse-fuzzer'],
              qaObservedTools: ['qa_http_probe'],
              qaCounts: { total: 1, blockers: 1, inconveniences: 0, silenced: 0 },
              qaBlockers: [
                {
                  title: 'Missing CSRF token check on /login',
                  tool: 'qa_http_probe',
                  route: '/login',
                  evidence: 'POST /login accepted cross-site origin',
                  repro: 'POST /login with Origin: https://evil.test',
                  moduleId: 'auth',
                  featureId: 'login',
                  nodeId: 'auth/login/valid-login',
                },
              ],
            },
          },
        }),
      }
    );
    assert.equal(completeRes.status, 200);
    const completeJson = await completeRes.json();
    assert.ok(completeJson.qaRun);
    assert.equal(completeJson.qaRun.mode, 'bug_hunt');

    // Fetch project QA state -> verifies run, finding, and module_qa_shas.auth updated
    const projQaRes = await fetch(`${baseUrl}/api/projects/webapp/qa`, { headers: opHeaders });
    assert.equal(projQaRes.status, 200);
    const projQa = await projQaRes.json();
    assert.equal(projQa.runs.length, 1);
    assert.equal(projQa.findings.length, 1);
    assert.equal(projQa.state.module_qa_shas.auth, '1111aaa');
    const findingId = projQa.findings[0].id;

    // 5. Finding triage actions: create_ticket, mark_intended_behavior, reverify, dismiss, reopen
    const tTicket = await (
      await fetch(`${baseUrl}/api/projects/webapp/qa/findings/${findingId}/triage`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ action: 'create_ticket', note: 'Fix in next sprint' }),
      })
    ).json();
    assert.equal(tTicket.finding.status, 'ticket_created');
    assert.ok(tTicket.item?.id);
    assert.equal(tTicket.finding.linked_item_id, tTicket.item.id);

    const tIntended = await (
      await fetch(`${baseUrl}/api/projects/webapp/qa/findings/${findingId}/triage`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ action: 'mark_intended_behavior', note: 'Public form' }),
      })
    ).json();
    assert.equal(tIntended.finding.status, 'intended_behavior');
    assert.ok(tIntended.comment?.id);
    assert.equal(tIntended.comment.status, 'open');

    const tReverify = await (
      await fetch(`${baseUrl}/api/projects/webapp/qa/findings/${findingId}/triage`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ action: 'reverify' }),
      })
    ).json();
    assert.equal(tReverify.finding.status, 'reverify_requested');
    assert.equal(tReverify.session.item_id, 'QA-WEBAPP');
    assert.equal(tReverify.session.metadata.qa_mode, 'bug-hunt');

    const tDismiss = await (
      await fetch(`${baseUrl}/api/projects/webapp/qa/findings/${findingId}/triage`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ action: 'dismiss', note: 'Wont fix' }),
      })
    ).json();
    assert.equal(tDismiss.finding.status, 'dismissed');

    const tReopen = await (
      await fetch(`${baseUrl}/api/projects/webapp/qa/findings/${findingId}/triage`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ action: 'reopen' }),
      })
    ).json();
    assert.equal(tReopen.finding.status, 'open');

    // 6. Tree comments & all 4 POST /api/projects/:slug/qa/tree/apply modes
    const commentCreateRes = await fetch(`${baseUrl}/api/projects/webapp/qa/comments`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ nodeId: 'billing', nodePath: 'Billing', comment: 'Add tax calculation check' }),
    });
    assert.equal(commentCreateRes.status, 201);
    const { comment: newComment } = await commentCreateRes.json();

    for (const applyMode of ['bootstrap', 'upgrade_v2', 'refresh']) {
      const targetSlug = applyMode === 'bootstrap' ? 'legacy' : 'webapp';
      const applyRes = await fetch(`${baseUrl}/api/projects/${targetSlug}/qa/tree/apply`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ mode: applyMode, dispatchNow: true }),
      });
      assert.equal(applyRes.status, 201, `Mode ${applyMode} should succeed`);
      const applyJson = await applyRes.json();
      assert.equal(applyJson.applyMode, applyMode);
      assert.match(applyJson.item.body, /handoff qa-seed --json/);
      assert.match(applyJson.item.body, /handoff doctor --qa/);
      assert.equal(applyJson.session.metadata.delivery_policy, 'pr_approval');
    }

    const applyCommentsRes = await fetch(`${baseUrl}/api/projects/webapp/qa/tree/apply`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ mode: 'apply_comments', commentIds: [newComment.id], dispatchNow: false }),
    });
    assert.equal(applyCommentsRes.status, 201);
    const applyCommentsJson = await applyCommentsRes.json();
    assert.equal(applyCommentsJson.comments.length, 1);
    assert.equal(applyCommentsJson.comments[0].status, 'applying');

    // DELETE on applying comment returns 409; DELETE on open comment returns 200
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/webapp/qa/comments/${newComment.id}`, { method: 'DELETE', headers: opHeaders })).status,
      409
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/webapp/qa/comments/${tIntended.comment.id}`, { method: 'DELETE', headers: opHeaders })).status,
      200
    );

    // 7. Oversized (>2 MB) snapshot payload is rejected with HTTP 413
    const hugeSnapRes = await fetch(`${baseUrl}/api/runner/qa-snapshots`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        runnerId: 'runner-main',
        snapshots: [{ projectSlug: 'webapp', treeSnapshot: { pad: 'x'.repeat(2 * 1024 * 1024 + 512) } }],
      }),
    });
    assert.equal(hugeSnapRes.status, 413);

    // 8. Feature-branch stage_qa completion persists qa_runs + qa_findings without modifying last_qa_sha / module_qa_shas
    const featItem = await store.createItem({
      project: 'webapp',
      type: 'feature',
      title: 'Checkout tweak',
      code_branch: 'feat/checkout-tweak',
    });
    const orchDispatch = await store.enqueueSession({
      itemId: featItem.id,
      action: 'orchestrate',
      message: 'Implement checkout tweak',
    });
    const stageQaCompleteRes = await fetch(
      `${baseUrl}/api/runner/sessions/${orchDispatch.session.id}/complete`,
      {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          finalMessage: 'Orchestration done.',
          metadata: {
            orchestration: {
              qaMode: 'stage_qa',
              qaVerdict: 'PASS_WITH_NOTES',
              qaSummary: 'Minor spacing note on checkout',
              qaHeadSha: '9999fff',
              qaBranch: 'feat/checkout-tweak',
              qaScopeModuleIds: ['billing'],
              qaLenses: ['ui-theme-console-csp'],
              qaObservedTools: ['qa_browser_snapshot'],
              qaCounts: { total: 1, blockers: 0, inconveniences: 1, silenced: 0 },
              qaBlockers: [],
              qaInconveniences: [
                {
                  title: 'Button wraps on narrow viewport',
                  tool: 'qa_browser_snapshot',
                  route: '/billing',
                  evidence: 'Submit button wraps onto two lines at 375px width',
                  repro: 'Open /billing at 375x812 viewport',
                  moduleId: 'billing',
                  featureId: 'checkout',
                  nodeId: 'billing/checkout/invoice-summary',
                },
              ],
            },
          },
        }),
      }
    );
    assert.equal(stageQaCompleteRes.status, 200);
    const stageQaCompleteJson = await stageQaCompleteRes.json();
    assert.equal(stageQaCompleteJson.qaRun.mode, 'stage_qa');
    const projQaAfterStage = await (await fetch(`${baseUrl}/api/projects/webapp/qa`, { headers: opHeaders })).json();
    assert.equal(projQaAfterStage.runs.length, 2);
    assert.equal(projQaAfterStage.findings.length, 2);
    assert.equal(projQaAfterStage.state.last_qa_sha, '', 'Feature-branch stage_qa must never advance last_qa_sha');
    assert.equal(projQaAfterStage.state.module_qa_shas.billing, undefined, 'Feature-branch stage_qa must never advance module_qa_shas');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-095 hardened profile enforces qaPlugins=false kill-switch on bug-hunt and reverify while keeping read-only views accessible', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Hardened', slug: 'hardened', default_branch: 'main' });
  const runRes = await store.recordQaRunFromSession({
    session: { id: '77777777-7777-4777-8777-777777777777', project: 'hardened', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaHeadSha: 'abc1234',
      qaBranch: 'main',
      qaBlockers: [{ title: 'Broken route', tool: 'qa_http_probe', route: '/x', evidence: 'HTTP 500' }],
    },
  });
  const findingId = runRes.findings[0].id;

  const adminPassword = 'hardened-admin-password-999';
  const { server, baseUrl } = await startTestServer(store, {
    auth: {
      username: 'admin',
      passwordHash: hashPassword(adminPassword),
      sessionSecret: 'hardened-session-secret-0123456789abcdef0123456789',
      requireCsrfHeaders: false,
    },
    runnerToken: 'hardened-runner-token-0123456789abcdef0123456789',
    profile: 'hardened',
  });

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' };

    const ov = await (await fetch(`${baseUrl}/api/qa/overview`, { headers })).json();
    assert.equal(ov.qaPluginsEnabled, false);

    const bh = await fetch(`${baseUrl}/api/projects/hardened/qa/bug-hunt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(bh.status, 403);
    assert.equal((await bh.json()).code, 'FEATURE_DISABLED');

    const rev = await fetch(`${baseUrl}/api/projects/hardened/qa/findings/${findingId}/triage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'reverify' }),
    });
    assert.equal(rev.status, 403);
    assert.equal((await rev.json()).code, 'FEATURE_DISABLED');

    // Non-QA-plugin triage action (dismiss) still works under qaPlugins=false
    const dis = await fetch(`${baseUrl}/api/projects/hardened/qa/findings/${findingId}/triage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'dismiss' }),
    });
    assert.equal(dis.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-095 CLI bin/handoff.js bug-hunt parses repeated --module and --lens flags end-to-end', async () => {
  assert.ok(QA_LENSES.length >= 3);
  assert.equal(
    computeQaFindingFingerprint('demo', { tier: 'blocker', title: 'Foo   Bar', route: '/a', tool: 'qa_http_probe' }),
    computeQaFindingFingerprint('demo', { tier: 'blocker', title: 'foo bar', route: '/A', tool: 'QA_HTTP_PROBE' })
  );

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'main' });
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'cli-test-runner-token',
  });
  try {
    const { stdout: out } = await execFileAsync(
      process.execPath,
      [
        path.resolve('bin/handoff.js'),
        'bug-hunt',
        'demo',
        '--module',
        'auth',
        '--module',
        'billing,auth',
        '--lens',
        'api-auth-sse-fuzzer',
        '--propose',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HANDOFF_SERVER_URL: baseUrl,
          HANDOFF_RUNNER_TOKEN: 'cli-test-runner-token',
        },
      }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.mode, 'proposal');
    assert.deepEqual(parsed.proposal.payload.metadata, {
      qa_mode: 'bug-hunt',
      qa_modules: ['auth', 'billing'],
      qa_lenses: ['api-auth-sse-fuzzer'],
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-095 review regressions: detached HEAD never advances baselines, unknown modules fail fast, transient baseline errors abort snapshot upload, and commentIds only validates in apply_comments', async () => {
  // 1. Detached HEAD emits qaBranch: '' and does NOT advance qa_project_state.last_qa_sha
  const detachedRegistry = createFakeAcpRegistry(async () => ({
    ok: true,
    code: 0,
    response: '```qa-verdict\n{"verdict":"PASS","summary":"Detached sweep","findings":[]}\n```',
  }));
  const detachedRes = await runBugHuntSession({
    session: { id: 'sess-detached-1', project: 'demo', harness: 'agy', metadata: { qa_mode: 'bug-hunt' } },
    item: { id: 'AGENT-DEMO', project: 'demo', type: 'agent' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    registry: detachedRegistry,
    harnessDetectionCache: { installedIds: ['agy'] },
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: V2_MANIFEST }),
    bootQaSandboxFn: async () => ({ url: 'http://127.0.0.1:4199', adapter: 'node-http', teardown: async () => {} }),
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
    // git rev-parse HEAD -> SHA; git rev-parse --abbrev-ref HEAD -> 'HEAD' (detached)
    execFileSyncFn: (_cmd, args) => (args[1] === 'HEAD' ? 'detached9999999' : 'HEAD'),
  });
  assert.equal(detachedRes.ok, true);
  assert.equal(detachedRes.orchestrationMeta.qaHeadSha, 'detached9999999');
  assert.equal(detachedRes.orchestrationMeta.qaBranch, '', 'Detached HEAD must never fabricate project.default_branch');

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  const agentItem = await store.ensureProjectAgent('demo');
  await store.recordQaRunFromSession({
    session: { id: '88888888-8888-4888-8888-888888888888', project: 'demo', item_id: agentItem.id, status: 'completed' },
    item: agentItem,
    orchestration: detachedRes.orchestrationMeta,
  });
  assert.equal((await store.getQaProjectState('demo')).last_qa_sha, '', 'Detached HEAD sweep must not advance last_qa_sha');

  // 2. Unknown --module IDs against v2 tree manifest fail fast without running sandbox or agent
  let sandboxBooted = false;
  const badModRes = await runBugHuntSession({
    session: {
      id: 'sess-bad-mod',
      project: 'demo',
      harness: 'agy',
      metadata: { qa_mode: 'bug-hunt', qa_modules: ['nonexistent-mod'] },
    },
    item: { id: 'AGENT-DEMO', project: 'demo', type: 'agent' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    registry: detachedRegistry,
    harnessDetectionCache: { installedIds: ['agy'] },
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: V2_MANIFEST }),
    bootQaSandboxFn: async () => {
      sandboxBooted = true;
      return { url: 'http://127.0.0.1:4199', adapter: 'node-http', teardown: async () => {} };
    },
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
  });
  assert.equal(badModRes.ok, false);
  assert.equal(sandboxBooted, false);
  assert.match(badModRes.error, /unknown module\(s\): nonexistent-mod/i);

  // 3. Transient GET /api/runner/qa-baselines failure aborts sync() without posting empty staleness
  const repo = makeTempGitRepo('handoff-qa-baseline-err-');
  try {
    fs.writeFileSync(path.join(repo.dir, 'index.html'), '<h1>Hi</h1>\n');
    repo.git('add', '.');
    repo.git('commit', '-m', 'init');

    let baselineShouldFail = false;
    let postCalls = 0;
    const mockClient = {
      request: async (url, opts = {}) => {
        if (url === '/api/runner/qa-baselines') {
          if (baselineShouldFail) {
            const err = new Error('503 Service Unavailable');
            err.status = 503;
            throw err;
          }
          return { ok: true, baselines: { demo: { default_branch: 'main', last_qa_sha: 'abc1234', module_qa_shas: {} } } };
        }
        if (url === '/api/runner/qa-snapshots' && opts.method === 'POST') {
          postCalls += 1;
          return { ok: true, updatedCount: opts.body.snapshots.length };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    };
    const syncer = createQaSnapshotSyncer({
      client: mockClient,
      runnerId: 'runner-1',
      getCwdByProject: () => ({ demo: repo.dir }),
      getProjects: () => [{ slug: 'demo', default_branch: 'main' }],
      logger: { log: () => {}, error: () => {} },
    });

    const ok1 = await syncer.sync();
    assert.equal(ok1.ok, true);
    assert.equal(ok1.synced, 1);
    assert.equal(postCalls, 1);

    baselineShouldFail = true;
    const failRes = await syncer.sync();
    assert.equal(failRes.ok, false);
    assert.equal(failRes.synced, 0);
    assert.equal(postCalls, 1, 'Transient baselines error must never POST snapshots with empty baselines');

    // Recovery after transient failure preserves cached sync key (skips redundant upload)
    baselineShouldFail = false;
    const recoverRes = await syncer.sync();
    assert.equal(recoverRes.ok, true);
    assert.equal(recoverRes.synced, 0);
    assert.equal(recoverRes.skipped, 1);
    assert.equal(postCalls, 1);
  } finally {
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }

  // 4. commentIds validation is scoped to apply_comments & UUID_RE enforced in MemoryDbStore
  const bootWithEmptyCommentIds = await store.applyQaTreeChange('demo', {
    mode: 'bootstrap',
    commentIds: [],
    dispatchNow: false,
  });
  assert.equal(bootWithEmptyCommentIds.applyMode, 'bootstrap');
  assert.ok(bootWithEmptyCommentIds.item?.id);

  await assert.rejects(
    () => store.applyQaTreeChange('demo', { mode: 'apply_comments', commentIds: ['not-a-valid-uuid'] }),
    (err) => err.status === 400
  );
});

test('FEAT-102: L2 feature-scoped bug-hunt filtering, executedBehaviors persistence, and CLI --node support', async () => {
  const multiFeatureManifest = {
    ...V2_MANIFEST,
    tree: {
      modules: [
        {
          id: 'auth',
          name: 'Authentication',
          surface: 'api',
          risk: 'high',
          codePaths: ['src/auth'],
          routes: ['/login', '/signup'],
          lenses: ['api-auth-sse-fuzzer'],
          features: [
            {
              id: 'login',
              name: 'Login',
              surface: 'api',
              route: '/login',
              risk: 'high',
              behaviors: [
                {
                  id: 'valid-login',
                  title: 'Valid credentials create a session cookie',
                  kind: 'assertion',
                  partition: 'happy',
                  severity: 'blocker',
                  route: '/login',
                  steps: ['POST /login with admin creds'],
                  expected: 'Returns 200 with session cookie',
                },
              ],
            },
            {
              id: 'signup',
              name: 'Signup',
              surface: 'ui',
              route: '/signup',
              risk: 'medium',
              behaviors: [
                {
                  id: 'create-account',
                  title: 'New user registers account',
                  kind: 'assertion',
                  partition: 'happy',
                  severity: 'blocker',
                  route: '/signup',
                  steps: ['Fill signup form and submit'],
                  expected: 'Creates user and redirects to /',
                },
              ],
            },
          ],
        },
        V2_MANIFEST.tree.modules[1],
      ],
    },
  };

  // 1. L2-scoped prompt includes auth/login steps/expected/surface and excludes sibling auth/signup & billing
  const featPrompt = buildBugHuntPrompt({
    project: { slug: 'demo', name: 'Demo' },
    session: { id: 'sess-l2-prompt' },
    manifest: multiFeatureManifest,
    sandbox: { url: 'http://127.0.0.1:4122', adapter: 'node-http' },
    scopeNodeIds: ['auth/login'],
  });
  assert.match(featPrompt, /Scoped Functionality Tree Modules/);
  assert.match(featPrompt, /`auth\/login`/);
  assert.match(featPrompt, /`auth\/login\/valid-login`/);
  assert.match(featPrompt, /POST \/login with admin creds/);
  assert.match(featPrompt, /Returns 200 with session cookie/);
  assert.doesNotMatch(featPrompt, /New user registers account/);
  assert.doesNotMatch(featPrompt, /Checkout displays invoice summary/);

  // 2. runBugHuntSession with L2 scope filters sibling feature into diffScopedOut & persists executedBehaviors
  let capturedPrompt = '';
  const registry = createFakeAcpRegistry(async (opts) => {
    capturedPrompt = opts.prompt;
    opts.onEvents?.([
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'handoff-qa__qa_http_probe',
        metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/login' } },
      },
    ]);
    return {
      ok: true,
      code: 0,
      response: [
        'Probed auth/login.',
        '```qa-verdict',
        JSON.stringify({
          verdict: 'PASS',
          summary: 'Login verified.',
          executedJourneys: ['Authentication: Login'],
          executedBehaviors: [
            { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
            { nodeId: 'auth/signup/create-account', status: 'pass', tool: 'qa_browser_navigate' },
          ],
          findings: [],
        }),
        '```',
      ].join('\n'),
    };
  });

  const l2Res = await runBugHuntSession({
    session: {
      id: 'sess-l2-run',
      project: 'demo',
      harness: 'agy',
      metadata: { qa_mode: 'bug-hunt', qa_modules: ['auth/login'] },
    },
    item: { id: 'AGENT-DEMO', project: 'demo', type: 'agent' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    registry,
    harnessDetectionCache: { installedIds: ['agy'] },
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: multiFeatureManifest }),
    bootQaSandboxFn: async () => ({
      url: 'http://127.0.0.1:4122',
      adapter: 'node-http',
      teardown: async () => {},
    }),
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
    execFileSyncFn: (_cmd, args) => (args.includes('--abbrev-ref') ? 'v2\n' : 'fedcba9\n'),
  });

  assert.equal(l2Res.ok, true);
  assert.match(capturedPrompt, /`auth\/login`/);
  assert.doesNotMatch(capturedPrompt, /New user registers account/);
  assert.deepEqual(l2Res.orchestrationMeta.qaScopeModuleIds, ['auth/login']);
  assert.deepEqual(l2Res.orchestrationMeta.qaExecutedBehaviors, [
    { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
  ]);
  assert.deepEqual(
    l2Res.orchestrationMeta.qaCoverage.matrix.executedBehaviors,
    [{ nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' }]
  );
  assert.ok(
    l2Res.orchestrationMeta.qaCoverage.matrix.notTestable.some(
      (entry) => entry.id === 'feature-scope-auth/signup'
    ),
    'Excluded sibling L2 feature must appear in coverageMatrix.notTestable'
  );
  assert.ok(
    l2Res.orchestrationMeta.qaCoverage.matrix.notTestable.some(
      (entry) => entry.id === 'module-scope-billing'
    ),
    'Out-of-scope L1 module must appear in coverageMatrix.notTestable'
  );

  // 3. Unknown L2 feature scope fails fast before booting sandbox
  let badSandboxBooted = false;
  const badL2Res = await runBugHuntSession({
    session: {
      id: 'sess-l2-bad',
      project: 'demo',
      harness: 'agy',
      metadata: { qa_mode: 'bug-hunt', qa_modules: ['auth/nonexistent-feat'] },
    },
    item: { id: 'AGENT-DEMO', project: 'demo', type: 'agent' },
    project: { slug: 'demo', name: 'Demo', default_branch: 'v2' },
    cwd: process.cwd(),
    logsDir: os.tmpdir(),
    registry,
    harnessDetectionCache: { installedIds: ['agy'] },
    loadQaManifestFn: () => ({ ok: true, exists: true, manifest: multiFeatureManifest }),
    bootQaSandboxFn: async () => {
      badSandboxBooted = true;
      return { url: 'http://127.0.0.1:4122', adapter: 'node-http', teardown: async () => {} };
    },
    discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
  });
  assert.equal(badL2Res.ok, false);
  assert.equal(badSandboxBooted, false);
  assert.match(badL2Res.error, /unknown module\(s\): auth\/nonexistent-feat/i);

  // 4. dispatchBugHunt supports --node / scopeNodeIds and CLI bin/handoff.js parses repeated --node
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  await store.ensureProjectAgent('demo');
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'feat102-cli-tok',
  });
  try {
    const cliPath = path.resolve(process.cwd(), 'bin/handoff.js');
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        'bug-hunt',
        'demo',
        '--node',
        'auth/login',
        '--node',
        'billing/checkout',
        '--json',
      ],
      {
        env: {
          ...process.env,
          HANDOFF_SERVER_URL: baseUrl,
          HANDOFF_RUNNER_TOKEN: 'feat102-cli-tok',
        },
      }
    );
    const cliResult = JSON.parse(stdout);
    assert.equal(cliResult.mode, 'direct');
    assert.deepEqual(cliResult.session.metadata.qa_modules, ['auth/login', 'billing/checkout']);
    assert.match(cliResult.session.user_message, /targets \[auth\/login, billing\/checkout\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-102: Strict TIA baseline non-advancement invariant (MemoryDbStore & DbStore SQL parity) + normalizeQaTelemetryPayload defense-in-depth', async () => {
  // 1. normalizeQaTelemetryPayload partitions L1 vs L2 and strips unverified executedBehaviors when observedTools is empty
  const toollessTelemetry = normalizeQaTelemetryPayload({
    qaMode: 'bug_hunt',
    qaVerdict: 'PASS',
    qaHeadSha: 'aaa1111',
    qaBranch: 'v2',
    qaScopeNodeIds: ['billing', 'auth/login'],
    qaObservedTools: [],
    qaExecutedBehaviors: [{ nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' }],
    qaCoverage: {
      summary: {},
      matrix: {
        tested: [],
        stubbed: [],
        notTestable: [],
        executedBehaviors: [{ nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' }],
      },
    },
  });
  assert.deepEqual(toollessTelemetry.scopeModuleIds, ['billing', 'auth/login']);
  assert.deepEqual(toollessTelemetry.l1ScopeModuleIds, ['billing']);
  assert.deepEqual(toollessTelemetry.l2ScopeFeatureIds, ['auth/login']);
  assert.deepEqual(toollessTelemetry.executedBehaviors, []);
  assert.equal(toollessTelemetry.coverageMatrix.executedBehaviors, undefined);

  const verifiedTelemetry = normalizeQaTelemetryPayload({
    qaMode: 'bug_hunt',
    qaVerdict: 'PASS',
    qaHeadSha: 'aaa1111',
    qaBranch: 'v2',
    qaScopeNodeIds: ['auth/login'],
    qaObservedTools: ['qa_http_probe'],
    qaExecutedBehaviors: [
      { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
      { nodeId: 'auth/login/spoofed', status: 'pass', tool: 'qa_browser_navigate' },
    ],
    qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
  });
  assert.deepEqual(verifiedTelemetry.executedBehaviors, [
    { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
  ]);
  assert.deepEqual(verifiedTelemetry.coverageMatrix.executedBehaviors, verifiedTelemetry.executedBehaviors);

  // 2. MemoryDbStore parity: seed stale baseline across auth & billing
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  const agentItem = await store.ensureProjectAgent('demo');
  store.qaProjectStates.set('demo', {
    project_slug: 'demo',
    runner_id: 'runner-1',
    head_sha: 'new2222',
    default_branch: 'v2',
    manifest_present: true,
    manifest_valid: true,
    schema_version: 2,
    detected_adapter: 'node-http',
    manifest_errors: [],
    dangling_code_paths: [],
    tree_snapshot: V2_MANIFEST.tree,
    changed_paths_by_module: {
      auth: ['src/auth/login.js', 'src/auth/signup.js'],
      billing: ['src/billing/checkout.js'],
    },
    stale_unknown_base: true,
    last_qa_sha: 'old0000',
    module_qa_shas: { auth: 'old0000', billing: 'old0000' },
    last_qa_run_id: null,
    updated_at: new Date().toISOString(),
  });

  // 2a. Feature-only L2 sweep MUST NEVER advance last_qa_sha or parent module_qa_shas.auth
  const l2OnlyRun = await store.recordQaRunFromSession({
    session: { id: '11111111-1111-4111-8111-111111111111', project: 'demo', item_id: agentItem.id, status: 'completed' },
    item: agentItem,
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'new2222',
      qaBranch: 'v2',
      qaScopeModuleIds: ['auth/login'],
      qaObservedTools: ['qa_http_probe'],
      qaExecutedBehaviors: [{ nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' }],
      qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
    },
  });
  assert.deepEqual(l2OnlyRun.run.scope_module_ids, ['auth/login']);
  assert.deepEqual(l2OnlyRun.run.coverage_matrix.executedBehaviors, [
    { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
  ]);
  assert.equal(l2OnlyRun.state.last_qa_run_id, l2OnlyRun.run.id);
  assert.equal(l2OnlyRun.state.last_qa_sha, 'old0000', 'L2 feature sweep must NEVER advance global last_qa_sha');
  assert.deepEqual(
    l2OnlyRun.state.module_qa_shas,
    { auth: 'old0000', billing: 'old0000' },
    'L2 feature sweep must NEVER advance parent module_qa_shas or insert moduleId/featureId keys'
  );
  assert.deepEqual(l2OnlyRun.state.changed_paths_by_module.auth, ['src/auth/login.js', 'src/auth/signup.js']);
  assert.equal(l2OnlyRun.state.stale_unknown_base, true);

  // 2b. Mixed L1 + L2 sweep advances ONLY L1 module (billing), never auth or auth/login
  const mixedRun = await store.recordQaRunFromSession({
    session: { id: '22222222-2222-4222-8222-222222222222', project: 'demo', item_id: agentItem.id, status: 'completed' },
    item: agentItem,
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'new2222',
      qaBranch: 'v2',
      qaScopeModuleIds: ['billing', 'auth/login'],
      qaObservedTools: ['qa_http_probe'],
      qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
    },
  });
  assert.deepEqual(mixedRun.run.scope_module_ids, ['billing', 'auth/login']);
  assert.equal(mixedRun.state.last_qa_sha, 'old0000');
  assert.deepEqual(mixedRun.state.module_qa_shas, { auth: 'old0000', billing: 'new2222' });
  assert.deepEqual(mixedRun.state.changed_paths_by_module.billing, []);
  assert.deepEqual(mixedRun.state.changed_paths_by_module.auth, ['src/auth/login.js', 'src/auth/signup.js']);

  // 2c. Whole-repo sweep advances last_qa_sha and clears module_qa_shas + changed_paths_by_module + stale_unknown_base
  const fullRun = await store.recordQaRunFromSession({
    session: { id: '33333333-3333-4333-8333-333333333333', project: 'demo', item_id: agentItem.id, status: 'completed' },
    item: agentItem,
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'new3333',
      qaBranch: 'v2',
      qaScopeModuleIds: [],
      qaObservedTools: ['qa_http_probe'],
      qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
    },
  });
  assert.equal(fullRun.state.last_qa_sha, 'new3333');
  assert.deepEqual(fullRun.state.module_qa_shas, {});
  assert.deepEqual(fullRun.state.changed_paths_by_module, {});
  assert.equal(fullRun.state.stale_unknown_base, false);

  // 3. DbStore SQL contract parity for L2-only and mixed L1+L2 baseline non-advancement
  const dbStateRow = {
    project_slug: 'demo',
    runner_id: 'runner-1',
    head_sha: 'new2222',
    default_branch: 'v2',
    manifest_present: true,
    manifest_valid: true,
    schema_version: 2,
    detected_adapter: 'node-http',
    manifest_errors: [],
    dangling_code_paths: [],
    tree_snapshot: {},
    changed_paths_by_module: { auth: ['src/auth/login.js'], billing: ['src/billing.js'] },
    stale_unknown_base: true,
    last_qa_sha: 'old0000',
    module_qa_shas: { auth: 'old0000', billing: 'old0000' },
    last_qa_run_id: null,
    updated_at: new Date(),
  };
  const executedSql = [];
  const fakeClient = {
    async query(sql, params = []) {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      executedSql.push({ sql: norm, params });
      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('SELECT slug, default_branch FROM projects WHERE slug = $1')) {
        return { rows: [{ slug: 'demo', default_branch: 'v2' }], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO qa_runs')) {
        return {
          rows: [
            {
              id: params[0],
              project_slug: params[1],
              session_id: params[2],
              item_id: params[3],
              mode: params[4],
              scope_module_ids: JSON.parse(params[5]),
              lenses: JSON.parse(params[6]),
              head_sha: params[7],
              branch: params[8],
              verdict: params[9],
              summary: params[10],
              observed_tools: JSON.parse(params[11]),
              counts: JSON.parse(params[12]),
              coverage_summary: JSON.parse(params[13]),
              coverage_matrix: JSON.parse(params[14]),
              created_at: new Date(),
              completed_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT * FROM qa_project_state WHERE project_slug = $1')) {
        return { rows: [dbStateRow], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO qa_project_state')) {
        return {
          rows: [
            {
              ...dbStateRow,
              default_branch: params[1],
              last_qa_sha: params[2],
              module_qa_shas: JSON.parse(params[3]),
              changed_paths_by_module: JSON.parse(params[4]),
              stale_unknown_base: params[5],
              last_qa_run_id: params[6],
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const db = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });

  // 3a. DbStore L2-only sweep
  const dbL2Res = await db.recordQaRunFromSession({
    session: { id: '44444444-4444-4444-8444-444444444444', project: 'demo', item_id: 'AGENT-DEMO', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'new2222',
      qaBranch: 'v2',
      qaScopeModuleIds: ['auth/login'],
      qaObservedTools: ['qa_http_probe'],
      qaExecutedBehaviors: [{ nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' }],
      qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
    },
  });
  assert.deepEqual(dbL2Res.run.scope_module_ids, ['auth/login']);
  assert.deepEqual(dbL2Res.run.coverage_matrix.executedBehaviors, [
    { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
  ]);
  assert.equal(dbL2Res.state.last_qa_sha, 'old0000');
  assert.deepEqual(dbL2Res.state.module_qa_shas, { auth: 'old0000', billing: 'old0000' });
  assert.deepEqual(dbL2Res.state.changed_paths_by_module, { auth: ['src/auth/login.js'], billing: ['src/billing.js'] });
  assert.equal(dbL2Res.state.stale_unknown_base, true);

  // 3b. DbStore mixed L1 + L2 sweep
  const dbMixedRes = await db.recordQaRunFromSession({
    session: { id: '55555555-5555-4555-8555-555555555555', project: 'demo', item_id: 'AGENT-DEMO', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'PASS',
      qaHeadSha: 'new2222',
      qaBranch: 'v2',
      qaScopeModuleIds: ['billing', 'auth/login'],
      qaObservedTools: ['qa_http_probe'],
      qaCoverage: { summary: {}, matrix: { tested: [], stubbed: [], notTestable: [] } },
    },
  });
  assert.equal(dbMixedRes.state.last_qa_sha, 'old0000');
  assert.deepEqual(dbMixedRes.state.module_qa_shas, { auth: 'old0000', billing: 'new2222' });
  assert.deepEqual(dbMixedRes.state.changed_paths_by_module, { auth: ['src/auth/login.js'], billing: [] });
});

test('FEAT-102: deepen_module validation, full-surface prompts, HTTP routes, and DbStore/MemoryDbStore parity', async () => {
  assert.ok(QA_TREE_APPLY_MODES.includes('deepen_module'));

  // 1. validateDeepenModuleTarget fail-closed boundary checks
  const badTargets = [
    {},
    { moduleId: '   ', unmappedPaths: [] },
    { moduleId: 'BAD_UPPER' },
    { moduleId: 'auth/login' },
    { moduleId: '../etc' },
    { unmappedPaths: 'src/a.js' },
    { unmappedPaths: ['../secrets.txt'] },
    { unmappedPaths: ['src/../../etc/passwd'] },
    { unmappedPaths: ['/etc/passwd'] },
    { unmappedPaths: ['\\windows\\sys'] },
    { unmappedPaths: ['~/private'] },
    { unmappedPaths: ['C:\\secret.txt'] },
    { unmappedPaths: ['.'] },
    { unmappedPaths: ['./'] },
    { unmappedPaths: ['src/bad\0null.js'] },
    { unmappedPaths: ['src/bad\nline.js'] },
    { unmappedPaths: Array.from({ length: 41 }, (_, i) => `src/f-${i}.js`) },
  ];
  for (const input of badTargets) {
    assert.throws(
      () => validateDeepenModuleTarget(input),
      (err) => err.status === 400,
      `Expected HTTP 400 for invalid deepen_module target: ${JSON.stringify(input)}`
    );
  }

  const validTarget = validateDeepenModuleTarget({
    moduleId: 'auth',
    unmappedPaths: ['./src/auth/oauth.js', 'src/auth/oauth.js', 'src/auth/mfa.js'],
  });
  assert.deepEqual(validTarget, {
    moduleId: 'auth',
    unmappedPaths: ['src/auth/oauth.js', 'src/auth/mfa.js'],
  });

  // 2. Upgraded full-surface prompts for bootstrap, refresh, and deepen_module
  for (const mode of ['bootstrap', 'refresh', 'deepen_module']) {
    const spec = buildQaTreeApplyTicket({
      project: { slug: 'demo', name: 'Demo App' },
      state: { tree_snapshot: V2_MANIFEST.tree },
      mode,
      ...(mode === 'deepen_module'
        ? { moduleId: 'auth', unmappedPaths: ['src/auth/oauth.js'] }
        : {}),
    });
    assert.match(spec.body, /Full-Surface Behavioral Coverage Requirements/);
    assert.match(spec.body, /`ui`, `api`, `cli`, `mcp`, `engine`, `security`/);
    assert.match(spec.body, /`testRefs\[\]`/);
    assert.match(spec.body, /"browser"/);
    assert.match(spec.body, /No Catch-All `codePaths\[\]` Dumping/i);
    if (mode === 'deepen_module') {
      assert.match(spec.title, /Deepen.*"auth"/);
      assert.match(spec.body, /`src\/auth\/oauth\.js`/);
      assert.match(spec.body, /Current Snapshot:.*Authentication/);
    }
  }

  // 3. DbStore.applyQaTreeChange enforces deepen_module validation & persists metadata
  let capturedSessionMetadata = null;
  const fakeClient = {
    async query(sql, params = []) {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('SELECT * FROM projects WHERE slug = $1')) {
        return { rows: [{ slug: 'demo', name: 'Demo', default_branch: 'v2' }], rowCount: 1 };
      }
      if (norm.startsWith('SELECT * FROM qa_project_state WHERE project_slug = $1')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const db = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });
  db.createItem = async (payload) => ({ id: 'FEAT-777', ...payload });
  db._enqueueSessionWithClient = async (_client, opts) => {
    capturedSessionMetadata = opts.metadata;
    return {
      item: { id: opts.itemId },
      session: { id: 'sess-db-deepen', metadata: opts.metadata },
      message: { id: 1, item_id: opts.itemId },
    };
  };

  await assert.rejects(
    () => db.applyQaTreeChange('demo', { mode: 'deepen_module', unmappedPaths: ['../escape.js'] }),
    (err) => err.status === 400
  );
  const dbDeepen = await db.applyQaTreeChange('demo', {
    mode: 'deepen_module',
    moduleId: 'auth',
    unmappedPaths: ['src/auth/oauth.js'],
    dispatchNow: true,
  });
  assert.equal(dbDeepen.applyMode, 'deepen_module');
  assert.deepEqual(capturedSessionMetadata, {
    qa_tree_apply_mode: 'deepen_module',
    qa_tree_module_id: 'auth',
    qa_tree_unmapped_paths: ['src/auth/oauth.js'],
  });

  // 4. HTTP API parity: POST /qa/tree/apply (deepen_module) & POST /qa/bug-hunt (scopeNodeIds + malformed rejection)
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  await store.ensureProjectAgent('demo');
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'feat102-api-tok',
    auth: { username: 'admin', passwordHash: hashPassword('secret-pass-102'), password: '' },
  });
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'secret-pass-102' }),
    });
    const opCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const opHeaders = { 'Content-Type': 'application/json', Cookie: opCookie };

    // 4a. Malformed bug-hunt scopes -> 400
    for (const badScope of [['../etc'], ['auth/login/extra'], ['auth login']]) {
      const badRes = await fetch(`${baseUrl}/api/projects/demo/qa/bug-hunt`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ scopeNodeIds: badScope }),
      });
      assert.equal(badRes.status, 400, `Expected 400 for malformed scope ${JSON.stringify(badScope)}`);
    }

    // 4b. Valid L2 bug-hunt scope -> 201 with modules + scopeNodeIds + metadata.qa_modules
    const goodBhRes = await fetch(`${baseUrl}/api/projects/demo/qa/bug-hunt`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ scopeNodeIds: ['auth/login'], lenses: ['api-auth-sse-fuzzer'] }),
    });
    assert.equal(goodBhRes.status, 201);
    const goodBh = await goodBhRes.json();
    assert.deepEqual(goodBh.modules, ['auth/login']);
    assert.deepEqual(goodBh.scopeNodeIds, ['auth/login']);
    assert.deepEqual(goodBh.session.metadata.qa_modules, ['auth/login']);

    // 4c. Invalid deepen_module traversal via HTTP -> 400
    const badApplyRes = await fetch(`${baseUrl}/api/projects/demo/qa/tree/apply`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ mode: 'deepen_module', unmappedPaths: ['../secrets.env'] }),
    });
    assert.equal(badApplyRes.status, 400);

    // 4d. Valid deepen_module via HTTP -> 201 with qa_tree_module_id + qa_tree_unmapped_paths metadata
    const goodApplyRes = await fetch(`${baseUrl}/api/projects/demo/qa/tree/apply`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        mode: 'deepen_module',
        moduleId: 'auth',
        unmappedPaths: ['src/auth/oauth.js'],
      }),
    });
    assert.equal(goodApplyRes.status, 201);
    const goodApply = await goodApplyRes.json();
    assert.equal(goodApply.applyMode, 'deepen_module');
    assert.equal(goodApply.session.metadata.qa_tree_apply_mode, 'deepen_module');
    assert.equal(goodApply.session.metadata.qa_tree_module_id, 'auth');
    assert.deepEqual(goodApply.session.metadata.qa_tree_unmapped_paths, ['src/auth/oauth.js']);
    assert.match(goodApply.item.body, /Full-Surface Behavioral Coverage Requirements/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
