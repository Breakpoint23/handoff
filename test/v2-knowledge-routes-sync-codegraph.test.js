import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DbStore } from '../src/core/db-store.js';
import { hashPassword } from '../src/core/auth.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import { HandoffApiClient } from '../src/core/api-client.js';
import { createUtilityScheduler } from '../src/core/utility-scheduler.js';
import { computeContentSha } from '../src/core/knowledge/markdown-graph.js';
import {
  CODE_GRAPH_PROVENANCE,
  QA_TREE_JOIN_PROVENANCE,
  buildQaCodeCoverageGraph,
  buildRepoCodeGraph,
  extractJsModuleSymbols,
  makeCodeFileNodeId,
  makeCodeSymbolNodeId,
  makeQaNodeId,
} from '../src/core/knowledge/code-graph.js';
import {
  VAULT_SYNC_JOB_ID,
  buildConflictCopyPath,
  createKnowledgeVaultSyncJob,
  emitHandoffProjections,
  guardVaultFilesBeforeGitAdd,
  renderJsonCanvas10,
  renderObsidianBaseYaml,
  runVaultSyncOnce,
  scanVaultContentForSecrets,
} from '../src/core/knowledge/vault-sync.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempDir(prefix = 'handoff-feat116-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function loginOperator(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, 'operator login should succeed');
  const setCookie = res.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.includes('='), 'login should set session cookie');
  return cookiePair;
}

test('FEAT-116 Auth Partitioning & Feature Gate: runner bearer tokens receive HTTP 403 on human-note mutations & vault init, while Tier 1 & Tier 3 work as partitioned', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo Project' });

  const runnerToken = 'runner-secret-token-0123456789abcdef012345';
  const sessionSecret = 'session-secret-key-0123456789abcdef012345';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      password: '',
      passwordHash: hashPassword('operator-password-123'),
      sessionSecret,
    },
    features: { knowledgeVault: true },
  });

  try {
    const cookie = await loginOperator(baseUrl, 'admin', 'operator-password-123');
    const runnerHeaders = {
      Authorization: `Bearer ${runnerToken}`,
      'Content-Type': 'application/json',
    };
    const opHeaders = {
      Cookie: cookie,
      Origin: baseUrl,
      'Content-Type': 'application/json',
    };

    // Unauthenticated requests are rejected with 401
    const unauthRead = await fetch(`${baseUrl}/api/knowledge/query?q=test`);
    assert.equal(unauthRead.status, 401);
    const unauthRunner = await fetch(`${baseUrl}/api/runner/knowledge/sync-state`);
    assert.equal(unauthRunner.status, 401);

    // Operator cannot hit Tier 1 runner-only endpoints without runner token (401)
    const opToRunner = await fetch(`${baseUrl}/api/runner/knowledge/sync-state`, {
      headers: { Cookie: cookie },
    });
    assert.equal(opToRunner.status, 401);

    // Runner bearer token MUST receive HTTP 403 on ALL Tier 2 operator mutations & vault init
    const runnerInit = await fetch(`${baseUrl}/api/knowledge/vault/init`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ vaultOwnerRunnerId: 'runner-1' }),
    });
    assert.equal(runnerInit.status, 403);
    assert.equal((await runnerInit.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    const runnerSettings = await fetch(`${baseUrl}/api/knowledge/vault/settings`, {
      method: 'PUT',
      headers: runnerHeaders,
      body: JSON.stringify({ secretPolicy: 'block' }),
    });
    assert.equal(runnerSettings.status, 403);
    assert.equal((await runnerSettings.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    const runnerCreate = await fetch(`${baseUrl}/api/knowledge/notes`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ path: 'projects/demo/note.md', content: '# Hijack' }),
    });
    assert.equal(runnerCreate.status, 403);
    assert.equal((await runnerCreate.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    const runnerPut = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/note.md`, {
      method: 'PUT',
      headers: runnerHeaders,
      body: JSON.stringify({ content: '# Hijack' }),
    });
    assert.equal(runnerPut.status, 403);
    assert.equal((await runnerPut.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    const runnerDelete = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/note.md`, {
      method: 'DELETE',
      headers: runnerHeaders,
    });
    assert.equal(runnerDelete.status, 403);
    assert.equal((await runnerDelete.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    // Operator succeeds on 1-click vault init
    const opInit = await fetch(`${baseUrl}/api/knowledge/vault/init`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ vaultOwnerRunnerId: 'runner-1', includeKanban: true }),
    });
    assert.equal(opInit.status, 201);
    const initJson = await opInit.json();
    assert.equal(initJson.ok, true);
    assert.equal(initJson.settings.initialized, true);
    assert.equal(initJson.settings.vaultOwnerRunnerId, 'runner-1');
    assert.ok(initJson.seededNotes.includes('_shared/INDEX.md'));
    assert.ok(initJson.seededNotes.includes('projects/demo/README.md'));

    // Operator cannot directly mutate read-only `_handoff/` zone (403 READ_ONLY_ZONE)
    const handoffMut = await fetch(`${baseUrl}/api/knowledge/notes`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ path: '_handoff/demo/items/FEAT-1.md', content: '# Fake' }),
    });
    assert.equal(handoffMut.status, 403);
    assert.equal((await handoffMut.json()).code, 'READ_ONLY_ZONE');

    // Both operator and runner bearer token can read Tier 3 GET /api/knowledge/*
    for (const headers of [
      { Cookie: cookie },
      { Authorization: `Bearer ${runnerToken}` },
    ]) {
      const qRes = await fetch(`${baseUrl}/api/knowledge/query?q=Workspace`, { headers });
      assert.equal(qRes.status, 200);
      const qBody = await qRes.json();
      assert.equal(qBody.ok, true);
      assert.ok(qBody.ranked.length >= 1);

      const statusRes = await fetch(`${baseUrl}/api/knowledge/vault/status`, { headers });
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.settings.initialized, true);
    }

    // Runner bearer token succeeds on Tier 1 /api/runner/knowledge/*
    const runnerStateRes = await fetch(`${baseUrl}/api/runner/knowledge/sync-state`, {
      headers: { Authorization: `Bearer ${runnerToken}` },
    });
    assert.equal(runnerStateRes.status, 200);
    assert.equal((await runnerStateRes.json()).ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-116 Auth Partitioning (no web password) & knowledgeVault kill-switch: runner token still gets 403 on mutations and disabled flag blocks all 3 tiers', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'local-runner-token-0123456789abcdef012345';

  // Case 1: authEnabled=false, runnerToken set -> explicit runner bearer token STILL gets 403 on Tier 2
  const { server: s1, baseUrl: url1 } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
    features: { knowledgeVault: true },
  });
  try {
    const res = await fetch(`${url1}/api/knowledge/notes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: '_shared/x.md', content: '# Nope' }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'FORBIDDEN_RUNNER_SCOPE');
  } finally {
    await new Promise((resolve) => s1.close(resolve));
  }

  // Case 2: knowledgeVault disabled -> all 3 tiers return 403 FEATURE_DISABLED
  const { server: s2, baseUrl: url2 } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
    features: { knowledgeVault: false },
  });
  try {
    const tier1 = await fetch(`${url2}/api/runner/knowledge/sync-state`, {
      headers: { Authorization: `Bearer ${runnerToken}` },
    });
    assert.equal(tier1.status, 403);
    assert.equal((await tier1.json()).code, 'FEATURE_DISABLED');

    const tier2 = await fetch(`${url2}/api/knowledge/vault/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(tier2.status, 403);
    assert.equal((await tier2.json()).code, 'FEATURE_DISABLED');

    const tier3 = await fetch(`${url2}/api/knowledge/query?q=test`);
    assert.equal(tier3.status, 403);
    assert.equal((await tier3.json()).code, 'FEATURE_DISABLED');
  } finally {
    await new Promise((resolve) => s2.close(resolve));
  }
});

