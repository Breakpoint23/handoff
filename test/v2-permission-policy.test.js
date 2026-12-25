import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../src/core/config.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { spawnAcpAgent } from '../src/core/acp-client.js';
import {
  tokenizeShellPipeline,
  classifyShellCommand,
  classifyToolRequest,
  selectPermissionOption,
  evaluatePermissionRequest,
} from '../src/core/permission-policy.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

const STD_OPTIONS = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
];

const CLI_PATH = path.join(TOOL_ROOT, 'bin/handoff.js');

function shellReq(command, options = STD_OPTIONS) {
  return {
    toolCallId: 'tc-shell-1',
    toolName: 'run_command',
    title: 'Run shell command',
    kind: 'execute',
    command,
    rawInput: { CommandLine: command },
    options,
  };
}

function fileReq(toolName, filePath = 'src/server.js', kind = 'edit', options = STD_OPTIONS) {
  return {
    toolCallId: 'tc-file-1',
    toolName,
    title: toolName,
    kind,
    filePath,
    rawInput: { Path: filePath },
    options,
  };
}

test('permission-policy auto-approves strictly read-only shell, git, handoff CLI, and safe pipelines', () => {
  const allowedCommands = [
    'ls -la src/',
    'grep -rn "handlePermissionRequest" src/',
    "grep 'foo;bar$baz' src/server.js",
    'rg -n "evaluatePermissionRequest" src/ test/',
    'find src -maxdepth 3 -type f -name "*.js"',
    'cat package.json',
    'head -n 40 src/core/runner.js',
    'tail -n 20 src/core/runner.js',
    'wc -l src/core/runner.js',
    'stat package.json',
    'git status',
    'git status --short --branch',
    'git log -n 10 --oneline --no-decorate',
    'git diff --stat v2...HEAD',
    'git show HEAD:package.json',
    'git rev-parse --abbrev-ref HEAD',
    'git branch',
    'git branch -a',
    'git branch -vv',
    'git branch --show-current',
    "git branch --list 'feat/*'",
    'git branch --merged v2',
    "git branch --format='%(refname:short)'",
    'git branch --format="%(refname:short)"',
    'git -C /home/dev/github/handoff status --short',
    'git --no-pager log -n 5 --oneline',
    'handoff list --project handoff --json',
    'handoff show FEAT-031 --json',
    'handoff status',
    'handoff projects --json',
    'handoff proposals --status pending',
    `node ${CLI_PATH} list --project handoff --json`,
    `node ${CLI_PATH} show FEAT-031`,
    `node ${CLI_PATH} status`,
    `node ${CLI_PATH} projects --json`,
    `node ${CLI_PATH} proposals --status pending`,
    // Safe pipelines of strictly allowlisted commands
    'rg -n "sandbox" src/ | head -n 20',
    'git log --oneline | head -n 15',
    'find src -name "*.js" | wc -l',
    `node ${CLI_PATH} list --json | head -n 30`,
  ];

  for (const cmd of allowedCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(res.decision, 'allow', `Expected ALLOW for read-only command: ${cmd} (got ${res.decision}: ${res.reason})`);
    assert.equal(res.resolution?.outcome, 'selected');
    assert.equal(res.resolution?.optionId, 'allow_once', 'Must always pick single-use allow_once');
  }
});

