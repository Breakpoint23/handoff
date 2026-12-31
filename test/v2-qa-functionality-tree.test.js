import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { TOOL_ROOT } from '../src/core/config.js';
import {
  QA_TREE_LIMITS,
  QA_BEHAVIOR_KINDS,
  QA_CTM_PARTITIONS,
  QA_RISK_LEVELS,
  QA_TREE_LENS_IDS,
  normalizeTreeCodePath,
  validateFunctionalityTree,
  compileFunctionalityTree,
  projectTreeToLegacySurfaces,
  matchDiffPathsToTreeModules,
  computeTreeStaleness,
  filterTreeByModuleIds,
} from '../src/core/qa/functionality-tree.js';
import {
  DEFAULT_DISCOVERY_LIMITS,
  discoverRepoFunctionalitySeed,
} from '../src/core/qa/tree-discovery.js';
import {
  validateQaManifest,
  loadQaManifest,
  detectStarterManifest,
} from '../src/core/qa/manifest.js';
import {
  buildQaCoverageMatrix,
  evaluateQaFindingsVerdict,
} from '../src/core/qa/coverage.js';
import {
  scopeQaDiffToSurfaces,
  buildStageQaPrompt,
  parseQaVerdict,
} from '../src/core/qa/prompts.js';
import { runQaDoctor, formatQaDoctorReport } from '../src/core/doctor.js';
import { classifyShellCommand } from '../src/core/permissions/command-validators.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makeSampleV2Manifest(overrides = {}) {
  return {
    schemaVersion: 2,
    runtime: { adapter: 'node-http', entry: 'src/server.js' },
    readiness: { method: 'GET', path: '/api/health', expectedStatus: [200] },
    surfaces: {
      apiSpecPath: 'docs/openapi.json',
    },
    tree: {
      modules: [
        {
          id: 'auth',
          name: 'Authentication',
          description: 'Session login and token enforcement',
          risk: 'high',
          codePaths: ['src/auth', 'src/server.js'],
          routes: ['/login', '/api/auth/session'],
          lenses: ['api-auth-sse-fuzzer', 'ui-theme-console-csp'],
          features: [
            {
              id: 'login-flow',
              name: 'User Login',
              route: '/login',
              codePaths: ['src/auth/login.js'],
              risk: 'high',
              behaviors: [
                {
                  id: 'valid-login',
                  title: 'Valid credentials return HTTP 200 and set session cookie',
                  kind: 'assertion',
                  partition: 'happy',
                  severity: 'blocker',
                  risk: 'high',
                },
                {
                  id: 'unauth-401',
                  title: 'GET /api/items returns HTTP 401 when unauthenticated',
                  kind: 'intended_behavior',
                  partition: 'auth',
                  severity: 'blocker',
                  risk: 'medium',
                },
                {
                  id: 'sso-stub',
                  title: 'Enterprise OIDC login is stubbed in QA sandbox',
                  kind: 'stubbed',
                  partition: 'auth',
                  severity: 'inconvenience',
                  risk: 'low',
                },
                {
                  id: 'hardware-fido',
                  title: 'Physical WebAuthn YubiKey enrollment',
                  kind: 'not_testable',
                  partition: 'boundary',
                  severity: 'inconvenience',
                  risk: 'low',
                },
              ],
            },
          ],
        },
        {
          id: 'billing',
          name: 'Billing & Invoices',
          risk: 'medium',
          codePaths: ['src/billing'],
          routes: ['/billing'],
          lenses: ['api-auth-sse-fuzzer'],
          features: [
            {
              id: 'invoice-list',
              name: 'Invoice History',
              route: '/billing',
              behaviors: [
                {
                  id: 'empty-invoices',
                  title: 'Empty invoice state renders friendly empty banner',
                  kind: 'assertion',
                  partition: 'empty',
                  severity: 'inconvenience',
                  risk: 'low',
                },
              ],
            },
          ],
        },
      ],
    },
    plugins: ['http-fuzzer', 'browser-bridge', 'sse-breaker'],
    ...overrides,
  };
}

