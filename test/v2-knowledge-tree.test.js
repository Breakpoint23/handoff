import test from 'node:test';
import assert from 'node:assert/strict';

import {
  slugifyPageTitle,
  sanitizeCustomPagePath,
  resolveNewPagePath,
  buildConfluencePageTreeModel,
  buildNoteBreadcrumbSegments,
  renderConfluenceSidebarHtml,
} from '../public/js/modules/knowledge-tree.js';
import { createKnowledgeState } from '../public/js/modules/knowledge-ui.js';

test('FEAT-121 slugifyPageTitle safely normalizes human titles and blocks traversal characters', () => {
  assert.equal(slugifyPageTitle('Auth Architecture'), 'auth-architecture');
  assert.equal(slugifyPageTitle('  API & OAuth 2.0 / Spec?  '), 'api-oauth-2-0-spec');
  assert.equal(slugifyPageTitle('Café & Résumé Notes'), 'cafe-resume-notes');
  assert.equal(slugifyPageTitle('../../etc/passwd'), 'etc-passwd');
  assert.equal(slugifyPageTitle('..\\..\\secret\\note'), 'secret-note');
  assert.equal(slugifyPageTitle('   '), 'untitled');
  assert.equal(slugifyPageTitle('!!!'), 'untitled');

  const veryLong = slugifyPageTitle('a '.repeat(60));
  assert.ok(veryLong.length <= 80);
  assert.equal(veryLong.endsWith('-'), false);
});

test('FEAT-121 resolveNewPagePath supports title-first slugging, collision -2/-3 suffixes, hover + parentDir, and safe custom path disclosure', () => {
  // Default project zone when activeProject is selected
  const first = resolveNewPagePath({
    title: 'Auth Architecture',
    zone: 'project',
    activeProject: 'handoff',
    existingPaths: [],
  });
  assert.equal(first.ok, true);
  assert.equal(first.path, 'projects/handoff/auth-architecture.md');
  assert.equal(first.title, 'Auth Architecture');

  // Collision avoidance appends -2, -3 (case-insensitive)
  const second = resolveNewPagePath({
    title: 'Auth Architecture',
    zone: 'project',
    activeProject: 'handoff',
    existingPaths: ['projects/handoff/Auth-Architecture.md'],
  });
  assert.equal(second.ok, true);
  assert.equal(second.path, 'projects/handoff/auth-architecture-2.md');

  const third = resolveNewPagePath({
    title: 'Auth Architecture',
    zone: 'project',
    activeProject: 'handoff',
    existingPaths: [
      'projects/handoff/auth-architecture.md',
      'projects/handoff/auth-architecture-2.md',
    ],
  });
  assert.equal(third.ok, true);
  assert.equal(third.path, 'projects/handoff/auth-architecture-3.md');

  // Hover '+' child creation uses parentDir directly
  const child = resolveNewPagePath({
    title: 'OAuth Token Flow',
    parentDir: 'projects/handoff/auth/',
    activeProject: 'handoff',
    existingPaths: [],
  });
  assert.equal(child.ok, true);
  assert.equal(child.path, 'projects/handoff/auth/oauth-token-flow.md');

  // Active project 'all' falls back safely to _shared/
  const sharedDefault = resolveNewPagePath({
    title: 'Team Conventions',
    zone: 'project',
    activeProject: 'all',
    existingPaths: [],
  });
  assert.equal(sharedDefault.ok, true);
  assert.equal(sharedDefault.path, '_shared/team-conventions.md');

  // Custom path disclosure rejects ../ traversal (including space-padded segments) and read-only zones
  assert.equal(sanitizeCustomPagePath('../outside.md').ok, false);
  assert.equal(sanitizeCustomPagePath('projects/../../etc/passwd').ok, false);
  assert.equal(sanitizeCustomPagePath('a/ .. /b').ok, false);
  assert.equal(sanitizeCustomPagePath('_agent/handoff/hack.md').ok, false);
  assert.equal(sanitizeCustomPagePath('_handoff/handoff/FEAT-1.md').ok, false);

  const customOk = resolveNewPagePath({
    title: 'Custom Doc',
    customPath: 'projects/handoff/deep/custom-doc',
    existingPaths: ['projects/handoff/deep/custom-doc.md'],
  });
  assert.equal(customOk.ok, true);
  assert.equal(customOk.path, 'projects/handoff/deep/custom-doc-2.md');

  // Malicious parentDir targeting read-only _agent/ is ignored and falls back safely
  const roParentAttempt = resolveNewPagePath({
    title: 'Safe Page',
    parentDir: '_agent/handoff/',
    zone: 'project',
    activeProject: 'handoff',
    existingPaths: [],
  });
  assert.equal(roParentAttempt.ok, true);
  assert.equal(roParentAttempt.path, 'projects/handoff/safe-page.md');
});