test('permission-policy strictly rejects shell injection, chaining, redirection, substitution, and bypass flags', () => {
  const blockedCommands = [
    // Chaining & backgrounding
    'ls -la; id',
    'ls -la && rm -rf /tmp/x',
    'ls -la || whoami',
    'ls -la & id',
    // Redirections
    'cat package.json > /tmp/out',
    'cat package.json >> /tmp/out',
    'cat < /etc/passwd',
    'ls -la 2>/dev/null',
    'ls -la 2>&1',
    'ls |& head -n 5',
    'cat <<EOF',
    'cat <<<hello',
    // Command / parameter / process substitution & ANSI-C quoting
    'ls $(whoami)',
    'ls "$(whoami)"',
    'ls `whoami`',
    'ls "`whoami`"',
    'ls ${HOME}',
    'ls "${HOME}"',
    'cat <(id)',
    'ls >(cat)',
    "ls $'a\\nb'",
    // Subshells, brace grouping, multiline, malformed quotes
    '(ls -la)',
    '{ ls -la; }',
    'ls -la\nrm -rf /',
    'ls -la\rwhoami',
    "ls 'unterminated",
    'ls "unterminated',
    'ls \\',
    // Non-allowlisted pipe targets & malformed pipes
    'cat package.json | sh',
    'cat package.json | bash',
    'ls | xargs rm -f',
    'git diff | tee /tmp/diff.txt',
    'ls | sed s/a/b/',
    'ls |',
    '| ls',
    'ls | | head',
    // Dangerous flags on allowlisted binaries
    'find . -name "*.js" -exec rm {} +',
    'find . -execdir sh -c id {} ;',
    'find . -ok rm {} +',
    'find . -delete',
    'find . -fprint /tmp/files.txt',
    'rg --pre=sh foo src/',
    'rg --pre sh foo src/',
    'rg --hostname-bin=sh foo src/',
    'rg --hostname-bin sh foo src/',
    'tail -f /var/log/syslog',
    'tail -F /var/log/syslog',
    'tail --follow app.log',
    'tail -nf app.log',
    'tail -10f app.log',
    'tail -20F app.log',
    // Mutating / code-executing git invocations
    'git -c core.pager="sh -c evil" log',
    'git --config-env=core.pager=EVIL log',
    'git --exec-path=/tmp status',
    'git diff --output=/tmp/leak.patch',
    'git log --output /tmp/leak.txt',
    'git show --ext-diff HEAD',
    'git branch feat/new-branch',
    'git branch -d old-branch',
    'git branch -D old-branch',
    'git branch -ad old-branch',
    'git branch -m old new',
    'git branch -M old new',
    'git branch --set-upstream-to=origin/v2',
    'git branch --delete old-branch',
    'git checkout v2',
    'git commit -m "nope"',
    'git push origin v2',
    'git reset --hard HEAD',
    // Env-prefix & fake handoff CLI bypasses
    'LD_PRELOAD=/tmp/evil.so ls',
    'GIT_PAGER=sh git log',
    'node -e "console.log(1)"',
    'node /tmp/evil/bin/handoff.js list',
    `node --require /tmp/evil.js ${CLI_PATH} list`,
    `node ${CLI_PATH} init-project --name Evil`,
    `node ${CLI_PATH} configure --url https://evil.test`,
    'rm -rf /tmp/something',
    'npm test',
  ];

  for (const cmd of blockedCommands) {
    // In explicitly sandboxed read-only mode -> must auto-DENY cleanly
    const sandboxRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      sandboxRes.decision,
      'deny',
      `Expected DENY in sandboxed read-only mode for: ${cmd} (got ${sandboxRes.decision}: ${sandboxRes.reason})`
    );
    assert.equal(sandboxRes.resolution?.outcome, 'selected');
    assert.equal(sandboxRes.resolution?.optionId, 'reject_once');
    assert.match(sandboxRes.reason, /read-only sandbox mode/i);

    // In Advisor (read-only Project Agent) mode -> must auto-DENY cleanly
    const advisorRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: true,
      action: 'message',
      sandbox: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      advisorRes.decision,
      'deny',
      `Expected DENY in Advisor mode for: ${cmd} (got ${advisorRes.decision}: ${advisorRes.reason})`
    );
    assert.equal(advisorRes.resolution?.optionId, 'reject_once');
    assert.match(advisorRes.reason, /Advisor \(read-only\) mode/i);

    // In prompt-driven Ticket Plan mode (default sandbox=false) -> falls back to ASK (never hard-denies chained exploration)
    const promptPlanRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: false,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      promptPlanRes.decision,
      'ask',
      `Expected ASK in prompt-driven Plan mode for: ${cmd} (got ${promptPlanRes.decision}: ${promptPlanRes.reason})`
    );

    // In writable Work mode -> must ASK user (never auto-allow!)
    const workRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'work',
      sandbox: false,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      workRes.decision,
      'ask',
      `Expected ASK in Work mode for: ${cmd} (got ${workRes.decision}: ${workRes.reason})`
    );
  }
});

