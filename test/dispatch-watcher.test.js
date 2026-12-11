import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeItemFromMarkdown,
  serializeItemMarkdown,
  buildDispatchItemUpdate,
  diffItems,
} from '../src/core/markdown.js';
import { TrackerStore } from '../src/core/store.js';
import { createAppServer } from '../src/server.js';
import { createGitHubAdapter, encodeBase64Utf8 } from '../public/js/github-adapter.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';
import {
  resolveProjectPath,
  buildDispatchPrompt,
  parseAgyJsonOutput,
  extractChatIdFromOutput,
  runWatchCycle,
  loadWatcherState,
} from '../src/core/watcher.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-dispatch-test-'));
}

test('Markdown round-trip and diffing preserve code_branch, code_pr, and dispatch metadata', () => {
  const baseItem = {
    id: 'BUG-010',
    project: 'inventoryassistant',
    type: 'bug',
    title: 'Fix chat fallback',
    status: 'todo',
    priority: 'high',
    labels: ['ai'],
    author: 'user',
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z',
    code_branch: 'feat/chat-fallback',
    code_pr: 'https://github.com/Breakpoint23/inventoryAssistant/pull/5',
    body: 'Initial description',
  };

  const dispatched = buildDispatchItemUpdate(baseItem, {
    action: 'merge',
    message: 'Looks great — merge into main and push',
    dispatchId: 'dsp-test-001',
  });

  const md = serializeItemMarkdown(dispatched);
  assert.match(md, /code_branch: feat\/chat-fallback/);
  assert.match(md, /dispatch_id: dsp-test-001/);
  assert.match(md, /dispatch_action: merge/);
  assert.match(md, /### User Dispatch \(Approve & Merge/);

  const parsed = normalizeItemFromMarkdown(md);
  assert.equal(parsed.code_branch, 'feat/chat-fallback');
  assert.equal(parsed.code_pr, 'https://github.com/Breakpoint23/inventoryAssistant/pull/5');
  assert.equal(parsed.dispatch_id, 'dsp-test-001');
  assert.equal(parsed.dispatch_action, 'merge');
  assert.equal(parsed.dispatch_message, 'Looks great — merge into main and push');

  const diff = diffItems(baseItem, parsed);
  assert.ok(diff.changes.some((c) => c.field === 'dispatch_action' && c.after === 'merge'));

  const cleared = buildDispatchItemUpdate(parsed, { clear: true });
  const clearedMd = serializeItemMarkdown(cleared);
  assert.doesNotMatch(clearedMd, /dispatch_id:/);
  assert.match(clearedMd, /code_branch: feat\/chat-fallback/);
});

test('TrackerStore dispatchItem, HTTP dispatch endpoint, and clearDispatch in proposals', async () => {
  const dir = makeTempDir();
  const store = new TrackerStore({ dataDir: dir, defaultBranch: 'main', autoCommit: true });
  await store.ensureInitialized();
  await store.createProject({ name: 'Inventory Assistant', slug: 'inventoryassistant' });
  const item = await store.createItem({
    project: 'inventoryassistant',
    type: 'bug',
    title: 'Offline mode bug',
    body: 'Repro details',
  });

  const server = createAppServer({ dataDir: dir, defaultBranch: 'main', autoCommit: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'work',
        message: 'Start on this bug and add unit tests',
        codeBranch: 'fix/offline-mode',
      }),
    });
    assert.equal(res.status, 200);
    const { item: dispatched } = await res.json();
    assert.ok(dispatched.dispatch_id);
    assert.equal(dispatched.dispatch_action, 'work');
    assert.equal(dispatched.code_branch, 'fix/offline-mode');
    assert.match(dispatched.body, /Start on this bug and add unit tests/);

    // Agent proposes completion with --clear-dispatch
    const prop = await store.createProposal({
      mode: 'update',
      itemId: item.id,
      status: 'done',
      codeBranch: 'fix/offline-mode',
      clearDispatch: true,
      appendNote: 'Fixed offline mode',
      author: 'agent:agy',
    });
    assert.equal(prop.item.dispatch_id, '');
    assert.equal(prop.item.status, 'done');
    assert.equal(prop.item.code_branch, 'fix/offline-mode');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHubAdapter dispatchItem commits dispatch metadata directly to repo', async () => {
  const files = new Map();
  files.set(
    'projects.json',
    JSON.stringify({ projects: [{ slug: 'general', name: 'General', color: '#6366f1' }] }, null, 2)
  );
  const initialMd = serializeItemMarkdown({
    id: 'FEAT-001',
    project: 'general',
    type: 'feature',
    title: 'Dark mode polish',
    status: 'todo',
    priority: 'medium',
    labels: [],
    author: 'user',
    created_at: '2026-12-11T10:00:00.000Z',
    updated_at: '2026-12-11T10:00:00.000Z',
    body: 'Improve contrast',
  });
  files.set('items/general/FEAT-001.md', initialMd);

  let shaSeq = 1;
  const shas = new Map([
    ['projects.json', 'sha-proj'],
    ['items/general/FEAT-001.md', 'sha-feat-1'],
  ]);
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url);
    const p = u.pathname;
    const jsonRes = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(obj),
    });

    if (method === 'GET' && p.includes('/git/trees/')) {
      return jsonRes({
        tree: Array.from(files.keys()).map((fp) => ({
          path: fp,
          type: 'blob',
          sha: shas.get(fp),
        })),
      });
    }
    if (method === 'GET' && p.includes('/git/blobs/')) {
      const sha = p.split('/').pop();
      const entry = Array.from(shas.entries()).find(([, s]) => s === sha);
      return jsonRes({ content: encodeBase64Utf8(files.get(entry[0])) });
    }
    if (method === 'PUT' && p.includes('/contents/')) {
      const filePath = decodeURIComponent(p.split('/contents/')[1]);
      const body = JSON.parse(init.body);
      const decoded = Buffer.from(body.content, 'base64').toString('utf8');
      files.set(filePath, decoded);
      const nextSha = `sha-${++shaSeq}`;
      shas.set(filePath, nextSha);
      return jsonRes({ content: { sha: nextSha } });
    }
    return jsonRes({ message: 'Not found' }, 404);
  };

  const adapter = createGitHubAdapter({ fetchImpl: mockFetch, storage });
  adapter.saveConnection({ repo: 'me/trackr-data', branch: 'main', token: 'ghp_test' });

  const { item } = await adapter.dispatchItem('FEAT-001', {
    action: 'message',
    message: 'Use subtle indigo borders',
    codeBranch: 'feat/dark-polish',
  });
  assert.ok(item.dispatch_id);
  assert.equal(item.dispatch_action, 'message');
  assert.equal(item.code_branch, 'feat/dark-polish');
  assert.match(files.get('items/general/FEAT-001.md'), /dispatch_action: message/);
});