test('FEAT-116 RFC 9110 If-Match / 412 Precondition Failed & Tier 3 query/impact/autocomplete', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo' });
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-ifmatch-0123456789abcdef0123456789',
    auth: { password: '', passwordHash: '' },
    features: { knowledgeVault: true },
  });

  try {
    // Create note v1
    const v1Content = `---
title: "API Gateway Design"
tags: [gateway, security]
documents_code:
  - src/core/gateway.js
---
# API Gateway Design

Links to [[_shared/glossary]] and implements FEAT-116. #architecture
`;
    const createRes = await fetch(`${baseUrl}/api/knowledge/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'projects/demo/gateway.md', content: v1Content }),
    });
    assert.equal(createRes.status, 201);
    const v1Etag = createRes.headers.get('etag');
    const v1Sha = computeContentSha(v1Content);
    assert.equal(v1Etag, `"${v1Sha}"`);
    const createdBody = await createRes.json();
    assert.equal(createdBody.pendingWrite.operation, 'upsert');
    assert.equal(createdBody.pendingWrite.note_path, 'projects/demo/gateway.md');

    // Duplicate POST without If-Match -> 409; with If-None-Match: * -> 412
    const dup409 = await fetch(`${baseUrl}/api/knowledge/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'projects/demo/gateway.md', content: '# Dup' }),
    });
    assert.equal(dup409.status, 409);

    const dup412 = await fetch(`${baseUrl}/api/knowledge/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' },
      body: JSON.stringify({ path: 'projects/demo/gateway.md', content: '# Dup' }),
    });
    assert.equal(dup412.status, 412);

    // PUT without If-Match -> 412 Precondition Failed
    const missingIfMatch = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# Missing ETag' }),
    });
    assert.equal(missingIfMatch.status, 412);
    assert.equal(missingIfMatch.headers.get('etag'), `"${v1Sha}"`);

    // PUT with stale If-Match -> 412 Precondition Failed
    const staleIfMatch = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': '"00000000000000000000000000000000"',
      },
      body: JSON.stringify({ content: '# Stale' }),
    });
    assert.equal(staleIfMatch.status, 412);
    const staleJson = await staleIfMatch.json();
    assert.equal(staleJson.code, 'PRECONDITION_FAILED');
    assert.equal(staleJson.current_rev_sha, v1Sha);

    // PUT with matching If-Match -> 200 + new ETag
    const v2Content = v1Content + '\nUpdated gateway details.\n';
    const v2Sha = computeContentSha(v2Content);
    const updateRes = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': `"${v1Sha}"` },
      body: JSON.stringify({ content: v2Content }),
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.headers.get('etag'), `"${v2Sha}"`);

    // Single-note GET returns ETag + outboundEdges
    const getRes = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('etag'), `"${v2Sha}"`);
    const getJson = await getRes.json();
    assert.equal(getJson.note.rev_sha, v2Sha);
    assert.ok(getJson.outboundEdges.some((e) => e.rel_type === 'documents_code'));
    assert.ok(getJson.outboundEdges.some((e) => e.rel_type === 'mentions_item' && e.dst_id === 'item:FEAT-116'));

    // Autocomplete for [[ wikilink and # tag
    const autoLink = await fetch(`${baseUrl}/api/knowledge/autocomplete?type=wikilink&q=gate`);
    assert.equal(autoLink.status, 200);
    const autoLinkJson = await autoLink.json();
    assert.ok(autoLinkJson.suggestions.some((s) => s.insertText === '[[projects/demo/gateway]]'));

    const autoTag = await fetch(`${baseUrl}/api/knowledge/autocomplete?type=tag&q=arch`);
    assert.equal(autoTag.status, 200);
    const autoTagJson = await autoTag.json();
    assert.ok(autoTagJson.suggestions.some((s) => s.insertText === '#architecture'));

    // Query with FTS + k-hop + PPR + context budget
    const queryRes = await fetch(`${baseUrl}/api/knowledge/query?q=gateway&maxBytes=2048`);
    assert.equal(queryRes.status, 200);
    const queryJson = await queryRes.json();
    assert.ok(queryJson.ranked.some((r) => r.id === 'note:projects/demo/gateway.md'));
    assert.ok(queryJson.context.byteLength > 0);
    assert.ok(queryJson.context.byteLength <= 2048);

    // Impact query from documented code file finds the note
    const impactRes = await fetch(
      `${baseUrl}/api/knowledge/impact?target=src/core/gateway.js&project=demo`
    );
    assert.equal(impactRes.status, 200);
    const impactJson = await impactRes.json();
    assert.ok(impactJson.impacted.notes.some((n) => n.path === 'projects/demo/gateway.md'));

    // DELETE with stale If-Match -> 412; with current If-Match -> 200
    const staleDel = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`, {
      method: 'DELETE',
      headers: { 'If-Match': `"${v1Sha}"` },
    });
    assert.equal(staleDel.status, 412);

    const okDel = await fetch(`${baseUrl}/api/knowledge/notes/projects/demo/gateway.md`, {
      method: 'DELETE',
      headers: { 'If-Match': `"${v2Sha}"` },
    });
    assert.equal(okDel.status, 200);
    const okDelJson = await okDel.json();
    assert.equal(okDelJson.deleted, true);
    assert.equal(okDelJson.pendingWrite.operation, 'delete');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-116 Static Code-Symbol Indexer & Postgres qa_project_state.tree_snapshot join (MemoryDbStore + DbStore SQL contract)', async () => {
  // 1. Unit test static JS/ESM extraction (ignoring comments)
  const sampleSrc = `
// import ignored from './commented.js';
/* export function ignoredBlock() {} */
import fs from 'node:fs';
import { helperA, helperB as b } from './helpers/util';
import './side-effect.js';
export { reExported as renamedExport } from './retarget.js';
export * as nsAll from './namespace.js';
const dyn = () => import('./lazy.js');
const cjs = require('./legacy');

export async function runEngine() {}
export class EngineRunner {}
export const ENGINE_VERSION = 2;
export const { alpha, beta: betaOut } = config;
export default function mainEntry() {}
`;
  const extracted = extractJsModuleSymbols(sampleSrc, { relPath: 'src/engine.js' });
  const importSpecs = extracted.imports.map((i) => i.specifier).sort();
  assert.deepEqual(importSpecs, [
    './helpers/util',
    './lazy.js',
    './legacy',
    './namespace.js',
    './retarget.js',
    './side-effect.js',
    'node:fs',
  ]);
  const exportNames = extracted.exports.map((e) => e.name).sort();
  assert.deepEqual(exportNames, [
    'ENGINE_VERSION',
    'EngineRunner',
    'alpha',
    'betaOut',
    'default',
    'mainEntry',
    'nsAll',
    'renamedExport',
    'runEngine',
  ]);

  // 2. Build repo code graph from temp directory (NO .handoff/qa.json on disk!)
  const tmpRepo = makeTempDir('handoff-codegraph-');
  try {
    fs.mkdirSync(path.join(tmpRepo, 'src/routes'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'src/core'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'src/core/auth.js'),
      'export function verifyToken() { return true; }\nexport const TOKEN_TTL = 60;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'src/routes/login.js'),
      "import { verifyToken } from '../core/auth.js';\nexport function handleLogin() { return verifyToken(); }\n",
      'utf8'
    );

    const codeGraph = buildRepoCodeGraph({ repoRoot: tmpRepo, project: 'webapp' });
    assert.equal(codeGraph.stats.codeFileCount, 2);
    assert.equal(codeGraph.stats.symbolCount, 3);
    assert.equal(codeGraph.stats.importEdgeCount, 1);
    assert.equal(codeGraph.stats.exportEdgeCount, 3);

    const loginId = makeCodeFileNodeId('webapp', 'src/routes/login.js');
    const authId = makeCodeFileNodeId('webapp', 'src/core/auth.js');
    const verifySymId = makeCodeSymbolNodeId('webapp', 'src/core/auth.js', 'verifyToken');
    assert.ok(codeGraph.edges.some((e) => e.src_id === loginId && e.dst_id === authId && e.rel_type === 'imports'));
    assert.ok(codeGraph.edges.some((e) => e.src_id === authId && e.dst_id === verifySymId && e.rel_type === 'exports_symbol'));

    // 3. End-to-end join against persisted qa_project_state.tree_snapshot via HTTP API + MemoryDbStore
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'webapp', name: 'Web App' });
    await store.upsertQaProjectSnapshots('runner-1', [
      {
        projectSlug: 'webapp',
        headSha: 'abc1234',
        manifestPresent: true,
        manifestValid: true,
        schemaVersion: 2,
        treeSnapshot: {
          schemaVersion: 2,
          modules: [
            {
              id: 'auth-api',
              name: 'Authentication API',
              description: 'Login & token verification',
              surface: 'api',
              risk: 'high',
              codePaths: ['src/routes/login.js', 'src/core/'],
              routes: ['/api/auth/login'],
              features: [
                {
                  id: 'session-login',
                  name: 'Session Login',
                  route: '/api/auth/login',
                  codePaths: ['src/routes/login.js'],
                },
              ],
            },
          ],
        },
      },
    ]);

    const runnerToken = 'codegraph-runner-token-0123456789abcdef0123';
    const { server, baseUrl } = await startTestServer(store, {
      runnerToken,
      auth: { password: '', passwordHash: '' },
      features: { knowledgeVault: true },
    });

    try {
      const ingestRes = await fetch(`${baseUrl}/api/runner/knowledge/code-graph`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          runnerId: 'runner-1',
          project: 'webapp',
          headSha: 'abc1234',
          nodes: codeGraph.nodes,
          edges: codeGraph.edges,
        }),
      });
      assert.equal(ingestRes.status, 200);
      const ingestJson = await ingestRes.json();
      assert.equal(ingestJson.codeFileCount, 2);
      assert.equal(ingestJson.symbolCount, 3);
      assert.equal(ingestJson.qaNodeCount, 2); // module + feature
      assert.equal(ingestJson.qaCoverageEdgeCount, 3); // module->2 files + feature->1 file

      // Blast-radius impact on src/core/auth.js must surface login.js (imports) AND auth-api (qa_covers_code)
      const impactRes = await fetch(
        `${baseUrl}/api/knowledge/impact?target=src/core/auth.js&project=webapp&maxDepth=2`
      );
      assert.equal(impactRes.status, 200);
      const impactJson = await impactRes.json();
      assert.ok(impactJson.impacted.code.some((n) => n.id === loginId));
      assert.ok(impactJson.impacted.symbols.some((n) => n.id === verifySymId));
      assert.ok(
        impactJson.impacted.qaCoverage.some((n) => n.id === makeQaNodeId('webapp', 'auth-api'))
      );
      assert.ok(
        impactJson.edges.some(
          (e) =>
            e.rel_type === 'qa_covers_code' &&
            e.src_id === makeQaNodeId('webapp', 'auth-api') &&
            e.dst_id === authId &&
            e.provenance === QA_TREE_JOIN_PROVENANCE
        )
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 4. DbStore SQL contract test: verifies Postgres join queries qa_project_state.tree_snapshot
    const executedSql = [];
    const fakeClient = {
      async query(sql, params) {
        executedSql.push({ sql: String(sql), params });
        if (/SELECT tree_snapshot, head_sha FROM qa_project_state/i.test(sql)) {
          return {
            rows: [
              {
                head_sha: 'abc1234',
                tree_snapshot: {
                  modules: [
                    {
                      id: 'auth-api',
                      name: 'Auth API',
                      codePaths: ['src/core/auth.js'],
                      routes: ['/api/auth/login'],
                      features: [],
                    },
                  ],
                },
              },
            ],
          };
        }
        return { rows: [], rowCount: 2 };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async query(sql, params) {
        return fakeClient.query(sql, params);
      },
    };
    const dbStore = new DbStore(fakePool);
    const sqlRes = await dbStore.ingestProjectCodeGraph({
      project: 'webapp',
      nodes: codeGraph.nodes,
      edges: codeGraph.edges,
      replaceProject: true,
    });
    assert.equal(sqlRes.qaNodeCount, 1);
    assert.equal(sqlRes.qaCoverageEdgeCount, 1);
    assert.ok(
      executedSql.some((q) => /SELECT tree_snapshot, head_sha FROM qa_project_state/i.test(q.sql)),
      'DbStore must read qa_project_state.tree_snapshot from Postgres'
    );
    const edgeInsert = executedSql.find((q) => /INSERT INTO graph_edges/i.test(q.sql));
    assert.ok(edgeInsert, 'DbStore must batch-insert graph_edges');
    assert.ok(edgeInsert.params[2].includes('qa_covers_code'));
    assert.ok(edgeInsert.params[2].includes('imports'));
    assert.ok(edgeInsert.params[2].includes('exports_symbol'));
    assert.ok(edgeInsert.params[4].includes(CODE_GRAPH_PROVENANCE));
    assert.ok(edgeInsert.params[4].includes(QA_TREE_JOIN_PROVENANCE));

    // Also verify buildQaCodeCoverageGraph directly
    const directJoin = buildQaCodeCoverageGraph({
      project: 'webapp',
      treeSnapshot: {
        modules: [{ id: 'm1', name: 'M1', codePaths: ['src/core'], routes: ['/x'], features: [] }],
      },
      codeFilePaths: ['src/core/auth.js'],
    });
    assert.equal(directJoin.qaEdges.length, 1);
    assert.equal(directJoin.qaEdges[0].rel_type, 'qa_covers_code');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('FEAT-116 Leader-Gated UtilityScheduler Git Sync: preserves human edits, drains pending writes, writes conflict copies, emits _handoff/ .base/.canvas, and guards secrets before git add', async () => {
  const workDir = makeTempDir('handoff-vault-sync-');
  const bareRemote = path.join(workDir, 'remote.git');
  const vaultA = path.join(workDir, 'vault-runner-a');
  const vaultB = path.join(workDir, 'vault-runner-b');
  const humanClone = path.join(workDir, 'vault-human');
  const sampleRepo = path.join(workDir, 'repo-demo');

  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo Project' });
  const item1 = await store.createItem({
    project: 'demo',
    type: 'feature',
    title: 'Implement Knowledge Sync',
    priority: 'high',
    status: 'in_progress',
    labels: ['knowledge', 'git'],
    body: 'Track sync loop with FEAT-116.',
  });
  await store.createProposal({
    mode: 'plan',
    itemId: item1.id,
    title: 'Vault Sync Plan',
    summary: 'Plan summary',
    payload: { plan: '## Plan\n- Safe rebase\n- Secret guard' },
  });

  const runnerToken = 'vault-sync-runner-token-0123456789abcdef0123';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
    features: { knowledgeVault: true },
  });

  try {
    // 1. Initialize bare Git remote & seed initial commit
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '--initial-branch=main']);

    git(workDir, ['clone', bareRemote, humanClone]);
    git(humanClone, ['config', 'user.name', 'Human Author']);
    git(humanClone, ['config', 'user.email', 'human@example.com']);
    fs.mkdirSync(path.join(humanClone, 'projects/demo'), { recursive: true });
    fs.mkdirSync(path.join(humanClone, '_shared'), { recursive: true });
    const specInitial = '---\ntitle: "Demo Spec"\n---\n# Demo Spec\n\nInitial version.\n';
    fs.writeFileSync(path.join(humanClone, 'projects/demo/spec.md'), specInitial, 'utf8');
    fs.writeFileSync(path.join(humanClone, '_shared/notes.md'), '# Shared Notes\nInitial.\n', 'utf8');
    git(humanClone, ['add', '.']);
    git(humanClone, ['commit', '-m', 'seed vault']);
    git(humanClone, ['push', '-u', 'origin', 'main']);

    // Clone for runner-a and runner-b
    git(workDir, ['clone', bareRemote, vaultA]);
    git(workDir, ['clone', bareRemote, vaultB]);

    // Create sample local project repo for code-graph indexing during vault sync
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });
    git(sampleRepo, ['init', '--initial-branch=main']);
    git(sampleRepo, ['config', 'user.name', 'Dev']);
    git(sampleRepo, ['config', 'user.email', 'dev@example.com']);
    fs.writeFileSync(path.join(sampleRepo, 'src/a.js'), 'export const A = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(sampleRepo, 'src/b.js'),
      "import { A } from './a.js';\nexport function getA() { return A; }\n",
      'utf8'
    );
    git(sampleRepo, ['add', '.']);
    git(sampleRepo, ['commit', '-m', 'init repo']);

    // Pin vault_owner_runner_id = 'runner-a' with includeKanban: true
    await store.saveKnowledgeVaultSettings({
      vaultOwnerRunnerId: 'runner-a',
      secretPolicy: 'block',
      includeKanban: true,
      initialized: true,
    });

    const client = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    let fakeClock = Date.parse('2027-01-01T20:00:00Z');
    const nowFn = () => fakeClock;

    // 2. Non-owner runner-b is skipped by leader gating
    const bSkip = await runVaultSyncOnce({
      client,
      runnerId: 'runner-b',
      vaultDir: vaultB,
      nowFn,
    });
    assert.equal(bSkip.ok, true);
    assert.equal(bSkip.status, 'skipped');
    assert.equal(bSkip.summary.reason, 'not_vault_owner');

    // 3. Simulate concurrent human remote commit + local uncommitted human edit + approved pending write
    fs.writeFileSync(
      path.join(humanClone, '_shared/remote-human.md'),
      '# Remote Human Edit\nCreated on laptop.\n',
      'utf8'
    );
    git(humanClone, ['add', '.']);
    git(humanClone, ['commit', '-m', 'human remote edit']);
    git(humanClone, ['push', 'origin', 'main']);

    // Local uncommitted human edit on vaultA (must survive `git pull --rebase --autostash`!)
    fs.writeFileSync(
      path.join(vaultA, '_shared/local-human.md'),
      '# Local Human Edit\nUncommitted note on host.\n',
      'utf8'
    );

    // Enqueue approved pending write (upsert new note)
    await store.enqueueKnowledgePendingWrite({
      notePath: 'projects/demo/approved-update.md',
      operation: 'upsert',
      content: '---\ntitle: "Approved Update"\n---\n# Approved Update\n\nDrained from Postgres outbox.\n',
      expectedRevSha: '',
    });

    // Drop a secret-bearing file while secretPolicy === 'block' (must be BLOCKED before git add!)
    const leakedGhp = 'ghp_1234567890abcdefghijklmnop123456';
    fs.writeFileSync(
      path.join(vaultA, '_shared/leaky.md'),
      `# Leaky Note\nDo not commit token: ${leakedGhp}\n`,
      'utf8'
    );

    // Schedule & execute on createUtilityScheduler
    const scheduler = createUtilityScheduler({ randomFn: () => 0.5, nowFn });
    scheduler.registerJob({
      id: VAULT_SYNC_JOB_ID,
      intervalMs: 60_000,
      run: createKnowledgeVaultSyncJob({
        client,
        runnerId: 'runner-a',
        getVaultDir: () => vaultA,
        getCwdByProject: () => ({ demo: sampleRepo }),
        nowFn,
      }),
    });

    const firstRun = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(firstRun.ok, true);
    assert.equal(firstRun.status, 'warn'); // warn because leaky.md was blocked
    assert.equal(firstRun.summary.pulled, true);
    assert.equal(firstRun.summary.pendingWritesApplied, 1);
    assert.equal(firstRun.summary.committed, true);
    assert.equal(firstRun.summary.pushed, true);
    assert.equal(firstRun.summary.codeGraphsIndexed, 1);
    assert.ok(firstRun.summary.blockedFiles.some((f) => f.path === '_shared/leaky.md'));

    // Verify human edits & approved write are all preserved in vaultA
    assert.equal(fs.existsSync(path.join(vaultA, '_shared/remote-human.md')), true);
    assert.equal(fs.existsSync(path.join(vaultA, '_shared/local-human.md')), true);
    assert.equal(fs.existsSync(path.join(vaultA, 'projects/demo/approved-update.md')), true);

    // Verify 1-way `_handoff/` projections: item .md, plan .md, valid .base (table/cards/kanban), JSON Canvas 1.0
    const itemMdPath = path.join(vaultA, `_handoff/demo/items/${item1.id}.md`);
    assert.equal(fs.existsSync(itemMdPath), true);
    assert.match(fs.readFileSync(itemMdPath, 'utf8'), /readonly: true/);

    const baseYaml = fs.readFileSync(path.join(vaultA, '_handoff/demo/items.base'), 'utf8');
    assert.match(baseYaml, /type: table/);
    assert.match(baseYaml, /type: cards/);
    assert.match(baseYaml, /type: kanban/);

    const canvasJson = JSON.parse(
      fs.readFileSync(path.join(vaultA, '_handoff/demo/overview.canvas'), 'utf8')
    );
    assert.ok(Array.isArray(canvasJson.nodes) && canvasJson.nodes.length >= 2);
    assert.ok(Array.isArray(canvasJson.edges) && canvasJson.edges.length >= 1);
    assert.ok(canvasJson.nodes.some((n) => n.type === 'file' && n.file === `_handoff/demo/items/${item1.id}.md`));

    // Verify blocked secret NEVER entered Git history on remote.git and NEVER entered Postgres!
    const remoteLogPatch = git(bareRemote, ['log', '-p', 'main']);
    assert.equal(remoteLogPatch.includes(leakedGhp), false, 'blocked secret must NEVER appear in git history');
    const leakyInDb = await store.getKnowledgeNote('_shared/leaky.md');
    assert.equal(leakyInDb, null, 'blocked secret note must NOT be ingested into Postgres');

    // Clean notes WERE ingested into Postgres
    const localHumanInDb = await store.getKnowledgeNote('_shared/local-human.md');
    assert.ok(localHumanInDb, 'human edit should be ingested into Postgres');

    // Remove the blocked file so next test covers conflict copy + redact mode cleanly
    fs.unlinkSync(path.join(vaultA, '_shared/leaky.md'));

    // 4. Test lease contention when owner pinning is cleared: runner-a holds active lease -> runner-b skipped
    await store.saveKnowledgeVaultSettings({ vaultOwnerRunnerId: '', secretPolicy: 'redact' });
    const bContended = await runVaultSyncOnce({
      client,
      runnerId: 'runner-b',
      vaultDir: vaultB,
      nowFn,
    });
    assert.equal(bContended.ok, true);
    assert.equal(bContended.status, 'skipped');
    assert.equal(bContended.summary.reason, 'lease_held_by_other');

    // 5. Test deterministic `.conflict-<ts>.md` copy on pending write divergence + redact mode before git add
    fakeClock = Date.parse('2027-01-01T20:05:00Z');
    const humanSpecEdit = '---\ntitle: "Demo Spec"\n---\n# Demo Spec\n\nHuman edited on disk first!\n';
    fs.writeFileSync(path.join(vaultA, 'projects/demo/spec.md'), humanSpecEdit, 'utf8');

    // Pending write expects OLD rev_sha (diverged from human edit on disk)
    await store.enqueueKnowledgePendingWrite({
      notePath: 'projects/demo/spec.md',
      operation: 'upsert',
      content: '---\ntitle: "Demo Spec"\n---\n# Demo Spec\n\nAgent proposed version.\n',
      expectedRevSha: computeContentSha(specInitial),
    });

    // Drop a secret-bearing note under `secretPolicy: 'redact'` -> must be redacted BEFORE git add!
    const rawBearer = 'Bearer supersecrettokenvalue1234567890abcdef';
    fs.writeFileSync(
      path.join(vaultA, '_shared/redact-me.md'),
      `# Diagnostics\nAuthorization: ${rawBearer}\n`,
      'utf8'
    );

    const secondRun = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(secondRun.ok, true);
    assert.equal(secondRun.summary.pushed, true);

    // Human edit on projects/demo/spec.md is preserved verbatim!
    assert.equal(fs.readFileSync(path.join(vaultA, 'projects/demo/spec.md'), 'utf8'), humanSpecEdit);

    // Deterministic conflict copy created for incoming divergent write
    const expectedConflictRel = 'projects/demo/spec.conflict-20270101T200500Z.md';
    assert.ok(secondRun.summary.conflictCopies.includes(expectedConflictRel));
    assert.match(
      fs.readFileSync(path.join(vaultA, expectedConflictRel), 'utf8'),
      /Agent proposed version\./
    );

    // Secret in _shared/redact-me.md was redacted BEFORE git add and absent from remote Git history
    assert.ok(secondRun.summary.redactedFiles.some((f) => f.path === '_shared/redact-me.md'));
    const redactOnDisk = fs.readFileSync(path.join(vaultA, '_shared/redact-me.md'), 'utf8');
    assert.equal(redactOnDisk.includes('supersecrettokenvalue1234567890abcdef'), false);
    assert.match(redactOnDisk, /\[REDACTED\]/);

    const remoteLogAfterRedact = git(bareRemote, ['log', '-p', 'main']);
    assert.equal(
      remoteLogAfterRedact.includes('supersecrettokenvalue1234567890abcdef'),
      false,
      'raw secret must never be committed in redact mode'
    );
    assert.equal(remoteLogAfterRedact.includes(leakedGhp), false);

    // 6. Test real Git rebase/autostash divergence (human remote commit vs conflicting local uncommitted edit)
    fakeClock = Date.parse('2027-01-01T20:10:00Z');
    git(humanClone, ['pull', '--rebase', 'origin', 'main']);
    fs.writeFileSync(
      path.join(humanClone, '_shared/notes.md'),
      '# Shared Notes\nRemote edit from laptop.\n',
      'utf8'
    );
    git(humanClone, ['add', '_shared/notes.md']);
    git(humanClone, ['commit', '-m', 'remote conflicting edit on shared notes']);
    git(humanClone, ['push', 'origin', 'main']);

    // Conflicting uncommitted edit on the exact same line in vaultA
    fs.writeFileSync(
      path.join(vaultA, '_shared/notes.md'),
      '# Shared Notes\nHost human uncommitted edit.\n',
      'utf8'
    );

    const thirdRun = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(thirdRun.ok, true);
    assert.equal(thirdRun.summary.pulled, true);
    assert.equal(thirdRun.summary.pushed, true);
    assert.ok(
      thirdRun.summary.conflictCopies.includes('_shared/notes.conflict-20270101T201000Z.md'),
      'Git divergence must emit deterministic conflict copy'
    );
    const notesAfterConflict = fs.readFileSync(path.join(vaultA, '_shared/notes.md'), 'utf8');
    const conflictCopyText = fs.readFileSync(
      path.join(vaultA, '_shared/notes.conflict-20270101T201000Z.md'),
      'utf8'
    );
    assert.equal(notesAfterConflict.includes('<<<<<<<'), false, 'zero conflict markers left in note');
    assert.equal(conflictCopyText.includes('<<<<<<<'), false, 'zero conflict markers left in conflict copy');
    assert.match(notesAfterConflict, /Host human uncommitted edit\./);
    assert.match(conflictCopyText, /Remote edit from laptop\./);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('FEAT-116 DbStore & MemoryDbStore parity for all new knowledge vault & code-graph methods', () => {
  const methods = [
    'getKnowledgeVaultSettings',
    'saveKnowledgeVaultSettings',
    'getKnowledgeNotesByPaths',
    'getGraphNode',
    'listGraphNodes',
    'listGraphEdgesForNode',
    'ingestProjectCodeGraph',
    'getKnowledgeHandoffExport',
    'getKnowledgeStats',
  ];
  for (const name of methods) {
    assert.equal(typeof DbStore.prototype[name], 'function', `DbStore.${name} must exist`);
    assert.equal(typeof MemoryDbStore.prototype[name], 'function', `MemoryDbStore.${name} must exist`);
  }
});

