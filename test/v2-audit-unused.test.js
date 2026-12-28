import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ESM_ROOTS,
  DEFAULT_CSS_DYNAMIC_PREFIXES,
  stripJsComments,
  parseEsmModule,
  analyzeEsmGraph,
  extractCssSelectors,
  analyzeCssSelectors,
  runAudit,
} from '../scripts/audit-unused.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-audit-'));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('FEAT-062: stripJsComments & parseEsmModule ignore comments, strings, templates, and regexes', () => {
  const src = `
    // export function commentedOut() {}
    /*
      import { fake } from './fake.js';
      export const blockCommented = 1;
    */
    import { realHelper } from './real.js';
    const re = /['"\`]export function notReal()/g;
    const prompt = \`
      Example code:
      export function insideTemplate() {}
      import './also-fake.js';
    \`;
    const quote = "export const insideString = 42;";
    export function realExport() {
      return [realHelper, re, prompt, quote];
    }
  `;

  const stripped = stripJsComments(src);
  assert.ok(!stripped.includes('commentedOut'));
  assert.ok(!stripped.includes('blockCommented'));
  assert.ok(stripped.includes('insideTemplate'));

  const parsed = parseEsmModule(src);
  assert.deepEqual(
    parsed.imports.map((i) => i.specifier),
    ['./real.js']
  );
  assert.deepEqual(
    parsed.exports.map((e) => e.name),
    ['realExport']
  );
});