test('Watcher resolves project paths, supports dry-run, and deduplicates processed dispatches', async () => {
  const rootDir = makeTempDir();
  const dataDir = path.join(rootDir, 'data');
  const reposRoot = path.join(rootDir, 'repos');
  const invRepo = path.join(reposRoot, 'inventoryAssistant');
  fs.mkdirSync(invRepo, { recursive: true });
  const statePath = path.join(rootDir, 'watcher-state.json');
  const logsDir = path.join(rootDir, 'logs');

  try {
    const store = new TrackerStore({ dataDir, defaultBranch: 'main', autoCommit: true });
    await store.ensureInitialized();
    await store.createProject({
      name: 'inventoryAssistant',
      slug: 'inventoryassistant',
      repo: 'https://github.com/Breakpoint23/inventoryAssistant.git',
    });
    const item = await store.createItem({
      project: 'inventoryassistant',
      type: 'bug',
      title: 'Fix parser crash',
      body: 'Details here',
    });
    const dispatched = await store.dispatchItem(item.id, {
      action: 'merge',
      message: 'Approved — merge branch',
      codeBranch: 'fix/parser-crash',
    });

    // Auto-discovery resolves sibling directory case-insensitively
    const autoResolved = resolveProjectPath(
      'inventoryassistant',
      { slug: 'inventoryassistant', name: 'inventoryAssistant', repo: 'https://github.com/Breakpoint23/inventoryAssistant.git' },
      {},
      reposRoot
    );
    assert.equal(autoResolved.path, invRepo);
    assert.equal(autoResolved.source, 'auto_sibling');

    const prompt = buildDispatchPrompt({
      item: dispatched,
      project: { slug: 'inventoryassistant', name: 'inventoryAssistant' },
    });
    assert.match(prompt, /APPROVE & MERGE CODE/);
    assert.match(prompt, /fix\/parser-crash/);
    assert.match(prompt, /--clear-dispatch/);

    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
    const cfg = { dataDir, defaultBranch: 'main', projectPaths: { inventoryassistant: invRepo } };

    // 1. Dry-run does not execute spawnFn or save state
    let spawnCount = 0;
    const dryRes = await runWatchCycle({
      config: cfg,
      store,
      statePath,
      logsDir,
      dryRun: true,
      skipSync: true,
      spawnFn: async () => {
        spawnCount++;
        return { ok: true, code: 0, durationMs: 5 };
      },
      logger: silentLogger,
    });
    assert.equal(dryRes.pending, 1);
    assert.equal(dryRes.executed[0].status, 'dry_run');
    assert.equal(spawnCount, 0);
    assert.deepEqual(loadWatcherState(statePath).processed, {});

    // 2. Real run executes once and records dispatch_id
    const runRes = await runWatchCycle({
      config: cfg,
      store,
      statePath,
      logsDir,
      dryRun: false,
      skipSync: true,
      spawnFn: async ({ cwd, args }) => {
        spawnCount++;
        assert.equal(cwd, invRepo);
        assert.equal(args[0], '-p');
        return { ok: true, code: 0, durationMs: 42 };
      },
      logger: silentLogger,
    });
    assert.equal(spawnCount, 1);
    assert.equal(runRes.executed[0].status, 'completed');
    assert.equal(loadWatcherState(statePath).processed[dispatched.dispatch_id].status, 'completed');

    // 3. Second cycle skips already-processed dispatch_id
    const secondRes = await runWatchCycle({
      config: cfg,
      store,
      statePath,
      logsDir,
      dryRun: false,
      skipSync: true,
      spawnFn: async () => {
        spawnCount++;
        return { ok: true, code: 0, durationMs: 1 };
      },
      logger: silentLogger,
    });
    assert.equal(secondRes.pending, 0);
    assert.equal(spawnCount, 1);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Watcher runs plan dispatches sandboxed, auto-submits proposal with chat_id, and resumes across turns', async () => {
  const rootDir = makeTempDir();
  const dataDir = path.join(rootDir, 'data');
  const repoDir = path.join(rootDir, 'inventoryAssistant');
  fs.mkdirSync(repoDir, { recursive: true });
  const statePath = path.join(rootDir, 'watcher-state.json');
  const logsDir = path.join(rootDir, 'logs');

  try {
    const parsedOut = parseAgyJsonOutput(
      '{"conversation_id":"conv-abc-123","response":"Option 1: Drawer\\nOption 2: Modal","denied_actions":[{"action":"command","display_name":"Bash"}]}'
    );
    assert.equal(parsedOut.chatId, 'conv-abc-123');
    assert.match(parsedOut.response, /Option 1: Drawer/);
    assert.equal(parsedOut.deniedActions.length, 1);
    assert.equal(
      extractChatIdFromOutput('{"conversation_id":"conv-abc-123","result":"ok"}'),
      'conv-abc-123'
    );

    const store = new TrackerStore({ dataDir, defaultBranch: 'main', autoCommit: true });
    await store.ensureInitialized();
    await store.createProject({ name: 'inventoryAssistant', slug: 'inventoryassistant' });
    const item = await store.createItem({
      project: 'inventoryassistant',
      type: 'feature',
      title: 'Add pantry expiry alerts',
      body: 'Notify when items expire in 2 days',
    });

    // 1. Plan-first dispatch runs sandboxed, captures chat_id, and auto-creates a Handoff proposal
    await store.dispatchItem(item.id, { action: 'plan', message: 'Check DB schema first' });
    const cfg = { dataDir, defaultBranch: 'main', projectPaths: { inventoryassistant: repoDir } };
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

    const seenRuns = [];
    const planCycle = await runWatchCycle({
      config: cfg,
      store,
      statePath,
      logsDir,
      skipSync: true,
      spawnFn: async ({ args, prompt }) => {
        seenRuns.push({ args, prompt });
        return {
          ok: true,
          code: 0,
          chatId: 'chat-session-999',
          response: 'Option A: Cron banner\nOption B: Push notification',
          deniedActions: [],
          durationMs: 15,
        };
      },
      logger: silentLogger,
    });

    assert.equal(seenRuns.length, 1);
    assert.ok(seenRuns[0].args.includes('--sandbox'));
    assert.equal(seenRuns[0].args[seenRuns[0].args.indexOf('--mode') + 1], 'auto');
    assert.match(seenRuns[0].prompt, /PLAN FIRST \(READ-ONLY/);
    assert.equal(loadWatcherState(statePath).itemChats[item.id], 'chat-session-999');
    assert.ok(planCycle.executed[0].branchName);

    const proposals = await store.listProposals();
    assert.equal(proposals.length, 1);
    const propItem = proposals[0].itemDiffs[0].item;
    assert.equal(propItem.chat_id, 'chat-session-999');
    assert.equal(propItem.dispatch_id, '');
    assert.match(propItem.body, /Option A: Cron banner/);

    // 2. Follow-up Start Work dispatch resumes the exact saved chat_id in --mode auto (unsandboxed)
    await store.dispatchItem(item.id, { action: 'work', message: 'Plan approved, go ahead!' });
    await runWatchCycle({
      config: cfg,
      store,
      statePath,
      logsDir,
      skipSync: true,
      spawnFn: async ({ args, resumeChatId }) => {
        seenRuns.push({ args, resumeChatId });
        return { ok: true, code: 0, chatId: 'chat-session-999', response: 'Implemented Option A', durationMs: 25 };
      },
      logger: silentLogger,
    });

    assert.equal(seenRuns.length, 2);
    assert.equal(seenRuns[1].resumeChatId, 'chat-session-999');
    assert.ok(seenRuns[1].args.includes('--resume'));
    assert.equal(seenRuns[1].args[seenRuns[1].args.indexOf('--resume') + 1], 'chat-session-999');
    assert.ok(!seenRuns[1].args.includes('--sandbox'));
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('renderMarkdown supports headings, tables, ordered/unordered lists, blockquotes, and escapes HTML', () => {
  const sample = [
    '#### Proposed Plan',
    '',
    '1. First step with **bold** and `code_val`',
    '2. Second step with *italic*',
    '',
    '| Option | Pros |',
    '| --- | --- |',
    '| Drawer | Clean |',
    '',
    '> Important note',
    '',
    '<script>alert(1)</script>',
  ].join('\n');

  const html = renderMarkdown(sample);
  assert.match(html, /<h4>Proposed Plan<\/h4>/);
  assert.match(html, /<ol>\n<li>First step with <strong>bold<\/strong> and <code>code_val<\/code><\/li>/);
  assert.match(html, /<table><thead><tr><th>Option<\/th><th>Pros<\/th><\/tr><\/thead><tbody><tr><td>Drawer<\/td><td>Clean<\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<blockquote>\n<p>Important note<\/p>\n<\/blockquote>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