test('FEAT-121 buildConfluencePageTreeModel builds nested Project Pages & Shared Docs, newest-first Daily Journal, and Agent Maps & Views footer', () => {
  const notes = [
    // Child arrives BEFORE parent page to verify order-independent parent-page promotion
    {
      path: 'projects/handoff/architecture/oauth.md',
      zone: 'project',
      project: 'handoff',
      title: 'OAuth Flow',
      frontmatter: { tags: ['auth'] },
    },
    {
      path: 'projects/handoff/architecture.md',
      zone: 'project',
      project: 'handoff',
      title: 'Architecture',
      frontmatter: { tags: ['arch'] },
    },
    {
      path: 'projects/handoff/guides/setup.md',
      zone: 'project',
      project: 'handoff',
      title: 'Setup Guide',
      frontmatter: {},
    },
    {
      path: 'projects/other-repo/ignored.md',
      zone: 'project',
      project: 'other-repo',
      title: 'Other Repo Doc',
      frontmatter: {},
    },
    {
      path: '_daily/2027-01-01.md',
      zone: 'daily',
      project: '',
      title: '2027-01-01',
      frontmatter: { tags: ['daily'] },
    },
    {
      path: '_daily/2027-01-03.md',
      zone: 'daily',
      project: '',
      title: '2027-01-03',
      frontmatter: { tags: ['daily'] },
    },
    {
      path: '_daily/2027-01-02.md',
      zone: 'daily',
      project: '',
      title: '2027-01-02',
      frontmatter: { tags: ['daily'] },
    },
    {
      path: '_shared/runbooks/deploy.md',
      zone: 'shared',
      project: '',
      title: 'Deploy Runbook',
      frontmatter: { tags: ['ops'] },
    },
    {
      path: '_shared/INDEX.md',
      zone: 'shared',
      project: '',
      title: 'Workspace Index',
      frontmatter: {},
    },
    {
      path: '_agent/handoff/overview.md',
      zone: 'agent',
      project: 'handoff',
      title: 'Agent Overview',
      frontmatter: {},
    },
    {
      path: '_handoff/handoff/FEAT-121.md',
      zone: 'handoff',
      project: 'handoff',
      title: 'FEAT-121',
      frontmatter: {},
    },
    {
      path: 'projects/handoff/roadmap.base',
      zone: 'project',
      project: 'handoff',
      title: 'roadmap.base',
      frontmatter: {},
    },
    {
      path: '_handoff/workspace.canvas',
      zone: 'handoff',
      project: 'handoff',
      title: 'workspace.canvas',
      frontmatter: {},
    },
  ];

  const model = buildConfluencePageTreeModel(notes, { activeProject: 'handoff' });

  // Scoped to handoff excludes other-repo
  assert.equal(model.totalCount, 12);
  assert.equal(model.projectPages.count, 3);
  assert.equal(model.dailyJournal.count, 3);
  assert.equal(model.sharedDocs.count, 2);
  assert.equal(model.agentViews.count, 4);

  // Project Pages: 'architecture.md' promoted to parent page owning 'oauth.md' child; 'guides' is a folder owning 'setup.md'
  const archNode = model.projectPages.nodes.find((n) => n.path === 'projects/handoff/architecture.md');
  assert.ok(archNode, 'Architecture parent page must exist at root');
  assert.equal(archNode.kind, 'page');
  assert.equal(archNode.childDir, 'projects/handoff/architecture/');
  assert.equal(archNode.children.length, 1);
  assert.equal(archNode.children[0].path, 'projects/handoff/architecture/oauth.md');
  assert.equal(archNode.children[0].depth, 1);

  const guidesFolder = model.projectPages.nodes.find((n) => n.kind === 'folder' && n.name === 'guides');
  assert.ok(guidesFolder, 'guides subfolder must exist');
  assert.equal(guidesFolder.folderPath, 'projects/handoff/guides/');
  assert.equal(guidesFolder.children.length, 1);
  assert.equal(guidesFolder.children[0].path, 'projects/handoff/guides/setup.md');

  // Daily Journal is sorted newest first
  assert.deepEqual(
    model.dailyJournal.notes.map((n) => n.path),
    ['_daily/2027-01-03.md', '_daily/2027-01-02.md', '_daily/2027-01-01.md']
  );

  // Shared Docs is nested
  const runbooksFolder = model.sharedDocs.nodes.find((n) => n.kind === 'folder' && n.name === 'runbooks');
  assert.ok(runbooksFolder);
  assert.equal(runbooksFolder.children[0].path, '_shared/runbooks/deploy.md');

  // Agent Maps & Views groups _agent/, _handoff/, .base, .canvas
  assert.equal(model.agentViews.agentNotes.length, 1);
  assert.equal(model.agentViews.handoffNotes.length, 1);
  assert.equal(model.agentViews.views.length, 2);

  // Human-friendly breadcrumbs
  const crumbs = buildNoteBreadcrumbSegments('projects/handoff/architecture/oauth.md', {
    activeProject: 'handoff',
    title: 'OAuth Flow',
  });
  assert.deepEqual(
    crumbs.map((c) => c.label),
    ['Project Pages', 'architecture', 'OAuth Flow']
  );

  // Sidebar HTML: human sections, hover '+' child triggers, collapsed Agent Maps & Views footer with toggle-global-graph, zero inline on* or style=
  const kn = createKnowledgeState();
  kn.notes = notes;
  kn.selectedPath = 'projects/handoff/architecture/oauth.md';
  kn.creatingNewNote = true;
  kn.newNoteTitleInput = 'Auth Architecture';
  const html = renderConfluenceSidebarHtml(kn, model, { activeProject: 'handoff' });

  assert.ok(html.includes('Project Pages'));
  assert.ok(html.includes('Daily Journal'));
  assert.ok(html.includes('Shared Docs'));
  assert.ok(html.includes('Agent Maps &amp; Views'));
  assert.ok(html.includes('data-kn-new-child-parent="projects/handoff/architecture/"'));
  assert.ok(html.includes('data-kn-new-child-parent="projects/handoff/guides/"'));
  assert.ok(html.includes('data-kn-action="toggle-global-graph"'));
  assert.ok(html.includes('data-kn-new-page-title="1"'));
  assert.ok(html.includes('projects/handoff/auth-architecture.md'));
  assert.ok(html.includes('<details class="kn-agent-views-footer" data-kn-agent-views="1">'), 'Agent Maps & Views must be collapsed by default');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Must have zero inline on* handlers');
  assert.equal(/\sstyle\s*=/i.test(html), false, 'Must have zero inline style attributes');
});