test('permission-policy auto-denies file edits in Advisor & sandboxed modes and asks in prompt-driven Plan, Work & Hands-On modes', () => {
  const editTools = [
    fileReq('write_file', 'src/a.js', 'write'),
    fileReq('edit_file', 'src/a.js', 'edit'),
    fileReq('replace_file_content', 'src/a.js', 'edit'),
    fileReq('delete_file', 'src/a.js', 'delete'),
    fileReq('mcp__fs__write_file', 'src/a.js', 'other'),
  ];

  for (const req of editTools) {
    const sandboxDecision = evaluatePermissionRequest(req, { isAgent: false, action: 'plan', sandbox: true });
    assert.equal(sandboxDecision.decision, 'deny');
    assert.equal(sandboxDecision.resolution?.optionId, 'reject_once');
    assert.match(sandboxDecision.reason, /read-only sandbox mode/i);

    const advisorDecision = evaluatePermissionRequest(req, { isAgent: true, action: 'message', sandbox: true });
    assert.equal(advisorDecision.decision, 'deny');
    assert.equal(advisorDecision.resolution?.optionId, 'reject_once');
    assert.match(advisorDecision.reason, /Advisor \(read-only\) mode/i);

    // Prompt-driven Ticket Plan (default sandbox=false) asks instead of hard auto-denying
    const promptPlanDecision = evaluatePermissionRequest(req, { isAgent: false, action: 'plan', sandbox: false });
    assert.equal(promptPlanDecision.decision, 'ask');

    const workDecision = evaluatePermissionRequest(req, { isAgent: false, action: 'work', sandbox: false });
    assert.equal(workDecision.decision, 'ask');

    const handsOnDecision = evaluatePermissionRequest(req, { isAgent: true, action: 'work', sandbox: false });
    assert.equal(handsOnDecision.decision, 'ask');
  }

  // Read-only non-shell tools are auto-approved across modes
  const readDecision = evaluatePermissionRequest(
    fileReq('read_file', 'src/server.js', 'read'),
    { isAgent: false, action: 'plan', sandbox: false }
  );
  assert.equal(readDecision.decision, 'allow');
  assert.equal(readDecision.resolution?.optionId, 'allow_once');
});

