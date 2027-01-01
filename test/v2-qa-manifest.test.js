import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { TOOL_ROOT } from '../src/core/config.js';
import {
  QA_MANIFEST_REL_PATH,
  QA_ORACLE_LIMITS,
  SUPPORTED_QA_ADAPTERS,
  isDeniedQaEnvVar,
  resolveConfinedPath,
  validateQaManifest,
  loadQaManifest,
  scaffoldQaManifest,
  summarizeProjectQa,
} from '../src/core/qa/manifest.js';
import {
  resolvePythonExecutable,
  buildSanitizedQaEnv,
  buildAdapterLaunchSpec,
} from '../src/core/qa/adapters.js';
import {
  getDefaultQaBrowserDir,
  discoverQaBrowser,
  setupQaBrowser,
} from '../src/core/qa/browser-setup.js';
import { provisionLocalProject } from '../src/core/project-provisioner.js';
import { runQaDoctor, formatQaDoctorReport } from '../src/core/doctor.js';
import {
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  buildProjectAgentPrompt,
} from '../src/core/project-agent.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('FEAT-082: validateQaManifest rejects invalid schema, unknown adapters, shell hooks, and malformed module entries fail-closed', () => {
  assert.deepEqual([...SUPPORTED_QA_ADAPTERS], [
    'node-http',
    'python-uvicorn',
    'python-module',
    'mcp-stdio',
    'static-dir',
  ]);

  // Wrong schemaVersion (1 and 2 are valid; 3 is rejected)
  const badVer = validateQaManifest({
    schemaVersion: 3,
    runtime: { adapter: 'static-dir', dir: '.' },
  });
  assert.equal(badVer.ok, false);
  assert.ok(badVer.errors.some((e) => /schemaVersion must be 1 or 2/i.test(e)));

  const okV2 = validateQaManifest({
    schemaVersion: 2,
    runtime: { adapter: 'static-dir', dir: '.' },
  });
  assert.equal(okV2.ok, true);
  assert.equal(okV2.manifest.schemaVersion, 2);

  // Unknown adapter
  const badAdapter = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'bash', entry: 'start.sh' },
  });
  assert.equal(badAdapter.ok, false);
  assert.ok(badAdapter.errors.some((e) => /not allowlisted/i.test(e)));

  // Arbitrary shell hooks / command / args rejected
  const withHooks = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'node-http', entry: 'src/server.js', command: 'rm -rf /', args: ['--eval', '1'] },
    beforeStart: 'echo pwned',
    hooks: { preStart: 'curl evil' },
  });
  assert.equal(withHooks.ok, false);
  assert.ok(withHooks.errors.some((e) => /beforeStart.*forbidden/i.test(e)));
  assert.ok(withHooks.errors.some((e) => /hooks.*forbidden/i.test(e)));
  assert.ok(withHooks.errors.some((e) => /runtime\.command.*forbidden/i.test(e)));
  assert.ok(withHooks.errors.some((e) => /runtime\.args.*forbidden/i.test(e)));

  // Malformed python-uvicorn & python-module entries
  const badUvicorn = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'python-uvicorn', entry: 'app.main; rm -rf /' },
  });
  assert.equal(badUvicorn.ok, false);
  assert.ok(badUvicorn.errors.some((e) => /python-uvicorn/i.test(e)));

  const badMod = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'python-module', entry: '../evil.mod' },
  });
  assert.equal(badMod.ok, false);
  assert.ok(badMod.errors.some((e) => /python-module/i.test(e)));

  // factory: true rejected on non-uvicorn adapters
  const badFactory = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'python-module', entry: 'my_app.server', factory: true },
  });
  assert.equal(badFactory.ok, false);
  assert.ok(badFactory.errors.some((e) => /factory.*python-uvicorn/i.test(e)));

  // Invalid readiness & surfaces & plugins & strict criticalJourneys keys
  const badReadiness = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'static-dir', dir: 'public' },
    readiness: { method: 'POST', path: 'healthz', expectedStatus: [999] },
    surfaces: {
      uiRoutes: ['http://evil.com', '/ok/../escape'],
      criticalJourneys: [{ name: 'login', route: '/login', command: 'evil', extraKey: 'nope' }],
    },
    plugins: ['Bad Plugin!'],
  });
  assert.equal(badReadiness.ok, false);
  assert.ok(badReadiness.errors.some((e) => /readiness\.method/i.test(e)));
  assert.ok(badReadiness.errors.some((e) => /readiness\.path/i.test(e)));
  assert.ok(badReadiness.errors.some((e) => /surfaces\.uiRoutes/i.test(e)));
  assert.ok(badReadiness.errors.some((e) => /criticalJourneys\[0\]\.command.*forbidden/i.test(e)));
  assert.ok(badReadiness.errors.some((e) => /criticalJourneys\[0\]\.extraKey/i.test(e)));
  assert.ok(badReadiness.errors.some((e) => /plugins\[0\]/i.test(e)));
});

