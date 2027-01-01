import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop, buildRunnerPrompt } from '../src/core/runner.js';
import {
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  findCommonWorkspaceRoot,
  buildProjectAgentPrompt,
} from '../src/core/project-agent.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

test('project-agent helpers collect git snapshots, find common workspace root, and build tailored prompts', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-git-'));
  const repoA = path.join(tmpRoot, 'alpha');
  const repoB = path.join(tmpRoot, 'beta');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, 'README.md'), '# Alpha\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoA });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, 'untracked.txt'), 'wip');

  const snap = collectLocalGitSnapshot(repoA);
  assert.ok(snap);
  assert.equal(snap.branch, 'main');
  assert.equal(snap.untracked, 1);
  assert.equal(snap.dirtyTotal, 1);
  assert.ok(snap.recentCommits[0].includes('Initial commit'));

  const wsSnaps = collectWorkspaceGitSnapshots({ alpha: repoA, beta: repoB, general: tmpRoot });
  assert.equal(wsSnaps.length, 2);
  assert.equal(wsSnaps.find((s) => s.slug === 'alpha').isGit, true);
  assert.equal(wsSnaps.find((s) => s.slug === 'beta').isGit, false);

  const common = findCommonWorkspaceRoot({ alpha: repoA, beta: repoB });
  assert.equal(common, tmpRoot);

  const projPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent', chat_id: '' },
    project: { slug: 'alpha', name: 'Alpha', repo: repoA },
    session: { id: 's1', action: 'message', sandbox: true, user_message: 'Status check?' },
    projectContext: {
      scope: 'project',
      countsByStatus: { in_progress: 1, todo: 2, backlog: 0, done: 3 },
      activeSessions: [{ item_id: 'FEAT-001', project: 'alpha', action: 'work', status: 'running', item_title: 'Build X', item_type: 'feature' }],
      openItems: [{ id: 'FEAT-001', project: 'alpha', type: 'feature', status: 'in_progress', priority: 'high', title: 'Build X' }],
      pendingProposals: [],
    },
    gitSnapshot: snap,
    dispatchPolicy: 'approval',
  });
  assert.match(projPrompt, /Project Agent.*Alpha/);
  assert.match(projPrompt, /ADVISOR \(READ-ONLY \+ TRIAGE\/DISPATCH\)/);
  assert.match(projPrompt, /audit downstream callers and validators/i);
  assert.match(projPrompt, /single-quoted multiline Markdown/i);
  assert.match(projPrompt, /propose-dispatch/);
  assert.match(projPrompt, /Unified 4-Mode Ticket Workflow/);
  assert.match(projPrompt, /Run Pipeline/);
  assert.match(projPrompt, /Plan First/);
  assert.match(projPrompt, /Quick Work/);
  assert.match(projPrompt, /--action orchestrate/);
  assert.match(projPrompt, /--delivery-policy branch_only/);
  assert.match(projPrompt, /Parallel Worktrees vs\. Stacked Single-Branch Batches/);
  assert.match(projPrompt, /disjoint files/);
  assert.match(projPrompt, /FEAT-001/);
  assert.match(projPrompt, /Initial commit/);
  // Mode isolation: Advisor prompt must not include Research & Plan Section 0 or clarify directives
  assert.doesNotMatch(projPrompt, /Intent & Interaction Brief/);
  assert.doesNotMatch(projPrompt, /NEEDS CLARIFICATION:/);
  assert.doesNotMatch(projPrompt, /Product & UX Clarity Rubric/);

  const wsPrompt = buildRunnerPrompt({
    item: { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', chat_id: '' },
    project: { slug: 'general', name: 'General' },
    session: { id: 's2', action: 'work', sandbox: false, user_message: 'Dispatch FEAT-001' },
    projectContext: {
      scope: 'workspace',
      projects: [{ slug: 'alpha', name: 'Alpha', repo: repoA, counts: { open: 3, in_progress: 1, todo: 2, backlog: 0, done: 0 } }],
      activeSessions: [{ item_id: 'FEAT-001', project: 'alpha', action: 'work', status: 'running', item_title: 'Build X', item_type: 'feature' }],
      openItems: [],
      pendingProposals: [],
    },
    workspaceSnapshots: wsSnaps,
    dispatchPolicy: 'direct',
  });
  assert.match(wsPrompt, /Workspace Agent/);
  assert.match(wsPrompt, /HANDS-ON \(REPO ACCESS\)/);
  assert.match(wsPrompt, /Concurrency Notice/);
  assert.match(wsPrompt, /Direct Dispatch Enabled/);
  assert.match(wsPrompt, /Unified 4-Mode Ticket Workflow/);
  assert.match(wsPrompt, /Default to `--action orchestrate`/);
  // Mode isolation: Hands-On prompt must not include Research & Plan Section 0 or clarify directives
  assert.doesNotMatch(wsPrompt, /Intent & Interaction Brief/);
  assert.doesNotMatch(wsPrompt, /NEEDS CLARIFICATION:/);
  assert.doesNotMatch(wsPrompt, /Product & UX Clarity Rubric/);

  const skillText = fs.readFileSync(path.resolve('skills/handoff/SKILL.md'), 'utf8');
  assert.match(skillText, /Unified 4-Mode Ticket Workflow/);
  assert.match(skillText, /Run Pipeline/);
  assert.match(skillText, /Plan First/);
  assert.match(skillText, /Quick Work/);
  assert.match(skillText, /propose-dispatch <ID> --action orchestrate/);
  assert.match(skillText, /\{\{CLI_PATH\}\}/);
  assert.match(skillText, /\{\{AUTHOR_TAG\}\}/);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('Project & Workspace Agent API: hidden from board, reset-chat, policy toggle, dispatch proposal with action override, and read-only concurrency', async () => {
  const store = new MemoryDbStore();
  const server = createAppServer({
    customConfig: {
      serverUrl: 'http://127.0.0.1',
      runnerToken: 'runner-secret',
      auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
      runner: { mode: 'auto' },
    },
    store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const reqJson = async (p, opts = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: opts.method || 'GET',
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  try {
    // 1. Create project -> automatically gets canonical agent channel, hidden from normal items list
    const createdProj = await reqJson('/api/projects', {
      method: 'POST',
      body: { name: 'Alpha App', slug: 'alpha' },
    });
    assert.equal(createdProj.status, 201);

    const boot = await reqJson('/api/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.data.items.length, 0);
    assert.equal(boot.data.agents.length, 2);
    assert.ok(boot.data.agents.some((a) => a.id === 'AGENT-WORKSPACE'));
    assert.ok(boot.data.agents.some((a) => a.id === 'AGENT-ALPHA'));
    assert.equal(boot.data.agentPolicy.defaultDispatchPolicy, 'approval');

    // Deleting a built-in agent channel is rejected
    const delAgent = await reqJson('/api/items/AGENT-ALPHA', { method: 'DELETE' });
    assert.equal(delAgent.status, 400);

    // Deleting an empty project (that only has its canonical agent) succeeds!
    await reqJson('/api/projects', { method: 'POST', body: { name: 'Temp Proj', slug: 'temp' } });
    const delTemp = await reqJson('/api/projects/temp', { method: 'DELETE' });
    assert.equal(delTemp.status, 200);

    // 2. Create a normal feature item in alpha
    const featRes = await reqJson('/api/items', {
      method: 'POST',
      body: { project: 'alpha', type: 'feature', title: 'Add dark mode', priority: 'high' },
    });
    const featId = featRes.data.item.id;

    // 3. Concurrency: enqueue & claim a running feature session in alpha, then verify
    //    read-only Project Agent chat CAN run concurrently while Assist (sandbox=false) waits!
    await reqJson(`/api/items/${featId}/dispatch`, {
      method: 'POST',
      body: { action: 'work', message: 'Build dark mode' },
    });
    const claimFeat = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.equal(claimFeat.data.claimed.item.id, featId);

    // Enqueue read-only Safe Chat on AGENT-ALPHA -> should be claimed immediately despite active feature run!
    await reqJson('/api/items/AGENT-ALPHA/messages', {
      method: 'POST',
      body: { action: 'message', content: 'What is happening right now?', sandbox: true, model: 'flash' },
    });
    const claimAgent = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.ok(claimAgent.data.claimed, 'Read-only Project Agent should claim concurrently with active feature run');
    assert.equal(claimAgent.data.claimed.item.id, 'AGENT-ALPHA');
    assert.equal(claimAgent.data.claimed.session.model, 'flash');
    assert.equal(claimAgent.data.claimed.projectContext.activeSessions.length, 1);
    assert.equal(claimAgent.data.claimed.projectContext.activeSessions[0].item_id, featId);

    // Complete agent session with a conversation ID, then test reset-chat
    await reqJson(`/api/runner/sessions/${claimAgent.data.claimed.session.id}/complete`, {
      method: 'POST',
      token: 'runner-secret',
      body: { status: 'completed', agyConversationId: 'conv-alpha-1', finalMessage: 'FEAT-001 is running.' },
    });
    const resetRes = await reqJson('/api/items/AGENT-ALPHA/reset-chat', { method: 'POST' });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.item.chat_id, '');
    assert.match(resetRes.data.message.content, /fresh agent conversation context/i);

    // Enqueue mutating Assist (sandbox=false) on AGENT-ALPHA while featId is still running -> must WAIT!
    await reqJson('/api/items/AGENT-ALPHA/messages', {
      method: 'POST',
      body: { action: 'work', content: 'Edit README', sandbox: false },
    });
    const claimMutating = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.equal(claimMutating.data.claimed, null, 'Mutating Assist run must wait for active repo lock');

    // 4. Dispatch proposal with action override (agent proposes 'work', user overrides to 'plan')
    const propRes = await reqJson('/api/proposals', {
      method: 'POST',
      token: 'runner-secret',
      body: {
        mode: 'dispatch',
        fromItemId: 'AGENT-ALPHA',
        targetItemId: featId,
        action: 'work',
        message: 'Implement dark mode toggle',
        author: 'agent:project',
      },
    });
    assert.equal(propRes.status, 201);
    assert.equal(propRes.data.proposal.mode, 'dispatch');
    assert.equal(propRes.data.proposal.item_id, 'AGENT-ALPHA');
    assert.equal(propRes.data.proposal.payload.target_item_id, featId);

    const approveOverride = await reqJson(`/api/proposals/${propRes.data.proposal.id}/approve`, {
      method: 'POST',
      body: { overrideAction: 'plan', note: 'Plan first before editing' },
    });
    assert.equal(approveOverride.status, 200);
    assert.equal(approveOverride.data.targetItem.id, featId);
    assert.equal(approveOverride.data.dispatchedSession.action, 'plan');
    assert.equal(approveOverride.data.proposal.payload.resolution.overridden, true);
    assert.equal(approveOverride.data.proposal.payload.resolution.requested_action, 'work');

    // 5. Direct dispatch with fromItemId posts a live override notice in the agent chat
    const directRes = await reqJson(`/api/items/${featId}/dispatch`, {
      method: 'POST',
      token: 'runner-secret',
      body: { action: 'plan', message: 'Re-check plan', fromItemId: 'AGENT-WORKSPACE', author: 'agent:workspace' },
    });
    assert.equal(directRes.status, 201);
    const wsChat = await reqJson('/api/projects/workspace/agent');
    assert.equal(wsChat.status, 200);
    assert.equal(wsChat.data.item.id, 'AGENT-WORKSPACE');
    assert.ok(wsChat.data.messages.some((m) => m.metadata?.direct_dispatch === true));

    // 6. Agent dispatch policy toggle via API
    const policyUpd = await reqJson('/api/settings/agent-policy', {
      method: 'PUT',
      body: { project: 'alpha', dispatchPolicy: 'direct' },
    });
    assert.equal(policyUpd.status, 200);
    assert.equal(policyUpd.data.agentPolicy.byProject.alpha, 'direct');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Host runner automatically maps and executes Workspace Agent (general) with multi-repo --add-dir and no auto-plan proposal', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ws-runner-'));
  const repoAlpha = path.join(tmpRoot, 'alpha');
  fs.mkdirSync(repoAlpha, { recursive: true });

  await store.createProject({ name: 'Alpha', slug: 'alpha', repo: repoAlpha });
  await store.createItem({ project: 'alpha', type: 'bug', title: 'Fix crash', priority: 'high' });

  const server = createAppServer({
    customConfig: {
      serverUrl: 'http://127.0.0.1',
      runnerToken: 'runner-tok',
      auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
      runner: { mode: 'auto' },
    },
    store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Queue a message on Workspace Agent (general)
  const sendRes = await fetch(`${baseUrl}/api/items/AGENT-WORKSPACE/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'message', content: 'Brief me on all projects', sandbox: true }),
  });
  assert.equal(sendRes.status, 201);

  let capturedAcpOpts = null;
  try {
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'runner-tok',
        runnerId: 'ws-runner',
        runnerName: 'WS Runner',
        projectPaths: { alpha: repoAlpha },
        runner: { maxConcurrency: 1, transport: 'acp', mode: 'auto' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      logger: { log() {}, error() {} },
      acpSpawnFn: async (opts) => {
        capturedAcpOpts = opts;
        return {
          ok: true,
          code: 0,
          conversationId: 'ws-conv-123',
          response: 'All clear: Alpha has 1 open high-priority bug (BUG-001).',
          usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
          numTurns: 1,
          durationMs: 200,
          deniedActions: [],
        };
      },
    });

    assert.ok(capturedAcpOpts, 'Runner should claim and execute AGENT-WORKSPACE (general)');
    assert.equal(capturedAcpOpts.sandbox, true);
    assert.equal(capturedAcpOpts.mode, 'plan');
    assert.equal(capturedAcpOpts.env.HANDOFF_ITEM_ID, 'AGENT-WORKSPACE');
    assert.ok(capturedAcpOpts.addDirs.includes(repoAlpha), 'Workspace Agent should receive mapped repo via --add-dir');
    assert.match(capturedAcpOpts.prompt, /Workspace Agent/);
    assert.match(capturedAcpOpts.prompt, /BUG-001/);

    // Verify no bogus plan proposal was auto-created for conversational Workspace Agent reply
    const proposals = await store.listProposals({ status: 'all', itemId: 'AGENT-WORKSPACE' });
    assert.equal(proposals.length, 0);

    const wsItem = await store.getItem('AGENT-WORKSPACE');
    assert.equal(wsItem.chat_id, 'ws-conv-123');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildProjectAgentPrompt renders strictly read-only Research & Plan instructions for Workspace & Project Agents while keeping Advisor/Hands-On intact', () => {
  const projPlanPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent', chat_id: '' },
    project: { slug: 'alpha', name: 'Alpha', repo: '/tmp/alpha' },
    session: { id: 's-plan-1', action: 'plan', sandbox: true, user_message: 'Design caching layer' },
    dispatchPolicy: 'direct',
  });
  assert.match(projPlanPrompt, /RESEARCH & PLAN \(STRICTLY READ-ONLY — NO MUTATIONS OR PREMATURE TICKETS\)/);
  assert.match(projPlanPrompt, /External Research & Solution Design Rubric/);
  assert.match(projPlanPrompt, /Product & UX Clarity Rubric/);
  assert.match(projPlanPrompt, /external state-of-the-art research/i);
  assert.match(projPlanPrompt, /read-only web-search tools/i);
  assert.match(projPlanPrompt, /disclose honestly if web tools are unavailable/i);
  assert.match(projPlanPrompt, /Adaptive Clarify Guidance/i);
  assert.match(projPlanPrompt, /NEEDS CLARIFICATION:/);
  assert.match(projPlanPrompt, /`clarify` JSON block/);
  assert.match(projPlanPrompt, /`single`.*`multi`.*`visual`.*`breadboard`.*`ui-preview`.*`mermaid`.*`text`/);
  assert.match(projPlanPrompt, /`group`/);
  assert.match(projPlanPrompt, /0–2 questions.*~3–6.*8–15\+/);
  assert.match(projPlanPrompt, /Proceed to Plan Now/);
  assert.match(projPlanPrompt, /Available Read-Only Handoff Inspection Commands/);
  assert.match(projPlanPrompt, /Do NOT call `propose-create`/);
  assert.match(projPlanPrompt, /0\.\s+\*\*Intent & Interaction Brief\*\*/);
  assert.match(projPlanPrompt, /Daily Workflow & User Trigger/i);
  assert.match(projPlanPrompt, /Operational I\/O/i);
  assert.match(projPlanPrompt, /Key UI\/System States/i);
  assert.match(projPlanPrompt, /Quoted User Vision \/ Goals/i);
  assert.match(projPlanPrompt, /What It Replaces or Simplifies/i);
  assert.match(projPlanPrompt, /Breadboard Journey.*Places → Affordances → Connections/i);
  assert.match(projPlanPrompt, /Decision Ledger/i);
  assert.match(projPlanPrompt, /USER-DECIDED/);
  assert.match(projPlanPrompt, /AGENT-PROPOSED/);
  assert.match(projPlanPrompt, /UNRESOLVED-DEFAULTED/);
  assert.match(projPlanPrompt, /Internal-only: no user-facing or operational UX surface\./);
  assert.match(projPlanPrompt, /1\.\s+\*\*External Research & State-of-the-Art Synthesis\*\*/);
  assert.match(projPlanPrompt, /2\.\s+\*\*Architecture & Analysis\*\*/);
  assert.match(projPlanPrompt, /3\.\s+\*\*Options & Trade-offs\*\*/);
  assert.match(projPlanPrompt, /4\.\s+\*\*Risks, Failure Modes & Verification Strategy\*\*/);
  assert.match(projPlanPrompt, /5\.\s+\*\*Proposed Ticket Breakdown\*\*/);
  assert.match(projPlanPrompt, /branch_only.*pr_approval/i);
  assert.match(projPlanPrompt, /Parallel Worktrees vs\. Stacked Single-Branch Batch/);
  assert.match(projPlanPrompt, /handoff_ask/);
  assert.equal(projPlanPrompt.includes('NEEDS APPROVAL:'), false);
  assert.doesNotMatch(projPlanPrompt, /Direct Dispatch Enabled/);

  const wsPlanPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', chat_id: '' },
    project: { slug: 'general', name: 'General' },
    session: { id: 's-plan-2', action: 'plan', sandbox: true, user_message: 'Cross-repo auth migration' },
    dispatchPolicy: 'approval',
  });
  assert.match(wsPlanPrompt, /Handoff Workspace Agent/);
  assert.match(wsPlanPrompt, /External Research & Solution Design Rubric/);
  assert.match(wsPlanPrompt, /Product & UX Clarity Rubric/);
  assert.match(wsPlanPrompt, /Adaptive Clarify Guidance/i);
  assert.match(wsPlanPrompt, /NEEDS CLARIFICATION:/);
  assert.match(wsPlanPrompt, /across all mapped workspace repositories/);
  assert.match(wsPlanPrompt, /0\.\s+\*\*Intent & Interaction Brief\*\*/);
  assert.match(wsPlanPrompt, /USER-DECIDED/);
  assert.match(wsPlanPrompt, /AGENT-PROPOSED/);
  assert.match(wsPlanPrompt, /UNRESOLVED-DEFAULTED/);
  assert.match(wsPlanPrompt, /Internal-only: no user-facing or operational UX surface\./);
  assert.match(wsPlanPrompt, /1\.\s+\*\*External Research & State-of-the-Art Synthesis\*\*/);
  assert.match(wsPlanPrompt, /2\.\s+\*\*Architecture & Cross-Repo Analysis\*\*/);
  assert.match(wsPlanPrompt, /5\.\s+\*\*Proposed Ticket Breakdown\*\*/);
  assert.equal(wsPlanPrompt.includes('NEEDS APPROVAL:'), false);
  assert.doesNotMatch(wsPlanPrompt, /init-project --name/);

  const ephemeralAskPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent', chat_id: '' },
    project: { slug: 'alpha', name: 'Alpha', repo: '/tmp/alpha' },
    session: {
      id: 's-ask-1',
      action: 'message',
      sandbox: true,
      user_message: 'Where is auth defined?',
      metadata: { ephemeral: true, source_item_id: 'FEAT-010', source_project: 'beta', hop_count: 1 },
    },
  });
  assert.match(ephemeralAskPrompt, /EPHEMERAL READ-ONLY INTER-AGENT Q&A/);
  assert.doesNotMatch(ephemeralAskPrompt, /Intent & Interaction Brief/);
  assert.doesNotMatch(ephemeralAskPrompt, /NEEDS CLARIFICATION:/);
  assert.doesNotMatch(ephemeralAskPrompt, /Product & UX Clarity Rubric/);
});

test('Agent Research & Plan sessions force sandbox=true and claim concurrently with active feature runs', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Alpha', slug: 'alpha' });
  const feat = await store.createItem({ project: 'alpha', type: 'feature', title: 'Active feature' });

  await store.enqueueSession({ itemId: feat.id, action: 'work', message: 'Working' });
  const claimedFeat = await store.claimNextSession({
    runnerId: 'r1',
    projects: ['alpha', 'general'],
    cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' },
  });
  assert.equal(claimedFeat.item.id, feat.id);

  // Even if caller passes sandbox: false, Agent action='plan' MUST force sandbox: true
  const queued = await store.enqueueSession({
    itemId: 'AGENT-ALPHA',
    action: 'plan',
    sandbox: false,
    message: 'Research & plan caching',
  });
  assert.equal(queued.session.sandbox, true, 'Agent action=plan must always force sandbox=true');

  // Because sandbox=true on an agent item, it can be claimed concurrently with the active feature run
  const claimedAgentPlan = await store.claimNextSession({
    runnerId: 'r1',
    projects: ['alpha', 'general'],
    cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' },
  });
  assert.ok(claimedAgentPlan, 'Read-only Agent Research & Plan should claim concurrently');
  assert.equal(claimedAgentPlan.item.id, 'AGENT-ALPHA');
  assert.equal(claimedAgentPlan.session.action, 'plan');
  assert.equal(claimedAgentPlan.session.sandbox, true);
});