test('FEAT-116 vault-sync helpers: conflict naming, secret scanning (failure-triage + http-fuzzer rules), .base and .canvas emitters', () => {
  assert.equal(
    buildConflictCopyPath('projects/handoff/plan.md', { nowMs: Date.parse('2027-01-01T12:34:56Z') }),
    'projects/handoff/plan.conflict-20270101T123456Z.md'
  );

  const scan = scanVaultContentForSecrets(
    'token=my_secret_value_1234\nCookie: session=abc123456789\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n'
  );
  assert.equal(scan.hasSecrets, true);
  assert.ok(scan.matchCount >= 2);
  assert.equal(scan.redacted.includes('my_secret_value_1234'), false);
  assert.equal(scan.redacted.includes('abc123456789'), false);
  assert.match(scan.redacted, /\[REDACTED_PRIVATE_KEY\]/);

  const baseNoKanban = renderObsidianBaseYaml({ folder: '_handoff/demo/items', includeKanban: false });
  assert.match(baseNoKanban, /type: table/);
  assert.match(baseNoKanban, /type: cards/);
  assert.equal(baseNoKanban.includes('type: kanban'), false);

  const canvas = JSON.parse(
    renderJsonCanvas10({
      title: 'Workspace',
      projects: [{ slug: 'alpha', name: 'Alpha' }],
      items: [{ id: 'FEAT-1', project: 'alpha', status: 'todo' }],
    })
  );
  assert.equal(canvas.nodes.length, 2);
  assert.equal(canvas.edges.length, 1);

  const tmp = makeTempDir('handoff-guard-');
  try {
    fs.writeFileSync(path.join(tmp, 'clean.md'), '# Clean\nNo secrets here.\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'dirty.md'), 'api_key="sk-proj-abcdefghijklmnopqrstuvwxyz1234"\n', 'utf8');
    const blocked = guardVaultFilesBeforeGitAdd(tmp, ['clean.md', 'dirty.md'], {
      secretPolicy: 'block',
    });
    assert.deepEqual(blocked.stagePaths, ['clean.md']);
    assert.equal(blocked.blockedFiles.length, 1);
    assert.equal(blocked.blockedFiles[0].path, 'dirty.md');

    const projRes = emitHandoffProjections(tmp, {
      projects: [{ slug: 'alpha', name: 'Alpha' }],
      items: [{ id: 'FEAT-1', project: 'alpha', status: 'todo', title: 'Test', body: 'Hello' }],
      plans: [],
    });
    assert.ok(projRes.written.includes('_handoff/alpha/items/FEAT-1.md'));
    assert.ok(projRes.written.includes('_handoff/alpha/items.base'));
    assert.ok(projRes.written.includes('_handoff/alpha/overview.canvas'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FEAT-116 Review Regressions: chunked >500-note ingest, pre-staged secret unstaging, non-ASCII paths, merge-abort safety, frontmatter documents_code preservation & >600-char ESM imports', async () => {
  // 1. Multi-line >600-char ESM import & >1200-char re-export extraction
  const manySymbols = Array.from({ length: 45 }, (_, i) => `  veryLongImportedHelperSymbolName_${String(i).padStart(2, '0')}`).join(',\n');
  const bigImportSrc = `import {\n${manySymbols}\n} from './knowledge/knowledge-db-store.js';\nexport {\n${manySymbols}\n} from './knowledge/reexported-store.js';\n`;
  assert.ok(bigImportSrc.indexOf('from') > 1000, 'import clause should exceed 600 chars');
  const bigExtracted = extractJsModuleSymbols(bigImportSrc, { relPath: 'src/core/db-store.js' });
  assert.ok(bigExtracted.imports.some((i) => i.specifier === './knowledge/knowledge-db-store.js'));
  assert.ok(bigExtracted.imports.some((i) => i.specifier === './knowledge/reexported-store.js'));
  assert.equal(bigExtracted.exports.length, 45);

  // 2. Frontmatter `documents_code` pointing to non-JS files survives `ingestProjectCodeGraph(..., { replaceProject: true })`
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'webapp', name: 'Web App' });
  await store.indexKnowledgeNote({
    path: 'projects/webapp/schema-doc.md',
    content: `---
title: "Schema & Styles"
documents_code:
  - src/db/migrations/013_knowledge_graph.sql
  - public/styles.css
---
# Schema & Styles
`,
  });
  await store.ingestProjectCodeGraph({
    project: 'webapp',
    replaceProject: true,
    nodes: [
      {
        id: makeCodeFileNodeId('webapp', 'src/app.js'),
        kind: 'code',
        project: 'webapp',
        title: 'src/app.js',
        path: 'src/app.js',
        metadata: { nodeType: 'code_file' },
      },
    ],
    edges: [],
  });
  assert.ok(
    await store.getGraphNode(makeCodeFileNodeId('webapp', 'src/db/migrations/013_knowledge_graph.sql')),
    'Non-JS frontmatter documents_code node must survive replaceProject code-graph refresh'
  );
  assert.ok(
    await store.getGraphNode(makeCodeFileNodeId('webapp', 'public/styles.css')),
    'CSS frontmatter documents_code node must survive replaceProject code-graph refresh'
  );
  const noteEdges = await store.listGraphEdgesForNode('note:projects/webapp/schema-doc.md');
  assert.ok(
    noteEdges.outbound.some(
      (e) =>
        e.rel_type === 'documents_code' &&
        e.dst_id === makeCodeFileNodeId('webapp', 'src/db/migrations/013_knowledge_graph.sql')
    ),
    'documents_code edge to SQL migration must not cascade-delete'
  );

  // DbStore SQL contract checks nodeType + NOT EXISTS external edge guard on prune
  const pruneSqls = [];
  const fakeClient = {
    async query(sql) {
      pruneSqls.push(String(sql));
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const dbStore = new DbStore({
    async connect() { return fakeClient; },
    async query(sql) { return fakeClient.query(sql); },
  });
  await dbStore.ingestProjectCodeGraph({
    project: 'webapp',
    replaceProject: true,
    nodes: [],
    edges: [],
  });
  const deleteNodeSql = pruneSqls.find((s) => /DELETE FROM graph_nodes/i.test(s));
  assert.ok(deleteNodeSql, 'DbStore should run stale node prune query');
  assert.match(deleteNodeSql, /metadata->>'nodeType'\s+IN\s*\('code_file',\s*'symbol',\s*'qa_module',\s*'qa_feature'\)/i);
  assert.match(deleteNodeSql, /NOT EXISTS\s*\(\s*SELECT 1 FROM graph_edges/i);

  // 3. Chunked >500-note ingest, pre-staged secret unstaging, non-ASCII filenames, and blocked-note re-ingest after cleanup
  const workDir = makeTempDir('handoff-regressions-');
  const bareRemote = path.join(workDir, 'remote.git');
  const vault = path.join(workDir, 'vault');
  const peer = path.join(workDir, 'peer');
  const runnerToken = 'regress-runner-token-0123456789abcdef012345';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
    features: { knowledgeVault: true },
  });

  try {
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '--bare', '--initial-branch=main']);
    git(workDir, ['clone', bareRemote, peer]);
    git(peer, ['config', 'user.name', 'Peer']);
    git(peer, ['config', 'user.email', 'peer@example.com']);
    fs.mkdirSync(path.join(peer, '_shared'), { recursive: true });
    fs.writeFileSync(path.join(peer, '_shared/moddel.md'), '# ModDel\nBase line.\n', 'utf8');
    git(peer, ['add', '.']);
    git(peer, ['commit', '-m', 'init']);
    git(peer, ['push', '-u', 'origin', 'main']);

    git(workDir, ['clone', bareRemote, vault]);
    git(vault, ['config', 'user.name', 'Vault']);
    git(vault, ['config', 'user.email', 'vault@example.com']);

    await store.saveKnowledgeVaultSettings({ secretPolicy: 'block', initialized: true });
    const client = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    const lastNoteShas = new Map();

    // Create 505 clean notes (> server's 500-note per-request cap) + 1 non-ASCII note + 1 PRE-STAGED secret note
    fs.mkdirSync(path.join(vault, '_daily'), { recursive: true });
    for (let i = 0; i < 505; i += 1) {
      fs.writeFileSync(
        path.join(vault, `_daily/note-${String(i).padStart(4, '0')}.md`),
        `# Note ${i}\nContent ${i}\n`,
        'utf8'
      );
    }
    fs.writeFileSync(path.join(vault, '_shared/café.md'), '# Café\nUnicode filename test.\n', 'utf8');
    const preStagedSecret = 'ghp_999988887777666655554444333322221111';
    fs.writeFileSync(
      path.join(vault, '_shared/prestaged-secret.md'),
      `# PreStaged\nToken: ${preStagedSecret}\n`,
      'utf8'
    );
    // Explicitly stage the secret in the Git index BEFORE vault sync runs!
    git(vault, ['add', '_shared/prestaged-secret.md']);

    const sync1 = await runVaultSyncOnce({
      client,
      runnerId: 'runner-reg',
      vaultDir: vault,
      lastNoteShas,
    });
    assert.equal(sync1.ok, true);
    assert.ok(sync1.summary.ingestChunks >= 3, `Expected >= 3 chunks for >500 notes, got ${sync1.summary.ingestChunks}`);
    assert.ok(sync1.summary.notesIngested >= 506);
    assert.equal(sync1.summary.pushed, true);
    assert.ok(sync1.summary.blockedFiles.some((f) => f.path === '_shared/prestaged-secret.md'));

    // Pre-staged secret MUST be unstaged and NEVER committed/pushed!
    const remotePatch = git(bareRemote, ['log', '-p', 'main']);
    assert.equal(remotePatch.includes(preStagedSecret), false, 'Pre-staged secret must never enter Git history');
    assert.equal(remotePatch.includes('Unicode filename test.'), true, 'Non-ASCII café.md must be committed & pushed');
    assert.ok(await store.getKnowledgeNote('_shared/café.md'), 'Non-ASCII café.md must be ingested');
    assert.equal(await store.getKnowledgeNote('_shared/prestaged-secret.md'), null);
    assert.equal(lastNoteShas.has('_shared/prestaged-secret.md'), false, 'Blocked file must not be cached in lastNoteShas');

    // Clean the secret from _shared/prestaged-secret.md -> next sync must now ingest & commit it!
    fs.writeFileSync(path.join(vault, '_shared/prestaged-secret.md'), '# Clean Now\nNo secrets.\n', 'utf8');
    const sync2 = await runVaultSyncOnce({
      client,
      runnerId: 'runner-reg',
      vaultDir: vault,
      lastNoteShas,
    });
    assert.equal(sync2.ok, true);
    assert.ok(await store.getKnowledgeNote('_shared/prestaged-secret.md'), 'Cleaned note must be ingested on next sync');

    // 4. Modify/delete rebase conflict where `git merge -X theirs` cannot auto-resolve must abort cleanly (no MERGE_HEAD wedge)
    git(peer, ['pull', '--rebase', 'origin', 'main']);
    git(peer, ['rm', '_shared/moddel.md']);
    git(peer, ['commit', '-m', 'remote delete moddel']);
    git(peer, ['push', 'origin', 'main']);

    fs.writeFileSync(path.join(vault, '_shared/moddel.md'), '# ModDel\nLocal conflicting commit.\n', 'utf8');
    git(vault, ['add', '_shared/moddel.md']);
    git(vault, ['commit', '-m', 'local modify moddel']);

    const sync3 = await runVaultSyncOnce({
      client,
      runnerId: 'runner-reg',
      vaultDir: vault,
      lastNoteShas,
    });
    assert.equal(sync3.ok, true);
    assert.equal(sync3.summary.pulled, false, 'Unresolvable modify/delete merge must not claim pulled=true');
    assert.equal(fs.existsSync(path.join(vault, '.git', 'MERGE_HEAD')), false, 'Vault must NOT remain wedged in MERGE_HEAD');
    assert.equal(git(vault, ['diff', '--name-only', '--diff-filter=U']), '', 'Vault index must have zero unmerged entries');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