test('FEAT-094: v1 backward compatibility & synthesized tree compilation', () => {
  const v1Raw = {
    schemaVersion: 1,
    runtime: { adapter: 'node-http', entry: 'src/server.js' },
    surfaces: {
      uiRoutes: ['/', '/board'],
      criticalJourneys: [
        {
          name: 'Create Ticket',
          route: '/board',
          severity: 'blocker',
          assertions: ['POST /api/items returns 201', 'New card appears on board'],
        },
      ],
      intendedBehaviors: ['GET /api/items returns 401 when unauthenticated'],
      stubbedCapabilities: ['Outbound email notifications'],
      notTestable: ['Live Stripe webhooks'],
    },
  };

  const validated = validateQaManifest(v1Raw);
  assert.equal(validated.ok, true);
  assert.equal(validated.manifest.schemaVersion, 1);
  assert.equal(validated.manifest.tree, undefined);

  const compiled = compileFunctionalityTree(validated.manifest);
  assert.equal(compiled.synthesized, true);
  assert.equal(compiled.schemaVersion, 1);
  assert.equal(compiled.counts.modules, 1);
  assert.equal(compiled.modules[0].id, 'default');
  assert.equal(compiled.modules[0].nodeId, 'default');
  assert.equal(compiled.counts.assertions, 2);
  assert.equal(compiled.counts.intendedBehaviors, 1);
  assert.equal(compiled.counts.stubbed, 1);
  assert.equal(compiled.counts.notTestable, 1);
  assert.deepEqual(compiled.danglingCodePaths, []);

  // tree block is rejected on schemaVersion: 1
  const v1WithTree = validateQaManifest({
    ...v1Raw,
    tree: { modules: [] },
  });
  assert.equal(v1WithTree.ok, false);
  assert.ok(v1WithTree.errors.some((e) => /only supported when schemaVersion is 2/i.test(e)));
});

test('FEAT-094: v2 validation, bounds, slug IDs, hook/traversal rejection, and idempotent re-validation', () => {
  assert.deepEqual([...QA_BEHAVIOR_KINDS], [
    'assertion',
    'intended_behavior',
    'stubbed',
    'not_testable',
  ]);
  assert.deepEqual([...QA_CTM_PARTITIONS], ['happy', 'boundary', 'auth', 'error', 'empty']);
  assert.deepEqual([...QA_RISK_LEVELS], ['high', 'medium', 'low']);
  assert.equal(QA_TREE_LENS_IDS.length, 3);
  assert.equal(QA_TREE_LIMITS.maxModules, 24);
  assert.equal(QA_TREE_LIMITS.maxFeaturesPerModule, 20);
  assert.equal(QA_TREE_LIMITS.maxBehaviorsPerFeature, 20);

  // Valid v2 + idempotent re-validation (important for adapters.js / sandbox.js)
  const first = validateQaManifest(makeSampleV2Manifest());
  assert.equal(first.ok, true, `Expected valid v2 manifest, got: ${first.errors?.join('; ')}`);
  assert.equal(first.manifest.schemaVersion, 2);
  const second = validateQaManifest(first.manifest);
  assert.equal(second.ok, true, `Expected idempotent re-validation, got: ${second.errors?.join('; ')}`);
  assert.deepEqual(second.manifest, first.manifest);

  // Idempotent re-validation when v2 tree projects >20 intendedBehaviors & >12 assertions in one feature
  const largeV2 = {
    schemaVersion: 2,
    runtime: { adapter: 'static-dir', dir: 'public' },
    tree: {
      modules: [
        {
          id: 'big-mod',
          name: 'Big Module',
          codePaths: ['public'],
          routes: ['/'],
          features: [
            {
              id: 'many-assertions',
              name: 'Many Assertions',
              behaviors: Array.from({ length: 15 }, (_, i) => ({
                id: `assert-${i + 1}`,
                title: `Assertion behavior number ${i + 1}`,
                kind: 'assertion',
              })),
            },
            {
              id: 'many-intended-a',
              name: 'Intended A',
              behaviors: Array.from({ length: 15 }, (_, i) => ({
                id: `intended-a-${i + 1}`,
                title: `Intended guardrail A-${i + 1}`,
                kind: 'intended_behavior',
              })),
            },
            {
              id: 'many-intended-b',
              name: 'Intended B',
              behaviors: Array.from({ length: 10 }, (_, i) => ({
                id: `intended-b-${i + 1}`,
                title: `Intended guardrail B-${i + 1}`,
                kind: 'intended_behavior',
              })),
            },
          ],
        },
      ],
    },
  };
  const largeFirst = validateQaManifest(largeV2);
  assert.equal(largeFirst.ok, true, largeFirst.errors?.join('; '));
  assert.equal(largeFirst.manifest.surfaces.intendedBehaviors.length, 25);
  assert.equal(largeFirst.manifest.surfaces.criticalJourneys.length, 2); // chunked 12 + 3
  const largeSecond = validateQaManifest(largeFirst.manifest);
  assert.equal(largeSecond.ok, true, largeSecond.errors?.join('; '));
  assert.deepEqual(largeSecond.manifest, largeFirst.manifest);

  // Path normalization rejects traversal, absolute, home, drive letters, null bytes
  assert.equal(normalizeTreeCodePath('./src/auth/').value, 'src/auth');
  assert.equal(normalizeTreeCodePath('src\\auth\\login.js').value, 'src/auth/login.js');
  for (const badPath of [
    '../outside',
    'src/../../escape',
    '/etc/passwd',
    '~/secrets',
    'C:\\Windows\\System32',
    'src/bad\0null',
    'src/bad\nnewline',
  ]) {
    assert.equal(normalizeTreeCodePath(badPath).ok, false, `Expected "${badPath}" to be rejected`);
  }

  // Reject bad slugs, duplicates, forbidden hook keys, invalid enums, and unsafe paths/routes
  const invalidTree = validateFunctionalityTree({
    command: 'rm -rf /',
    modules: [
      {
        id: 'Bad Slug!',
        name: 'Bad',
        beforeStart: 'echo pwn',
        codePaths: ['../secret', '/abs/path'],
        routes: ['http://evil.com', '/a/../b'],
        lenses: ['unknown-lens'],
        features: [
          {
            id: 'feat-1',
            name: 'Feat',
            hooks: { pre: 'evil' },
            behaviors: [
              {
                id: 'beh-1',
                title: 'Test',
                kind: 'bogus_kind',
                partition: 'bogus_partition',
                severity: 'critical',
                risk: 'extreme',
                exec: 'sh',
              },
            ],
          },
        ],
      },
      {
        id: 'dup-mod',
        name: 'Dup 1',
        features: [],
      },
      {
        id: 'dup-mod',
        name: 'Dup 2',
        features: [],
      },
    ],
  });
  assert.equal(invalidTree.ok, false);
  assert.ok(invalidTree.errors.some((e) => /tree\.command.*forbidden/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /beforeStart.*forbidden/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /hooks.*forbidden/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /exec.*forbidden/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /must match/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /duplicated/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /traverse outside/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /repo-relative/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /kind must be one of/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /partition must be one of/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /severity must be one of/i.test(e)));
  assert.ok(invalidTree.errors.some((e) => /risk must be one of/i.test(e)));

  // Reject structural bounds (>24 modules, >20 features/module, >20 behaviors/feature)
  const tooManyModules = validateFunctionalityTree({
    modules: Array.from({ length: 25 }, (_, i) => ({
      id: `mod-${i + 1}`,
      name: `Module ${i + 1}`,
    })),
  });
  assert.equal(tooManyModules.ok, false);
  assert.ok(tooManyModules.errors.some((e) => /exceeds maximum of 24 modules/i.test(e)));

  const tooManyFeatures = validateFunctionalityTree({
    modules: [
      {
        id: 'mod-1',
        name: 'Module 1',
        features: Array.from({ length: 21 }, (_, i) => ({
          id: `feat-${i + 1}`,
          name: `Feature ${i + 1}`,
        })),
      },
    ],
  });
  assert.equal(tooManyFeatures.ok, false);
  assert.ok(tooManyFeatures.errors.some((e) => /exceeds maximum of 20 features/i.test(e)));

  const tooManyBehaviors = validateFunctionalityTree({
    modules: [
      {
        id: 'mod-1',
        name: 'Module 1',
        features: [
          {
            id: 'feat-1',
            name: 'Feature 1',
            behaviors: Array.from({ length: 21 }, (_, i) => ({
              id: `beh-${i + 1}`,
              title: `Behavior ${i + 1}`,
            })),
          },
        ],
      },
    ],
  });
  assert.equal(tooManyBehaviors.ok, false);
  assert.ok(tooManyBehaviors.errors.some((e) => /exceeds maximum of 20 behaviors/i.test(e)));
});