test('FEAT-082: realpathSync confinement blocks path traversal and symlink escapes for entries, apiSpecPath, mcpServers, and .handoff/qa.json', () => {
  const base = makeTempDir('handoff-qa-confine-');
  const repoRoot = path.join(base, 'repo');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'secret.js');
  fs.writeFileSync(outsideFile, 'console.log("escaped");\n', 'utf8');
  const outsideSpec = path.join(outsideDir, 'openapi.yaml');
  fs.writeFileSync(outsideSpec, 'openapi: 3.1.0\n', 'utf8');

  try {
    // Direct traversal & absolute path
    assert.equal(resolveConfinedPath(repoRoot, '../outside/secret.js').ok, false);
    assert.equal(resolveConfinedPath(repoRoot, outsideFile).ok, false);
    assert.equal(resolveConfinedPath(repoRoot, '~/secret.js').ok, false);

    // Symlinked file escaping repoRoot
    fs.symlinkSync(outsideFile, path.join(repoRoot, 'src', 'escape.js'));
    const symEntry = validateQaManifest(
      {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/escape.js' },
      },
      { repoRoot, checkFilesExist: true }
    );
    assert.equal(symEntry.ok, false);
    assert.ok(symEntry.errors.some((e) => /symlink/i.test(e)));

    // Symlinked directory escaping repoRoot (even when child file doesn't exist yet!)
    fs.symlinkSync(outsideDir, path.join(repoRoot, 'linked-outside'));
    const symDirRes = resolveConfinedPath(repoRoot, 'linked-outside/future.js', { mustExist: false });
    assert.equal(symDirRes.ok, false);
    assert.match(symDirRes.error, /symlink/i);

    // Symlinked apiSpecPath and mcpServers entry
    fs.symlinkSync(outsideSpec, path.join(repoRoot, 'spec-link.yaml'));
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.js'), 'export {};\n', 'utf8');
    const symSpecAndMcp = validateQaManifest(
      {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/app.js' },
        surfaces: { apiSpecPath: 'spec-link.yaml' },
        mcpServers: [{ name: 'bad-mcp', entry: 'src/escape.js' }],
      },
      { repoRoot, checkFilesExist: true }
    );
    assert.equal(symSpecAndMcp.ok, false);
    assert.ok(symSpecAndMcp.errors.some((e) => /surfaces\.apiSpecPath.*symlink/i.test(e)));
    assert.ok(symSpecAndMcp.errors.some((e) => /mcpServers\[0\]\.entry.*symlink/i.test(e)));

    // Symlinked .handoff/qa.json escaping repoRoot
    const outsideManifest = path.join(outsideDir, 'qa.json');
    fs.writeFileSync(
      outsideManifest,
      JSON.stringify({ schemaVersion: 1, runtime: { adapter: 'static-dir', dir: '.' } }),
      'utf8'
    );
    fs.mkdirSync(path.join(repoRoot, '.handoff'), { recursive: true });
    fs.symlinkSync(outsideManifest, path.join(repoRoot, QA_MANIFEST_REL_PATH));
    const loaded = loadQaManifest(repoRoot);
    assert.equal(loaded.ok, false);
    assert.ok(loaded.errors.some((e) => /symlink/i.test(e)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-082: env denylist rejects dangerous loader vars and host secrets, and buildSanitizedQaEnv strips inherited secrets', () => {
  const deniedVars = [
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
    'PYTHONPATH',
    'PATH',
    'HOME',
    'HANDOFF_RUNNER_TOKEN',
    'HANDOFF_SESSION_SECRET',
    'DATABASE_URL',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GH_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
  ];

  for (const v of deniedVars) {
    assert.equal(isDeniedQaEnvVar(v), true, `Expected ${v} to be denied`);
    const res = validateQaManifest({
      schemaVersion: 1,
      runtime: { adapter: 'static-dir', dir: '.' },
      env: { [v]: 'bad' },
    });
    assert.equal(res.ok, false, `Expected manifest env.${v} to be rejected`);
  }

  // Also rejected as tempDataEnvVar
  const badTempVar = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'static-dir', dir: '.' },
    tempDataEnvVar: 'HANDOFF_DATA_DIR',
  });
  assert.equal(badTempVar.ok, false);
  assert.ok(badTempVar.errors.some((e) => /denied/i.test(e)));

  // Reserved sandbox binding & /tmp isolation vars cannot be overridden via manifest env
  const reservedOverride = validateQaManifest({
    schemaVersion: 1,
    runtime: {
      adapter: 'static-dir',
      dir: '.',
      portEnvVar: 'CUSTOM_PORT',
      hostEnvVar: 'CUSTOM_HOST',
      env: { CUSTOM_PORT: '9999', CUSTOM_HOST: '0.0.0.0' },
    },
    tempDataEnvVar: 'APP_DATA_DIR',
    env: {
      HOST: '0.0.0.0',
      PORT: '3456',
      TMPDIR: '/var/tmp',
      TMP: '/var/tmp',
      TEMP: '/var/tmp',
      XDG_CONFIG_HOME: '/home/dev/.config',
      XDG_CACHE_HOME: '/home/dev/.cache',
      XDG_DATA_HOME: '/home/dev/.local/share',
      APP_DATA_DIR: '/real/data',
    },
  });
  assert.equal(reservedOverride.ok, false);
  for (const key of [
    'HOST',
    'PORT',
    'TMPDIR',
    'TMP',
    'TEMP',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'APP_DATA_DIR',
    'CUSTOM_PORT',
    'CUSTOM_HOST',
  ]) {
    assert.ok(
      reservedOverride.errors.some((e) => e.includes(key) && /reserved/i.test(e)),
      `Expected manifest env override for ${key} to be rejected`
    );
  }

  // buildSanitizedQaEnv strips host secrets and enforces loopback + tempDir isolation even if manifestEnv attempts overrides
  const sanitized = buildSanitizedQaEnv({
    hostEnv: {
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'sk-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      HANDOFF_RUNNER_TOKEN: 'runner-secret',
      DATABASE_URL: 'postgres://user:pass@localhost/db',
      GH_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      LD_PRELOAD: '/evil.so',
      NODE_OPTIONS: '--require /evil.js',
      PYTHONPATH: '/evil/py',
    },
    manifestEnv: {
      APP_MODE: 'qa-test',
      HOST: '0.0.0.0',
      PORT: '3456',
      TMPDIR: '/var/tmp',
      TMP: '/var/tmp',
      TEMP: '/var/tmp',
      XDG_CONFIG_HOME: '/home/dev/.config',
      XDG_CACHE_HOME: '/home/dev/.cache',
      XDG_DATA_HOME: '/home/dev/.local/share',
      APP_DATA_DIR: '/real/data',
      CUSTOM_PORT: '9999',
      CUSTOM_HOST: '0.0.0.0',
    },
    port: 43210,
    host: '127.0.0.1',
    tempDir: '/tmp/handoff-qa-123',
    tempDataEnvVar: 'APP_DATA_DIR',
    portEnvVar: 'CUSTOM_PORT',
    hostEnvVar: 'CUSTOM_HOST',
  });

  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.HANDOFF_RUNNER_TOKEN, undefined);
  assert.equal(sanitized.DATABASE_URL, undefined);
  assert.equal(sanitized.GH_TOKEN, undefined);
  assert.equal(sanitized.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(sanitized.LD_PRELOAD, undefined);
  assert.equal(sanitized.NODE_OPTIONS, undefined);
  assert.equal(sanitized.PYTHONPATH, undefined);
  assert.equal(sanitized.HOST, '127.0.0.1');
  assert.equal(sanitized.PORT, '43210');
  assert.equal(sanitized.CUSTOM_HOST, '127.0.0.1');
  assert.equal(sanitized.CUSTOM_PORT, '43210');
  assert.equal(sanitized.HOME, '/tmp/handoff-qa-123');
  assert.equal(sanitized.TMPDIR, '/tmp/handoff-qa-123');
  assert.equal(sanitized.TMP, '/tmp/handoff-qa-123');
  assert.equal(sanitized.TEMP, '/tmp/handoff-qa-123');
  assert.equal(sanitized.XDG_CONFIG_HOME, path.join('/tmp/handoff-qa-123', '.xdg', 'config'));
  assert.equal(sanitized.XDG_CACHE_HOME, path.join('/tmp/handoff-qa-123', '.xdg', 'cache'));
  assert.equal(sanitized.XDG_DATA_HOME, path.join('/tmp/handoff-qa-123', '.xdg', 'data'));
  assert.equal(sanitized.APP_DATA_DIR, '/tmp/handoff-qa-123');
  assert.equal(sanitized.APP_MODE, 'qa-test');
});