test('FEAT-062: analyzeEsmGraph detects orphan files, unused exports, dynamic imports, and facade re-exports', () => {
  const tmpDir = makeTempProject({
    'src/server.js': `
      import { usedFn } from './core/utils.js';
      import { facadeFn } from './core/facade.js';
      console.log(usedFn(), facadeFn());
    `,
    'bin/handoff.js': `
      export async function run(cmd) {
        if (cmd === 'lazy') {
          const { lazyUsed } = await import('../src/core/lazy.js');
          return lazyUsed();
        }
        if (cmd === 'multi') {
          const [a, b] = await Promise.all([
            import(
              '../src/core/multiline.js'
            ),
            import('../src/core/batch.js'),
          ]);
          return [a, b];
        }
      }
    `,
    'bin/handoff-mcp.js': `
      import { mcpEntry } from '../src/core/mcp-entry.js';
      mcpEntry();
    `,
    'public/js/app.js': `
      import { initUi } from './ui.js';
      initUi();
    `,
    'public/js/ui.js': `
      export function initUi() {}
    `,
    'src/db/migrate.js': `
      export function runMigrations() {}
    `,
    'src/core/utils.js': `
      export function usedFn() { return 1; }
      export function deadExport() { return 2; }
    `,
    'src/core/facade.js': `
      import { reExportedA, reExportedB } from './impl.js';
      export { reExportedA, reExportedB };
      export function facadeFn() { return reExportedA(); }
      export function unusedOwnFacadeExport() { return 0; }
    `,
    'src/core/impl.js': `
      export function reExportedA() { return 'a'; }
      export function reExportedB() { return 'b'; }
    `,
    'src/core/lazy.js': `
      export function lazyUsed() { return 'ok'; }
      export function lazyUnused() { return 'dead'; }
    `,
    'src/core/multiline.js': `
      export function multiHelper() { return 'm'; }
    `,
    'src/core/batch.js': `
      export function batchHelper() { return 'b'; }
    `,
    'src/core/mcp-entry.js': `
      export function mcpEntry() {}
    `,
    'src/core/orphan.js': `
      export function nobodyImportsMe() {}
    `,
    'test/sample.test.js': `
      import { testHelper } from './helpers/h.js';
      testHelper();
    `,
    'test/helpers/h.js': `
      export function testHelper() {}
    `,
  });

  try {
    const result = analyzeEsmGraph({
      rootDir: tmpDir,
      roots: DEFAULT_ESM_ROOTS,
      facadeFiles: ['src/core/facade.js'],
    });

    // All declared roots + test/*.test.js + dynamic import targets are reachable
    assert.ok(result.reachableFiles.includes('bin/handoff-mcp.js'));
    assert.ok(result.reachableFiles.includes('src/core/mcp-entry.js'));
    assert.ok(result.reachableFiles.includes('src/core/lazy.js'));
    assert.ok(result.reachableFiles.includes('src/core/multiline.js'));
    assert.ok(result.reachableFiles.includes('src/core/batch.js'));
    assert.ok(result.reachableFiles.includes('test/helpers/h.js'));

    // Orphan file detected
    assert.deepEqual(result.orphanFiles, ['src/core/orphan.js']);

    // Unused exports detected: deadExport, lazyUnused, and unusedOwnFacadeExport
    // Facade re-exports (reExportedA, reExportedB) and Promise.all namespace targets are NOT flagged
    const unusedKeys = result.unusedExports
      .map((u) => `${u.file}:${u.name}`)
      .sort();
    assert.deepEqual(unusedKeys, [
      'src/core/facade.js:unusedOwnFacadeExport',
      'src/core/lazy.js:lazyUnused',
      'src/core/utils.js:deadExport',
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-062: extractCssSelectors & analyzeCssSelectors enforce safelists, ignore hex/@keyframes, and flag orphans', () => {
  const css = `
    /* .commented-out #fake-id */
    @keyframes spin {
      0% { color: #ff00aa; }
      100% { color: #112233; }
    }
    @font-face {
      font-family: "Inter";
      src: url("./fonts/Inter.woff2");
    }
    [data-theme="dark"] .used-card { background: #1a1b26; }
    #app-shell { display: flex; }
    .is-active, .has-badge, .cat-read, .md-preview, .cm-line, .term-box,
    .badge-ok, .sender-agent, .status-done, .priority-high, .theme-studio {
      opacity: 1;
    }
    .tone-ok, .type-bug { color: green; }
    .xterm-viewport { overflow: auto; }
    .test-asserted-btn { color: #fff; }
    @media (max-width: 768px) {
      .legacy-orphan-mobile { display: none; }
    }
    .legacy-orphan-box { padding: 8px; }
  `;

  const extracted = extractCssSelectors(css);
  const tokens = extracted.map((s) => s.token);
  assert.ok(!tokens.includes('.commented-out'));
  assert.ok(!tokens.includes('#fake-id'));
  assert.ok(!tokens.includes('#ff00aa'));
  assert.ok(!tokens.includes('#1a1b26'));
  assert.ok(tokens.includes('.legacy-orphan-mobile'));
  assert.ok(tokens.includes('.legacy-orphan-box'));
  assert.ok(tokens.includes('#app-shell'));

  const tmpDir = makeTempProject({
    'public/styles.css': css,
    'public/index.html': `<div id="app-shell"><div class="used-card"></div></div>`,
    'public/js/app.js': `
      const render = (tone, kind) => \`<span class="tone-\${tone}"></span>\` + ('type-' + kind);
      export { render };
    `,
    'public/vendor/xterm.css': `.xterm-viewport { background: #000; }`,
    'test/ui.test.js': `
      import assert from 'node:assert/strict';
      assert.match('.test-asserted-btn {}', /\\.test-asserted-btn\\s*\\{/);
    `,
  });

  try {
    const result = analyzeCssSelectors({
      rootDir: tmpDir,
      cssPath: 'public/styles.css',
      dynamicPrefixes: DEFAULT_CSS_DYNAMIC_PREFIXES,
    });

    assert.deepEqual(
      result.orphanSelectors.map((s) => s.token),
      ['.legacy-orphan-box', '.legacy-orphan-mobile']
    );
    assert.ok(result.safelistedCount >= DEFAULT_CSS_DYNAMIC_PREFIXES.length + 2);
    assert.ok(result.referencedCount >= 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-062: live repository passes zero-dep audit with intact facades, import-markdown, and minimal dependencies', async () => {
  // 1. package.json retains pg and ws only (zero new dependencies or devDependencies)
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), ['pg', 'ws']);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.scripts?.['audit:unused'], 'node scripts/audit-unused.mjs');

  // 2. Live audit passes cleanly with zero orphan files, zero unused exports, zero orphan CSS selectors
  const report = runAudit({ rootDir: REPO_ROOT });
  assert.equal(report.ok, true, `Expected clean audit, got: ${JSON.stringify(report, null, 2)}`);
  assert.deepEqual(report.esm.orphanFiles, []);
  assert.deepEqual(report.esm.unusedExports, []);
  assert.deepEqual(report.css.orphanSelectors, []);

  // 3. Preserved modules & intentional facade re-exports remain intact
  assert.ok(report.esm.reachableFiles.includes('src/core/import-markdown.js'));
  assert.ok(report.esm.reachableFiles.includes('bin/handoff-mcp.js'));
  const runnerMod = await import('../src/core/runner.js');
  for (const sym of [
    'buildRunnerPrompt',
    'formatHandoffToolGuidance',
    'buildAgyAcpArgs',
    'spawnAcpAgent',
    'buildAgyStreamArgs',
    'spawnStreamingAgent',
    'HandoffApiClient',
    'isTransientRequestError',
    'requestWithRetry',
    'resolveProjectPath',
  ]) {
    assert.equal(typeof runnerMod[sym], 'function', `Expected runner.js facade export ${sym}`);
  }
  const importMdMod = await import('../src/core/import-markdown.js');
  assert.equal(typeof importMdMod.importMarkdownDataDir, 'function');

  // 4. Legacy GitHub Pages deploy workflow is removed on v2 branch
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github/workflows/deploy-pages.yml')),
    false
  );

  // 5. CLI `--json` exits 0 and emits valid report JSON
  const cliOut = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/audit-unused.mjs'), '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const parsedCli = JSON.parse(cliOut);
  assert.equal(parsedCli.ok, true);
});