test('FEAT-094: disk codePath verification, symlink escape detection, and runQaDoctor integration', async () => {
  const repoRoot = makeTempDir('handoff-qa-tree-disk-');
  const outsideDir = makeTempDir('handoff-qa-outside-');
  try {
    writeFiles(repoRoot, {
      'src/server.js': 'export const ok = true;\n',
      'src/auth/login.js': 'export function login() {}\n',
      'docs/openapi.json': '{"openapi":"3.1.0","info":{"title":"Test","version":"1.0.0"}}\n',
    });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret', 'utf8');
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(repoRoot, 'src/escape-link.js'));

    const v2Manifest = makeSampleV2Manifest();
    v2Manifest.tree.modules[0].codePaths.push('src/escape-link.js');
    // src/billing does not exist on disk -> dangling missing
    fs.mkdirSync(path.join(repoRoot, '.handoff'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, '.handoff/qa.json'),
      JSON.stringify(v2Manifest, null, 2),
      'utf8'
    );

    const loaded = loadQaManifest(repoRoot, { checkFilesExist: true });
    assert.equal(loaded.ok, true, loaded.errors?.join('; '));

    const compiled = compileFunctionalityTree(loaded.manifest, {
      repoRoot,
      verifyCodePaths: true,
    });
    assert.equal(compiled.synthesized, false);
    assert.equal(compiled.counts.modules, 2);
    assert.equal(compiled.counts.features, 2);
    assert.equal(compiled.counts.behaviors, 5);
    assert.ok(compiled.byNodeId['auth']);
    assert.ok(compiled.byNodeId['auth/login-flow']);
    assert.ok(compiled.byNodeId['auth/login-flow/valid-login']);

    const reasonsByPath = new Map(compiled.danglingCodePaths.map((d) => [d.codePath, d.reason]));
    assert.equal(reasonsByPath.get('src/billing'), 'missing');
    assert.equal(reasonsByPath.get('src/escape-link.js'), 'symlink_escape');
    assert.equal(reasonsByPath.has('src/auth'), false);
    assert.equal(reasonsByPath.has('src/auth/login.js'), false);

    // runQaDoctor surfaces tree counts & danglingCodePaths warning
    const report = await runQaDoctor({
      cwd: repoRoot,
      nodeVersion: '22.12.0',
      execFn: async () => ({ code: 0, stdout: 'Python 3.12.1', stderr: '' }),
      env: { HANDOFF_QA_BROWSER_WS_ENDPOINT: 'ws://127.0.0.1:9222/devtools/browser/test' },
    });
    assert.equal(report.ok, true);
    assert.equal(report.status, 'warn');
    assert.equal(report.tree.schemaVersion, 2);
    assert.equal(report.tree.counts.modules, 2);
    assert.equal(report.tree.counts.features, 2);
    assert.equal(report.tree.counts.behaviors, 5);
    assert.equal(report.tree.danglingCodePaths.length, 2);

    const manifestCheck = report.checks.find((c) => c.id === 'manifest');
    assert.match(manifestCheck.detail, /tree=2m\/2f\/5b/);
    const treeCheck = report.checks.find((c) => c.id === 'functionality_tree');
    assert.equal(treeCheck.status, 'warn');
    assert.match(treeCheck.detail, /2 dangling codePath/);

    const formatted = formatQaDoctorReport(report);
    assert.match(formatted, /Functionality Tree \(schema v2\): 2 module\(s\), 2 feature\(s\), 5 behavior\(s\)/);
    assert.match(formatted, /src\/billing \(missing\)/);
    assert.match(formatted, /src\/escape-link\.js \(symlink_escape\)/);

    // Fixing dangling paths brings runQaDoctor cleanly to status === 'pass'
    fs.mkdirSync(path.join(repoRoot, 'src/billing'), { recursive: true });
    v2Manifest.tree.modules[0].codePaths = ['src/auth', 'src/server.js'];
    fs.writeFileSync(
      path.join(repoRoot, '.handoff/qa.json'),
      JSON.stringify(v2Manifest, null, 2),
      'utf8'
    );
    const cleanReport = await runQaDoctor({
      cwd: repoRoot,
      nodeVersion: '22.12.0',
      execFn: async () => ({ code: 0, stdout: 'Python 3.12.1', stderr: '' }),
      env: { HANDOFF_QA_BROWSER_WS_ENDPOINT: 'ws://127.0.0.1:9222/devtools/browser/test' },
    });
    assert.equal(cleanReport.status, 'pass');
    assert.equal(cleanReport.tree.danglingCodePaths.length, 0);
    assert.equal(cleanReport.checks.find((c) => c.id === 'functionality_tree'), undefined);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('FEAT-094: projectTreeToLegacySurfaces parity with buildQaCoverageMatrix and intended-behavior rubric', () => {
  const validated = validateQaManifest(makeSampleV2Manifest());
  assert.equal(validated.ok, true);

  const projected = projectTreeToLegacySurfaces(validated.manifest.tree, {
    apiSpecPath: 'docs/openapi.json',
  });
  assert.deepEqual(projected.uiRoutes, ['/login', '/api/auth/session', '/billing']);
  assert.equal(projected.criticalJourneys.length, 2);
  assert.equal(projected.criticalJourneys[0].name, 'Authentication: User Login');
  assert.equal(projected.criticalJourneys[0].severity, 'blocker');
  assert.equal(projected.criticalJourneys[1].name, 'Billing & Invoices: Invoice History');
  assert.equal(projected.criticalJourneys[1].severity, 'inconvenience');
  assert.deepEqual(projected.intendedBehaviors, [
    'GET /api/items returns HTTP 401 when unauthenticated',
  ]);
  assert.deepEqual(projected.stubbedCapabilities, [
    'Enterprise OIDC login is stubbed in QA sandbox',
  ]);
  assert.deepEqual(projected.notTestable, ['Physical WebAuthn YubiKey enrollment']);

  // Coverage matrix consumes projected v2 surfaces seamlessly
  const matrix = buildQaCoverageMatrix({
    manifest: validated.manifest,
    browser: { available: true, source: 'env', detail: 'ws endpoint' },
  });
  assert.ok(matrix.tested.some((t) => t.area.includes('/login') && t.area.includes('/billing')));
  assert.ok(matrix.tested.some((t) => t.area.includes('Authentication: User Login')));
  assert.ok(matrix.stubbed.some((s) => s.area.includes('Enterprise OIDC login')));
  assert.ok(matrix.notTestable.some((n) => n.area.includes('Physical WebAuthn YubiKey')));

  // Intended behavior from v2 tree auto-silences matching finding in rubric evaluator
  const evalRes = evaluateQaFindingsVerdict(
    [
      {
        title: 'GET /api/items returned HTTP 401 when unauthenticated',
        tier: 'blocker',
        verified: true,
      },
    ],
    { intendedBehaviors: validated.manifest.surfaces.intendedBehaviors }
  );
  assert.equal(evalRes.verdict, 'PASS');
  assert.equal(evalRes.counts.silenced, 1);
  assert.equal(evalRes.counts.blockers, 0);
});

test('FEAT-094: computeTreeStaleness (fresh, stale, staleUnknownBase) and filterTreeByModuleIds', () => {
  const validated = validateQaManifest(makeSampleV2Manifest());
  const compiled = compileFunctionalityTree(validated.manifest);

  const matched = matchDiffPathsToTreeModules(compiled, [
    'src/auth/login.js',
    'README.md',
  ]);
  assert.deepEqual(matched.matchedModuleIds, ['auth']);
  assert.deepEqual(matched.changedPathsByModule.auth, ['src/auth/login.js']);
  assert.deepEqual(matched.changedPathsByModule.billing, []);
  assert.deepEqual(matched.unmatchedPaths, ['README.md']);

  const staleness = computeTreeStaleness({
    tree: compiled,
    changedPathsByModule: matched.changedPathsByModule,
  });
  assert.equal(staleness.staleUnknownBase, false);
  assert.deepEqual(staleness.staleModuleIds, ['auth']);
  assert.deepEqual(staleness.freshModuleIds, ['billing']);
  assert.equal(staleness.modulesById.auth.status, 'stale');
  assert.equal(staleness.modulesById.billing.status, 'fresh');
  assert.deepEqual(staleness.summary, {
    total: 2,
    stale: 1,
    fresh: 1,
    staleUnknownBase: false,
  });

  // Also supports Map input and staleUnknownBase: true
  const mapStaleness = computeTreeStaleness({
    tree: compiled,
    changedPathsByModule: new Map([['billing', ['./src/billing/invoice.js']]]),
  });
  assert.deepEqual(mapStaleness.staleModuleIds, ['billing']);
  assert.deepEqual(mapStaleness.modulesById.billing.changedPaths, ['src/billing/invoice.js']);

  const unknownBase = computeTreeStaleness({
    tree: compiled,
    staleUnknownBase: true,
  });
  assert.equal(unknownBase.staleUnknownBase, true);
  assert.deepEqual(unknownBase.staleModuleIds, ['auth', 'billing']);
  assert.equal(unknownBase.modulesById.auth.status, 'stale_unknown_base');
  assert.equal(unknownBase.modulesById.billing.status, 'stale_unknown_base');

  // Module-scoped filtering
  const filtered = filterTreeByModuleIds(compiled, ['billing', 'does-not-exist']);
  assert.deepEqual(filtered.filteredModuleIds, ['billing']);
  assert.deepEqual(filtered.missingModuleIds, ['does-not-exist']);
  assert.equal(filtered.counts.modules, 1);
  assert.equal(filtered.counts.features, 1);
  assert.equal(filtered.counts.behaviors, 1);
  assert.ok(filtered.byNodeId['billing/invoice-list/empty-invoices']);
  assert.equal(filtered.byNodeId['auth'], undefined);
});

test('FEAT-094: scopeQaDiffToSurfaces prefers v2 codePaths, falls back for v1, and parseQaVerdict preserves repro & tree node IDs', () => {
  const v2Manifest = validateQaManifest(makeSampleV2Manifest()).manifest;

  // Scoped strictly to billing module (with test file ignored as doc/test)
  const scoped = scopeQaDiffToSurfaces({
    diffPaths: ['src/billing/invoices.js', 'test/billing.test.js'],
    manifest: v2Manifest,
  });
  assert.equal(scoped.scopeSource, 'tree');
  assert.equal(scoped.broadScope, false);
  assert.deepEqual(scoped.moduleIds, ['billing']);
  assert.deepEqual(scoped.uiRoutes, ['/billing']);
  assert.equal(scoped.criticalJourneys.length, 1);
  assert.equal(scoped.criticalJourneys[0].name, 'Billing & Invoices: Invoice History');
  assert.deepEqual(
    scoped.lenses.map((l) => l.id),
    ['api-auth-sse-fuzzer']
  );
  assert.equal(scoped.diffScopedOut.length, 1);
  assert.match(scoped.diffScopedOut[0].area, /Authentication \(auth\)/);

  // Unmapped core file or .handoff/qa.json triggers broadScope
  const broadUnmapped = scopeQaDiffToSurfaces({
    diffPaths: ['src/core/database.js'],
    manifest: v2Manifest,
  });
  assert.equal(broadUnmapped.scopeSource, 'tree');
  assert.equal(broadUnmapped.broadScope, true);
  assert.deepEqual(broadUnmapped.moduleIds, ['auth', 'billing']);

  const broadQaJson = scopeQaDiffToSurfaces({
    diffPaths: ['.handoff/qa.json'],
    manifest: v2Manifest,
  });
  assert.equal(broadQaJson.broadScope, true);

  // Legacy v1 manifest uses heuristics fallback
  const v1Manifest = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'node-http', entry: 'src/server.js' },
    surfaces: { uiRoutes: ['/'], apiSpecPath: 'docs/openapi.json' },
  }).manifest;
  const v1Scoped = scopeQaDiffToSurfaces({
    diffPaths: ['public/styles.css'],
    manifest: v1Manifest,
  });
  assert.equal(v1Scoped.scopeSource, 'heuristics');
  assert.equal(v1Scoped.broadScope, false);

  // Prompt rubric advertises optional moduleId/featureId/nodeId AND forwards diff-scoped journeys & apiSpecPath
  const scopedPrompt = buildStageQaPrompt({
    item: { id: 'FEAT-094', title: 'Tree' },
    project: { name: 'Handoff', slug: 'handoff' },
    manifest: v2Manifest,
    scope: scoped,
    sandbox: { url: 'http://127.0.0.1:41234', adapter: 'node-http' },
  });
  assert.match(scopedPrompt, /"moduleId"/);
  assert.match(scopedPrompt, /"featureId"/);
  assert.match(scopedPrompt, /"nodeId"/);
  assert.match(scopedPrompt, /Billing & Invoices: Invoice History/);
  assert.doesNotMatch(scopedPrompt, /Authentication: User Login/);
  assert.match(scopedPrompt, /API Spec Path/);

  // UI-only v2 module scope omits apiSpecPath and untouched module journeys from prompt
  const uiOnlyV2Manifest = validateQaManifest(
    makeSampleV2Manifest({
      tree: {
        modules: [
          ...makeSampleV2Manifest().tree.modules,
          {
            id: 'theme-ui',
            name: 'Theme UI',
            codePaths: ['public/styles'],
            routes: ['/settings'],
            lenses: ['ui-theme-console-csp'],
            features: [
              {
                id: 'dark-toggle',
                name: 'Dark Toggle',
                route: '/settings',
                behaviors: [
                  {
                    id: 'persists-theme',
                    title: 'Dark mode persists across reload',
                    kind: 'assertion',
                    severity: 'inconvenience',
                  },
                ],
              },
            ],
          },
        ],
      },
    })
  ).manifest;
  const uiOnlyV2Scope = scopeQaDiffToSurfaces({
    diffPaths: ['public/styles/theme.css'],
    manifest: uiOnlyV2Manifest,
  });
  assert.equal(uiOnlyV2Scope.apiSpecPath, '');
  const uiOnlyPrompt = buildStageQaPrompt({
    item: { id: 'FEAT-094', title: 'UI Theme' },
    project: { name: 'Handoff', slug: 'handoff' },
    manifest: uiOnlyV2Manifest,
    scope: uiOnlyV2Scope,
    sandbox: { url: 'http://127.0.0.1:41234', adapter: 'node-http' },
  });
  assert.match(uiOnlyPrompt, /Theme UI: Dark Toggle/);
  assert.doesNotMatch(uiOnlyPrompt, /Authentication: User Login/);
  assert.doesNotMatch(uiOnlyPrompt, /Billing & Invoices: Invoice History/);
  assert.doesNotMatch(uiOnlyPrompt, /API Spec Path/);

  // parseQaVerdict preserves repro and trimmed moduleId/featureId/nodeId
  const verdictText = `Verification complete.
\`\`\`qa-verdict
{
  "verdict": "FAIL",
  "summary": "Login endpoint returned 500.",
  "executedJourneys": ["Authentication: User Login"],
  "findings": [
    {
      "title": "POST /login returns HTTP 500 on valid credentials",
      "tier": "blocker",
      "tool": "qa_http_probe",
      "route": "/login",
      "moduleId": " auth ",
      "featureId": " login-flow ",
      "nodeId": " auth/login-flow/valid-login ",
      "evidence": "qa_http_probe POST /login returned status 500 with TypeError in logs",
      "repro": "POST /login with {\\"user\\":\\"admin\\",\\"password\\":\\"pass\\"}"
    }
  ]
}
\`\`\``;
  const parsed = parseQaVerdict(verdictText, {
    observedQaTools: new Set(['qa_http_probe']),
  });
  assert.equal(parsed.verdict, 'FAIL');
  assert.equal(parsed.blockers.length, 1);
  const f = parsed.blockers[0].finding;
  assert.equal(f.moduleId, 'auth');
  assert.equal(f.featureId, 'login-flow');
  assert.equal(f.nodeId, 'auth/login-flow/valid-login');
  assert.match(f.repro, /POST \/login/);
});