test('FEAT-082: allowlisted shell:false adapters build safe argv for python-uvicorn (factory:true), python-module, node-http, mcp-stdio, static-dir, and confined .venv', () => {
  const base = makeTempDir('handoff-qa-adapters-');
  const repoPy = path.join(base, 'py-repo');
  const repoEscapedVenv = path.join(base, 'escaped-venv-repo');
  const outsideVenv = path.join(base, 'outside-venv');
  fs.mkdirSync(path.join(repoPy, '.venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(repoPy, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoPy, 'public'), { recursive: true });
  fs.mkdirSync(repoEscapedVenv, { recursive: true });
  fs.mkdirSync(path.join(outsideVenv, 'bin'), { recursive: true });

  // Simulate realistic repo-local .venv/bin/python symlink -> system binary (e.g. process.execPath)
  const venvPyPath = path.join(repoPy, '.venv', 'bin', 'python');
  fs.symlinkSync(process.execPath, venvPyPath);

  // Simulate malicious .venv -> outside directory
  fs.symlinkSync(process.execPath, path.join(outsideVenv, 'bin', 'python'));
  fs.symlinkSync(outsideVenv, path.join(repoEscapedVenv, '.venv'));

  fs.writeFileSync(path.join(repoPy, 'src', 'server.js'), 'console.log("hi");\n', 'utf8');
  fs.writeFileSync(path.join(repoPy, 'src', 'mcp.js'), 'console.log("mcp");\n', 'utf8');

  try {
    // 1. Confined .venv detected safely; escaped .venv ignored (falls back to system python3)
    const pyGood = resolvePythonExecutable(repoPy);
    assert.equal(pyGood.source, 'repo-venv');
    assert.equal(pyGood.executable, path.join(fs.realpathSync(repoPy), '.venv', 'bin', 'python'));

    const pyEscaped = resolvePythonExecutable(repoEscapedVenv);
    assert.equal(pyEscaped.source, 'system');
    assert.equal(pyEscaped.executable, 'python3');

    // 2. python-uvicorn with factory: true -> includes --factory
    const uvFactory = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: {
          adapter: 'python-uvicorn',
          entry: 'appeng_agent.server.app:create_app',
          factory: true,
        },
        tempDataEnvVar: 'APPENG_DATA_DIR',
      },
      repoRoot: repoPy,
      port: 41001,
      tempDir: '/tmp/qa-uv',
      hostEnv: { PATH: '/usr/bin', OPENAI_API_KEY: 'secret' },
    });
    assert.equal(uvFactory.shell, false);
    assert.equal(uvFactory.command, pyGood.executable);
    assert.deepEqual(uvFactory.args, [
      '-m',
      'uvicorn',
      'appeng_agent.server.app:create_app',
      '--factory',
      '--host',
      '127.0.0.1',
      '--port',
      '41001',
    ]);
    assert.equal(uvFactory.env.OPENAI_API_KEY, undefined);
    assert.equal(uvFactory.env.APPENG_DATA_DIR, '/tmp/qa-uv');

    // 3. python-uvicorn without factory -> omits --factory
    const uvDirect = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'python-uvicorn', entry: 'main:app' },
      },
      repoRoot: repoPy,
      port: 41002,
      tempDir: '/tmp/qa-uv2',
    });
    assert.equal(uvDirect.args.includes('--factory'), false);

    // 4. python-module
    const pyMod = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'python-module', entry: 'inventory_assistant.web' },
      },
      repoRoot: repoPy,
      port: 41003,
      tempDir: '/tmp/qa-mod',
    });
    assert.equal(pyMod.shell, false);
    assert.equal(pyMod.command, pyGood.executable);
    assert.deepEqual(pyMod.args, ['-m', 'inventory_assistant.web', '--host', '127.0.0.1', '--port', '41003']);

    // 5. node-http
    const nodeSpec = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/server.js' },
      },
      repoRoot: repoPy,
      port: 41004,
      tempDir: '/tmp/qa-node',
    });
    assert.equal(nodeSpec.shell, false);
    assert.equal(nodeSpec.command, process.execPath);
    assert.deepEqual(nodeSpec.args, [path.join(fs.realpathSync(repoPy), 'src', 'server.js')]);

    // 6. mcp-stdio (Node script & Python module)
    const mcpNode = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'mcp-stdio', entry: 'src/mcp.js' },
      },
      repoRoot: repoPy,
      tempDir: '/tmp/qa-mcp',
    });
    assert.equal(mcpNode.kind, 'mcp-stdio');
    assert.equal(mcpNode.shell, false);
    assert.equal(mcpNode.command, process.execPath);

    const mcpPy = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'mcp-stdio', module: 'appeng_agent.mcp_server' },
      },
      repoRoot: repoPy,
      tempDir: '/tmp/qa-mcp-py',
    });
    assert.equal(mcpPy.kind, 'mcp-stdio');
    assert.equal(mcpPy.command, pyGood.executable);
    assert.deepEqual(mcpPy.args, ['-m', 'appeng_agent.mcp_server']);

    // 7. static-dir & loopback enforcement
    const staticSpec = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'static-dir', dir: 'public' },
      },
      repoRoot: repoPy,
      port: 41005,
      tempDir: '/tmp/qa-static',
    });
    assert.equal(staticSpec.kind, 'in-process-static');
    assert.equal(staticSpec.dir, path.join(fs.realpathSync(repoPy), 'public'));

    assert.throws(
      () =>
        buildAdapterLaunchSpec({
          manifest: { schemaVersion: 1, runtime: { adapter: 'static-dir', dir: 'public' } },
          repoRoot: repoPy,
          host: '0.0.0.0',
        }),
      /127\.0\.0\.1/
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-082: provisionLocalProject & handoff init-qa scaffold valid .handoff/qa.json non-destructively (unless --force)', async () => {
  const base = makeTempDir('handoff-qa-prov-');
  const projectsDir = path.join(base, 'projects');
  const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');

  try {
    // 1. provisionLocalProject creates README.md, .gitignore, AND .handoff/qa.json in initial commit
    const prov = await provisionLocalProject({
      slug: 'qa-starter',
      name: 'QA Starter',
      description: 'New app with QA contract',
      projectsDir,
      githubVisibility: 'none',
      saveMapping: false,
    });
    assert.equal(prov.qaManifest.created, true);
    assert.ok(fs.existsSync(path.join(prov.path, 'README.md')));
    assert.ok(fs.existsSync(path.join(prov.path, '.gitignore')));
    assert.ok(fs.existsSync(path.join(prov.path, QA_MANIFEST_REL_PATH)));

    const loaded = loadQaManifest(prov.path, { checkFilesExist: true });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.manifest.runtime.adapter, 'static-dir');

    // Working tree is clean (all starter files committed in Initial commit)
    const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: prov.path, encoding: 'utf8' });
    assert.equal(gitStatus.trim(), '');

    // 2. Opt-out via initQa: false
    const provNoQa = await provisionLocalProject({
      slug: 'no-qa-app',
      name: 'No QA App',
      projectsDir,
      githubVisibility: 'none',
      initQa: false,
      saveMapping: false,
    });
    assert.equal(provNoQa.qaManifest.skipped, true);
    assert.equal(provNoQa.qaManifest.reason, 'disabled');
    assert.equal(fs.existsSync(path.join(provNoQa.path, QA_MANIFEST_REL_PATH)), false);

    // 3. handoff init-qa CLI retrofits existing repo and does not overwrite without --force
    const pyRepo = path.join(base, 'fastapi-repo');
    fs.mkdirSync(pyRepo, { recursive: true });
    fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\ndependencies = ["fastapi", "uvicorn"]\n', 'utf8');
    fs.writeFileSync(path.join(pyRepo, 'app.py'), 'def create_app():\n    return None\n', 'utf8');

    const initOut1 = await execFileAsync(process.execPath, [cliPath, 'init-qa', '--path', pyRepo, '--json']);
    const initJson1 = JSON.parse(initOut1.stdout);
    assert.equal(initJson1.created, true);
    assert.equal(initJson1.manifest.runtime.adapter, 'python-uvicorn');
    assert.equal(initJson1.manifest.runtime.entry, 'app:create_app');
    assert.equal(initJson1.manifest.runtime.factory, true);

    // Re-running without --force skips and preserves existing manifest
    const initOut2 = await execFileAsync(process.execPath, [
      cliPath,
      'init-qa',
      '--path',
      pyRepo,
      '--adapter',
      'static-dir',
      '--dir',
      '.',
      '--json',
    ]);
    const initJson2 = JSON.parse(initOut2.stdout);
    assert.equal(initJson2.created, false);
    assert.equal(initJson2.skipped, true);
    assert.equal(loadQaManifest(pyRepo).manifest.runtime.adapter, 'python-uvicorn');

    // Re-running with --force overwrites cleanly
    const initOut3 = await execFileAsync(process.execPath, [
      cliPath,
      'init-qa',
      '--path',
      pyRepo,
      '--adapter',
      'python-module',
      '--entry',
      'my_pkg.server',
      '--force',
      '--json',
    ]);
    const initJson3 = JSON.parse(initOut3.stdout);
    assert.equal(initJson3.created, true);
    assert.equal(initJson3.overwritten, true);
    assert.equal(initJson3.manifest.runtime.adapter, 'python-module');
    assert.equal(initJson3.manifest.runtime.entry, 'my_pkg.server');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-082: discoverQaBrowser priority order and setupQaBrowser with injectable execFileFn (zero network/Chromium needed)', async () => {
  const base = makeTempDir('handoff-qa-browser-');
  const fakeHome = path.join(base, 'home');
  const browserDir = path.join(fakeHome, '.handoff', 'qa-browser');
  fs.mkdirSync(fakeHome, { recursive: true });

  try {
    // Default path
    assert.equal(getDefaultQaBrowserDir({ env: {}, homeDir: fakeHome }), browserDir);

    // 1. Unavailable when nothing configured
    const none = discoverQaBrowser({ env: {}, homeDir: fakeHome });
    assert.equal(none.available, false);
    assert.equal(none.source, 'none');
    assert.match(none.hint, /setup-qa-browser/);

    // 2. WS endpoint takes top priority
    const ws = discoverQaBrowser({
      env: { HANDOFF_QA_BROWSER_WS_ENDPOINT: 'ws://127.0.0.1:9222/devtools/browser/abc' },
      homeDir: fakeHome,
    });
    assert.equal(ws.available, true);
    assert.equal(ws.source, 'ws-endpoint');

    // Invalid WS endpoint fails closed
    const badWs = discoverQaBrowser({
      env: { HANDOFF_QA_BROWSER_WS_ENDPOINT: 'http://not-websocket' },
      homeDir: fakeHome,
    });
    assert.equal(badWs.available, false);
    assert.equal(badWs.source, 'invalid-ws-endpoint');

    // 3. Managed playwright-core + Chromium binary
    fs.mkdirSync(path.join(browserDir, 'node_modules', 'playwright-core'), { recursive: true });
    fs.writeFileSync(
      path.join(browserDir, 'node_modules', 'playwright-core', 'package.json'),
      '{"name":"playwright-core","version":"1.50.0"}\n',
      'utf8'
    );
    const missingChrom = discoverQaBrowser({ env: {}, homeDir: fakeHome });
    assert.equal(missingChrom.available, false);
    assert.equal(missingChrom.source, 'missing-chromium');

    // Add managed browsers/chromium-1234
    fs.mkdirSync(path.join(browserDir, 'browsers', 'chromium-1234'), { recursive: true });
    const managed = discoverQaBrowser({ env: {}, homeDir: fakeHome });
    assert.equal(managed.available, true);
    assert.equal(managed.source, 'managed-dir');

    // Custom HANDOFF_QA_CHROMIUM_PATH takes precedence over managed dir cache
    const customChrom = path.join(base, 'chromium-bin');
    fs.writeFileSync(customChrom, '#!/bin/sh\n', 'utf8');
    const custom = discoverQaBrowser({
      env: { HANDOFF_QA_CHROMIUM_PATH: customChrom },
      homeDir: fakeHome,
    });
    assert.equal(custom.available, true);
    assert.equal(custom.source, 'custom-chromium');
    assert.equal(custom.chromiumPath, customChrom);

    // 4. setupQaBrowser runs strictly with shell: false via injectable execFileFn
    const setupDir = path.join(base, 'custom-browser-install');
    const calls = [];
    const fakeExecFile = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { stdout: 'ok\n', stderr: '' };
    };

    const setupRes = await setupQaBrowser({
      dir: setupDir,
      withDeps: true,
      homeDir: fakeHome,
      execFileFn: fakeExecFile,
    });

    assert.equal(setupRes.ok, true);
    assert.equal(setupRes.dir, setupDir);
    assert.equal(setupRes.withDeps, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].opts.shell, false);
    assert.ok(calls[0].args.includes('playwright-core'));
    assert.ok(calls[0].args.includes('--prefix'));
    assert.equal(calls[1].opts.shell, false);
    assert.equal(calls[1].cmd, process.execPath);
    assert.deepEqual(calls[1].args.slice(1), ['install', '--with-deps', 'chromium']);
    assert.equal(calls[1].opts.env.PLAYWRIGHT_BROWSERS_PATH, path.join(setupDir, 'browsers'));
    assert.ok(fs.existsSync(path.join(setupDir, 'package.json')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-082: runQaDoctor, doctor --qa CLI, and Project/Workspace Agent 1-line QA capability summary', async () => {
  const base = makeTempDir('handoff-qa-doctor-');
  const repoDir = path.join(base, 'my-repo');
  const fakeHome = path.join(base, 'home');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# My Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Init'], { cwd: repoDir });

  try {
    // 1. Before init-qa: Project Agent summarizes unconfigured QA cleanly in 1 line
    const preSummary = summarizeProjectQa(repoDir);
    assert.equal(preSummary.configured, false);
    assert.match(preSummary.summary, /not configured/i);

    // 2. Scaffold manifest and verify Project Agent + Workspace Agent snapshots include 1-line QA summary
    scaffoldQaManifest(repoDir, { adapter: 'static-dir', dir: '.' });
    const postSummary = summarizeProjectQa(repoDir);
    assert.equal(postSummary.configured, true);
    assert.equal(postSummary.valid, true);
    assert.match(postSummary.summary, /adapter=static-dir/);

    const gitSnap = collectLocalGitSnapshot(repoDir);
    assert.equal(gitSnap.qa.valid, true);
    const wsSnaps = collectWorkspaceGitSnapshots({ 'my-repo': repoDir });
    assert.equal(wsSnaps[0].qa.valid, true);

    const projPrompt = buildProjectAgentPrompt({
      item: { id: 'AGENT-MY-REPO', project: 'my-repo', type: 'agent', title: 'My Repo Agent', chat_id: '' },
      project: { slug: 'my-repo', name: 'My Repo', repo: repoDir },
      session: { id: 's1', action: 'message', sandbox: true, user_message: 'Status?' },
      gitSnapshot: gitSnap,
    });
    assert.match(projPrompt, /- QA: adapter=static-dir, readiness=GET \//);

    const wsPrompt = buildProjectAgentPrompt({
      item: { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', chat_id: '' },
      project: { slug: 'general', name: 'General' },
      session: { id: 's2', action: 'message', sandbox: true, user_message: 'Status?' },
      workspaceSnapshots: wsSnaps,
    });
    assert.match(wsPrompt, /my-repo.*QA: adapter=static-dir/);

    // 3. runQaDoctor with mocked execFn & WS browser
    const fakeExec = async (cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Python 3.12.4\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'missing' };
    };
    const report = await runQaDoctor({
      cwd: repoDir,
      nodeVersion: '22.14.0',
      execFn: fakeExec,
      env: { HANDOFF_QA_BROWSER_WS_ENDPOINT: 'ws://127.0.0.1:9222' },
      homeDir: fakeHome,
    });
    assert.equal(report.ok, true);
    assert.equal(report.status, 'pass');
    assert.equal(report.checks.find((c) => c.id === 'node').status, 'pass');
    assert.equal(report.checks.find((c) => c.id === 'manifest').status, 'pass');
    assert.equal(report.checks.find((c) => c.id === 'python').status, 'pass');
    assert.equal(report.checks.find((c) => c.id === 'browser').status, 'pass');
    assert.ok(report.coverage);
    assert.ok(report.coverage.tested.some((x) => x.id === 'browser-ui-chromium'));
    assert.ok(report.coverage.notTestable.some((x) => x.id === 'sandbox-external-apis'));
    assert.equal(report.coverageSummary.browserTested, true);
    const formatted = formatQaDoctorReport(report);
    assert.match(formatted, /Handoff v2 QA Doctor/);
    assert.match(formatted, /QA Coverage Preview \(Testable \/ Stubbed \/ Cannot Be Tested\)/);
    assert.match(formatted, /Testable \(\d+\):/);
    assert.match(formatted, /Stubbed \(0\):/);
    assert.match(formatted, /Cannot Be Tested \(\d+\):/);
    assert.match(formatted, /QA READY/);

    // 4. python-uvicorn manifest when uvicorn is missing fails the python check
    scaffoldQaManifest(repoDir, {
      adapter: 'python-uvicorn',
      entry: 'app.main:create_app',
      factory: true,
      force: true,
    });
    const uvFailReport = await runQaDoctor({
      cwd: repoDir,
      nodeVersion: '22.14.0',
      execFn: fakeExec,
      env: {},
      homeDir: fakeHome,
    });
    assert.equal(uvFailReport.ok, false);
    assert.equal(uvFailReport.checks.find((c) => c.id === 'python').status, 'fail');
    assert.equal(uvFailReport.checks.find((c) => c.id === 'browser').status, 'warn');
    assert.equal(uvFailReport.coverage.tested.length, 0);
    assert.ok(uvFailReport.coverage.notTestable.some((x) => x.id === 'runtime-uvicorn-missing'));
    assert.ok(uvFailReport.coverage.notTestable.some((x) => x.id === 'browser-ui-chromium'));
    const uvFormatted = formatQaDoctorReport(uvFailReport);
    assert.match(uvFormatted, /setup-qa-browser/);
    assert.match(uvFormatted, /resolve blocking runtime prerequisite above first/);

    // 5. CLI `handoff doctor --qa --path <dir> --json`
    scaffoldQaManifest(repoDir, { adapter: 'static-dir', dir: '.', force: true });
    const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
    const cliOut = await execFileAsync(process.execPath, [
      cliPath,
      'doctor',
      '--qa',
      '--path',
      repoDir,
      '--json',
    ]);
    const parsedCli = JSON.parse(cliOut.stdout);
    assert.equal(parsedCli.mode, 'qa');
    assert.equal(parsedCli.ok, true);
    assert.equal(parsedCli.manifest.adapter, 'static-dir');
    assert.ok(Array.isArray(parsedCli.coverage.tested));
    assert.ok(Array.isArray(parsedCli.coverage.stubbed));
    assert.ok(Array.isArray(parsedCli.coverage.notTestable));
    assert.equal(typeof parsedCli.coverageSummary.summary, 'string');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-090: validateQaManifest preserves backward compatibility and enforces bounded fail-closed behavioral oracle schema fields', () => {
  // 1. Legacy schemaVersion: 1 manifest without new oracle fields validates identically
  const legacy = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'static-dir', dir: 'public' },
    surfaces: {
      uiRoutes: ['/'],
      criticalJourneys: [
        'Simple string journey',
        { name: 'Legacy object journey', route: '/', description: 'Opens home page' },
      ],
    },
  });
  assert.equal(legacy.ok, true);
  assert.deepEqual(legacy.manifest.surfaces.intendedBehaviors, []);
  assert.deepEqual(legacy.manifest.surfaces.stubbedCapabilities, []);
  assert.deepEqual(legacy.manifest.surfaces.notTestable, []);
  assert.equal(legacy.manifest.surfaces.criticalJourneys[0], 'Simple string journey');
  assert.deepEqual(legacy.manifest.surfaces.criticalJourneys[1], {
    name: 'Legacy object journey',
    route: '/',
    description: 'Opens home page',
    severity: 'blocker',
  });

  // 2. Full valid oracle & coverage fields
  const validOracle = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'static-dir', dir: 'public' },
    surfaces: {
      uiRoutes: ['/', '/chat'],
      criticalJourneys: [
        {
          name: 'Streaming chat reload',
          route: '/chat',
          description: 'Tool calls remain visible after stream ends and reload',
          severity: 'blocker',
          assertions: [
            'Assistant reply persists after full page reload',
            'Tool call cards remain visible after stream completes',
            'Assistant reply persists after full page reload', // duplicate deduped
          ],
        },
        {
          name: 'Sidebar visual polish',
          route: '/',
          severity: 'inconvenience',
          assertions: ['Sidebar labels do not overlap toggle button'],
        },
      ],
      intendedBehaviors: ['Protected API routes return 401 when unauthenticated'],
      stubbedCapabilities: ['Deterministic mock LLM provider under HANDOFF_QA_SANDBOX=1'],
      notTestable: ['Live GitHub OAuth callback redirect'],
    },
  });
  assert.equal(validOracle.ok, true);
  assert.equal(validOracle.manifest.surfaces.criticalJourneys[0].severity, 'blocker');
  assert.deepEqual(validOracle.manifest.surfaces.criticalJourneys[0].assertions, [
    'Assistant reply persists after full page reload',
    'Tool call cards remain visible after stream completes',
  ]);
  assert.equal(validOracle.manifest.surfaces.criticalJourneys[1].severity, 'inconvenience');
  assert.deepEqual(validOracle.manifest.surfaces.intendedBehaviors, [
    'Protected API routes return 401 when unauthenticated',
  ]);
  assert.deepEqual(validOracle.manifest.surfaces.stubbedCapabilities, [
    'Deterministic mock LLM provider under HANDOFF_QA_SANDBOX=1',
  ]);
  assert.deepEqual(validOracle.manifest.surfaces.notTestable, [
    'Live GitHub OAuth callback redirect',
  ]);

  // 3. Fail-closed rejections: invalid severity, non-string entries, control chars, oversized counts/lengths, forbidden hook keys
  const oversizedText = 'x'.repeat(QA_ORACLE_LIMITS.maxDeclarationLength + 1);
  const tooManyAssertions = Array.from(
    { length: QA_ORACLE_LIMITS.maxAssertionsPerJourney + 1 },
    (_, i) => `Assertion ${i + 1}`
  );
  const tooManyIntended = Array.from(
    { length: QA_ORACLE_LIMITS.maxIntendedBehaviors + 1 },
    (_, i) => `Intended ${i + 1}`
  );

  const badOracle = validateQaManifest({
    schemaVersion: 1,
    runtime: { adapter: 'static-dir', dir: 'public' },
    surfaces: {
      criticalJourneys: [
        {
          name: 'Bad journey',
          route: '/chat',
          severity: 'critical',
          assertions: tooManyAssertions,
        },
        {
          name: 'Bad assertion types',
          assertions: [42, '   ', 'line1\nline2', { command: 'rm -rf /' }],
        },
      ],
      intendedBehaviors: tooManyIntended,
      stubbedCapabilities: { exec: 'evil' },
      notTestable: [oversizedText, { script: 'nope' }],
    },
  });
  assert.equal(badOracle.ok, false);
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[0\]\.severity/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[0\]\.assertions.*exceeds maximum/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[1\]\.assertions\[0\].*non-empty string/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[1\]\.assertions\[1\].*non-empty string/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[1\]\.assertions\[2\].*control characters/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /criticalJourneys\[1\]\.assertions\[3\]\.command.*forbidden/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /surfaces\.intendedBehaviors.*exceeds maximum/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /surfaces\.stubbedCapabilities\.exec.*forbidden/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /surfaces\.stubbedCapabilities must be an array/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /surfaces\.notTestable\[0\].*exceeds maximum length/i.test(e)));
  assert.ok(badOracle.errors.some((e) => /surfaces\.notTestable\[1\]\.script.*forbidden/i.test(e)));
});

