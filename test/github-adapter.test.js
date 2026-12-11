import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createGitHubAdapter,
  encodeBase64Utf8,
  decodeBase64Utf8,
} from '../public/js/github-adapter.js';
import { serializeItemMarkdown } from '../public/js/markdown-core.js';
import { TOOL_ROOT, loadConfig } from '../src/core/config.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('TOOL_ROOT resolves to repository root (not src/)', () => {
  assert.equal(fs.existsSync(path.join(TOOL_ROOT, 'package.json')), true);
  const cfg = loadConfig();
  assert.ok(!cfg.dataDir.endsWith(path.join('src', 'data')));
});

test('UTF-8 base64 round-trip handles Unicode & emojis', () => {
  const sample = 'Fix 🐞 café résumé — 日本語';
  assert.equal(decodeBase64Utf8(encodeBase64Utf8(sample)), sample);
});

test('GitHubAdapter bootstrap, item CRUD, PR diff, approve, and disconnect', async () => {
  const storage = createMemoryStorage();
  const files = new Map();
  const projectsJson = JSON.stringify({
    projects: [
      { slug: 'general', name: 'General', description: '', repo: '', color: '#6366f1' },
      { slug: 'app', name: 'App', description: '', repo: '', color: '#10b981' },
    ],
  });
  const bug1Md = serializeItemMarkdown({
    id: 'BUG-001',
    project: 'app',
    type: 'bug',
    title: 'Initial bug',
    status: 'todo',
    priority: 'high',
    labels: ['ui'],
    author: 'user',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
    body: 'Old body',
  });
  const bug1UpdatedMd = serializeItemMarkdown({
    id: 'BUG-001',
    project: 'app',
    type: 'bug',
    title: 'Initial bug',
    status: 'done',
    priority: 'high',
    labels: ['ui'],
    author: 'user',
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T12:00:00.000Z',
    body: 'Fixed by agent!',
  });

  files.set('projects.json', { sha: 'sha-proj', content: projectsJson });
  files.set('items/app/BUG-001.md', { sha: 'sha-bug1', content: bug1Md });

  let mergedPr = null;
  let deletedBranch = null;
  const createdFiles = [];

  const mockFetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const u = new URL(url);
    const p = u.pathname;
    const json = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });

    // Repo info
    if (method === 'GET' && p === '/repos/me/private-data') {
      return json(200, {
        full_name: 'me/private-data',
        private: true,
        default_branch: 'main',
        html_url: 'https://github.com/me/private-data',
      });
    }

    // Git tree
    if (method === 'GET' && p === '/repos/me/private-data/git/trees/main') {
      const tree = Array.from(files.entries()).map(([filePath, meta]) => ({
        path: filePath,
        type: 'blob',
        sha: meta.sha,
      }));
      return json(200, { tree });
    }

    // Blobs
    if (method === 'GET' && p.startsWith('/repos/me/private-data/git/blobs/')) {
      const sha = p.split('/').pop();
      for (const meta of files.values()) {
        if (meta.sha === sha) {
          return json(200, { content: encodeBase64Utf8(meta.content), encoding: 'base64' });
        }
      }
      return json(404, { message: 'Not Found' });
    }

    // Contents GET / PUT
    if (p.startsWith('/repos/me/private-data/contents/')) {
      const relPath = decodeURIComponent(p.replace('/repos/me/private-data/contents/', ''));
      const ref = u.searchParams.get('ref');
      if (method === 'GET') {
        if (ref === 'head-sha-7' && relPath === 'items/app/BUG-001.md') {
          return json(200, { sha: 'sha-bug1-pr', content: encodeBase64Utf8(bug1UpdatedMd) });
        }
        const existing = files.get(relPath);
        if (!existing) return json(404, { message: 'Not Found' });
        return json(200, { sha: existing.sha, content: encodeBase64Utf8(existing.content) });
      }
      if (method === 'PUT') {
        const body = JSON.parse(options.body);
        const decoded = decodeBase64Utf8(body.content);
        const newSha = `sha-${Date.now()}-${files.size}`;
        files.set(relPath, { sha: newSha, content: decoded });
        createdFiles.push(relPath);
        return json(201, { content: { path: relPath, sha: newSha } });
      }
    }

    // Open PRs
    if (method === 'GET' && p === '/repos/me/private-data/pulls') {
      return json(200, [
        {
          number: 7,
          title: 'Propose update to BUG-001',
          body: 'Fixed it',
          html_url: 'https://github.com/me/private-data/pull/7',
          updated_at: '2026-12-10T12:00:00.000Z',
          user: { login: 'agent-bot' },
          head: { ref: 'proposal/update-bug-001', sha: 'head-sha-7' },
          base: { ref: 'main', sha: 'base-sha-7' },
        },
      ]);
    }

    if (method === 'GET' && p === '/repos/me/private-data/pulls/7/files') {
      return json(200, [
        { filename: 'items/app/BUG-001.md', status: 'modified', patch: '-status: todo\n+status: done' },
      ]);
    }

    if (method === 'PUT' && p === '/repos/me/private-data/pulls/7/merge') {
      mergedPr = 7;
      return json(200, { merged: true });
    }

    if (method === 'DELETE' && p.startsWith('/repos/me/private-data/git/refs/heads/')) {
      deletedBranch = decodeURIComponent(p.replace('/repos/me/private-data/git/refs/heads/', ''));
      return json(204, null);
    }

    return json(404, { message: `Unhandled mock route: ${method} ${p}` });
  };

  const adapter = createGitHubAdapter({ storage, fetchImpl: mockFetch });
  assert.equal(adapter.isConnected(), false);

  const check = await adapter.testGithub({ githubRepo: 'me/private-data', githubToken: 'pat_12345678' });
  assert.equal(check.repo.private, true);

  await adapter.saveConfig({ githubRepo: 'me/private-data', defaultBranch: 'main', githubToken: 'pat_12345678' });
  assert.equal(adapter.isConnected(), true);

  const boot = await adapter.bootstrap();
  assert.equal(boot.projects.length, 2);
  assert.equal(boot.items.length, 1);
  assert.equal(boot.items[0].id, 'BUG-001');
  assert.equal(boot.proposalsCount, 1);

  // Create a new feature directly via GitHub Contents API
  const { item: created } = await adapter.createItem({
    project: 'app',
    type: 'feature',
    title: 'Cloud sync test 🚀',
    priority: 'medium',
  });
  assert.equal(created.id, 'FEAT-001');
  assert.ok(createdFiles.includes('items/app/FEAT-001.md'));

  // List proposals & verify parsed field-level diff
  const { proposals } = await adapter.listProposals();
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].prNumber, 7);
  assert.equal(proposals[0].itemDiffs[0].action, 'update');
  assert.ok(proposals[0].itemDiffs[0].changes.some((c) => c.field === 'status' && c.after === 'done'));

  // Approve PR & verify merge + proposal branch cleanup
  await adapter.approveProposal(proposals[0]);
  assert.equal(mergedPr, 7);
  assert.equal(deletedBranch, 'proposal/update-bug-001');

  // Disconnect wipes browser storage
  adapter.disconnect();
  assert.equal(adapter.isConnected(), false);
});