test('FEAT-094: discoverRepoFunctionalitySeed across Node, Python/FastAPI, MCP, and static repos + CLI & read-only validator', async () => {
  assert.equal(DEFAULT_DISCOVERY_LIMITS.maxDepth, 5);
  assert.equal(DEFAULT_DISCOVERY_LIMITS.maxFiles, 400);

  // 1. Synthetic Node/Express/HTTP repo (including ignored dirs & escaping symlink)
  const nodeRepo = makeTempDir('handoff-seed-node-');
  const outsideDir = makeTempDir('handoff-seed-outside-');
  const pyRepo = makeTempDir('handoff-seed-py-');
  const mcpRepo = makeTempDir('handoff-seed-mcp-');
  const staticRepo = makeTempDir('handoff-seed-static-');

  try {
    writeFiles(nodeRepo, {
      'package.json': JSON.stringify({
        name: 'demo-node-app',
        dependencies: { express: '^4.18.0' },
        bin: { 'demo-cli': './bin/demo.js' },
      }),
      'src/server.js': `
        import express from 'express';
        const app = express();
        app.get('/api/health', (req, res) => res.json({ ok: true }));
        app.post('/api/orders', (req, res) => res.status(201).json({}));
      `,
      'public/index.html': '<!doctype html><html><body>Demo</body></html>\n',
      'docs/openapi.json': '{"openapi":"3.1.0","info":{"title":"Demo","version":"1.0.0"}}\n',
      'bin/demo.js': '#!/usr/bin/env node\nconsole.log("hi");\n',
      'test/orders.test.js': `
        describe('Orders API', () => {
          test('creates an order', () => {});
        });
      `,
      'node_modules/fake-pkg/routes.js': `app.get('/should-be-ignored', () => {});\n`,
    });
    fs.writeFileSync(path.join(outsideDir, 'leak.js'), `app.get('/outside-leak', () => {});\n`, 'utf8');
    fs.symlinkSync(path.join(outsideDir, 'leak.js'), path.join(nodeRepo, 'src/leak.js'));

    const starter = detectStarterManifest(nodeRepo);
    assert.equal(starter.runtime.adapter, 'node-http');
    assert.equal(starter.readiness.path, '/api/health');

    const nodeSeed = discoverRepoFunctionalitySeed(nodeRepo);
    assert.equal(nodeSeed.stack.adapter, 'node-http');
    assert.ok(nodeSeed.stack.frameworks.includes('express'));
    assert.ok(nodeSeed.httpRoutes.some((r) => r.method === 'GET' && r.path === '/api/health'));
    assert.ok(nodeSeed.httpRoutes.some((r) => r.method === 'POST' && r.path === '/api/orders'));
    assert.equal(
      nodeSeed.httpRoutes.some((r) => r.path === '/should-be-ignored' || r.path === '/outside-leak'),
      false
    );
    assert.deepEqual(nodeSeed.openApiSpecs, ['docs/openapi.json']);
    assert.ok(nodeSeed.uiViews.includes('public/index.html'));
    assert.ok(nodeSeed.cliBinaries.some((b) => b.file === 'bin/demo.js'));
    assert.ok(
      nodeSeed.testSuites.some(
        (t) =>
          t.file === 'test/orders.test.js' &&
          t.headings.includes('Orders API') &&
          t.headings.includes('creates an order')
      )
    );
    assert.ok(nodeSeed.suggestedModules.length >= 2);
    assert.equal(nodeSeed.existingQaManifest.exists, false);

    // 2. Synthetic Python FastAPI / Uvicorn / pytest repo
    writeFiles(pyRepo, {
      'pyproject.toml': '[project]\nname = "demo-py"\ndependencies = ["fastapi", "uvicorn", "pytest"]\n',
      'app.py': `
from fastapi import FastAPI
def create_app():
    app = FastAPI()
    @app.get("/healthz")
    def health():
        return {"ok": True}
    @app.post("/api/widgets")
    def create_widget():
        return {"id": 1}
    return app
`,
      'tests/test_widgets.py': `
class TestWidgets:
    def test_create_widget(self):
        assert True
def test_healthz():
    assert True
`,
      '.venv/lib/ignored.py': '@app.get("/venv-ignored")\ndef x(): pass\n',
    });

    const pySeed = discoverRepoFunctionalitySeed(pyRepo);
    assert.equal(pySeed.stack.adapter, 'python-uvicorn');
    assert.equal(pySeed.stack.starterManifest.runtime.entry, 'app:create_app');
    assert.equal(pySeed.stack.starterManifest.runtime.factory, true);
    assert.ok(pySeed.stack.languages.includes('python'));
    assert.ok(pySeed.stack.frameworks.includes('fastapi'));
    assert.ok(pySeed.httpRoutes.some((r) => r.method === 'GET' && r.path === '/healthz'));
    assert.ok(pySeed.httpRoutes.some((r) => r.method === 'POST' && r.path === '/api/widgets'));
    assert.equal(pySeed.httpRoutes.some((r) => r.path === '/venv-ignored'), false);
    assert.ok(
      pySeed.testSuites.some(
        (t) =>
          t.file === 'tests/test_widgets.py' &&
          t.headings.includes('TestWidgets') &&
          t.headings.includes('test_create_widget') &&
          t.headings.includes('test_healthz')
      )
    );

    // 3. Synthetic MCP stdio repo
    writeFiles(mcpRepo, {
      'package.json': JSON.stringify({
        name: 'demo-mcp',
        dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
        bin: { 'demo-mcp': './bin/demo-mcp.js' },
      }),
      'bin/demo-mcp.js': `
        import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
        export const transport = new StdioServerTransport();
      `,
    });

    const mcpSeed = discoverRepoFunctionalitySeed(mcpRepo);
    assert.equal(mcpSeed.stack.adapter, 'mcp-stdio');
    assert.ok(mcpSeed.mcpEntries.some((m) => m.file === 'bin/demo-mcp.js'));
    assert.ok(mcpSeed.suggestedModules.some((m) => m.id === 'mcp-server'));

    // 4. Synthetic Static repo with existing v2 .handoff/qa.json
    writeFiles(staticRepo, {
      'public/index.html': '<!doctype html><html><body>Static</body></html>\n',
      '.handoff/qa.json': JSON.stringify({
        schemaVersion: 2,
        runtime: { adapter: 'static-dir', dir: 'public' },
        tree: {
          modules: [
            {
              id: 'landing',
              name: 'Landing Page',
              codePaths: ['public'],
              routes: ['/'],
              features: [
                {
                  id: 'hero',
                  name: 'Hero Section',
                  behaviors: [{ id: 'renders', title: 'Renders heading', kind: 'assertion' }],
                },
              ],
            },
          ],
        },
      }),
    });

    const staticSeed = discoverRepoFunctionalitySeed(staticRepo);
    assert.equal(staticSeed.stack.adapter, 'static-dir');
    assert.equal(staticSeed.existingQaManifest.exists, true);
    assert.equal(staticSeed.existingQaManifest.valid, true);
    assert.equal(staticSeed.existingQaManifest.schemaVersion, 2);
    assert.equal(staticSeed.existingQaManifest.hasTree, true);
    assert.equal(staticSeed.existingQaManifest.counts.modules, 1);

    // 5. Real CLI execution: `handoff qa-seed --path <dir> --json`
    const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'qa-seed',
      '--path',
      nodeRepo,
      '--json',
    ]);
    const parsedCli = JSON.parse(stdout);
    assert.equal(parsedCli.stack.adapter, 'node-http');
    assert.ok(parsedCli.httpRoutes.some((r) => r.path === '/api/orders'));

    // 6. Permission validator classifies `handoff qa-seed` as strictly read-only
    const classified = classifyShellCommand(`handoff qa-seed --path ${nodeRepo} --json`);
    assert.equal(classified.category, 'read_only');
    assert.equal(classified.rule, 'readonly_handoff_cli');
    assert.equal(classified.subcommand, 'qa-seed');
  } finally {
    fs.rmSync(nodeRepo, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(pyRepo, { recursive: true, force: true });
    fs.rmSync(mcpRepo, { recursive: true, force: true });
    fs.rmSync(staticRepo, { recursive: true, force: true });
  }
});

