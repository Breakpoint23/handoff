import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  serializeItemMarkdown,
  normalizeItemFromMarkdown,
  diffItems,
} from '../src/core/markdown.js';
import { TrackerStore } from '../src/core/store.js';
import { createAppServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = 'fbt-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Markdown frontmatter round-trip & item diffing', () => {
  const original = {
    id: 'BUG-001',
    project: 'web-app',
    type: 'bug',
    title: 'Fix: colon & "quotes" in title',
    status: 'todo',
    priority: 'high',
    labels: ['ui', 'auth'],
    author: 'user',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
    body: '## Steps\n- Open page\n- Observe crash',
  };

  const md = serializeItemMarkdown(original);
  const parsed = normalizeItemFromMarkdown(md);
  assert.equal(parsed.id, original.id);
  assert.equal(parsed.title, original.title);
  assert.deepEqual(parsed.labels, ['ui', 'auth']);
  assert.equal(parsed.body, original.body);

  const updated = { ...parsed, status: 'done', priority: 'medium' };
  const diff = diffItems(parsed, updated);
  assert.equal(diff.action, 'update');
  assert.deepEqual(
    diff.changes.map((c) => c.field),
    ['status', 'priority']
  );
});

test('TrackerStore CRUD and Git proposal approve/reject lifecycle', async () => {
  const dir = makeTempDir();
  try {
    const store = new TrackerStore({
      dataDir: dir,
      defaultBranch: 'main',
      autoCommit: true,
    });
    await store.ensureInitialized();

    const proj = await store.createProject({ name: 'Alpha App', color: '#10b981' });
    assert.equal(proj.slug, 'alpha-app');

    const item = await store.createItem({
      project: 'alpha-app',
      type: 'feature',
      title: 'Add dark mode',
      priority: 'high',
      labels: ['ui'],
      body: 'Support system preference.',
    });
    assert.equal(item.id, 'FEAT-001');
    assert.equal(store.listItems({ project: 'alpha-app' }).length, 1);

    // 1. Agent proposes two bugs back-to-back before either is merged (no ID collision!)
    const propCreate = await store.createProposal({
      mode: 'create',
      project: 'alpha-app',
      type: 'bug',
      title: 'Null pointer on login',
      priority: 'critical',
      author: 'agent:tester',
    });
    const propCreate2 = await store.createProposal({
      mode: 'create',
      project: 'alpha-app',
      type: 'bug',
      title: 'Timeout on retry',
      priority: 'medium',
      author: 'agent:tester',
    });
    assert.ok(propCreate.branchName.startsWith('proposal/'));
    assert.equal(propCreate.item.id, 'BUG-001');
    assert.equal(propCreate2.item.id, 'BUG-002');
    assert.equal(store.getItem('BUG-001'), null);

    let proposals = await store.listProposals();
    assert.equal(proposals.length, 2);

    // Approve both proposals cleanly
    for (const p of proposals) {
      await store.approveProposal(p);
    }
    assert.ok(store.getItem('BUG-001'));
    assert.ok(store.getItem('BUG-002'));
    assert.equal((await store.listProposals()).length, 0);

    // 2. Agent proposes updating FEAT-001 -> Reject leaves FEAT-001 unchanged
    await store.createProposal({
      mode: 'update',
      itemId: 'FEAT-001',
      status: 'done',
      appendNote: 'Implemented dark mode.',
      author: 'agent:tester',
    });
    proposals = await store.listProposals();
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].itemDiffs[0].action, 'update');
    assert.equal(store.getItem('FEAT-001').status, 'todo');

    await store.rejectProposal(proposals[0]);
    assert.equal((await store.listProposals()).length, 0);
    assert.equal(store.getItem('FEAT-001').status, 'todo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP API server and CLI end-to-end', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'test-config.json');
  const server = createAppServer({
    dataDir: dir,
    defaultBranch: 'main',
    autoCommit: true,
    githubRepo: '',
    githubToken: '',
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Serve static index.html
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Handoff — Feature &amp; Bug Tracker'));

    // Bootstrap
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.ok(Array.isArray(boot.projects));
    assert.equal(boot.items.length, 0);

    // Create item via API
    const createRes = await fetch(`${base}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'general',
        type: 'bug',
        title: 'API created bug',
        priority: 'high',
      }),
    });
    assert.equal(createRes.status, 201);
    const { item } = await createRes.json();
    assert.equal(item.id, 'BUG-001');

    // Run CLI to propose an update
    const cliPath = path.resolve('bin/handoff.js');
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        'propose-update',
        'BUG-001',
        '--status',
        'done',
        '--append-note',
        'Fixed via CLI test',
        '--json',
      ],
      {
        env: {
          ...process.env,
          HANDOFF_DATA_DIR: dir,
          HANDOFF_CONFIG_PATH: cfgPath,
        },
      }
    );
    const cliOut = JSON.parse(stdout);
    assert.equal(cliOut.ok, true);

    // Proposals endpoint should see it
    const propRes = await (await fetch(`${base}/api/proposals`)).json();
    assert.equal(propRes.proposals.length, 1);

    // Approve via API
    const approveRes = await fetch(`${base}/api/proposals/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(propRes.proposals[0]),
    });
    assert.equal(approveRes.status, 200);

    // Verify BUG-001 is now done
    const updatedItem = await (await fetch(`${base}/api/items/BUG-001`)).json();
    assert.equal(updatedItem.item.status, 'done');
    assert.ok(updatedItem.item.body.includes('Fixed via CLI test'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