test('FEAT-091: resolvePythonExecutable and buildAdapterLaunchSpec resolve git-common-dir-verified fallbackVenvRoot from linked worktree while rejecting unrelated repos and escaping symlinks', () => {
  const base = makeTempDir('handoff-qa-wt-venv-');
  const mainRepo = path.join(base, 'main-repo');
  const linkedWt = path.join(base, 'linked-wt');
  const unrelatedRepo = path.join(base, 'unrelated-repo');
  const outsideVenv = path.join(base, 'outside-venv');

  fs.mkdirSync(path.join(mainRepo, '.venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(unrelatedRepo, '.venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(outsideVenv, 'bin'), { recursive: true });

  fs.symlinkSync(process.execPath, path.join(mainRepo, '.venv', 'bin', 'python'));
  fs.symlinkSync(process.execPath, path.join(unrelatedRepo, '.venv', 'bin', 'python'));
  fs.symlinkSync(process.execPath, path.join(outsideVenv, 'bin', 'python'));

  try {
    // Initialize mainRepo and unrelatedRepo as separate git repos
    for (const dir of [mainRepo, unrelatedRepo]) {
      execFileSync('git', ['-C', dir, 'init', '-b', 'v2'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'qa@handoff.local'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'QA Test'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, '.gitignore'), '.venv/\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'app.py'), 'app = object()\n', 'utf8');
      execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
    }

    // Create a real linked worktree off mainRepo (no local .venv inside linkedWt)
    execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'feat/qa-wt', linkedWt, 'v2'], {
      stdio: 'ignore',
    });

    // 1. Verified git-common-dir fallback resolves mainRepo's .venv
    const resolved = resolvePythonExecutable(linkedWt, { fallbackVenvRoot: mainRepo });
    assert.equal(resolved.source, 'worktree-fallback-venv');
    assert.equal(
      resolved.executable,
      path.join(fs.realpathSync(mainRepo), '.venv', 'bin', 'python')
    );

    // buildAdapterLaunchSpec threads fallbackVenvRoot for python-uvicorn
    const spec = buildAdapterLaunchSpec({
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'python-uvicorn', entry: 'app:app' },
      },
      repoRoot: linkedWt,
      fallbackVenvRoot: mainRepo,
      port: 41234,
      tempDir: path.join(base, 'tmp-qa'),
    });
    assert.equal(spec.command, resolved.executable);
    assert.equal(spec.pythonSource, 'worktree-fallback-venv');
    assert.equal(spec.cwd, fs.realpathSync(linkedWt));

    // 2. Unrelated git repo passed as fallbackVenvRoot is rejected (different git-common-dir)
    const rejectedUnrelated = resolvePythonExecutable(linkedWt, { fallbackVenvRoot: unrelatedRepo });
    assert.equal(rejectedUnrelated.source, 'system');
    assert.equal(rejectedUnrelated.executable, 'python3');

    // 3. Escaping .venv symlink inside mainRepo is STILL rejected even when git-common-dir matches
    fs.rmSync(path.join(mainRepo, '.venv'), { recursive: true, force: true });
    fs.symlinkSync(outsideVenv, path.join(mainRepo, '.venv'));
    const rejectedEscapedFallback = resolvePythonExecutable(linkedWt, { fallbackVenvRoot: mainRepo });
    assert.equal(rejectedEscapedFallback.source, 'system');
    assert.equal(rejectedEscapedFallback.executable, 'python3');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