test('Project Agent dispatch authority is controlled purely by Dispatch Policy in both Advisor and Hands-On modes', () => {
  const proposeDispatchCmd = `node ${CLI_PATH} propose-dispatch FEAT-031 --action work --from-item AGENT-HANDOFF --message 'Start work' --author agent:project`;
  const proposeCreateCmd = `node ${CLI_PATH} propose-create --project handoff --type bug --title 'Fix X' --from-item AGENT-HANDOFF`;
  const directDispatchCmd = `node ${CLI_PATH} dispatch FEAT-031 --action plan --message 'Plan first'`;

  for (const modeCtx of [
    { isAgent: true, action: 'message', sandbox: true }, // Advisor
    { isAgent: true, action: 'work', sandbox: false },   // Hands-On
  ]) {
    // Triage/proposal commands always allowed on Project Agent
    const propDisp = evaluatePermissionRequest(shellReq(proposeDispatchCmd), {
      ...modeCtx,
      dispatchPolicy: 'approval',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(propDisp.decision, 'allow');
    assert.equal(propDisp.rule, 'agent_handoff_triage');

    const propCreate = evaluatePermissionRequest(shellReq(proposeCreateCmd), {
      ...modeCtx,
      dispatchPolicy: 'approval',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(propCreate.decision, 'allow');

    // Direct dispatch DENIED when dispatchPolicy = 'approval' (even in Hands-On!)
    const blockedDirect = evaluatePermissionRequest(shellReq(directDispatchCmd), {
      ...modeCtx,
      dispatchPolicy: 'approval',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(blockedDirect.decision, 'deny');
    assert.equal(blockedDirect.rule, 'agent_dispatch_policy_approval');
    assert.match(blockedDirect.reason, /propose-dispatch/i);

    // Direct dispatch ALLOWED when dispatchPolicy = 'direct' (even in Advisor!)
    const allowedDirect = evaluatePermissionRequest(shellReq(directDispatchCmd), {
      ...modeCtx,
      dispatchPolicy: 'direct',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(allowedDirect.decision, 'allow');
    assert.equal(allowedDirect.rule, 'agent_direct_dispatch');
    assert.equal(allowedDirect.resolution?.optionId, 'allow_once');

    // Chained or piped dispatch is STILL blocked even when dispatchPolicy = 'direct'
    const chainedDispatch = evaluatePermissionRequest(
      shellReq(`${directDispatchCmd} && rm -rf /tmp/x`),
      { ...modeCtx, dispatchPolicy: 'direct', cliPath: CLI_PATH, cwd: TOOL_ROOT }
    );
    assert.notEqual(chainedDispatch.decision, 'allow');

    const pipedDispatch = evaluatePermissionRequest(
      shellReq(`${directDispatchCmd} | cat`),
      { ...modeCtx, dispatchPolicy: 'direct', cliPath: CLI_PATH, cwd: TOOL_ROOT }
    );
    assert.notEqual(pipedDispatch.decision, 'allow');
  }

  // Ticket Plan mode must NOT allow handoff propose-dispatch or dispatch
  const planPropose = evaluatePermissionRequest(shellReq(proposeDispatchCmd), {
    isAgent: false,
    action: 'plan',
    sandbox: true,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  });
  assert.equal(planPropose.decision, 'deny');
});

test('selectPermissionOption never auto-selects allow_always and falls back to ask when no single-use allow option exists', () => {
  const onlyAlways = [
    { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  ];
  assert.equal(selectPermissionOption(onlyAlways, 'allow'), null);

  const res = evaluatePermissionRequest(shellReq('ls -la', onlyAlways), {
    isAgent: false,
    action: 'plan',
    sandbox: true,
  });
  assert.equal(res.decision, 'ask');
  assert.equal(res.rule, 'no_single_use_allow_option');

  // Empty options on deny returns cancelled safely
  const deniedEmpty = selectPermissionOption([], 'deny', { reason: 'blocked' });
  assert.equal(deniedEmpty.outcome, 'cancelled');
  assert.equal(deniedEmpty.optionId, '');

  // Helper sanity checks
  assert.equal(tokenizeShellPipeline('ls | head -n 5').ok, true);
  assert.equal(classifyShellCommand('git status').category, 'read_only');
  assert.equal(classifyToolRequest(fileReq('write_file')).category, 'mutating_file');
});

/**
 * Write a mock ACP script that executes a sequence of permission requests and reports the exact outcomes.
 */
function createSequenceMockAcpScript(dir) {
  const scriptPath = path.join(dir, 'mock-acp-gate.mjs');
  const code = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const steps = JSON.parse(process.env.MOCK_PERM_STEPS || '[]');
let activeSessionId = 'acp-gate-session-1';
let pendingPromptId = null;
let stepIdx = 0;
let pendingRpcId = null;
const outcomes = [];

function sendNextStep() {
  if (stepIdx >= steps.length) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OUTCOMES:' + JSON.stringify(outcomes) },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: pendingPromptId,
      result: { stopReason: 'end_turn' },
    });
    pendingPromptId = null;
    return;
  }

  const st = steps[stepIdx];
  const tcId = 'tc-step-' + stepIdx;
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: activeSessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: tcId,
        name: st.toolName,
        title: st.title || st.toolName,
        kind: st.kind || 'execute',
        rawInput: st.command ? { CommandLine: st.command } : { Path: st.filePath || 'src/a.js' },
      },
    },
  });

  pendingRpcId = 100 + stepIdx;
  send({
    jsonrpc: '2.0',
    id: pendingRpcId,
    method: 'session/request_permission',
    params: {
      sessionId: activeSessionId,
      toolCall: { toolCallId: tcId, title: st.title || st.toolName, kind: st.kind || 'execute' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.id === pendingRpcId) {
      const outcome = msg.result?.outcome || {};
      outcomes.push({
        step: stepIdx,
        outcome: outcome.outcome || '',
        optionId: outcome.optionId || '',
      });
      pendingRpcId = null;
      stepIdx++;
      sendNextStep();
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'MockGate', version: '1.0' } },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }
  if (msg.method === 'session/set_mode' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    sendNextStep();
  }
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

test('Runner integration: Prompt-driven Ticket Plan runs unsandboxed in normal mode, auto-allows read-only, does not hard-deny chained commands, and emits a Plan proposal card', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-plan-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  await store.updateHarnessSettings({
    orchestration: { stages: { review: { enabled: false } } },
  });
  const item = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Prompt-driven Plan verification',
  });

  const runnerToken = 'gate-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const dispatchRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', message: 'Explore and plan' }),
    });
    assert.equal(dispatchRes.status, 201);
    const { session } = await dispatchRes.json();
    assert.equal(session.sandbox, false, 'Prompt-driven Ticket Plan must default to sandbox=false');

    const permSteps = [
      { toolName: 'run_command', kind: 'execute', command: 'rg -n "foo" src/ | head -n 5' },
      { toolName: 'run_command', kind: 'execute', command: 'git log -n 5 --oneline' },
      { toolName: 'run_command', kind: 'execute', command: 'git status --short && git log -n 3 --oneline' },
    ];

    let capturedAcpOpts = null;
    const runnerPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) => {
        capturedAcpOpts = opts;
        return spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(permSteps) },
        });
      },
      logger: { log() {}, error() {} },
    });

    // Chained command is NOT hard auto-denied in prompt-driven Plan mode; it falls back to normal ACP permission if requested
    let chainedPerm = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      chainedPerm = proposals.find((p) => p.session_id === session.id && p.payload?.kind === 'acp_permission');
      if (chainedPerm) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(chainedPerm, 'Non-allowlisted chained command in prompt-driven Plan should ask rather than auto-deny');
    assert.equal(chainedPerm.payload.command, 'git status --short && git log -n 3 --oneline');

    const approveRes = await fetch(`${baseUrl}/api/proposals/${chainedPerm.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow_once' }),
    });
    assert.equal(approveRes.status, 200);

    await runnerPromise;

    assert.equal(capturedAcpOpts.sandbox, false, 'Prompt-driven Ticket Plan must not pass --sandbox');
    assert.equal(capturedAcpOpts.mode, 'auto', 'Prompt-driven Ticket Plan should inherit normal runner mode (auto)');
    assert.ok(!capturedAcpOpts.prompt.includes('NEEDS APPROVAL:'), 'Plan prompt must omit NEEDS APPROVAL blocker CLI rule');

    const chat = await (await fetch(`${baseUrl}/api/items/${item.id}/chat`)).json();
    const acpPerms = chat.proposals.filter((p) => p.payload?.kind === 'acp_permission');
    assert.equal(acpPerms.length, 1, 'Read-only commands auto-allowed silently; only chained command asked');
    assert.equal(chat.proposals.some((p) => p.mode === 'plan'), true, 'Plan run must still emit a Plan Approval card');

    const planMsg = chat.messages.find((m) => m.kind === 'plan' && m.content.includes('OUTCOMES:'));
    assert.ok(planMsg, 'Plan response should complete cleanly');
    const parsedOutcomes = JSON.parse(planMsg.content.slice(planMsg.content.indexOf('OUTCOMES:') + 9));
    assert.deepEqual(
      parsedOutcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'allow_once']
    );

    const autoDeniedMsgs = chat.messages.filter(
      (m) => m.kind === 'tool_result' && m.metadata?.auto_denied === true
    );
    assert.equal(autoDeniedMsgs.length, 0, 'Prompt-driven Plan must not auto-deny exploration commands');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner integration: Project Agent Advisor mode honors Dispatch Policy (approval vs direct) without nagging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-agent-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });

  const runnerToken = 'gate-agent-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const runAdvisorTurn = async (steps) => {
    const sendRes = await fetch(`${baseUrl}/api/items/AGENT-DEMO-APP/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'message', content: 'Check status and dispatch', sandbox: true }),
    });
    assert.equal(sendRes.status, 201);

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-agent-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(steps) },
        }),
      logger: { log() {}, error() {} },
    });

    const chat = await (await fetch(`${baseUrl}/api/items/AGENT-DEMO-APP/chat`)).json();
    const acpPerms = chat.proposals.filter((p) => p.payload?.kind === 'acp_permission');
    assert.equal(acpPerms.length, 0, 'Advisor mode must never create ACP permission cards');
    const lastOutcomeMsg = [...chat.messages]
      .reverse()
      .find((m) => m.sender_type === 'agent' && m.content.includes('OUTCOMES:'));
    assert.ok(lastOutcomeMsg);
    return JSON.parse(lastOutcomeMsg.content.slice(lastOutcomeMsg.content.indexOf('OUTCOMES:') + 9));
  };

  try {
    const steps = [
      { toolName: 'run_command', kind: 'execute', command: 'git status --short' },
      { toolName: 'run_command', kind: 'execute', command: `node ${CLI_PATH} propose-dispatch FEAT-001 --action plan --from-item AGENT-DEMO-APP` },
      { toolName: 'run_command', kind: 'execute', command: `node ${CLI_PATH} dispatch FEAT-001 --action plan` },
      { toolName: 'edit_file', kind: 'edit', filePath: 'README.md' },
    ];

    // 1. Default Dispatch Policy = 'approval' -> direct dispatch denied, propose-dispatch allowed, edit denied
    const approvalOutcomes = await runAdvisorTurn(steps);
    assert.deepEqual(
      approvalOutcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'reject_once', 'reject_once']
    );

    // 2. Switch Dispatch Policy to 'direct' -> direct dispatch allowed EVEN in Advisor (read-only) mode, edit STILL denied!
    const polRes = await fetch(`${baseUrl}/api/settings/agent-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo-app', dispatchPolicy: 'direct' }),
    });
    assert.equal(polRes.status, 200);

    const directOutcomes = await runAdvisorTurn(steps);
    assert.deepEqual(
      directOutcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'allow_once', 'reject_once']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner integration: Project Agent Hands-On mode auto-allows read-only, enforces Dispatch Policy, and asks ACP approval for file edits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-handson-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });

  const runnerToken = 'gate-handson-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Dispatch Policy remains default ('approval') while agent is in Hands-On mode (action: 'work', sandbox: false)
    const sendRes = await fetch(`${baseUrl}/api/items/AGENT-DEMO-APP/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', content: 'Inspect and update README', sandbox: false }),
    });
    assert.equal(sendRes.status, 201);
    const { session } = await sendRes.json();

    const steps = [
      { toolName: 'run_command', kind: 'execute', command: 'git status --short' },
      { toolName: 'run_command', kind: 'execute', command: `node ${CLI_PATH} dispatch FEAT-001 --action plan` },
      { toolName: 'edit_file', kind: 'edit', filePath: 'README.md' },
    ];

    const runnerPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-handson-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(steps) },
        }),
      logger: { log() {}, error() {} },
    });

    // Wait for the edit_file ACP permission card (steps 0 and 1 must NOT create cards!)
    let editPerm = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      editPerm = proposals.find((p) => p.session_id === session.id && p.payload?.kind === 'acp_permission');
      if (editPerm) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(editPerm, 'Hands-On file edit must pause for interactive ACP permission');
    assert.equal(editPerm.payload.toolName, 'edit_file');
    assert.equal(editPerm.payload.filePath, 'README.md');

    const approveRes = await fetch(`${baseUrl}/api/proposals/${editPerm.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow_once' }),
    });
    assert.equal(approveRes.status, 200);

    await runnerPromise;

    const chat = await (await fetch(`${baseUrl}/api/items/AGENT-DEMO-APP/chat`)).json();
    const acpPerms = chat.proposals.filter((p) => p.payload?.kind === 'acp_permission');
    assert.equal(acpPerms.length, 1, 'Only edit_file should have created an ACP permission card');

    const lastOutcomeMsg = [...chat.messages]
      .reverse()
      .find((m) => m.sender_type === 'agent' && m.content.includes('OUTCOMES:'));
    assert.ok(lastOutcomeMsg);
    const outcomes = JSON.parse(lastOutcomeMsg.content.slice(lastOutcomeMsg.content.indexOf('OUTCOMES:') + 9));
    assert.deepEqual(
      outcomes.map((o) => o.optionId),
      ['allow_once', 'reject_once', 'allow_once']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