test('FEAT-094: discoverRepoFunctionalitySeed handles >64-char colliding module slugs without looping and confines root metadata symlinks', () => {
  const longSlugRepo = makeTempDir('handoff-seed-longslug-');
  const outsideMetaDir = makeTempDir('handoff-seed-outmeta-');
  try {
    const longPrefix = 'enterprise_customer_analytics_reporting_pipeline_handler_module_';
    writeFiles(longSlugRepo, {
      [`src/${longPrefix}v1.js`]: `app.get('/api/v1/reports', () => {});\n`,
      [`src/${longPrefix}v2.js`]: `app.get('/api/v2/reports', () => {});\n`,
      [`src/${longPrefix}v3.js`]: `app.get('/api/v3/reports', () => {});\n`,
    });

    // Root metadata symlink escaping outside repoRoot must not be read
    fs.writeFileSync(
      path.join(outsideMetaDir, 'package.json'),
      JSON.stringify({ name: 'outside-secret', dependencies: { fastify: '^5.0.0' } }),
      'utf8'
    );
    fs.symlinkSync(
      path.join(outsideMetaDir, 'package.json'),
      path.join(longSlugRepo, 'package.json')
    );

    const seed = discoverRepoFunctionalitySeed(longSlugRepo);
    assert.equal(seed.suggestedModules.length, 3);
    const ids = seed.suggestedModules.map((m) => m.id);
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) {
      assert.ok(id.length <= 64, `Expected module id <= 64 chars, got ${id.length}: ${id}`);
      assert.match(id, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    }
    assert.ok(ids.some((id) => id.endsWith('-2')));
    assert.ok(ids.some((id) => id.endsWith('-3')));
    assert.equal(seed.stack.frameworks.includes('fastify'), false);
  } finally {
    fs.rmSync(longSlugRepo, { recursive: true, force: true });
    fs.rmSync(outsideMetaDir, { recursive: true, force: true });
  }
});
