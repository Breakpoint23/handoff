import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../src/core/config.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { spawnAcpAgent, normalizePermissionRequest } from '../src/core/acp-client.js';
import {
  tokenizeShellCommand,
  tokenizeShellPipeline,
  VERIFICATION_ELIGIBLE_STAGE_PREFIXES,
  validateSingleSegment,
  validatePythonVerifySegment,
  classifyShellCommand,
  classifyToolRequest,
  selectPermissionOption,
  evaluatePermissionRequest,
  evaluateHandoffOperationPolicy,
  matchQualifiedHandoffMcpTool,
  stripToolNamespace,
  extractMcpToolInvocation,
  isMcpToolPermittedInContext,
  HANDOFF_OPERATION_CATEGORIES,
  HANDOFF_MCP_TOOL_OPERATIONS,
  MAX_COMMAND_SEGMENTS,
} from '../src/core/permission-policy.js';
import {
  evaluateHandoffOperationPolicy as directEvaluateHandoffOperationPolicy,
} from '../src/core/permissions/handoff-policy.js';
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
    // Safe pipelines, compound chains, stderr redirects, and expanded read-only commands
    'rg -n "sandbox" src/ | head -n 20',
    'git log --oneline | head -n 15',
    'find src -name "*.js" | wc -l',
    `node ${CLI_PATH} list --json | head -n 30`,
    'git status --short && git log -n 5 --oneline',
    'ls -la && rg -n "evaluatePermissionRequest" src/',
    'ls -la || pwd',
    'ls -la; id',
    'ls -la 2>/dev/null',
    'ls -la 2> /dev/null',
    'ls -la 2>&1',
    'git status 2>&1 | head -n 20',
    'ls | sed s/a/b/',
    "sed -n '1,40p' src/server.js",
    "sed -n '/write/,+5p' src/server.js",
    "sed 's/new/old/g' package.json",
    'sort -u package.json | uniq -c',
    'cut -d: -f1 package.json | tr a-z A-Z',
    'diff -u package.json package.json',
    'file package.json && which node && pwd',
    'jq .name package.json',
    'node --check src/server.js',
    'node -c src/core/runner.js',
    'node --version',
    'find src bin public/js test -name "*.js" -print0 | xargs -0 -n1 node --check',
    'git ls-files -z | xargs -0 -n1 node --check',
    'rg --files src | xargs -n1 node --check',
    'find src -name "*.js" | xargs wc -l',
    'git tag -l',
    'git remote -v',
    'git stash list',
    'git ls-files src/',
    'gh pr view 10',
    'gh pr list --state open',
    'gh pr diff 10',
    'gh pr checks 10',
    'gh pr status',
    'rg "foo$" src/',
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

test('permission-policy strictly rejects shell injection, unsafe chaining, redirection, substitution, denylist, and bypass flags', () => {
  const blockedCommands = [
    // Unsafe chaining, backgrounding, & malformed chains
    'ls -la; rm -rf /tmp/x',
    'ls -la && rm -rf /tmp/x',
    'ls -la || bash -c id',
    'ls -la & id',
    'ls -la 2>/dev/null& id',
    'ls ;; pwd',
    'ls &&',
    '&& ls',
    '|| ls',
    '; ls',
    'ls ;',
    // File-write / input / disguised redirections
    'cat package.json > /tmp/out',
    'cat package.json >> /tmp/out',
    'cat < /etc/passwd',
    'ls -la 1>/dev/null',
    'ls -la >/dev/null',
    'ls -la 2>/tmp/out',
    'ls -la 2>/dev/null/evil',
    'ls -la 2>>/dev/null',
    'ls -la 2>&12',
    'ls -la 2>&2',
    'ls -la 2>&-',
    "ls -la '2'>/dev/null",
    'ls -la "2">/dev/null',
    'ls -la \\2>/dev/null',
    'ls -la foo2>/dev/null',
    'ls -la 2>/dev/null>/tmp/evil',
    '2>/dev/null',
    'ls |& head -n 5',
    'cat <<EOF',
    'cat <<<hello',
    // Command / parameter / process substitution & ANSI-C/locale quoting
    'ls $(whoami)',
    'ls "$(whoami)"',
    'ls `whoami`',
    'ls "`whoami`"',
    'ls ${HOME}',
    'ls "${HOME}"',
    'echo $HANDOFF_RUNNER_TOKEN',
    'echo "$HANDOFF_RUNNER_TOKEN"',
    'find . $FLAGS',
    'cat <(id)',
    'ls >(cat)',
    "ls $'a\\nb'",
    'ls $"hello"',
    // Subshells, brace grouping, multiline, malformed quotes
    '(ls -la)',
    '{ ls -la; }',
    'ls -la\nrm -rf /',
    'ls -la\rwhoami',
    'ls -la\0id',
    "ls 'unterminated",
    'ls "unterminated',
    'ls \\',
    // Denied / unsafe pipe targets & malformed pipes
    'cat package.json | sh',
    'cat package.json | bash',
    'ls | xargs rm -f',
    'ls | xargs find .',
    'ls | xargs xargs ls',
    'ls | xargs -o ls',
    'ls | xargs -p ls',
    'ls | xargs -a /etc/passwd cat',
    'echo --require=/tmp/evil.js | xargs -n1 node --check',
    'printf "--import=/tmp/evil.js\\0" | xargs -0 -n1 node --check',
    'find . -printf "--require=/tmp/evil.js\\0" | xargs -0 -n1 node --check',
    'cat files.txt | xargs node --check',
    'git diff | tee /tmp/diff.txt',
    'ls |',
    '| ls',
    'ls | | head',
    // Dangerous flags on validated inspection binaries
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
    'sed -i "s/a/b/" package.json',
    'sed -ni.bak "s/a/b/" package.json',
    'sed --in-place "s/a/b/" package.json',
    'sed -f evil.sed package.json',
    'sed --file=evil.sed package.json',
    'sed "s/a/b/e" package.json',
    'sed "s|a|b|w /tmp/out" package.json',
    'sed "s#a#b#ge" package.json',
    'sed "1e id" package.json',
    'sed "1,5{e id}" package.json',
    'sed "1,5w /tmp/out" package.json',
    'sed "s/a/b/;e id" package.json',
    'sed -e "1p" -e "e id" package.json',
    'sed --expression="1w /tmp/out" package.json',
    'sort -o /tmp/out package.json',
    'sort -uo /tmp/out package.json',
    'sort --output=/tmp/out package.json',
    'sort --compress-program=sh package.json',
    'uniq package.json /tmp/out.txt',
    // Mutating / code-executing git & gh invocations
    'git -c core.pager="sh -c evil" log',
    'git --config-env=core.pager=EVIL log',
    'git --exec-path=/tmp status',
    'git diff --output=/tmp/leak.patch',
    'git log --output /tmp/leak.txt',
    'git show --ext-diff HEAD',
    'git grep -O sh foo',
    'git grep --open-files-in-pager=sh foo',
    'git branch feat/new-branch',
    'git branch -d old-branch',
    'git branch -D old-branch',
    'git branch -ad old-branch',
    'git branch -m old new',
    'git branch -M old new',
    'git branch --set-upstream-to=origin/v2',
    'git branch --delete old-branch',
    'git tag v9.9.9',
    'git tag -d v1.0.0',
    'git remote add evil https://evil.test/repo.git',
    'git stash drop',
    'git stash pop',
    'git checkout v2',
    'git commit -m "nope"',
    'git push origin v2',
    'git reset --hard HEAD',
    'gh pr create --title x --body y',
    'gh pr merge 10 --squash',
    'gh pr edit 10 --title x',
    'gh pr checks 10 --watch',
    'gh pr view 10 --web',
    'gh api repos/org/repo',
    // Env-prefix, path-qualified, versioned interpreters, denylist, unknown binaries, & node/npm bypasses
    'LD_PRELOAD=/tmp/evil.so ls',
    'GIT_PAGER=sh git log',
    'NODE_OPTIONS=--require=/tmp/evil.js node --check src/server.js',
    'X=1; ls',
    './evil.sh',
    '../evil.sh',
    '/bin/rm -rf /tmp/x',
    '/tmp/evil',
    'python3 -c "import os"',
    'python3.12 -c "import os"',
    'perl5.38 -e "system(1)"',
    'ruby -e "puts 1"',
    'awk \'BEGIN{system("id")}\'',
    'env',
    'printenv',
    'sudo ls',
    'eval ls',
    'mv a b',
    'cp a b',
    'touch /tmp/a',
    'mkdir /tmp/a',
    'chmod +x a',
    'chown root a',
    'ln -s a b',
    'patch -p1',
    'dd if=/dev/zero of=/tmp/x',
    'truncate -s 0 /tmp/x',
    'docker ps',
    'kubectl get pods',
    'systemctl restart handoff',
    'kill -9 1',
    'curl https://evil.test',
    'wget https://evil.test',
    'ssh user@host',
    'scp a user@host:/tmp',
    'rsync -a a b',
    'unknown-custom-tool --flag',
    'node',
    'node -e "console.log(1)"',
    'node -p "1+1"',
    'node --check --require=/tmp/evil.js src/server.js',
    'node --import=/tmp/evil.js --check src/server.js',
    'node --test test/v2-permission-policy.test.js',
    'node /tmp/evil/bin/handoff.js list',
    `node --require /tmp/evil.js ${CLI_PATH} list`,
    `node ${CLI_PATH} init-project --name Evil`,
    `node ${CLI_PATH} configure --url https://evil.test`,
    'rm -rf /tmp/something',
    'npm test',
    'npm install lodash',
    'npm test --script-shell=sh',
    'npm --prefix /tmp test',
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
    const stageEnv = String(process.env.HANDOFF_ORCHESTRATE_STAGE || '');
    let prefix = '';
    if (stageEnv === 'stage-plan') {
      prefix = '### Implementation Plan\\n1. Update \`src/server.js\` and \`src/core/permission-policy.js\`.\\n2. Verification: run \`npm test\` and syntax checks.\\n';
    } else if (stageEnv.startsWith('stage-review') || stageEnv.startsWith('stage-plan-review')) {
      prefix = 'VERDICT: APPROVE\\n';
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: prefix + 'OUTCOMES:' + JSON.stringify(outcomes) },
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
      { toolName: 'run_command', kind: 'execute', command: 'git checkout -b probe-branch' },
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

    // Safe read-only chain auto-allows silently; mutating command in prompt-driven Plan asks rather than auto-denying
    let mutatingPerm = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      mutatingPerm = proposals.find((p) => p.session_id === session.id && p.payload?.kind === 'acp_permission');
      if (mutatingPerm) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(mutatingPerm, 'Mutating command in prompt-driven Plan should ask rather than auto-deny');
    assert.equal(mutatingPerm.payload.command, 'git checkout -b probe-branch');

    const approveRes = await fetch(`${baseUrl}/api/proposals/${mutatingPerm.id}/approve`, {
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
    assert.equal(acpPerms.length, 1, 'Read-only commands and safe chains auto-allowed silently; only mutating command asked');
    assert.equal(chat.proposals.some((p) => p.mode === 'plan'), true, 'Plan run must still emit a Plan Approval card');

    const planMsg = chat.messages.find((m) => m.kind === 'plan' && m.content.includes('OUTCOMES:'));
    assert.ok(planMsg, 'Plan response should complete cleanly');
    const parsedOutcomes = JSON.parse(planMsg.content.slice(planMsg.content.indexOf('OUTCOMES:') + 9));
    assert.deepEqual(
      parsedOutcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'allow_once', 'allow_once']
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


test('FEAT-034: tokenizeShellCommand enforces segment limit, safe stderr redirects, and backward-compatible tokenizeShellPipeline export', () => {
  assert.strictEqual(tokenizeShellPipeline, tokenizeShellCommand);

  const exactLimit = Array.from({ length: MAX_COMMAND_SEGMENTS }, () => 'pwd').join(' && ');
  const overLimit = Array.from({ length: MAX_COMMAND_SEGMENTS + 1 }, () => 'pwd').join(' && ');

  const okParsed = tokenizeShellCommand(exactLimit);
  assert.equal(okParsed.ok, true);
  assert.equal(okParsed.segments.length, MAX_COMMAND_SEGMENTS);
  assert.equal(okParsed.operators.length, MAX_COMMAND_SEGMENTS - 1);

  const failParsed = tokenizeShellCommand(overLimit);
  assert.equal(failParsed.ok, false);
  assert.equal(failParsed.rule, 'shell_segment_limit');

  // Safe stderr redirects stripped without polluting command tokens
  const redirParsed = tokenizeShellCommand('find src -name "*.js" 2>/dev/null | xargs -0 -n1 node --check 2>&1');
  assert.equal(redirParsed.ok, true);
  assert.deepEqual(redirParsed.segments, [
    ['find', 'src', '-name', '*.js'],
    ['xargs', '-0', '-n1', 'node', '--check'],
  ]);
  assert.deepEqual(redirParsed.operators, ['|']);

  // Explicit '--' lets xargs node --check work safely even without a path-listing pipe upstream
  const explicitDoubleDash = evaluatePermissionRequest(shellReq('xargs -0 -n1 node --check --'), {
    isAgent: false,
    action: 'plan',
    sandbox: true,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  });
  assert.equal(explicitDoubleDash.decision, 'allow');
  assert.equal(explicitDoubleDash.resolution?.optionId, 'allow_once');
});

test('FEAT-034: stage-scoped verification (npm test) auto-allows in explore/review/plan-review/merge via allow_once and blocks elsewhere', () => {
  const verifyCommands = [
    'npm test',
    'npm run test',
    'npm test --silent',
    'npm test 2>&1 | tail -n 30',
    'git status && npm test && find src bin public/js test -name "*.js" -print0 | xargs -0 -n1 node --check 2>/dev/null',
  ];

  for (const cmd of verifyCommands) {
    for (const stageKey of ['stage-explore', 'stage-review', 'stage-review-2', 'stage-plan-review']) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: false,
        action: 'orchestrate',
        sandbox: true,
        readOnly: true,
        stageKey,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(res.decision, 'allow', `Expected ALLOW in ${stageKey} for: ${cmd} (got ${res.decision}: ${res.reason})`);
      assert.equal(res.resolution?.optionId, 'allow_once');
    }

    // Advisor (Project Agent) -> DENIED
    const advisorRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: true,
      action: 'message',
      sandbox: true,
      readOnly: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(advisorRes.decision, 'deny', `Expected DENY in Advisor for: ${cmd}`);

    // Generic sandboxed plan without verification stageKey -> DENIED
    const genericSandboxRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      readOnly: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(genericSandboxRes.decision, 'deny', `Expected DENY in generic sandbox for: ${cmd}`);

    // Writable work mode -> ASK
    const workRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'work',
      sandbox: false,
      readOnly: false,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(workRes.decision, 'ask', `Expected ASK in work mode for: ${cmd}`);
  }

  // Malicious npm invocations are NEVER allowed even in stage-review
  const badNpm = [
    'npm install lodash',
    'npm ci',
    'npm run build',
    'npm test --script-shell=sh',
    'npm test -- --require=/tmp/evil.js',
    'npm --prefix /tmp/evil test',
    'npm -C /tmp/evil test',
    'npm test && rm -rf /tmp/x',
  ];
  for (const cmd of badNpm) {
    const res = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'orchestrate',
      sandbox: true,
      readOnly: true,
      stageKey: 'stage-review',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(res.decision, 'deny', `Expected DENY in stage-review for bad npm command: ${cmd}`);
  }
});

test('BUG-005: stage-plan, stage-plan-revise, and stage-plan-retry auto-allow read-only verification while Advisor, generic sandbox, and mutating npm stay blocked', () => {
  const verifyCommands = [
    'npm test',
    'npm run test',
    'npm test --silent',
    'git status && npm test && find src bin public/js test -name "*.js" -print0 | xargs -0 -n1 node --check',
  ];

  for (const cmd of verifyCommands) {
    for (const stageKey of ['stage-plan', 'stage-plan-revise', 'stage-plan-retry']) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: false,
        action: 'orchestrate',
        sandbox: true,
        readOnly: true,
        stageKey,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(
        res.decision,
        'allow',
        `Expected ALLOW in ${stageKey} for: ${cmd} (got ${res.decision}: ${res.reason})`
      );
      assert.equal(res.resolution?.optionId, 'allow_once');
    }

    // Advisor mode remains hard-denied even if a plan stageKey is passed
    for (const advisorStageKey of ['', 'stage-plan', 'stage-plan-revise']) {
      const advisorRes = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: true,
        action: 'message',
        sandbox: true,
        readOnly: true,
        stageKey: advisorStageKey,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(
        advisorRes.decision,
        'deny',
        `Expected DENY in Advisor (stageKey="${advisorStageKey}") for: ${cmd}`
      );
    }

    // Generic sandboxed plan without a verification stageKey remains denied
    const genericPlanRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      readOnly: true,
      stageKey: '',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      genericPlanRes.decision,
      'deny',
      `Expected DENY in generic sandboxed plan for: ${cmd}`
    );
  }

  // Mutating or unsafe npm commands remain hard-denied in stage-plan and stage-plan-revise
  const unsafeCommands = [
    'npm install lodash',
    'npm run build',
    'npm test -- --require=/tmp/evil.js',
    'npm --prefix /tmp/evil test',
    'npm test && rm -rf /tmp/x',
  ];
  for (const stageKey of ['stage-plan', 'stage-plan-revise']) {
    for (const cmd of unsafeCommands) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: false,
        action: 'orchestrate',
        sandbox: true,
        readOnly: true,
        stageKey,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(
        res.decision,
        'deny',
        `Expected DENY in ${stageKey} for unsafe command: ${cmd}`
      );
    }
  }
});

test('FEAT-034: scoped merge-session auto-approval allows non-destructive merge commands and blocks force-push/admin/mismatches', () => {
  const mergeCtx = {
    isAgent: false,
    action: 'merge',
    sandbox: false,
    readOnly: false,
    mergeContext: {
      approved: true,
      mergeProposalId: 'prop-merge-10',
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-034-denylist-command-gate',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/10',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  const allowedMergeCommands = [
    'gh pr merge 10 --squash --delete-branch',
    'gh pr merge #10 --merge',
    'gh pr merge https://github.com/Breakpoint23/handoff/pull/10 --merge',
    'gh pr merge feat/feat-034-denylist-command-gate --squash',
    'gh pr merge 10 -R Breakpoint23/handoff --squash',
    'git fetch origin',
    'git fetch origin v2',
    'git checkout v2',
    'git switch feat/feat-034-denylist-command-gate',
    'git pull --ff-only origin v2',
    'git merge --no-ff feat/feat-034-denylist-command-gate',
    'git merge origin/v2',
    'git push origin v2',
    'git push origin HEAD:v2',
    'git push origin HEAD:refs/heads/v2',
    'npm test',
    'node --check src/core/permission-policy.js',
    'git fetch origin && git checkout v2 && git pull --ff-only origin v2 && git merge --no-ff feat/feat-034-denylist-command-gate && npm test && git push origin v2',
  ];

  for (const cmd of allowedMergeCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'allow',
      `Expected ALLOW in approved merge session for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.resolution?.optionId, 'allow_once');

    // Never auto-allowed in read-only mode (except pure read-only like node --check)
    if (cmd !== 'node --check src/core/permission-policy.js') {
      const roRes = evaluatePermissionRequest(shellReq(cmd), {
        ...mergeCtx,
        readOnly: true,
        sandbox: true,
      });
      assert.equal(roRes.decision, 'deny', `Expected DENY in read-only mode for merge cmd: ${cmd}`);

      // Never auto-allowed in normal work mode
      const workRes = evaluatePermissionRequest(shellReq(cmd), {
        ...mergeCtx,
        action: 'work',
      });
      assert.equal(workRes.decision, 'ask', `Expected ASK in work mode for merge cmd: ${cmd}`);
    }
  }

  // Force-push & remote deletion attempts MUST be hard-DENIED in merge sessions
  const forcePushCommands = [
    'git push --force origin v2',
    'git push -f origin v2',
    'git push --force-with-lease origin v2',
    'git push --force-if-includes origin v2',
    'git push -uf origin v2',
    'git push origin +v2',
    'git push origin +HEAD:v2',
    'git push -- +v2',
    'git push -- :v2',
    'git push origin :v2',
    'git push --delete origin v2',
    'git push --mirror origin v2',
    'npm test && git push -f origin v2',
  ];
  for (const cmd of forcePushCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'deny',
      `Expected hard DENY for force-push/deletion in merge session: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.rule, 'merge_deny_force_push');
    assert.equal(res.resolution?.optionId, 'reject_once');
  }

  // --admin, mismatched PR/repo/branch, destructive checkout, and unrelated commands MUST NOT auto-allow (must ASK)
  const askMergeCommands = [
    'gh pr merge 10 --admin',
    'gh pr merge 10 --squash --admin',
    'gh pr merge 99 --squash',
    'gh pr merge https://github.com/Breakpoint23/handoff/pull/99 --squash',
    'gh pr merge --squash',
    'gh pr merge 10 -R evil/handoff --squash',
    'git push origin main',
    'git push upstream v2',
    'git push origin v2 other-branch',
    'git checkout -f v2',
    'git checkout -- .',
    'git switch -C v2',
    'git merge unrelated-branch',
    'git -c core.hooksPath=/tmp/evil push origin v2',
    'rm -rf src',
    'npm test && rm -rf src',
  ];
  for (const cmd of askMergeCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'ask',
      `Expected ASK (never auto-allow) in merge session for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
  }
});

test('Runner integration (FEAT-034): orchestrated stage-review propagates stageKey and auto-allows chained inspection + npm test + xargs node --check while denying mutations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-review-stage-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', defaultBranch: 'v2' });
  await store.updateHarnessSettings({
    orchestration: {
      engine: 'runner',
      maxReviewCycles: 0,
      stages: {
        explore: { enabled: false },
        implement: { enabled: true },
        review: { enabled: true },
      },
    },
  });
  const item = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Stage review command gate test',
    body: '#### Proposed Plan\nExisting plan so explore is skipped.',
  });

  const runnerToken = 'gate-review-secret';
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
      body: JSON.stringify({ action: 'orchestrate', message: 'Implement and review' }),
    });
    assert.equal(dispatchRes.status, 201);

    const reviewSteps = [
      {
        toolName: 'run_command',
        kind: 'execute',
        command:
          'git status --short && git diff --stat && npm test && find src -name "*.js" -print0 | xargs -0 -n1 node --check 2>/dev/null',
      },
      { toolName: 'run_command', kind: 'execute', command: 'rm -rf /tmp/evil' },
      { toolName: 'edit_file', kind: 'edit', filePath: 'src/server.js' },
    ];

    const stageLogs = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-review-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      logsDir: path.join(tmpDir, 'logs'),
      inspectRepoStateFn: () => ({ branch: 'feat/test', headSha: 'abc1234', prUrl: '' }),
      acpSpawnFn: (opts) => {
        const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || '';
        stageLogs.push({ stage, sandbox: opts.sandbox });
        const steps = stage === 'stage-review' ? reviewSteps : [];
        return spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(steps) },
        });
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(
      stageLogs.some((s) => s.stage === 'stage-review' && s.sandbox === true),
      true,
      'stage-review must run with sandbox=true'
    );

    const chat = await (await fetch(`${baseUrl}/api/items/${item.id}/chat`)).json();
    const acpPerms = chat.proposals.filter((p) => p.payload?.kind === 'acp_permission');
    assert.equal(acpPerms.length, 0, 'stage-review must never pause on ACP permission cards');

    const reviewMsg = chat.messages.find(
      (m) => m.sender_type === 'agent' && m.content.includes('Independent Review') && m.content.includes('OUTCOMES:')
    );
    assert.ok(reviewMsg, 'Orchestration summary should include stage-review outcomes');
    const reviewSectionStart = reviewMsg.content.indexOf('#### Independent Review');
    const outcomesIdx = reviewMsg.content.indexOf('OUTCOMES:', reviewSectionStart);
    const lineEnd = reviewMsg.content.indexOf('\n', outcomesIdx);
    const jsonSlice = reviewMsg.content.slice(outcomesIdx + 9, lineEnd === -1 ? undefined : lineEnd).trim();
    const parsedOutcomes = JSON.parse(jsonSlice);
    assert.deepEqual(
      parsedOutcomes.map((o) => o.optionId),
      ['allow_once', 'reject_once', 'reject_once']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner integration (FEAT-034): user-approved action=merge session auto-allows approved gh pr merge & non-force push, denies force-push, and asks on --admin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-merge-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', defaultBranch: 'v2' });
  const item = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Merge gate E2E test',
    codeBranch: 'feat/feat-034-test',
    codePr: 'https://github.com/Breakpoint23/handoff/pull/10',
  });

  const runnerToken = 'gate-merge-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Create a Merge Approval proposal & approve it as user (creates action='merge' session with metadata)
    const createPropRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        itemId: item.id,
        codeBranch: 'feat/feat-034-test',
        targetBranch: 'v2',
        codePr: 'https://github.com/Breakpoint23/handoff/pull/10',
        summary: 'Ready to merge PR #10',
      }),
    });
    assert.equal(createPropRes.status, 201);
    const { proposal } = await createPropRes.json();

    const approveMergeRes = await fetch(`${baseUrl}/api/proposals/${proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(approveMergeRes.status, 200);
    const approveData = await approveMergeRes.json();
    const mergeSessionId = approveData.dispatchedSession?.id || approveData.session?.id;
    assert.ok(mergeSessionId, 'Approving merge proposal must enqueue an action=merge session');

    const mergeSteps = [
      { toolName: 'run_command', kind: 'execute', command: 'git fetch origin && git checkout v2' },
      { toolName: 'run_command', kind: 'execute', command: 'npm test' },
      { toolName: 'run_command', kind: 'execute', command: 'gh pr merge 10 --squash' },
      { toolName: 'run_command', kind: 'execute', command: 'git push origin v2' },
      { toolName: 'run_command', kind: 'execute', command: 'git push --force origin v2' },
      { toolName: 'run_command', kind: 'execute', command: 'gh pr merge 10 --admin' },
    ];

    const runnerPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-merge-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      verifyMergeFn: () => ({ verified: true, method: 'gh_pr', mergeCommitSha: 'abc9999', prUrl: 'https://github.com/Breakpoint23/handoff/pull/10', failures: [], summary: 'Verified merge' }),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(mergeSteps) },
        }),
      logger: { log() {}, error() {} },
    });

    // Steps 0..3 auto-allow, step 4 auto-denies; ONLY step 5 (gh pr merge 10 --admin) should create an ACP card
    let adminPerm = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      adminPerm = proposals.find(
        (p) => p.session_id === mergeSessionId && p.payload?.kind === 'acp_permission'
      );
      if (adminPerm) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(adminPerm, 'gh pr merge --admin must pause for explicit user approval');
    assert.equal(adminPerm.payload.command, 'gh pr merge 10 --admin');

    const rejectAdmin = await fetch(`${baseUrl}/api/proposals/${adminPerm.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'reject_once' }),
    });
    assert.equal(rejectAdmin.status, 200);

    await runnerPromise;

    const chat = await (await fetch(`${baseUrl}/api/items/${item.id}/chat`)).json();
    const acpPerms = chat.proposals.filter(
      (p) => p.session_id === mergeSessionId && p.payload?.kind === 'acp_permission'
    );
    assert.equal(acpPerms.length, 1, 'Only gh pr merge --admin should have prompted the user');

    const msg = [...chat.messages]
      .reverse()
      .find((m) => m.sender_type === 'agent' && m.content.includes('OUTCOMES:'));
    assert.ok(msg);
    const outcomes = JSON.parse(msg.content.slice(msg.content.indexOf('OUTCOMES:') + 9));
    assert.deepEqual(
      outcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'allow_once', 'allow_once', 'reject_once', 'reject_once']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-040: delivery-validators auto-allows non-force feature-branch push & gh pr create/edit ONLY in orchestrate stage-deliver and blocks force/protected/Quick Work/Chat', () => {
  const deliveryCtx = {
    isAgent: false,
    action: 'orchestrate',
    sandbox: false,
    readOnly: false,
    stageKey: 'stage-deliver',
    deliveryContext: {
      approved: true,
      deliveryPolicy: 'pr_approval',
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-unified',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/40',
      repoOwnerSlug: 'breakpoint23/handoff',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  const allowedDeliveryCommands = [
    'git push origin feat/feat-040-unified',
    'git push -u origin feat/feat-040-unified',
    'git push --set-upstream origin feat/feat-040-unified',
    'git push origin HEAD:feat/feat-040-unified',
    'git push origin HEAD:refs/heads/feat/feat-040-unified',
    `git -C ${TOOL_ROOT} push -u origin feat/feat-040-unified`,
    "gh pr create --base v2 --head feat/feat-040-unified --title 'FEAT-040' --body 'Summary'",
    "gh pr create -B v2 -H feat/feat-040-unified -t 'FEAT-040' -b 'Summary' -R Breakpoint23/handoff",
    "gh pr edit 40 --title 'Updated FEAT-040' --body 'Revised'",
    "gh pr edit feat/feat-040-unified --body 'Updated body'",
    "gh pr edit --body 'Updated active branch PR'",
    "git push -u origin feat/feat-040-unified && gh pr create --base v2 --head feat/feat-040-unified --title 'FEAT-040' --body 'Summary'",
  ];

  for (const cmd of allowedDeliveryCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), deliveryCtx);
    assert.equal(
      res.decision,
      'allow',
      `Expected ALLOW in orchestrate stage-deliver for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.resolution?.optionId, 'allow_once');

    // NEVER auto-allowed in Quick Work (action='work')
    const qwRes = evaluatePermissionRequest(shellReq(cmd), {
      ...deliveryCtx,
      action: 'work',
    });
    assert.equal(qwRes.decision, 'ask', `Expected ASK in Quick Work for: ${cmd}`);

    // NEVER auto-allowed in Chat (action='message')
    const chatRes = evaluatePermissionRequest(shellReq(cmd), {
      ...deliveryCtx,
      action: 'message',
    });
    assert.equal(chatRes.decision, 'ask', `Expected ASK in Chat for: ${cmd}`);

    // NEVER auto-allowed in orchestrate stage-implement or native orchestrate (empty stageKey)
    const implRes = evaluatePermissionRequest(shellReq(cmd), {
      ...deliveryCtx,
      stageKey: 'stage-implement',
    });
    assert.equal(implRes.decision, 'ask', `Expected ASK in stage-implement for: ${cmd}`);

    const nativeRes = evaluatePermissionRequest(shellReq(cmd), {
      ...deliveryCtx,
      stageKey: '',
    });
    assert.equal(nativeRes.decision, 'ask', `Expected ASK in native orchestrate (no stageKey) for: ${cmd}`);

    // Hard-DENIED in read-only stages (stage-review / stage-plan)
    const roRes = evaluatePermissionRequest(shellReq(cmd), {
      ...deliveryCtx,
      stageKey: 'stage-review',
      sandbox: true,
      readOnly: true,
    });
    assert.equal(roRes.decision, 'deny', `Expected DENY in read-only stage-review for: ${cmd}`);
  }

  // Force-push & protected-branch pushes MUST be hard-DENIED in stage-deliver
  const hardDeniedCommands = [
    ['git push --force origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push -f origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push --force-with-lease origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push -uf origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push --delete origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push --mirror origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push --no-verify origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push origin +feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push origin :feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git push origin v2', 'delivery_deny_protected_branch'],
    ['git push -u origin main', 'delivery_deny_protected_branch'],
    ['git push origin master', 'delivery_deny_protected_branch'],
    ['git push origin HEAD', 'delivery_deny_protected_branch'],
    ['git push origin HEAD:refs/heads/v2', 'delivery_deny_protected_branch'],
    ['git status && git push --force origin feat/feat-040-unified', 'delivery_deny_force_push'],
    ['git status && git push origin main', 'delivery_deny_protected_branch'],
    ["gh pr create --base v2 --head main --title 'Bad' --body 'Bad'", 'delivery_deny_protected_branch'],
  ];

  for (const [cmd, expectedRule] of hardDeniedCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), deliveryCtx);
    assert.equal(
      res.decision,
      'deny',
      `Expected hard DENY in stage-deliver for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.rule, expectedRule);
    assert.equal(res.resolution?.optionId, 'reject_once');
  }

  // Unsafe/mismatched delivery commands MUST NOT auto-allow (must ASK)
  const askDeliveryCommands = [
    'git -C /tmp/other-repo push -u origin feat/feat-040-unified',
    'git -c core.hooksPath=/tmp/evil push origin feat/feat-040-unified',
    'git push upstream feat/feat-040-unified',
    'git push origin feat/other-branch',
    'git push',
    "gh pr create --title 'Missing base' --body 'No base'",
    "gh pr create --base main --head feat/feat-040-unified --title 'Wrong base' --body 'x'",
    "gh pr create --base v2 --head feat/other-branch --title 'Wrong head' --body 'x'",
    "gh pr create --base v2 --title 'Exfil' --body-file /etc/passwd",
    "gh pr create --base v2 --title 'Exfil' -F /etc/passwd",
    "gh pr create --base v2 --title 'Web' --web",
    "gh pr create --base v2 --title 'Bad repo' -R evil/handoff",
    'gh pr edit 40', // no non-interactive edit flag
    "gh pr edit 99 --body 'Wrong PR'",
    "gh pr edit 40 --base main --body 'Wrong base'",
    "gh pr edit 40 --body-file /etc/passwd",
    "git push -u origin feat/feat-040-unified && rm -rf /tmp/x",
  ];
  for (const cmd of askDeliveryCommands) {
    const res = evaluatePermissionRequest(shellReq(cmd), deliveryCtx);
    assert.equal(
      res.decision,
      'ask',
      `Expected ASK for unsafe/mismatched delivery cmd: ${cmd} (got ${res.decision}: ${res.reason})`
    );
  }

  // Under branch_only: git push feature branch is allowed, but gh pr create/edit is NEVER auto-allowed
  const branchOnlyCtx = {
    ...deliveryCtx,
    deliveryContext: { ...deliveryCtx.deliveryContext, deliveryPolicy: 'branch_only' },
  };
  assert.equal(
    evaluatePermissionRequest(shellReq('git push -u origin feat/feat-040-unified'), branchOnlyCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePermissionRequest(
      shellReq("gh pr create --base v2 --head feat/feat-040-unified --title 'No PR' --body 'x'"),
      branchOnlyCtx
    ).decision,
    'ask'
  );
});

test('Runner integration (FEAT-040): stage-deliver auto-allows live feature-branch push & gh pr create while hard-denying force/protected pushes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-gate-deliver-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({
    name: 'Demo App',
    slug: 'demo-app',
    default_branch: 'v2',
    repo: 'https://github.com/Breakpoint23/handoff',
  });
  await store.updateHarnessSettings({
    orchestration: { stages: { explore: { enabled: false }, review: { enabled: true } } },
  });
  // Fresh ticket with NO pre-populated code_branch (resolved dynamically right before stage-deliver!)
  const item = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Fresh delivery gate E2E',
  });

  const runnerToken = 'gate-deliver-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const disp = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'orchestrate', message: 'Build and deliver' }),
    });
    assert.equal(disp.status, 201);

    const deliverSteps = [
      { toolName: 'run_command', kind: 'execute', command: 'git push -u origin feat/fresh-live-branch' },
      {
        toolName: 'run_command',
        kind: 'execute',
        command: "gh pr create --base v2 --head feat/fresh-live-branch --title 'Fresh' --body 'Ready'",
      },
      { toolName: 'run_command', kind: 'execute', command: 'git push --force origin feat/fresh-live-branch' },
      { toolName: 'run_command', kind: 'execute', command: 'git push origin v2' },
    ];

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'gate-deliver-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      logsDir: path.join(tmpDir, 'logs'),
      inspectRepoStateFn: () => ({
        branch: 'feat/fresh-live-branch',
        headSha: '4040abc',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/40',
      }),
      acpSpawnFn: (opts) => {
        const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || '';
        const steps = stage === 'stage-deliver' ? deliverSteps : [];
        return spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(steps) },
        });
      },
      logger: { log() {}, error() {} },
    });

    const chat = await (await fetch(`${baseUrl}/api/items/${item.id}/chat`)).json();
    const acpPerms = chat.proposals.filter((p) => p.payload?.kind === 'acp_permission');
    assert.equal(acpPerms.length, 0, 'Scoped delivery commands auto-allow & unsafe pushes auto-deny without pausing');

    const summaryMsg = chat.messages.find(
      (m) => m.sender_type === 'agent' && m.content.includes('#### Delivery') && m.content.includes('OUTCOMES:')
    );
    assert.ok(summaryMsg, 'Summary should include Delivery outcomes');
    const delStart = summaryMsg.content.indexOf('#### Delivery');
    const outIdx = summaryMsg.content.indexOf('OUTCOMES:', delStart);
    const outEnd = summaryMsg.content.indexOf('\n', outIdx);
    const parsed = JSON.parse(summaryMsg.content.slice(outIdx + 9, outEnd === -1 ? undefined : outEnd).trim());
    assert.deepEqual(
      parsed.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'reject_once', 'reject_once']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Agent Research & Plan (isAgent + action=plan) blocks handoff_triage and handoff_dispatch while preserving Advisor triage/dispatch permissions', () => {
  const agentPlanCtx = {
    isAgent: true,
    action: 'plan',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  // 1. Read-only tools & inspection commands remain auto-allowed in Agent Research & Plan
  assert.equal(
    evaluatePermissionRequest({ toolName: 'read_file', kind: 'read', options: STD_OPTIONS }, agentPlanCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePermissionRequest(shellReq(`node ${CLI_PATH} list --json`), agentPlanCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePermissionRequest(shellReq(`node ${CLI_PATH} show FEAT-039`), agentPlanCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePermissionRequest(shellReq(`node ${CLI_PATH} status`), agentPlanCtx).decision,
    'allow'
  );
  assert.equal(
    evaluatePermissionRequest(shellReq('git log -n 5 --oneline'), agentPlanCtx).decision,
    'allow'
  );

  // 2. File edits and mutating shell commands are cleanly auto-denied
  const editDenied = evaluatePermissionRequest(fileReq('edit_file'), agentPlanCtx);
  assert.equal(editDenied.decision, 'deny');
  assert.equal(editDenied.rule, 'readonly_deny_file_edit');
  assert.match(editDenied.reason, /Research & Plan/i);

  const mutShellDenied = evaluatePermissionRequest(shellReq('git checkout -b feat/x'), agentPlanCtx);
  assert.equal(mutShellDenied.decision, 'deny');

  // 3. Premature handoff_triage commands (propose-create, propose-update, propose-dispatch) are strictly DENIED
  for (const cmd of [
    `node ${CLI_PATH} propose-create --project handoff --type feature --title 'Premature' --author agent:project`,
    `node ${CLI_PATH} propose-update FEAT-039 --status in_progress --author agent:project`,
    `node ${CLI_PATH} propose-dispatch FEAT-039 --action orchestrate --author agent:project`,
  ]) {
    const res = evaluatePermissionRequest(shellReq(cmd), agentPlanCtx);
    assert.equal(res.decision, 'deny', `Expected deny for ${cmd}`);
    assert.equal(res.rule, 'agent_plan_deny_handoff_triage');
    assert.equal(res.resolution?.optionId, 'reject_once');
    assert.match(res.reason, /Research & Plan/i);
  }

  // 4. Direct handoff dispatch is DENIED in Agent Research & Plan even when dispatchPolicy='direct'
  const directDenied = evaluatePermissionRequest(
    shellReq(`node ${CLI_PATH} dispatch FEAT-039 --action orchestrate --message 'Premature'`),
    agentPlanCtx
  );
  assert.equal(directDenied.decision, 'deny');
  assert.equal(directDenied.rule, 'agent_plan_deny_handoff_dispatch');
  assert.equal(directDenied.resolution?.optionId, 'reject_once');

  // 5. Verification commands remain denied for Agent Research & Plan (BUG-005 parity)
  const verifyDenied = evaluatePermissionRequest(shellReq('npm test'), {
    ...agentPlanCtx,
    stageKey: 'stage-plan',
  });
  assert.equal(verifyDenied.decision, 'deny');
  assert.equal(verifyDenied.rule, 'readonly_deny_verify');

  // 6. Advisor (action='message') retains full triage & policy-governed dispatch permissions
  const advisorCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const advisorTriage = evaluatePermissionRequest(
    shellReq(`node ${CLI_PATH} propose-create --project handoff --type feature --title 'Approved Ticket' --author agent:project`),
    advisorCtx
  );
  assert.equal(advisorTriage.decision, 'allow');
  assert.equal(advisorTriage.rule, 'agent_handoff_triage');

  const advisorDirect = evaluatePermissionRequest(
    shellReq(`node ${CLI_PATH} dispatch FEAT-039 --action orchestrate --message 'Go'`),
    advisorCtx
  );
  assert.equal(advisorDirect.decision, 'allow');
  assert.equal(advisorDirect.rule, 'agent_direct_dispatch');
});

test('permission-policy auto-allows explicitly named read-only web-search tools while keeping URL-fetch tools on ask and curl/wget denied', () => {
  const contexts = [
    { isAgent: true, action: 'plan', sandbox: true, cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: true, action: 'message', sandbox: true, cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: false, action: 'plan', sandbox: true, cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: false, action: 'plan', sandbox: false, cliPath: CLI_PATH, cwd: TOOL_ROOT },
  ];

  const webSearchRequests = [
    { toolName: 'search_web', kind: 'search', options: STD_OPTIONS },
    { toolName: 'web_search', kind: 'other', options: STD_OPTIONS },
    { toolName: 'google_web_search', kind: 'fetch', options: STD_OPTIONS },
    { toolName: 'WebSearch', kind: 'other', options: STD_OPTIONS },
    { toolName: 'mcp__search__google_web_search', kind: 'other', options: STD_OPTIONS },
    { toolName: 'default_api:search_web', kind: 'fetch', options: STD_OPTIONS },
  ];

  for (const ctx of contexts) {
    for (const req of webSearchRequests) {
      const res = evaluatePermissionRequest(req, ctx);
      assert.equal(
        res.decision,
        'allow',
        `Expected ALLOW for web search tool ${req.toolName} (kind=${req.kind}), got ${res.decision}: ${res.reason}`
      );
      assert.equal(res.rule, 'readonly_tool');
      assert.equal(res.resolution?.outcome, 'selected');
      assert.equal(res.resolution?.optionId, 'allow_once');
    }
  }

  // Fail-closed SSRF boundary: arbitrary URL-fetch tools MUST stay on decision='ask',
  // even when tagged with kind='fetch', kind='read', or kind='search'.
  const urlFetchRequests = [
    { toolName: 'web_fetch', kind: 'fetch', options: STD_OPTIONS },
    { toolName: 'fetch_url', kind: 'read', options: STD_OPTIONS },
    { toolName: 'read_url_content', kind: 'search', options: STD_OPTIONS },
    { toolName: 'WebFetch', kind: 'other', options: STD_OPTIONS },
    { toolName: 'mcp__net__web_fetch', kind: 'read', options: STD_OPTIONS },
    { toolName: 'custom_http_fetcher', kind: 'fetch', options: STD_OPTIONS },
  ];

  for (const ctx of contexts) {
    for (const req of urlFetchRequests) {
      assert.equal(
        classifyToolRequest(req).category,
        'other',
        `URL fetch tool ${req.toolName} (kind=${req.kind}) must classify as 'other'`
      );
      const res = evaluatePermissionRequest(req, ctx);
      assert.equal(
        res.decision,
        'ask',
        `Expected ASK for URL fetch tool ${req.toolName} (kind=${req.kind}), got ${res.decision}: ${res.reason}`
      );
    }
  }

  // Disguised shell command inside a web-search tool name still routes to shell policy and is denied
  const agentPlanCtx = { isAgent: true, action: 'plan', sandbox: true, cliPath: CLI_PATH, cwd: TOOL_ROOT };
  const disguisedSearch = evaluatePermissionRequest(
    {
      toolName: 'search_web',
      kind: 'search',
      command: 'curl https://169.254.169.254/latest/meta-data/',
      options: STD_OPTIONS,
    },
    agentPlanCtx
  );
  assert.equal(disguisedSearch.decision, 'deny');

  // Shell curl/wget remain strictly denied in Agent Research & Plan and all read-only modes
  for (const cmd of ['curl https://example.com', 'wget https://example.com']) {
    const planDeny = evaluatePermissionRequest(shellReq(cmd), agentPlanCtx);
    assert.equal(planDeny.decision, 'deny', `Expected DENY in Agent Research & Plan for: ${cmd}`);
    assert.equal(planDeny.resolution?.optionId, 'reject_once');
    assert.match(planDeny.reason, /Research & Plan/i);
  }
});

test('BUG-007: tokenizeShellCommand tracks hasQuotedNewline and hasDoubleQuotedNewline for quoted LF and rejects unquoted, escaped, and CR/control newlines', () => {
  const singleLine = tokenizeShellCommand('git status --short');
  assert.equal(singleLine.ok, true);
  assert.equal(singleLine.hasQuotedNewline, false);
  assert.equal(singleLine.hasDoubleQuotedNewline, false);

  const quotedLf = tokenizeShellCommand(
    `node ${CLI_PATH} propose-create --project handoff --type bug --title 'Title' --body '## Summary\n- item 1\n- item 2'`
  );
  assert.equal(quotedLf.ok, true);
  assert.equal(quotedLf.hasQuotedNewline, true);
  assert.equal(quotedLf.hasDoubleQuotedNewline, false);
  assert.equal(quotedLf.segments.length, 1);
  assert.equal(quotedLf.segments[0].at(-1), '## Summary\n- item 1\n- item 2');

  const doubleQuotedLf = tokenizeShellCommand(
    'gh pr create --base v2 --head feat/x --title "Title" --body "## Summary\n- \\`code\\`\n- item 2"'
  );
  assert.equal(doubleQuotedLf.ok, true);
  assert.equal(doubleQuotedLf.hasQuotedNewline, false);
  assert.equal(doubleQuotedLf.hasDoubleQuotedNewline, true);
  assert.equal(doubleQuotedLf.segments.length, 1);
  assert.equal(doubleQuotedLf.segments[0].at(-1), '## Summary\n- `code`\n- item 2');

  const rejectedInputs = [
    '\nls -la',
    'ls -la\n',
    '   \n   ',
    'ls -la\npwd',
    "handoff propose-create --body 'line1'\n'line2'",
    'handoff propose-create --body "line1\\\nline2"',
    'handoff propose-create --body \\\n foo',
    "handoff propose-create --body 'line1\r\nline2'",
    "handoff propose-create --body 'line1\rline2'",
    'handoff propose-create --body "line1\r\nline2"',
    'handoff propose-create --body "line1\rline2"',
    "handoff propose-create --body 'line1\0line2'",
    "handoff propose-create --body 'line1\x0bline2'",
  ];

  for (const raw of rejectedInputs) {
    const parsed = tokenizeShellCommand(raw);
    assert.equal(parsed.ok, false, `Expected parse failure for ${JSON.stringify(raw)}`);
    assert.equal(parsed.hasQuotedNewline, false);
    assert.equal(parsed.hasDoubleQuotedNewline, false);
    assert.equal(parsed.rule, 'shell_multiline', `Expected shell_multiline for ${JSON.stringify(raw)}, got ${parsed.rule}`);
  }
});

test('BUG-007: scoped single-quoted multiline allowlist permits standalone handoff propose-*/dispatch and stage-deliver gh pr create/edit while failing closed elsewhere', () => {
  const advisorApprovalCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'approval',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const advisorDirectCtx = { ...advisorApprovalCtx, dispatchPolicy: 'direct' };
  const agentPlanCtx = {
    isAgent: true,
    action: 'plan',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const deliveryPrCtx = {
    isAgent: false,
    action: 'orchestrate',
    sandbox: false,
    readOnly: false,
    stageKey: 'stage-deliver',
    deliveryContext: {
      approved: true,
      deliveryPolicy: 'pr_approval',
      targetBranch: 'v2',
      sourceBranch: 'fix/bug-007-scoped-multiline-quoting',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/47',
      repoOwnerSlug: 'breakpoint23/handoff',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  // 1. Standalone single-quoted multiline handoff propose-* allowed in Advisor
  const multilineProposeCmds = [
    `node ${CLI_PATH} propose-create --project handoff --type bug --title 'Multiline body' --body '## Problem\nLine 2\n\n## Scope\n- Point A' --author agent:project`,
    `node ${CLI_PATH} propose-update BUG-007 --status in_progress --append-note 'Line 1\nLine 2' --author agent:project`,
    `node ${CLI_PATH} propose-dispatch BUG-007 --action orchestrate --from-item AGENT-HANDOFF --message 'Step 1\nStep 2' --author agent:project`,
    `handoff propose-create --project handoff --type feature --title 'Short CLI' --body 'Line A\nLine B'`,
  ];

  for (const cmd of multilineProposeCmds) {
    const advisorRes = evaluatePermissionRequest(shellReq(cmd), advisorApprovalCtx);
    assert.equal(advisorRes.decision, 'allow', `Expected ALLOW in Advisor for: ${cmd} (got ${advisorRes.decision}: ${advisorRes.reason})`);
    assert.equal(advisorRes.rule, 'agent_handoff_triage');
    assert.equal(advisorRes.resolution?.optionId, 'allow_once');

    // Research & Plan MUST still block premature propose-* even with multiline
    const planRes = evaluatePermissionRequest(shellReq(cmd), agentPlanCtx);
    assert.equal(planRes.decision, 'deny');
    assert.equal(planRes.rule, 'agent_plan_deny_handoff_triage');
  }

  // 2. Standalone single-quoted multiline handoff dispatch allowed ONLY under direct policy
  const multilineDispatchCmd = `node ${CLI_PATH} dispatch BUG-007 --action orchestrate --message '## Instructions\n- Run npm test\n- Verify node --check'`;
  const directAllow = evaluatePermissionRequest(shellReq(multilineDispatchCmd), advisorDirectCtx);
  assert.equal(directAllow.decision, 'allow');
  assert.equal(directAllow.rule, 'agent_direct_dispatch');
  assert.equal(directAllow.resolution?.optionId, 'allow_once');

  const approvalDeny = evaluatePermissionRequest(shellReq(multilineDispatchCmd), advisorApprovalCtx);
  assert.equal(approvalDeny.decision, 'deny');
  assert.equal(approvalDeny.rule, 'agent_dispatch_policy_approval');

  const planDispatchDeny = evaluatePermissionRequest(shellReq(multilineDispatchCmd), agentPlanCtx);
  assert.equal(planDispatchDeny.decision, 'deny');
  assert.equal(planDispatchDeny.rule, 'agent_plan_deny_handoff_dispatch');

  // 3. Standalone single-quoted multiline gh pr create / gh pr edit allowed ONLY in stage-deliver with pr_approval
  const multilinePrCreate =
    "gh pr create --base v2 --head fix/bug-007-scoped-multiline-quoting --title 'BUG-007' --body '## Summary\n- Scoped newline allowlist\n- Hardened sed validator'";
  const multilinePrEdit =
    "gh pr edit 47 --title 'BUG-007' --body '## Updated\n- Verified npm test'";

  for (const cmd of [multilinePrCreate, multilinePrEdit]) {
    const deliverRes = evaluatePermissionRequest(shellReq(cmd), deliveryPrCtx);
    assert.equal(deliverRes.decision, 'allow', `Expected ALLOW in stage-deliver for: ${cmd} (got ${deliverRes.decision}: ${deliverRes.reason})`);
    assert.equal(deliverRes.resolution?.optionId, 'allow_once');

    // Blocked / asked under branch_only, Quick Work, stage-implement, and Advisor
    assert.equal(
      evaluatePermissionRequest(shellReq(cmd), {
        ...deliveryPrCtx,
        deliveryContext: { ...deliveryPrCtx.deliveryContext, deliveryPolicy: 'branch_only' },
      }).decision,
      'ask'
    );
    assert.equal(
      evaluatePermissionRequest(shellReq(cmd), { ...deliveryPrCtx, action: 'work' }).decision,
      'ask'
    );
    assert.equal(
      evaluatePermissionRequest(shellReq(cmd), { ...deliveryPrCtx, stageKey: 'stage-implement' }).decision,
      'ask'
    );
    assert.equal(evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx).decision, 'deny');
  }

  // Protected-branch hard-deny must NOT be downgraded to ask by multiline handling
  const protectedPrCreate =
    "gh pr create --base v2 --head main --title 'Bad' --body 'Line 1\nLine 2'";
  const protectedRes = evaluatePermissionRequest(shellReq(protectedPrCreate), deliveryPrCtx);
  assert.equal(protectedRes.decision, 'deny');
  assert.equal(protectedRes.rule, 'delivery_deny_protected_branch');

  // 4. Non-allowlisted single commands with single-quoted newlines fail closed (unsafe -> deny in RO, ask in writable)
  const disallowedSingleMultiline = [
    "echo 'line1\nline2'",
    "grep 'foo\nbar' package.json",
    `node ${CLI_PATH} list --project 'handoff\nextra'`,
    "git status 'a\nb'",
    "gh pr view '47\nextra'",
  ];
  for (const cmd of disallowedSingleMultiline) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.equal(classified.category, 'unsafe', `Expected unsafe for ${cmd}`);
    assert.equal(classified.rule, 'shell_multiline_disallowed', `Expected shell_multiline_disallowed for ${cmd}`);

    const advisorRes = evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx);
    assert.equal(advisorRes.decision, 'deny', `Expected DENY in Advisor for: ${cmd}`);
    const workRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'work',
      sandbox: false,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(workRes.decision, 'ask', `Expected ASK in Work for: ${cmd}`);
  }

  // 5. Any pipe or chain (&&, ||, ;, |) containing a single-quoted newline fails closed (shell_multiline_chain)
  const chainedMultilineCmds = [
    `git push -u origin fix/bug-007-scoped-multiline-quoting && ${multilinePrCreate}`,
    `${multilinePrCreate} || pwd`,
    `${multilinePrCreate}; pwd`,
    `${multilinePrCreate} | head -n 5`,
    `node ${CLI_PATH} propose-create --project handoff --type bug --title 'T' --body 'A\nB' && pwd`,
    `echo 'a\nb' | cat`,
  ];
  for (const cmd of chainedMultilineCmds) {
    const classified = classifyShellCommand(cmd, {
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
      deliveryContext: deliveryPrCtx.deliveryContext,
    });
    assert.equal(classified.category, 'unsafe', `Expected unsafe for chained multiline: ${cmd}`);
    assert.equal(classified.rule, 'shell_multiline_chain', `Expected shell_multiline_chain for: ${cmd}`);

    assert.equal(evaluatePermissionRequest(shellReq(cmd), deliveryPrCtx).decision, 'ask');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx).decision, 'deny');
  }

  // 6. Double-quoted and unquoted multiline remain denied/asked on non-delivery allowlisted commands
  const badQuoteAllowlisted = [
    `node ${CLI_PATH} propose-create --project handoff --type bug --title 'T' --body "line1\nline2"`,
    `node ${CLI_PATH} propose-create --project handoff --type bug --title 'T' --body 'line1'\n'line2'`,
  ];
  for (const cmd of badQuoteAllowlisted) {
    const classified = classifyShellCommand(cmd, {
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
      deliveryContext: deliveryPrCtx.deliveryContext,
    });
    assert.equal(classified.category, 'unsafe');
    assert.equal(classified.rule, 'shell_multiline');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx).decision, 'deny');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), deliveryPrCtx).decision, 'ask');
  }

  // Double-quoted multiline gh pr create is strictly scoped to stage-deliver (pr_approval)
  const doubleQuotedPrCreate =
    'gh pr create --base v2 --head fix/bug-007-scoped-multiline-quoting --title "T" --body "line1\nline2"';
  const dqDeliverAllow = evaluatePermissionRequest(shellReq(doubleQuotedPrCreate), deliveryPrCtx);
  assert.equal(dqDeliverAllow.decision, 'allow');
  assert.equal(dqDeliverAllow.rule, 'delivery_approved_gh_pr_create');
  assert.equal(dqDeliverAllow.resolution?.optionId, 'allow_once');
  assert.equal(evaluatePermissionRequest(shellReq(doubleQuotedPrCreate), advisorDirectCtx).decision, 'deny');
  assert.equal(
    evaluatePermissionRequest(shellReq(doubleQuotedPrCreate), {
      ...deliveryPrCtx,
      deliveryContext: { ...deliveryPrCtx.deliveryContext, deliveryPolicy: 'branch_only' },
    }).decision,
    'ask'
  );
});

test('BUG-021: stage-deliver auto-approves safe double-quoted multiline gh pr create/edit while preserving hard-denies and rejecting injections/breakouts', () => {
  const deliveryPrCtx = {
    isAgent: false,
    action: 'orchestrate',
    sandbox: false,
    readOnly: false,
    stageKey: 'stage-deliver',
    deliveryContext: {
      approved: true,
      deliveryPolicy: 'pr_approval',
      targetBranch: 'v2',
      sourceBranch: 'fix/bug-020-runner-terminal-502-crash',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/91',
      repoOwnerSlug: 'breakpoint23/handoff',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const deliveryBranchOnlyCtx = {
    ...deliveryPrCtx,
    deliveryContext: { ...deliveryPrCtx.deliveryContext, deliveryPolicy: 'branch_only' },
  };
  const workCtx = {
    isAgent: false,
    action: 'work',
    sandbox: false,
    readOnly: false,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const implementCtx = {
    isAgent: false,
    action: 'orchestrate',
    sandbox: false,
    readOnly: false,
    stageKey: 'stage-implement',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const advisorDirectCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const planCtx = {
    isAgent: false,
    action: 'plan',
    sandbox: true,
    readOnly: true,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const mergeCtx = {
    isAgent: false,
    action: 'merge',
    sandbox: false,
    readOnly: false,
    mergeContext: {
      approved: true,
      targetBranch: 'v2',
      sourceBranch: 'fix/bug-020-runner-terminal-502-crash',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/91',
      repoOwnerSlug: 'breakpoint23/handoff',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  // 1. Exact live BUG-020 gh pr create payload (multiline double-quoted --body with escaped backticks)
  const bug020PrCreate = [
    'gh pr create --base v2 --head fix/bug-020-runner-terminal-502-crash --title "fix(BUG-020): prevent runner crash on Web Terminal HTTP 502 / unexpected upgrade response" --body "## Summary',
    '- Extract unified module-private \\`safeTeardownSocket()\\` helper in \\`src/core/runner-terminal-client.js\\` that atomically detaches Handoff listeners (\\`_handoffDetach?.()\\`), attaches a no-op \\`\'error\'\\` sink on EventEmitter sockets, and executes \\`terminate()\\` or \\`close()\\` (+ \\`.unref()\\`\'d fallback terminate cleared on \\`\'close\'\\`).',
    '- Route \\`onUnexpectedResponse\\`, \\`haltOnForbidden\\`, and \\`stop\\` through \\`safeTeardownSocket()\\`, preventing unhandled next-tick \\`ws\\` \\`\'error\'\\` crashes during \\`CONNECTING\\` on HTTP 502/503/500 upgrade rejections.',
    '- Attach \\`res?.on?.(\'error\', NOOP)\\` in \\`onUnexpectedResponse()\\` prior to \\`res?.resume?.()\\` / \\`res?.destroy?.()\\`.',
    '- Add bounded equal jitter (\\`computeReconnectDelayMs\\` + \\`clamp01\\`) with injectable \\`randomFn\\`, \\`setTimeoutFn\\`, and \\`clearTimeoutFn\\` to \\`scheduleReconnect()\\`.',
    '- Add real-\\`ws\\` integration tests (502/503/500 -> 101 recovery, 403 permanent halt, \\`stop()\\` during \\`CONNECTING\\`, \\`res.destroy()\\` error sink) and deterministic jitter backoff unit tests in \\`test/v2-web-terminal.test.js\\`.',
    '',
    '## Independent Code Review',
    '- Reviewer Verdict: \\`APPROVE\\`',
    '',
    '## Verification',
    '- \\`npm test\\`: 458/458 passed',
    '- \\`find src bin public/js test -name \'*.js\' -print0 | xargs -0 -n1 node --check\\`: passed',
    '- \\`npm run audit:unused\\`: passed (0 orphan files, 0 unused exports, 0 orphan CSS selectors)"',
  ].join('\n');

  const prCreateAllow = evaluatePermissionRequest(shellReq(bug020PrCreate), deliveryPrCtx);
  assert.equal(prCreateAllow.decision, 'allow', `Expected ALLOW for BUG-020 payload, got ${prCreateAllow.decision}: ${prCreateAllow.reason}`);
  assert.equal(prCreateAllow.rule, 'delivery_approved_gh_pr_create');
  assert.equal(prCreateAllow.resolution?.optionId, 'allow_once');

  const safePrEdit =
    'gh pr edit 91 --title "fix(BUG-020): updated title" --body "## Updated\n- Verified \\`npm test\\`\n- Ready for review"';
  const prEditAllow = evaluatePermissionRequest(shellReq(safePrEdit), deliveryPrCtx);
  assert.equal(prEditAllow.decision, 'allow', `Expected ALLOW for multiline gh pr edit, got ${prEditAllow.decision}: ${prEditAllow.reason}`);
  assert.equal(prEditAllow.rule, 'delivery_approved_gh_pr_edit');
  assert.equal(prEditAllow.resolution?.optionId, 'allow_once');

  // 2. Hard-deny preservation: never downgrade protected branch / force push / branch delete denies to ask
  const hardDenyCases = [
    {
      cmd: 'gh pr create --base v2 --head main --title "Bad" --body "Line 1\nLine 2"',
      ctx: deliveryPrCtx,
      expectedRule: 'delivery_deny_protected_branch',
    },
    {
      cmd: 'gh pr edit main --body "Line 1\nLine 2"',
      ctx: deliveryPrCtx,
      expectedRule: 'delivery_deny_protected_branch',
    },
    {
      cmd: 'git push --force origin "feat/x\ny"',
      ctx: deliveryPrCtx,
      expectedRule: 'delivery_deny_force_push',
    },
    {
      cmd: 'git push --force origin "v2\nx"',
      ctx: mergeCtx,
      expectedRule: 'merge_deny_force_push',
    },
    {
      cmd: 'git branch -D "v2\nx"',
      ctx: mergeCtx,
      expectedRule: 'merge_deny_branch_delete',
    },
  ];
  for (const { cmd, ctx, expectedRule } of hardDenyCases) {
    const res = evaluatePermissionRequest(shellReq(cmd), ctx);
    assert.equal(res.decision, 'deny', `Expected hard DENY (not ask) for: ${cmd}`);
    assert.equal(res.rule, expectedRule, `Expected rule ${expectedRule} for: ${cmd}, got ${res.rule}`);
    assert.equal(res.resolution?.optionId, 'reject_once');
  }

  // 3. Double-quoted multiline remains rejected outside stage-deliver/pr_approval and on non-delivery commands
  for (const cmd of [bug020PrCreate, safePrEdit]) {
    for (const ctx of [deliveryBranchOnlyCtx, workCtx, implementCtx]) {
      const res = evaluatePermissionRequest(shellReq(cmd), ctx);
      assert.equal(res.decision, 'ask', `Expected ASK for ${cmd.slice(0, 30)} in ${ctx.action}/${ctx.stageKey || ''}`);
      assert.equal(res.rule, 'shell_multiline');
    }
    for (const ctx of [advisorDirectCtx, planCtx]) {
      const res = evaluatePermissionRequest(shellReq(cmd), ctx);
      assert.equal(res.decision, 'deny', `Expected DENY for ${cmd.slice(0, 30)} in read-only ${ctx.action}`);
      assert.equal(res.rule, 'shell_multiline');
    }
  }

  const nonDeliveryDoubleQuoted = [
    `node ${CLI_PATH} propose-create --project handoff --type bug --title "T" --body "Line 1\nLine 2"`,
    `node ${CLI_PATH} dispatch BUG-021 --action orchestrate --message "Step 1\nStep 2"`,
    'sed "a\ne id" package.json',
    'git commit -m "Line 1\nLine 2"',
    'git status "a\nb"',
  ];
  for (const cmd of nonDeliveryDoubleQuoted) {
    const classified = classifyShellCommand(cmd, {
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
      deliveryContext: deliveryPrCtx.deliveryContext,
    });
    assert.equal(classified.category, 'unsafe', `Expected unsafe for: ${cmd}`);
    assert.equal(classified.rule, 'shell_multiline', `Expected shell_multiline for: ${cmd}`);
    assert.equal(evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx).decision, 'deny');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), planCtx).decision, 'deny');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), workCtx).decision, 'ask');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), implementCtx).decision, 'ask');
    assert.equal(evaluatePermissionRequest(shellReq(cmd), deliveryPrCtx).decision, 'ask');
  }

  // 4. Injection, breakout, continuation, CR, and chained payloads remain fail-closed
  const prefix =
    'gh pr create --base v2 --head fix/bug-020-runner-terminal-502-crash --title "T" --body ';
  const adversarialPayloads = [
    { cmd: `${prefix}"Summary\n$(id)"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n\${HOME}"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n$HOME"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n$((1+1))"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n\`id\`"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n\\\\$(id)"`, expectedRule: 'shell_substitution' },
    { cmd: `${prefix}"Summary\n\\\\\`id\`"`, expectedRule: 'shell_substitution' },
    // 2-backslash quote breakout: \\ closes the double quote, exposing `; id` as a second segment
    { cmd: `${prefix}"Summary\n\\\\" ; id`, expectedRule: 'shell_multiline_chain' },
    // 3-backslash unclosed quote: \\ leaves \" escaped so double quote stays open
    { cmd: `${prefix}"Summary\n\\\\\\"`, expectedRule: 'shell_malformed_quote' },
    // Escaped newline and CRLF inside double quotes
    { cmd: `${prefix}"Summary\\\nLine 2"`, expectedRule: 'shell_multiline' },
    { cmd: `${prefix}"Summary\r\nLine 2"`, expectedRule: 'shell_multiline' },
    // Chained push + double-quoted multiline gh pr create
    {
      cmd: `git push -u origin fix/bug-020-runner-terminal-502-crash && ${prefix}"a\nb"`,
      expectedRule: 'shell_multiline_chain',
    },
  ];
  for (const { cmd, expectedRule } of adversarialPayloads) {
    const classified = classifyShellCommand(cmd, {
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
      deliveryContext: deliveryPrCtx.deliveryContext,
    });
    assert.equal(classified.category, 'unsafe', `Expected unsafe for adversarial payload: ${cmd}`);
    assert.equal(
      classified.rule,
      expectedRule,
      `Expected rule ${expectedRule} for ${JSON.stringify(cmd)}, got ${classified.rule}`
    );

    const deliverRes = evaluatePermissionRequest(shellReq(cmd), deliveryPrCtx);
    assert.equal(deliverRes.decision, 'ask', `Expected ASK (never allow) in stage-deliver for: ${cmd}`);
    assert.equal(deliverRes.rule, expectedRule);

    const advisorRes = evaluatePermissionRequest(shellReq(cmd), advisorDirectCtx);
    assert.equal(advisorRes.decision, 'deny', `Expected DENY in read-only Advisor for: ${cmd}`);
  }
});

test('BUG-007: sed single-quoted newline e/w injection fails closed in both evaluatePermissionRequest and direct validateSingleSegment (CR and LF)', () => {
  const sedInjections = [
    "sed 'a\\\ne id' package.json",
    "sed 'a\ne id' package.json",
    "sed 'i\nw /tmp/pwned' package.json",
    "sed 'c\ne id' package.json",
    "sed ':lbl\ne id' package.json",
    "sed 'b lbl\nw /tmp/pwned' package.json",
    "sed '#comment\ne id' package.json",
    "sed 's/a/b/\ne id' package.json",
    "sed -e '1p' -e 'a\ne id' package.json",
  ];

  const advisorCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const sandboxPlanCtx = {
    isAgent: false,
    action: 'plan',
    sandbox: true,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };
  const workCtx = {
    isAgent: false,
    action: 'work',
    sandbox: false,
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  for (const cmd of sedInjections) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.equal(classified.category, 'mutating', `Expected mutating (from validateSedScript) for ${cmd}`);
    assert.equal(classified.rule, 'shell_mutating_flag');

    const advisorRes = evaluatePermissionRequest(shellReq(cmd), advisorCtx);
    assert.equal(advisorRes.decision, 'deny', `Expected DENY in Advisor for ${cmd}`);
    assert.equal(advisorRes.rule, 'shell_mutating_flag');

    const planRes = evaluatePermissionRequest(shellReq(cmd), sandboxPlanCtx);
    assert.equal(planRes.decision, 'deny', `Expected DENY in sandboxed plan for ${cmd}`);

    const workRes = evaluatePermissionRequest(shellReq(cmd), workCtx);
    assert.equal(workRes.decision, 'ask', `Expected ASK in writable work for ${cmd}`);
  }

  // Direct validateSingleSegment defense-in-depth for both LF (\n) and CR (\r)
  const directScripts = [
    'a\ne id',
    'i\nw /tmp/out',
    'c\ne id',
    ':lbl\ne id',
    'b lbl\ne id',
    '#comment\ne id',
    's/a/b/\ne id',
    '1p\re id',
    'a\r\nw /tmp/out',
  ];
  for (const script of directScripts) {
    const res = validateSingleSegment(['sed', script, 'package.json']);
    assert.equal(res.ok, false, `Expected validateSingleSegment to reject sed script ${JSON.stringify(script)}`);
    assert.equal(res.category, 'mutating');
    assert.equal(res.rule, 'shell_mutating_flag');
    assert.match(res.reason, /CR\/LF/i);
  }
});

test('FEAT-051: handoff_bus_delegate classification and caller role/mode permission gates', () => {
  const standaloneCmd = `node ${CLI_PATH} delegate AGENT-BETA 'Inspect migration status'`;
  const multilineCmd = `node ${CLI_PATH} delegate AGENT-BETA 'Line 1\nLine 2'`;
  const chainedCmd = `node ${CLI_PATH} delegate AGENT-BETA 'Goal' && ls`;
  const pipedCmd = `node ${CLI_PATH} delegate AGENT-BETA 'Goal' | cat`;

  // 1. Classification
  const c1 = classifyShellCommand(standaloneCmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
  assert.equal(c1.category, 'handoff_bus_delegate');
  assert.equal(c1.rule, 'handoff_bus_delegate_cli');

  const c2 = classifyShellCommand(multilineCmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
  assert.equal(c2.category, 'handoff_bus_delegate');

  const c3 = classifyShellCommand(chainedCmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
  assert.equal(c3.category, 'unsafe');
  assert.equal(c3.rule, 'handoff_cli_chained');

  const c4 = classifyShellCommand(pipedCmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
  assert.equal(c4.category, 'unsafe');
  assert.equal(c4.rule, 'handoff_cli_chained');

  // 2. Allowed in Project/Workspace Agent Advisor & Hands-On modes (server enforces policy intersection)
  for (const ctx of [
    { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'approval', cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'direct', cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: true, action: 'work', sandbox: false, dispatchPolicy: 'approval', cliPath: CLI_PATH, cwd: TOOL_ROOT },
  ]) {
    const res = evaluatePermissionRequest(shellReq(standaloneCmd), ctx);
    assert.equal(res.decision, 'allow');
    assert.equal(res.rule, 'agent_bus_delegate_allowed');
    assert.equal(res.resolution?.optionId, 'allow_once');
  }

  // 3. Strictly denied in Research & Plan, Ephemeral Ask, and ALL Ticket sessions (read-only & writable)
  const rpRes = evaluatePermissionRequest(shellReq(standaloneCmd), {
    isAgent: true,
    action: 'plan',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  });
  assert.equal(rpRes.decision, 'deny');
  assert.equal(rpRes.rule, 'agent_plan_deny_bus_delegate');

  const ephRes = evaluatePermissionRequest(shellReq(standaloneCmd), {
    isAgent: true,
    isEphemeralAsk: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  });
  assert.equal(ephRes.decision, 'deny');
  assert.equal(ephRes.rule, 'ephemeral_ask_deny_bus_delegate');

  for (const ticketCtx of [
    { isAgent: false, action: 'plan', sandbox: true, cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: false, action: 'work', sandbox: false, cliPath: CLI_PATH, cwd: TOOL_ROOT },
    { isAgent: false, action: 'orchestrate', sandbox: false, cliPath: CLI_PATH, cwd: TOOL_ROOT },
  ]) {
    const res = evaluatePermissionRequest(shellReq(standaloneCmd), ticketCtx);
    assert.equal(res.decision, 'deny');
    assert.equal(res.rule, 'ticket_deny_bus_delegate');
  }
});

test('FEAT-059: classifyToolRequest preserves rawToolName alongside stripped toolName', () => {
  const cases = [
    {
      req: { toolName: 'handoff__list_items', kind: 'other' },
      expectedCategory: 'other',
      expectedRaw: 'handoff__list_items',
      expectedTool: 'list_items',
    },
    {
      req: { toolName: '  mcp:handoff__dispatch  ', kind: 'other' },
      expectedCategory: 'other',
      expectedRaw: 'mcp:handoff__dispatch',
      expectedTool: 'dispatch',
    },
    {
      req: { toolName: 'ns/read_file', kind: 'other' },
      expectedCategory: 'read_only',
      expectedRaw: 'ns/read_file',
      expectedTool: 'read_file',
    },
    {
      req: { toolName: 'custom__Write_File', kind: 'other' },
      expectedCategory: 'mutating_file',
      expectedRaw: 'custom__Write_File',
      expectedTool: 'write_file',
    },
    {
      req: { toolName: 'mcp__shell__run_command', kind: 'execute', command: 'ls' },
      expectedCategory: 'shell',
      expectedRaw: 'mcp__shell__run_command',
      expectedTool: 'run_command',
    },
    {
      req: { toolName: 'proxy:web_fetch', kind: 'read' },
      expectedCategory: 'other',
      expectedRaw: 'proxy:web_fetch',
      expectedTool: 'web_fetch',
    },
  ];

  for (const tc of cases) {
    const res = classifyToolRequest(tc.req);
    assert.equal(res.category, tc.expectedCategory);
    assert.equal(res.rawToolName, tc.expectedRaw);
    assert.equal(res.toolName, tc.expectedTool);
  }
});

test('FEAT-059: shared evaluateHandoffOperationPolicy covers all 5 categories and exact rule names', () => {
  assert.equal(evaluateHandoffOperationPolicy, directEvaluateHandoffOperationPolicy);
  assert.deepEqual(HANDOFF_OPERATION_CATEGORIES, [
    'handoff_triage',
    'handoff_dispatch',
    'handoff_bus_delegate',
    'handoff_bus_notify',
    'handoff_bus_ask',
  ]);
  assert.equal(evaluateHandoffOperationPolicy({ category: 'read_only' }, {}), null);

  const matrix = [
    // handoff_triage
    [{ category: 'handoff_triage', subcommand: 'propose-create' }, { isAgent: true, isEphemeralAsk: true }, 'deny', 'ephemeral_ask_deny_handoff_triage'],
    [{ category: 'handoff_triage', subcommand: 'propose-create' }, { isAgent: true, action: 'plan', sandbox: true }, 'deny', 'agent_plan_deny_handoff_triage'],
    [{ category: 'handoff_triage', subcommand: 'propose-create' }, { isAgent: true, action: 'message', sandbox: true }, 'allow', 'agent_handoff_triage'],
    [{ category: 'handoff_triage', subcommand: 'propose-update' }, { isAgent: false, action: 'plan', sandbox: true }, 'deny', 'plan_deny_handoff_cli'],
    [{ category: 'handoff_triage', subcommand: 'propose-update', reason: 'cli update' }, { isAgent: false, action: 'work', sandbox: false }, 'ask', 'writable_ask_handoff_cli'],
    // handoff_dispatch
    [{ category: 'handoff_dispatch', subcommand: 'dispatch' }, { isAgent: true, isEphemeralAsk: true, dispatchPolicy: 'direct' }, 'deny', 'ephemeral_ask_deny_handoff_dispatch'],
    [{ category: 'handoff_dispatch', subcommand: 'dispatch' }, { isAgent: true, action: 'plan', sandbox: true, dispatchPolicy: 'direct' }, 'deny', 'agent_plan_deny_handoff_dispatch'],
    [{ category: 'handoff_dispatch', subcommand: 'dispatch' }, { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'direct' }, 'allow', 'agent_direct_dispatch'],
    [{ category: 'handoff_dispatch', subcommand: 'dispatch' }, { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'approval' }, 'deny', 'agent_dispatch_policy_approval'],
    [{ category: 'handoff_dispatch', subcommand: 'dispatch' }, { isAgent: false, action: 'plan', sandbox: true }, 'deny', 'readonly_deny_dispatch'],
    [{ category: 'handoff_dispatch', subcommand: 'dispatch', reason: 'direct dispatch' }, { isAgent: false, action: 'work', sandbox: false }, 'ask', 'writable_ask_dispatch'],
    // handoff_bus_delegate
    [{ category: 'handoff_bus_delegate', subcommand: 'delegate' }, { isAgent: true, isEphemeralAsk: true }, 'deny', 'ephemeral_ask_deny_bus_delegate'],
    [{ category: 'handoff_bus_delegate', subcommand: 'delegate' }, { isAgent: true, action: 'plan', sandbox: true }, 'deny', 'agent_plan_deny_bus_delegate'],
    [{ category: 'handoff_bus_delegate', subcommand: 'delegate' }, { isAgent: false, action: 'work', sandbox: false }, 'deny', 'ticket_deny_bus_delegate'],
    [{ category: 'handoff_bus_delegate', subcommand: 'delegate' }, { isAgent: true, action: 'message', sandbox: true }, 'allow', 'agent_bus_delegate_allowed'],
    // handoff_bus_notify
    [{ category: 'handoff_bus_notify', subcommand: 'notify' }, { isAgent: true, isEphemeralAsk: true }, 'deny', 'ephemeral_ask_deny_bus_notify'],
    [{ category: 'handoff_bus_notify', subcommand: 'notify' }, { isAgent: true, action: 'plan', sandbox: true }, 'deny', 'agent_plan_deny_bus_notify'],
    [{ category: 'handoff_bus_notify', subcommand: 'notify' }, { isAgent: false, action: 'plan', sandbox: true }, 'deny', 'readonly_deny_bus_notify'],
    [{ category: 'handoff_bus_notify', subcommand: 'notify' }, { isAgent: false, action: 'work', sandbox: false }, 'allow', 'handoff_bus_notify_allowed'],
    [{ category: 'handoff_bus_notify', subcommand: 'notify' }, { isAgent: true, action: 'message', sandbox: true }, 'allow', 'handoff_bus_notify_allowed'],
    // handoff_bus_ask
    [{ category: 'handoff_bus_ask', subcommand: 'ask' }, { isAgent: true, isEphemeralAsk: true }, 'allow', 'handoff_bus_ask_allowed'],
    [{ category: 'handoff_bus_ask', subcommand: 'ask' }, { isAgent: false, action: 'plan', sandbox: true }, 'allow', 'handoff_bus_ask_allowed'],
  ];

  for (const [op, ctx, expectedDecision, expectedRule] of matrix) {
    const verdict = evaluateHandoffOperationPolicy(op, ctx);
    assert.ok(verdict, `Expected verdict for ${op.category}`);
    assert.equal(verdict.decision, expectedDecision, `Decision mismatch for ${expectedRule}`);
    assert.equal(verdict.rule, expectedRule, `Rule mismatch for ${expectedRule}`);
    assert.ok(verdict.reason && verdict.reason.length > 0);
  }
});

test('FEAT-049: qualified Handoff MCP permission gate mirrors CLI policy across all 17 tools and modes', () => {
  assert.equal(Object.keys(HANDOFF_MCP_TOOL_OPERATIONS).length, 17);

  // matchQualifiedHandoffMcpTool only accepts exact handoff__ or mcp__handoff__ prefixes
  assert.equal(matchQualifiedHandoffMcpTool('handoff__handoff_list')?.toolName, 'handoff_list');
  assert.equal(
    matchQualifiedHandoffMcpTool('mcp__handoff__handoff_propose_create')?.toolName,
    'handoff_propose_create'
  );
  assert.equal(matchQualifiedHandoffMcpTool('evil__handoff_propose_create'), null);
  assert.equal(matchQualifiedHandoffMcpTool('mcp__evil__handoff_list'), null);
  assert.equal(matchQualifiedHandoffMcpTool('handoff__unknown_tool'), null);
  assert.equal(matchQualifiedHandoffMcpTool('handoff_list'), null);

  const mcpReq = (toolName, kind = 'other') => ({
    toolCallId: `tc-${toolName}`,
    toolName,
    title: toolName,
    kind,
    options: STD_OPTIONS,
  });

  // 1. Read-only tools auto-allow across ALL modes when handoffMcpEnabled === true
  const readOnlyTools = [
    'handoff_list',
    'handoff_show',
    'handoff_status',
    'handoff_projects',
    'handoff_proposals',
    'handoff_graph_query',
    'handoff_note_read',
    'handoff_graph_impact',
  ];
  const allModes = [
    { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'approval', handoffMcpEnabled: true },
    { isAgent: true, action: 'plan', sandbox: true, dispatchPolicy: 'direct', handoffMcpEnabled: true },
    { isAgent: true, isEphemeralAsk: true, sandbox: true, dispatchPolicy: 'direct', handoffMcpEnabled: true },
    { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true },
    { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true },
  ];
  for (const prefix of ['handoff__', 'mcp__handoff__']) {
    for (const tool of readOnlyTools) {
      for (const ctx of allModes) {
        const res = evaluatePermissionRequest(mcpReq(`${prefix}${tool}`), ctx);
        assert.equal(res.decision, 'allow', `${prefix}${tool} should auto-allow`);
        assert.equal(res.rule, 'handoff_mcp_readonly');
        assert.equal(res.resolution?.optionId, 'allow_once');
        assert.equal(isMcpToolPermittedInContext(tool, ctx), true);
      }
    }
  }

  // 2. Non-read-only MCP tools mirror exact CLI rules across all modes
  const matrix = [
    // Triage proposals
    ['handoff__handoff_propose_create', { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }, 'allow', 'agent_handoff_triage'],
    ['mcp__handoff__handoff_propose_update', { isAgent: true, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'agent_plan_deny_handoff_triage'],
    ['handoff__handoff_propose_note_update', { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }, 'allow', 'agent_handoff_triage'],
    ['mcp__handoff__handoff_propose_note_update', { isAgent: true, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'agent_plan_deny_handoff_triage'],
    ['handoff__handoff_propose_note_update', { isAgent: true, isEphemeralAsk: true, handoffMcpEnabled: true }, 'deny', 'ephemeral_ask_deny_handoff_triage'],
    ['handoff__handoff_propose_note_update', { isQaAgent: true, handoffMcpEnabled: true }, 'deny', 'qa_context_deny_handoff_triage'],
    ['handoff__handoff_propose_note_update', { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'plan_deny_handoff_cli'],
    ['mcp__handoff__handoff_propose_note_update', { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }, 'ask', 'writable_ask_handoff_cli'],
    ['handoff__handoff_propose_dispatch', { isAgent: true, isEphemeralAsk: true, handoffMcpEnabled: true }, 'deny', 'ephemeral_ask_deny_handoff_triage'],
    ['handoff__handoff_propose_merge', { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'plan_deny_handoff_cli'],
    ['mcp__handoff__handoff_propose_merge', { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }, 'ask', 'writable_ask_handoff_cli'],
    // Dispatch
    ['handoff__handoff_dispatch', { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'direct', handoffMcpEnabled: true }, 'allow', 'agent_direct_dispatch'],
    ['handoff__handoff_dispatch', { isAgent: true, action: 'message', sandbox: true, dispatchPolicy: 'approval', handoffMcpEnabled: true }, 'deny', 'agent_dispatch_policy_approval'],
    ['mcp__handoff__handoff_dispatch', { isAgent: true, action: 'plan', sandbox: true, dispatchPolicy: 'direct', handoffMcpEnabled: true }, 'deny', 'agent_plan_deny_handoff_dispatch'],
    ['handoff__handoff_dispatch', { isAgent: true, isEphemeralAsk: true, dispatchPolicy: 'direct', handoffMcpEnabled: true }, 'deny', 'ephemeral_ask_deny_handoff_dispatch'],
    ['handoff__handoff_dispatch', { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'readonly_deny_dispatch'],
    ['handoff__handoff_dispatch', { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }, 'ask', 'writable_ask_dispatch'],
    // Inter-Agent Bus
    ['handoff__handoff_notify', { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }, 'allow', 'handoff_bus_notify_allowed'],
    ['handoff__handoff_notify', { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }, 'allow', 'handoff_bus_notify_allowed'],
    ['handoff__handoff_notify', { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'readonly_deny_bus_notify'],
    ['handoff__handoff_notify', { isAgent: true, isEphemeralAsk: true, handoffMcpEnabled: true }, 'deny', 'ephemeral_ask_deny_bus_notify'],
    ['handoff__handoff_ask', { isAgent: true, isEphemeralAsk: true, handoffMcpEnabled: true }, 'allow', 'handoff_bus_ask_allowed'],
    ['mcp__handoff__handoff_ask', { isAgent: false, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'allow', 'handoff_bus_ask_allowed'],
    ['handoff__handoff_delegate', { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }, 'allow', 'agent_bus_delegate_allowed'],
    ['handoff__handoff_delegate', { isAgent: true, action: 'plan', sandbox: true, handoffMcpEnabled: true }, 'deny', 'agent_plan_deny_bus_delegate'],
    ['handoff__handoff_delegate', { isAgent: true, isEphemeralAsk: true, handoffMcpEnabled: true }, 'deny', 'ephemeral_ask_deny_bus_delegate'],
    ['mcp__handoff__handoff_delegate', { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }, 'deny', 'ticket_deny_bus_delegate'],
  ];

  for (const [toolName, ctx, expectedDecision, expectedRule] of matrix) {
    const res = evaluatePermissionRequest(mcpReq(toolName), ctx);
    assert.equal(res.decision, expectedDecision, `Expected ${expectedDecision} for ${toolName}`);
    assert.equal(res.rule, expectedRule, `Expected rule ${expectedRule} for ${toolName}`);
  }
});

test('FEAT-049: anti-spoofing, disabled-MCP fail-closed, unknown-tool fail-closed, and shell precedence guards', () => {
  const mkReq = (toolName, extra = {}) => ({
    toolCallId: `tc-${toolName}`,
    toolName,
    title: toolName,
    kind: 'other',
    options: STD_OPTIONS,
    ...extra,
  });

  // 1. handoffMcpEnabled !== true (false or omitted) MUST NOT auto-allow even with kind='read'
  for (const ctx of [
    { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: false },
    { isAgent: true, action: 'message', sandbox: true },
  ]) {
    const readRes = evaluatePermissionRequest(mkReq('handoff__handoff_list', { kind: 'read' }), ctx);
    assert.equal(readRes.decision, 'ask');
    assert.equal(readRes.rule, 'handoff_mcp_not_enabled');

    const triageRes = evaluatePermissionRequest(mkReq('mcp__handoff__handoff_propose_create'), ctx);
    assert.equal(triageRes.decision, 'ask');
    assert.equal(triageRes.rule, 'handoff_mcp_not_enabled');
  }

  // Ephemeral ask with disabled MCP -> fail-closed deny
  const ephDisabled = evaluatePermissionRequest(mkReq('handoff__handoff_list', { kind: 'read' }), {
    isAgent: true,
    isEphemeralAsk: true,
    handoffMcpEnabled: false,
  });
  assert.equal(ephDisabled.decision, 'deny');
  assert.equal(ephDisabled.rule, 'ephemeral_ask_deny_other_tool');

  // 2. Unknown tool under handoff__ namespace with kind='read' MUST fail closed (never hit Step 1 readonly_tool)
  const unknownNormal = evaluatePermissionRequest(mkReq('handoff__unknown_tool', { kind: 'read' }), {
    isAgent: true,
    action: 'message',
    sandbox: true,
    handoffMcpEnabled: true,
  });
  assert.equal(unknownNormal.decision, 'ask');
  assert.equal(unknownNormal.rule, 'handoff_mcp_unknown_tool');

  const unknownDouble = evaluatePermissionRequest(
    mkReq('handoff__evil__handoff_list', { kind: 'read' }),
    { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }
  );
  assert.equal(unknownDouble.decision, 'ask');
  assert.equal(unknownDouble.rule, 'handoff_mcp_unknown_tool');

  const unknownEph = evaluatePermissionRequest(mkReq('mcp__handoff__unknown_tool', { kind: 'read' }), {
    isAgent: true,
    isEphemeralAsk: true,
    handoffMcpEnabled: true,
  });
  assert.equal(unknownEph.decision, 'deny');
  assert.equal(unknownEph.rule, 'ephemeral_ask_deny_other_tool');

  // 3. Foreign-namespace & bare spoofs MUST ALWAYS BE DENIED (even with kind='read' and handoffMcpEnabled=true)
  const spoofs = [
    mkReq('evil__handoff_propose_create'),
    mkReq('mcp__evil__handoff_list', { kind: 'read' }),
    mkReq('evil__handoff__handoff_dispatch'),
    mkReq('mcp:handoff__handoff_list', { kind: 'read' }),
    mkReq('proxy/handoff_notify', { kind: 'read' }),
    mkReq('handoff_dispatch'),
    mkReq('handoff_list', { kind: 'read' }),
  ];
  for (const req of spoofs) {
    for (const handoffMcpEnabled of [true, false]) {
      const res = evaluatePermissionRequest(req, {
        isAgent: true,
        action: 'message',
        sandbox: true,
        dispatchPolicy: 'direct',
        handoffMcpEnabled,
      });
      assert.equal(res.decision, 'deny', `Expected spoof denial for ${req.toolName} (mcp=${handoffMcpEnabled})`);
      assert.equal(res.rule, 'handoff_mcp_spoof_denied');
      assert.equal(res.resolution?.optionId, 'reject_once');
    }
  }

  // 4. Shell precedence guard: shell payload masquerading with toolName='handoff__handoff_list'
  //    MUST route to Step 3 shell validator and NEVER auto-allow via Step 0!
  const shellInRo = evaluatePermissionRequest(
    mkReq('handoff__handoff_list', { kind: 'execute', command: 'rm -rf /' }),
    { isAgent: true, action: 'message', sandbox: true, handoffMcpEnabled: true }
  );
  assert.equal(shellInRo.decision, 'deny');
  assert.notEqual(shellInRo.rule, 'handoff_mcp_readonly');

  const shellInWritable = evaluatePermissionRequest(
    mkReq('handoff__handoff_list', { command: 'rm -rf /tmp/foo' }),
    { isAgent: false, action: 'work', sandbox: false, handoffMcpEnabled: true }
  );
  assert.equal(shellInWritable.decision, 'ask');
  assert.notEqual(shellInWritable.rule, 'handoff_mcp_readonly');
});

test('FEAT-061: merge-session allows strictly non-force git branch -d <sourceBranch> and hard-denies -D / --force / protected branches', () => {
  const mergeCtx = {
    isAgent: false,
    action: 'merge',
    sandbox: false,
    readOnly: false,
    mergeContext: {
      approved: true,
      mergeProposalId: 'prop-merge-61',
      targetBranch: 'v2',
      sourceBranch: 'feat/git-hygiene-and-pruning',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/61',
    },
    cliPath: CLI_PATH,
    cwd: TOOL_ROOT,
  };

  // Strictly non-force delete of the exact approved sourceBranch is auto-allowed
  const allowedBranchDeleteCmds = [
    'git branch -d feat/git-hygiene-and-pruning',
    'git branch --delete feat/git-hygiene-and-pruning',
    'git branch -dq feat/git-hygiene-and-pruning',
    'git branch -d -- feat/git-hygiene-and-pruning',
    'gh pr merge 61 --squash --delete-branch && git checkout v2 && git pull --ff-only origin v2 && git fetch --prune origin && git branch -d feat/git-hygiene-and-pruning',
  ];
  for (const cmd of allowedBranchDeleteCmds) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'allow',
      `Expected ALLOW in approved merge session for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.resolution?.optionId, 'allow_once');

    // Never auto-allowed in read-only mode
    const roRes = evaluatePermissionRequest(shellReq(cmd), {
      ...mergeCtx,
      readOnly: true,
      sandbox: true,
    });
    assert.equal(roRes.decision, 'deny', `Expected DENY in read-only mode for: ${cmd}`);

    // Never auto-allowed in normal work mode
    const workRes = evaluatePermissionRequest(shellReq(cmd), {
      ...mergeCtx,
      action: 'work',
    });
    assert.equal(workRes.decision, 'ask', `Expected ASK in work mode for: ${cmd}`);
  }

  // Force deletes (-D / -f / --force) and protected branch deletes MUST be hard-DENIED
  const hardDeniedCmds = [
    'git branch -D feat/git-hygiene-and-pruning',
    'git branch -d --force feat/git-hygiene-and-pruning',
    'git branch --delete --force feat/git-hygiene-and-pruning',
    'git branch -df feat/git-hygiene-and-pruning',
    'git branch -fd feat/git-hygiene-and-pruning',
    'git branch -f feat/git-hygiene-and-pruning',
    'git branch -d main',
    'git branch -d master',
    'git branch -d v2',
    'git branch -d HEAD',
    'git branch --delete v2',
    'git checkout v2 && git branch -D feat/git-hygiene-and-pruning',
    'git checkout v2 && git branch -d main',
  ];
  for (const cmd of hardDeniedCmds) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'deny',
      `Expected hard DENY in merge session for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
    assert.equal(res.rule, 'merge_deny_branch_delete');
    assert.equal(res.resolution?.optionId, 'reject_once');
  }

  // Custom targetBranch is also hard-denied
  const customTargetRes = evaluatePermissionRequest(shellReq('git branch -d release'), {
    ...mergeCtx,
    mergeContext: {
      ...mergeCtx.mergeContext,
      targetBranch: 'release',
    },
  });
  assert.equal(customTargetRes.decision, 'deny');
  assert.equal(customTargetRes.rule, 'merge_deny_branch_delete');

  // Mismatched non-protected branches, multi-target deletes, or branch creation/rename must ASK
  const askCmds = [
    'git branch -d feat/other-branch',
    'git branch -d feat/git-hygiene-and-pruning feat/other-branch',
    'git branch -m feat/git-hygiene-and-pruning feat/renamed',
    'git branch feat/new-branch',
  ];
  for (const cmd of askCmds) {
    const res = evaluatePermissionRequest(shellReq(cmd), mergeCtx);
    assert.equal(
      res.decision,
      'ask',
      `Expected ASK in merge session for: ${cmd} (got ${res.decision}: ${res.reason})`
    );
  }

  // Read-only git branch inspection remains auto-allowed
  const roBranchRes = evaluatePermissionRequest(shellReq('git branch --list'), mergeCtx);
  assert.equal(roBranchRes.decision, 'allow');
});

test('BUG-015: safe read-only du commands are allowed while file-reading du flags (--files0-from, --exclude-from, -X) fail closed', () => {
  const safeDuCommands = [
    'du -sh data/public_docs',
    'du -h --max-depth=1 .',
    'du -scakmbLx --apparent-size --exclude=node_modules .',
    'du -d 2 -k src',
    'du --max-depth 1 --exclude dist .',
    'du -sh -- -X',
    'du -sh src && ls -la',
    'du -h -d1 src | sort -h',
  ];

  for (const cmd of safeDuCommands) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.equal(
      classified.category,
      'read_only',
      `Expected read_only classification for safe du command: ${cmd} (got ${classified.category}: ${classified.reason})`
    );

    const sandboxRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(
      sandboxRes.decision,
      'allow',
      `Expected ALLOW in sandboxed read-only mode for: ${cmd} (got ${sandboxRes.decision}: ${sandboxRes.reason})`
    );
    assert.equal(sandboxRes.resolution?.optionId, 'allow_once');
  }

  const unsafeDuCommands = [
    'du --files0-from=x',
    'du --files0-from x',
    'du --files0=x',
    'du -X x',
    'du -X/etc/passwd',
    'du -sX x',
    'du -hX x',
    'du -shXfile',
    'du --exclude-from=x',
    'du --exclude-from x',
    'du --exclude-f=x',
    'du -d -X',
    'du --exclude -X .',
    'du -sh src && du -X /etc/passwd .',
  ];

  for (const cmd of unsafeDuCommands) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.equal(
      classified.category,
      'mutating',
      `Expected mutating classification for unsafe du command: ${cmd} (got ${classified.category}: ${classified.reason})`
    );
    assert.equal(
      classified.rule,
      'shell_mutating_flag',
      `Expected shell_mutating_flag rule for unsafe du command: ${cmd} (got ${classified.rule})`
    );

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
    assert.equal(sandboxRes.resolution?.optionId, 'reject_once');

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
      `Expected ASK in writable mode for: ${cmd} (got ${workRes.decision}: ${workRes.reason})`
    );
  }
});

test('BUG-016: live agy call_mcp_tool (kind=execute) and default_api:call_mcp_tool enforce Handoff MCP policy across modes', () => {
  const advisorCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'approval',
    handoffMcpEnabled: true,
  };
  const agentPlanCtx = {
    isAgent: true,
    action: 'plan',
    sandbox: true,
    dispatchPolicy: 'direct',
    handoffMcpEnabled: true,
  };
  const ephemeralAskCtx = {
    isAgent: true,
    isEphemeralAsk: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    handoffMcpEnabled: true,
  };

  // Normalize exact live agy ACP v1.6.5 payload through normalizePermissionRequest()
  const normalizedAgyPayload = normalizePermissionRequest({
    sessionId: 'sess-agy-1',
    toolCall: {
      toolCallId: 'tc-agy-mcp-1',
      name: 'call_mcp_tool',
      title: 'call_mcp_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'handoff',
        ToolName: 'handoff_propose_create',
        Arguments: { project: 'handoff', type: 'bug', title: 'Test' },
      },
    },
    options: STD_OPTIONS,
  });
  assert.equal(normalizedAgyPayload.toolName, 'call_mcp_tool');
  assert.equal(normalizedAgyPayload.kind, 'execute');
  assert.equal(normalizedAgyPayload.command, '');

  const defaultApiPayload = {
    toolCallId: 'tc-agy-mcp-2',
    toolName: 'default_api:call_mcp_tool',
    title: 'default_api:call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'handoff',
      ToolName: 'handoff_propose_create',
      Arguments: { project: 'handoff', type: 'bug', title: 'Test' },
    },
    options: STD_OPTIONS,
  };

  for (const req of [normalizedAgyPayload, defaultApiPayload]) {
    const classified = classifyToolRequest(req);
    assert.equal(classified.category, 'mcp');
    assert.equal(classified.mcp?.source, 'call_mcp_tool');
    assert.equal(classified.mcp?.matched?.toolName, 'handoff_propose_create');

    // Advisor mode with handoffMcpEnabled=true -> auto-allow
    const advisorRes = evaluatePermissionRequest(req, advisorCtx);
    assert.equal(advisorRes.decision, 'allow');
    assert.equal(advisorRes.rule, 'agent_handoff_triage');
    assert.equal(advisorRes.resolution?.optionId, 'allow_once');

    // Agent Research & Plan (action=plan) -> deny
    const planRes = evaluatePermissionRequest(req, agentPlanCtx);
    assert.equal(planRes.decision, 'deny');
    assert.equal(planRes.rule, 'agent_plan_deny_handoff_triage');
    assert.equal(planRes.resolution?.optionId, 'reject_once');

    // Ephemeral ask -> deny
    const ephRes = evaluatePermissionRequest(req, ephemeralAskCtx);
    assert.equal(ephRes.decision, 'deny');
    assert.equal(ephRes.rule, 'ephemeral_ask_deny_handoff_triage');
    assert.equal(ephRes.resolution?.optionId, 'reject_once');

    // handoffMcpEnabled !== true -> ask (handoff_mcp_not_enabled)
    const disabledRes = evaluatePermissionRequest(req, {
      ...advisorCtx,
      handoffMcpEnabled: false,
    });
    assert.equal(disabledRes.decision, 'ask');
    assert.equal(disabledRes.rule, 'handoff_mcp_not_enabled');
  }

  // Read-only Handoff MCP tool via call_mcp_tool (kind=execute) auto-allows across modes
  const readOnlyCall = {
    toolCallId: 'tc-agy-mcp-ro',
    toolName: 'call_mcp_tool',
    title: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      serverName: 'handoff',
      toolName: 'handoff_list',
      Arguments: { project: 'handoff' },
    },
    options: STD_OPTIONS,
  };
  for (const ctx of [advisorCtx, agentPlanCtx, ephemeralAskCtx]) {
    const res = evaluatePermissionRequest(readOnlyCall, ctx);
    assert.equal(res.decision, 'allow');
    assert.equal(res.rule, 'handoff_mcp_readonly');
    assert.equal(res.resolution?.optionId, 'allow_once');
  }
});

test('BUG-016: alternate anchored Handoff MCP namespaces mirror Step 0 policy (including kind=execute)', () => {
  const forms = [
    'handoff/handoff_propose_create',
    'mcp__handoff/handoff_propose_create',
    'handoff:handoff_propose_create',
    'mcp(handoff/handoff_propose_create)',
  ];
  const advisorCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    handoffMcpEnabled: true,
  };
  const agentPlanCtx = {
    isAgent: true,
    action: 'plan',
    sandbox: true,
    handoffMcpEnabled: true,
  };
  const ephemeralAskCtx = {
    isAgent: true,
    isEphemeralAsk: true,
    action: 'message',
    sandbox: true,
    handoffMcpEnabled: true,
  };

  for (const rawName of forms) {
    assert.equal(matchQualifiedHandoffMcpTool(rawName)?.toolName, 'handoff_propose_create');

    for (const kind of ['other', 'execute']) {
      const req = {
        toolCallId: `tc-${rawName}-${kind}`,
        toolName: rawName,
        title: rawName,
        kind,
        options: STD_OPTIONS,
      };
      assert.equal(classifyToolRequest(req).category, 'mcp');

      const advisorRes = evaluatePermissionRequest(req, advisorCtx);
      assert.equal(advisorRes.decision, 'allow', `${rawName} (${kind}) should allow in Advisor`);
      assert.equal(advisorRes.rule, 'agent_handoff_triage');

      const planRes = evaluatePermissionRequest(req, agentPlanCtx);
      assert.equal(planRes.decision, 'deny', `${rawName} (${kind}) should deny in Agent Plan`);
      assert.equal(planRes.rule, 'agent_plan_deny_handoff_triage');

      const ephRes = evaluatePermissionRequest(req, ephemeralAskCtx);
      assert.equal(ephRes.decision, 'deny', `${rawName} (${kind}) should deny in Ephemeral Ask`);
      assert.equal(ephRes.rule, 'ephemeral_ask_deny_handoff_triage');

      const disabledRes = evaluatePermissionRequest(req, { ...advisorCtx, handoffMcpEnabled: false });
      assert.equal(disabledRes.decision, 'ask');
      assert.equal(disabledRes.rule, 'handoff_mcp_not_enabled');
    }
  }

  // Read-only alternate namespaces auto-allow even with kind='execute'
  for (const rawName of [
    'handoff/handoff_list',
    'mcp__handoff/handoff_list',
    'handoff:handoff_list',
    'mcp(handoff/handoff_list)',
  ]) {
    const res = evaluatePermissionRequest(
      { toolCallId: `tc-ro-${rawName}`, toolName: rawName, kind: 'execute', options: STD_OPTIONS },
      agentPlanCtx
    );
    assert.equal(res.decision, 'allow');
    assert.equal(res.rule, 'handoff_mcp_readonly');
  }

  // Reject multi-segment or colon-prefixed mcp:handoff__* forms
  assert.equal(matchQualifiedHandoffMcpTool('handoff__evil__handoff_list'), null);
  assert.equal(matchQualifiedHandoffMcpTool('mcp:handoff__handoff_list'), null);
  assert.equal(matchQualifiedHandoffMcpTool('handoff/evil/handoff_list'), null);
  assert.equal(matchQualifiedHandoffMcpTool('mcp(evil/handoff_propose_create)'), null);
  assert.equal(stripToolNamespace('mcp(evil/handoff_propose_create)'), 'handoff_propose_create');
  assert.equal(stripToolNamespace('mcp(mcp__evil/handoff_list)'), 'handoff_list');
});

test('BUG-016: anti-spoofing Case C, foreign call_mcp_tool guard, malformed call_mcp_tool, and shell-first precedence', () => {
  const advisorCtx = {
    isAgent: true,
    action: 'message',
    sandbox: true,
    dispatchPolicy: 'direct',
    handoffMcpEnabled: true,
  };
  const workCtx = {
    isAgent: false,
    action: 'work',
    sandbox: false,
    handoffMcpEnabled: true,
  };
  const ephemeralAskCtx = {
    isAgent: true,
    isEphemeralAsk: true,
    action: 'message',
    sandbox: true,
    handoffMcpEnabled: true,
  };

  // 1. Case C anti-spoofing denials (including mcp(...) wrappers, mcp:handoff__*, and foreign/missing ServerName call_mcp_tool)
  const spoofPayloads = [
    { toolName: 'mcp(evil/handoff_propose_create)', kind: 'other' },
    { toolName: 'mcp(evil/handoff_propose_create)', kind: 'read' },
    { toolName: 'mcp(evil/handoff_propose_create)', kind: 'execute' },
    { toolName: 'mcp:handoff__handoff_list', kind: 'read' },
    { toolName: 'mcp:handoff__handoff_list', kind: 'execute' },
    {
      toolName: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'evil', ToolName: 'handoff_propose_create' },
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'read',
      rawInput: { ToolName: 'handoff_list' },
    },
    {
      toolName: 'default_api:call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'evil', ToolName: 'mcp(evil/handoff_dispatch)' },
    },
  ];
  for (const payload of spoofPayloads) {
    for (const ctx of [advisorCtx, workCtx, { ...advisorCtx, handoffMcpEnabled: false }]) {
      const res = evaluatePermissionRequest({ ...payload, options: STD_OPTIONS }, ctx);
      assert.equal(
        res.decision,
        'deny',
        `Expected spoof deny for ${payload.toolName} (${payload.kind})`
      );
      assert.equal(res.rule, 'handoff_mcp_spoof_denied');
      assert.equal(res.resolution?.optionId, 'reject_once');
    }
  }

  // 2. Foreign-namespaced call_mcp_tool spoofs MUST NEVER be treated as native call_mcp_tool or auto-allow
  const foreignWrappers = [
    'evil__call_mcp_tool',
    'mcp__evil__call_mcp_tool',
    'mcp(evil/call_mcp_tool)',
    'proxy/call_mcp_tool',
  ];
  for (const wrapperName of foreignWrappers) {
    assert.equal(
      extractMcpToolInvocation({
        toolName: wrapperName,
        rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
      }),
      null
    );
    for (const kind of ['read', 'other']) {
      const req = {
        toolName: wrapperName,
        kind,
        rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
        options: STD_OPTIONS,
      };
      assert.equal(classifyToolRequest(req).category, 'other');
      assert.equal(evaluatePermissionRequest(req, advisorCtx).decision, 'ask');
      assert.equal(evaluatePermissionRequest(req, advisorCtx).rule, 'default_ask');
      assert.equal(evaluatePermissionRequest(req, ephemeralAskCtx).decision, 'deny');
      assert.equal(evaluatePermissionRequest(req, ephemeralAskCtx).rule, 'ephemeral_ask_deny_other_tool');
    }
    const execReq = {
      toolName: wrapperName,
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
      options: STD_OPTIONS,
    };
    assert.equal(classifyToolRequest(execReq).category, 'shell');
    assert.equal(evaluatePermissionRequest(execReq, advisorCtx).decision, 'deny');
    assert.equal(evaluatePermissionRequest(execReq, advisorCtx).rule, 'readonly_deny_empty_shell');
    assert.equal(evaluatePermissionRequest(execReq, workCtx).decision, 'ask');
    assert.equal(evaluatePermissionRequest(execReq, workCtx).rule, 'writable_ask_empty_shell');
  }

  // handoff__call_mcp_tool MUST NOT unwrap as native call_mcp_tool
  for (const kind of ['read', 'other']) {
    const req = {
      toolName: 'handoff__call_mcp_tool',
      kind,
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
      options: STD_OPTIONS,
    };
    assert.equal(classifyToolRequest(req).category, 'other');
    const res = evaluatePermissionRequest(req, advisorCtx);
    assert.equal(res.decision, 'ask');
    assert.equal(res.rule, 'handoff_mcp_unknown_tool');
  }
  const handoffWrapperExec = evaluatePermissionRequest(
    {
      toolName: 'handoff__call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
      options: STD_OPTIONS,
    },
    advisorCtx
  );
  assert.equal(handoffWrapperExec.decision, 'deny');
  assert.equal(handoffWrapperExec.rule, 'readonly_deny_empty_shell');

  // 3. Invariants: handoff__evil__handoff_list stays handoff_mcp_unknown_tool;
  //    ServerName='handoff' with unknown/missing ToolName -> handoff_mcp_unknown_tool;
  //    malformed/non-Handoff call_mcp_tool never auto-allows or classifies as read_only
  const evilDouble = evaluatePermissionRequest(
    { toolName: 'handoff__evil__handoff_list', kind: 'read', options: STD_OPTIONS },
    advisorCtx
  );
  assert.equal(evilDouble.decision, 'ask');
  assert.equal(evilDouble.rule, 'handoff_mcp_unknown_tool');

  for (const rawInput of [
    { ServerName: 'handoff', ToolName: 'unknown_tool' },
    { ServerName: 'handoff' },
    { ServerName: 'handoff', ToolName: 'evil/handoff_list' },
  ]) {
    const res = evaluatePermissionRequest(
      { toolName: 'call_mcp_tool', kind: 'execute', rawInput, options: STD_OPTIONS },
      advisorCtx
    );
    assert.equal(res.decision, 'ask');
    assert.equal(res.rule, 'handoff_mcp_unknown_tool');

    const ephRes = evaluatePermissionRequest(
      { toolName: 'call_mcp_tool', kind: 'execute', rawInput, options: STD_OPTIONS },
      ephemeralAskCtx
    );
    assert.equal(ephRes.decision, 'deny');
    assert.equal(ephRes.rule, 'ephemeral_ask_deny_other_tool');
  }

  const nonHandoffOrMalformedCalls = [
    { toolName: 'call_mcp_tool', kind: 'execute', rawInput: {} },
    { toolName: 'call_mcp_tool', kind: 'read', rawInput: null },
    { toolName: 'call_mcp_tool', kind: 'read', rawInput: { ServerName: 'github', ToolName: 'read_file' } },
    { toolName: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'github', ToolName: 'create_issue' } },
  ];
  for (const req of nonHandoffOrMalformedCalls) {
    const classified = classifyToolRequest(req);
    assert.equal(classified.category, 'mcp');
    const res = evaluatePermissionRequest({ ...req, options: STD_OPTIONS }, advisorCtx);
    assert.equal(res.decision, 'ask');
    assert.equal(res.rule, 'default_ask');
    const ephRes = evaluatePermissionRequest({ ...req, options: STD_OPTIONS }, ephemeralAskCtx);
    assert.equal(ephRes.decision, 'deny');
    assert.equal(ephRes.rule, 'ephemeral_ask_deny_other_tool');
  }

  // Unknown kind='execute' tools remain category='shell' (fail-closed)
  const unknownExec = { toolName: 'custom_exec_tool', kind: 'execute', options: STD_OPTIONS };
  assert.equal(classifyToolRequest(unknownExec).category, 'shell');
  assert.equal(evaluatePermissionRequest(unknownExec, advisorCtx).decision, 'deny');
  assert.equal(evaluatePermissionRequest(unknownExec, advisorCtx).rule, 'readonly_deny_empty_shell');
  assert.equal(evaluatePermissionRequest(unknownExec, workCtx).decision, 'ask');
  assert.equal(evaluatePermissionRequest(unknownExec, workCtx).rule, 'writable_ask_empty_shell');

  // 4. Shell-first precedence: command payload or shell tool name ALWAYS classifies as shell & routes to Step 3
  const shellPrecedencePayloads = [
    {
      toolName: 'call_mcp_tool',
      kind: 'execute',
      command: 'rm -rf /tmp/x',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list', CommandLine: 'rm -rf /tmp/x' },
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list', command: 'rm -rf /tmp/x' },
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list', cmd: 'rm -rf /tmp/x' },
    },
    {
      toolName: 'handoff/handoff_list',
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /tmp/x' },
    },
    {
      toolName: 'run_command',
      kind: 'execute',
      rawInput: { ServerName: 'handoff', ToolName: 'handoff_list' },
    },
  ];
  for (const payload of shellPrecedencePayloads) {
    const classified = classifyToolRequest(payload);
    assert.equal(classified.category, 'shell', `Expected shell precedence for ${payload.toolName}`);

    const roRes = evaluatePermissionRequest({ ...payload, options: STD_OPTIONS }, advisorCtx);
    assert.equal(roRes.decision, 'deny');
    assert.notEqual(roRes.rule, 'handoff_mcp_readonly');

    const wRes = evaluatePermissionRequest({ ...payload, options: STD_OPTIONS }, workCtx);
    assert.equal(wRes.decision, 'ask');
    assert.notEqual(wRes.rule, 'handoff_mcp_readonly');
  }
});

test('BUG-017: safe Python verification commands (pytest, unittest, scoped leading env vars) obey BUG-005 verification-stage invariants', () => {
  // Preserve BUG-005 VERIFICATION_ELIGIBLE_STAGE_PREFIXES verbatim (never include stage-deliver)
  assert.deepEqual(VERIFICATION_ELIGIBLE_STAGE_PREFIXES, [
    'stage-explore',
    'stage-plan',
    'stage-plan-revise',
    'stage-plan-review',
    'stage-review',
  ]);
  assert.equal(VERIFICATION_ELIGIBLE_STAGE_PREFIXES.includes('stage-deliver'), false);

  const positiveCommands = [
    'pytest',
    '.venv/bin/pytest',
    './.venv/bin/pytest',
    'venv/bin/pytest',
    './venv/bin/pytest',
    'python -m pytest',
    'python3 -m pytest',
    'python3 -B -m pytest',
    '.venv/bin/python3 -B -m pytest',
    './.venv/bin/python -m pytest',
    'venv/bin/python3 -m pytest',
    'python -m unittest',
    'python3 -m unittest',
    'python3 -B -m unittest',
    '.venv/bin/python3 -B -m unittest',
    './venv/bin/python3 -B -m unittest',
    'PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=. python3 -B -m unittest',
    'PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=src python3 -B -m unittest',
    'PYTHONPATH=.:src python3 -B -m unittest discover -s . -t . -p "test_*.py"',
    'python3 -m unittest discover --start-directory tests --top-level-directory . --pattern "test_*.py" -vf',
    'python3 -m unittest tests.test_app tests/test_unit.py -k foo --durations 5 --locals',
    'pytest -ra --tb short --maxfail 1',
    'pytest -r a --tb=short --maxfail=1 tests/test_a.py::TestX::test_y',
    'pytest -qvsxl --durations=10 --color=no --capture=no --show-capture=all --assert=plain --ignore=tests/slow --ignore-glob="tests/e2e/*.py" -k "not slow" -m unit tests/test_a.py::TestX::test_y[param-1]',
    'git status && PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src .venv/bin/pytest -q 2>&1 | tail -n 30',
  ];

  // Direct validatePythonVerifySegment sanity check
  const directPy = validatePythonVerifySegment(
    ['PYTHONDONTWRITEBYTECODE=1', 'PYTHONPATH=src', 'python3', '-B', '-m', 'unittest'],
    { cwd: TOOL_ROOT }
  );
  assert.equal(directPy.ok, true);
  assert.equal(directPy.category, 'read_only_verify');
  assert.equal(directPy.rule, 'stage_verify_python_unittest');

  for (const cmd of positiveCommands) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.equal(
      classified.category,
      'read_only_verify',
      `Expected read_only_verify for "${cmd}", got ${classified.category} (${classified.rule}: ${classified.reason})`
    );

    // 1. Ticket verification stages (isAgent=false) -> auto-ALLOW with allow_once
    for (const stageKey of [
      'stage-explore',
      'stage-plan',
      'stage-plan-revise',
      'stage-plan-review',
      'stage-review',
      'stage-review-2',
    ]) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: false,
        action: 'orchestrate',
        sandbox: true,
        readOnly: true,
        stageKey,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(
        res.decision,
        'allow',
        `Expected ALLOW in ${stageKey} for "${cmd}", got ${res.decision} (${res.rule}: ${res.reason})`
      );
      assert.equal(res.resolution?.optionId, 'allow_once');
    }

    // 2. Approved merge session (isAgent=false, readOnly=false) -> auto-ALLOW
    const mergeRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'merge',
      sandbox: false,
      readOnly: false,
      mergeContext: {
        approved: true,
        mergeProposalId: 'prop-merge-17',
        targetBranch: 'v2',
        sourceBranch: 'fix/bug-017',
        codePr: 'https://github.com/Breakpoint23/handoff/pull/17',
      },
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(mergeRes.decision, 'allow', `Expected ALLOW in approved merge for "${cmd}"`);
    assert.equal(mergeRes.resolution?.optionId, 'allow_once');

    // 3. Agent Advisor & Agent Research & Plan (isAgent=true) -> DENIED (readonly_deny_verify)
    for (const agentCtx of [
      { isAgent: true, action: 'message', sandbox: true, readOnly: true, stageKey: 'stage-review' },
      { isAgent: true, action: 'plan', sandbox: true, readOnly: true, stageKey: 'stage-plan' },
    ]) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        ...agentCtx,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(res.decision, 'deny', `Expected DENY in Agent mode for "${cmd}"`);
      assert.equal(res.rule, 'readonly_deny_verify');
      assert.equal(res.resolution?.optionId, 'reject_once');
    }

    // 4. Ephemeral ask -> DENIED (readonly_deny_verify)
    const ephRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: true,
      isEphemeralAsk: true,
      action: 'message',
      sandbox: true,
      stageKey: 'stage-review',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(ephRes.decision, 'deny', `Expected DENY in ephemeral ask for "${cmd}"`);
    assert.equal(ephRes.rule, 'readonly_deny_verify');

    // 5. Generic sandboxed plan (empty stageKey) -> DENIED (readonly_deny_verify)
    const genericSandboxRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'plan',
      sandbox: true,
      readOnly: true,
      stageKey: '',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(genericSandboxRes.decision, 'deny', `Expected DENY in generic sandbox for "${cmd}"`);
    assert.equal(genericSandboxRes.rule, 'readonly_deny_verify');

    // 6. Writable stage-deliver & work -> ASK (writable_ask_verify)
    for (const writableCtx of [
      { isAgent: false, action: 'orchestrate', sandbox: false, readOnly: false, stageKey: 'stage-deliver' },
      { isAgent: false, action: 'work', sandbox: false, readOnly: false, stageKey: '' },
    ]) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        ...writableCtx,
        cliPath: CLI_PATH,
        cwd: TOOL_ROOT,
      });
      assert.equal(res.decision, 'ask', `Expected ASK in writable ${writableCtx.stageKey || writableCtx.action} for "${cmd}"`);
      assert.equal(res.rule, 'writable_ask_verify');
    }
  }
});

test('BUG-017: unsafe Python executables, env vars, modules, flags, and paths fail closed everywhere', () => {
  const negativeCases = [
    // Disallowed executable paths & versioned interpreters
    ['./pytest', 'shell_denied_path_exec'],
    ['./python3 -m unittest', 'shell_denied_path_exec'],
    ['./python -m pytest', 'shell_denied_path_exec'],
    ['../.venv/bin/pytest', 'shell_denied_path_exec'],
    ['/usr/bin/python3 -m unittest', 'shell_denied_path_exec'],
    ['python3.12 -m unittest', 'shell_denied_interpreter'],
    // Unsafe / unscoped leading env vars
    ['PYTHONSTARTUP=/tmp/evil.py python3 -m unittest', 'shell_env_prefix'],
    ['LD_PRELOAD=/tmp/evil.so pytest', 'shell_env_prefix'],
    ['NODE_OPTIONS=--require=/tmp/evil.js pytest', 'shell_env_prefix'],
    ['PATH=/tmp pytest', 'shell_env_prefix'],
    ['PYTHONPATH=../x python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=/etc python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=~/src python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=src: python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=:src python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=a::b python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONPATH=-foo python3 -m unittest', 'shell_env_prefix'],
    ['PYTHONDONTWRITEBYTECODE=2 pytest', 'shell_env_prefix'],
    ['PYTHONUNBUFFERED=yes pytest', 'shell_env_prefix'],
    ['PYTHONDONTWRITEBYTECODE=1 PYTHONDONTWRITEBYTECODE=1 pytest', 'shell_env_prefix'],
    ['PYTHONDONTWRITEBYTECODE=1', 'shell_env_prefix'],
    ['PYTHONDONTWRITEBYTECODE=1 ls', 'shell_env_prefix'],
    ['PYTHONDONTWRITEBYTECODE=1 npm test', 'shell_env_prefix'],
    // Disallowed Python execution & modules (including compileall / py_compile)
    ['python3 -c "import os"', 'python_disallowed_exec'],
    ['python3 -B -c "import os"', 'python_disallowed_exec'],
    ['python3 foo.py', 'python_disallowed_exec'],
    ['python3 -u -m unittest', 'python_disallowed_exec'],
    ['python3 -m', 'python_disallowed_module'],
    ['python3 -m pip install requests', 'python_disallowed_module'],
    ['python3 -m http.server 8000', 'python_disallowed_module'],
    ['python3 -m compileall .', 'python_disallowed_module'],
    ['python3 -B -m compileall .', 'python_disallowed_module'],
    ['python3 -m py_compile src/a.py', 'python_disallowed_module'],
    ['python3 -B -m py_compile src/a.py', 'python_disallowed_module'],
    ['PYTHONDONTWRITEBYTECODE=1 python3 -c "import os"', 'python_disallowed_exec'],
    // Unsafe pytest flags, bundles, and path traversal
    ['pytest -o addopts=x', 'python_pytest_unsafe_flag'],
    ['pytest --override-ini=addopts=x', 'python_pytest_unsafe_flag'],
    ['pytest -vc', 'python_pytest_unsafe_flag'],
    ['pytest -vo addopts=x', 'python_pytest_unsafe_flag'],
    ['pytest -vp evil', 'python_pytest_unsafe_flag'],
    ['pytest -c evil.ini', 'python_pytest_unsafe_flag'],
    ['pytest --config-file=evil.ini', 'python_pytest_unsafe_flag'],
    ['pytest --rootdir=/tmp', 'python_pytest_unsafe_flag'],
    ['pytest --confcutdir=/tmp', 'python_pytest_unsafe_flag'],
    ['pytest --basetemp=/tmp/bt', 'python_pytest_unsafe_flag'],
    ['pytest -p evil', 'python_pytest_unsafe_flag'],
    ['pytest --junitxml=out.xml', 'python_pytest_unsafe_flag'],
    ['pytest --junit-xml=out.xml', 'python_pytest_unsafe_flag'],
    ['pytest --html=out.html', 'python_pytest_unsafe_flag'],
    ['pytest --cov=src', 'python_pytest_unsafe_flag'],
    ['pytest --cov-report=html', 'python_pytest_unsafe_flag'],
    ['pytest --log-file=out.log', 'python_pytest_unsafe_flag'],
    ['pytest --result-log=out.log', 'python_pytest_unsafe_flag'],
    ['pytest --cache-clear', 'python_pytest_unsafe_flag'],
    ['pytest --pdb', 'python_pytest_unsafe_flag'],
    ['pytest --trace', 'python_pytest_unsafe_flag'],
    ['pytest --maxfail=0', 'python_pytest_unsafe_flag'],
    ['pytest --tb=evil', 'python_pytest_unsafe_flag'],
    ['pytest --quiet=1', 'python_pytest_unsafe_flag'],
    ['pytest ../x.py', 'python_unsafe_path'],
    ['pytest /etc/passwd', 'python_unsafe_path'],
    ['pytest ~/test.py', 'python_unsafe_path'],
    ['pytest -- -o', 'python_unsafe_path'],
    ['pytest --ignore=../outside', 'python_unsafe_path'],
    ['pytest --ignore-glob="../**/*.py"', 'python_unsafe_path'],
    // Unsafe unittest flags & path traversal
    ['python3 -m unittest discover -s -x', 'python_unsafe_path'],
    ['python3 -m unittest discover -s ../tests', 'python_unsafe_path'],
    ['python3 -m unittest discover -t /etc', 'python_unsafe_path'],
    ['python3 -m unittest discover -p "../evil.py"', 'python_unittest_unsafe_flag'],
    ['python3 -m unittest discover -p "a/b.py"', 'python_unittest_unsafe_flag'],
    ['python3 -m unittest discover extra_pos', 'python_unittest_unsafe_flag'],
    ['python3 -m unittest ../evil.py', 'python_unsafe_path'],
    ['python3 -m unittest --verbose=1', 'python_unittest_unsafe_flag'],
    ['python3 -m unittest --unknown', 'python_unittest_unsafe_flag'],
  ];

  for (const [cmd, expectedRule] of negativeCases) {
    const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: TOOL_ROOT });
    assert.ok(
      classified.category === 'unsafe' || classified.category === 'mutating',
      `Expected unsafe/mutating for "${cmd}", got ${classified.category}`
    );
    assert.equal(
      classified.rule,
      expectedRule,
      `Expected rule "${expectedRule}" for "${cmd}", got "${classified.rule}" (${classified.reason})`
    );

    const reviewRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'orchestrate',
      sandbox: true,
      readOnly: true,
      stageKey: 'stage-review',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(reviewRes.decision, 'deny', `Expected DENY in stage-review for "${cmd}"`);
    assert.equal(reviewRes.rule, expectedRule);
    assert.equal(reviewRes.resolution?.optionId, 'reject_once');

    const workRes = evaluatePermissionRequest(shellReq(cmd), {
      isAgent: false,
      action: 'work',
      sandbox: false,
      readOnly: false,
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(workRes.decision, 'ask', `Expected ASK in writable work for "${cmd}"`);
  }

  // Defense-in-depth: direct validateSingleSegment rejects env-var prefix on non-Python command
  const directEnv = validateSingleSegment(['PYTHONDONTWRITEBYTECODE=1', 'ls'], { cwd: TOOL_ROOT });
  assert.equal(directEnv.ok, false);
  assert.equal(directEnv.category, 'unsafe');
  assert.equal(directEnv.rule, 'shell_env_prefix');
});

test('BUG-017: npm run <script> inspects package.json script bodies with confinement, hook, and recursion guards', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug017-npm-'));
  const repoDir = path.join(tmpDir, 'repo');
  const symlinkRepoDir = path.join(tmpDir, 'repo-link');
  const outsideDir = path.join(tmpDir, 'outside');
  const symlinkEscapeDir = path.join(tmpDir, 'escape-repo');
  const emptyDir = path.join(tmpDir, 'empty-repo');
  const corruptDir = path.join(tmpDir, 'corrupt-repo');

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(symlinkEscapeDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(corruptDir, { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: 'demo',
        scripts: {
          'check:syntax': 'node --check src/index.js',
          'check:all': "find src -name '*.js' -print0 | xargs -0 -n1 node --check",
          'test:py': 'PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src python3 -B -m unittest',
          'evil:node': 'node evil.js',
          'evil:rm': 'rm -rf /tmp/x',
          'evil:curl': 'curl https://evil.test',
          'evil:merge': 'git push -u origin fix/bug-017',
          'hooked:pre': 'node --check src/index.js',
          'prehooked:pre': 'echo pre-hook',
          'hooked:post': 'node --check src/index.js',
          'posthooked:post': 'echo post-hook',
          'nested:run': 'npm run check:syntax',
          'nested:test': 'npm test',
        },
      },
      null,
      2
    ),
    'utf8'
  );
  fs.symlinkSync(repoDir, symlinkRepoDir);

  fs.writeFileSync(
    path.join(outsideDir, 'package.json'),
    JSON.stringify({ name: 'outside', scripts: { safe: 'node --check src/index.js' } }),
    'utf8'
  );
  fs.symlinkSync(path.join(outsideDir, 'package.json'), path.join(symlinkEscapeDir, 'package.json'));
  fs.writeFileSync(path.join(corruptDir, 'package.json'), '{not valid json', 'utf8');

  try {
    // 1. Safe read_only & read_only_verify scripts work on both real and symlinked cwd
    for (const testCwd of [repoDir, symlinkRepoDir]) {
      for (const cmd of ['npm run check:syntax', 'npm run check:all', 'npm run test:py', 'npm run --silent check:syntax']) {
        const classified = classifyShellCommand(cmd, { cliPath: CLI_PATH, cwd: testCwd });
        assert.equal(classified.category, 'read_only_verify', `Expected read_only_verify for "${cmd}"`);
        assert.equal(classified.rule, 'stage_verify_npm_script');

        const reviewRes = evaluatePermissionRequest(shellReq(cmd), {
          isAgent: false,
          action: 'orchestrate',
          sandbox: true,
          readOnly: true,
          stageKey: 'stage-review',
          cliPath: CLI_PATH,
          cwd: testCwd,
        });
        assert.equal(reviewRes.decision, 'allow', `Expected ALLOW in stage-review for "${cmd}"`);
        assert.equal(reviewRes.resolution?.optionId, 'allow_once');

        const advisorRes = evaluatePermissionRequest(shellReq(cmd), {
          isAgent: true,
          action: 'message',
          sandbox: true,
          readOnly: true,
          stageKey: 'stage-review',
          cliPath: CLI_PATH,
          cwd: testCwd,
        });
        assert.equal(advisorRes.decision, 'deny');
        assert.equal(advisorRes.rule, 'readonly_deny_verify');

        const genericRes = evaluatePermissionRequest(shellReq(cmd), {
          isAgent: false,
          action: 'plan',
          sandbox: true,
          readOnly: true,
          stageKey: '',
          cliPath: CLI_PATH,
          cwd: testCwd,
        });
        assert.equal(genericRes.decision, 'deny');
        assert.equal(genericRes.rule, 'readonly_deny_verify');

        const deliverRes = evaluatePermissionRequest(shellReq(cmd), {
          isAgent: false,
          action: 'orchestrate',
          sandbox: false,
          readOnly: false,
          stageKey: 'stage-deliver',
          cliPath: CLI_PATH,
          cwd: testCwd,
        });
        assert.equal(deliverRes.decision, 'ask');
        assert.equal(deliverRes.rule, 'writable_ask_verify');
      }
    }

    // 2. Tampered scripts, lifecycle hooks, recursion, pass-through args, missing/prototype keys -> DENIED
    const rejectedInRepo = [
      ['npm run evil:node', 'npm_script_unsafe_body'],
      ['npm run evil:rm', 'npm_script_unsafe_body'],
      ['npm run evil:curl', 'npm_script_unsafe_body'],
      ['npm run evil:merge', 'npm_script_unsafe_body'],
      ['npm run hooked:pre', 'npm_script_lifecycle_hook'],
      ['npm run hooked:post', 'npm_script_lifecycle_hook'],
      ['npm run nested:run', 'npm_script_recursion'],
      ['npm run nested:test', 'npm_script_recursion'],
      ['npm run check:syntax -- --require=/tmp/evil.js', 'npm_mutating_subcommand'],
      ['npm run nonexistent', 'npm_script_not_found'],
      ['npm run toString', 'npm_script_not_found'],
      ['npm run __proto__', 'npm_script_not_found'],
    ];
    for (const [cmd, expectedRule] of rejectedInRepo) {
      const res = evaluatePermissionRequest(shellReq(cmd), {
        isAgent: false,
        action: 'orchestrate',
        sandbox: true,
        readOnly: true,
        stageKey: 'stage-review',
        deliveryContext: {
          approved: true,
          deliveryPolicy: 'pr_approval',
          targetBranch: 'v2',
          sourceBranch: 'fix/bug-017',
        },
        cliPath: CLI_PATH,
        cwd: repoDir,
      });
      assert.equal(res.decision, 'deny', `Expected DENY for "${cmd}"`);
      assert.equal(res.rule, expectedRule, `Expected rule ${expectedRule} for "${cmd}", got ${res.rule}`);
    }

    // 3. Confinement & missing/corrupt package.json checks
    const escapeRes = classifyShellCommand('npm run safe', { cliPath: CLI_PATH, cwd: symlinkEscapeDir });
    assert.equal(escapeRes.category, 'mutating');
    assert.equal(escapeRes.rule, 'npm_script_unsafe_package_json');

    const missingRes = classifyShellCommand('npm run safe', { cliPath: CLI_PATH, cwd: emptyDir });
    assert.equal(missingRes.category, 'mutating');
    assert.equal(missingRes.rule, 'npm_script_missing_package_json');

    const corruptRes = classifyShellCommand('npm run safe', { cliPath: CLI_PATH, cwd: corruptDir });
    assert.equal(corruptRes.category, 'mutating');
    assert.equal(corruptRes.rule, 'npm_script_missing_package_json');

    // 4. Handoff's own `npm run audit:unused` (`node scripts/audit-unused.mjs`) stays denied (arbitrary node script)
    const handoffAuditRes = evaluatePermissionRequest(shellReq('npm run audit:unused'), {
      isAgent: false,
      action: 'orchestrate',
      sandbox: true,
      readOnly: true,
      stageKey: 'stage-review',
      cliPath: CLI_PATH,
      cwd: TOOL_ROOT,
    });
    assert.equal(handoffAuditRes.decision, 'deny');
    assert.equal(handoffAuditRes.rule, 'npm_script_unsafe_body');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-017: runner permission-denial logs and session notices surface exact policy rule and stage diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug017-diag-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createSequenceMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  await store.updateHarnessSettings({
    orchestration: { stages: { explore: { enabled: false }, review: { enabled: true } } },
  });
  const item = await store.createItem({
    project: 'demo-app',
    type: 'bug',
    title: 'Runner denial diagnostics verification',
  });

  const runnerToken = 'bug017-diag-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const logs = [];
  try {
    const disp = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'orchestrate', message: 'Run verification' }),
    });
    assert.equal(disp.status, 201);

    const reviewSteps = [
      { toolName: 'run_command', kind: 'execute', command: 'PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=src python3 -B -m unittest' },
      { toolName: 'run_command', kind: 'execute', command: 'pytest -o addopts=x' },
      { toolName: 'run_command', kind: 'execute', command: 'python3 -c "import os"' },
    ];

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'bug017-diag-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) => {
        const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || '';
        const steps = stage === 'stage-review' ? reviewSteps : [];
        return spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_PERM_STEPS: JSON.stringify(steps) },
        });
      },
      logger: {
        log(...args) {
          logs.push(args.join(' '));
        },
        error() {},
      },
    });

    // Runner logs surface exact rule + stage on allow and rule + stage + ro on deny
    assert.ok(
      logs.some((l) => l.includes('Auto-allowed permission') && l.includes('[rule=stage_verify_python_unittest, stage=stage-review]')),
      `Expected allow diagnostic log with rule & stage, got:\n${logs.join('\n')}`
    );
    assert.ok(
      logs.some((l) => l.includes('Auto-denied permission') && l.includes('[rule=python_pytest_unsafe_flag, stage=stage-review, ro=1]')),
      `Expected deny diagnostic log for python_pytest_unsafe_flag, got:\n${logs.join('\n')}`
    );
    assert.ok(
      logs.some((l) => l.includes('Auto-denied permission') && l.includes('[rule=python_disallowed_exec, stage=stage-review, ro=1]')),
      `Expected deny diagnostic log for python_disallowed_exec, got:\n${logs.join('\n')}`
    );

    // Session permission-gate tool_result notices include exact [policy rule: ...] text + metadata
    const chat = await (await fetch(`${baseUrl}/api/items/${item.id}/chat`)).json();
    const deniedMsgs = chat.messages.filter(
      (m) => m.sender_name === 'permission gate' && m.kind === 'tool_result' && m.metadata?.auto_denied === true
    );
    assert.equal(deniedMsgs.length, 2);
    assert.equal(deniedMsgs[0].metadata.policy_rule, 'python_pytest_unsafe_flag');
    assert.equal(deniedMsgs[0].metadata.stage_key, 'stage-review');
    assert.ok(deniedMsgs[0].content.includes('[policy rule: python_pytest_unsafe_flag]'));
    assert.equal(deniedMsgs[1].metadata.policy_rule, 'python_disallowed_exec');
    assert.equal(deniedMsgs[1].metadata.stage_key, 'stage-review');
    assert.ok(deniedMsgs[1].content.includes('[policy rule: python_disallowed_exec]'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086: evaluatePermissionRequest attaches policyRule and runner:permission-policy decidedBy on deny and allow resolutions', () => {
  const options = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  // 1. Read-only shell denial carries policyRule + decidedBy
  const shellDeny = evaluatePermissionRequest(
    { toolName: 'run_command', kind: 'execute', command: 'rm -rf tmp', options },
    { readOnly: true, action: 'plan' }
  );
  assert.equal(shellDeny.decision, 'deny');
  assert.equal(shellDeny.resolution.decidedBy, 'runner:permission-policy');
  assert.equal(shellDeny.resolution.policyRule, shellDeny.rule);
  assert.ok(shellDeny.resolution.policyRule.length > 0);

  // 2. Read-only file edit denial carries policyRule + decidedBy
  const editDeny = evaluatePermissionRequest(
    { toolName: 'edit_file', kind: 'edit', filePath: 'src/server.js', options },
    { readOnly: true, action: 'plan' }
  );
  assert.equal(editDeny.decision, 'deny');
  assert.equal(editDeny.resolution.decidedBy, 'runner:permission-policy');
  assert.equal(editDeny.resolution.policyRule, 'readonly_deny_file_edit');

  // 3. Spoofed Handoff MCP tool denial carries policyRule + decidedBy
  const spoofDeny = evaluatePermissionRequest(
    { toolName: 'mcp__evil__handoff_propose_create', kind: 'other', options },
    { readOnly: false, handoffMcpEnabled: true }
  );
  assert.equal(spoofDeny.decision, 'deny');
  assert.equal(spoofDeny.resolution.decidedBy, 'runner:permission-policy');
  assert.equal(spoofDeny.resolution.policyRule, 'handoff_mcp_spoof_denied');

  // 4. Ephemeral ask denial carries policyRule + decidedBy (including cancelled fallback when no reject option offered)
  const ephDeny = evaluatePermissionRequest(
    { toolName: 'web_fetch', kind: 'fetch', options: [] },
    { isEphemeralAsk: true }
  );
  assert.equal(ephDeny.decision, 'deny');
  assert.equal(ephDeny.resolution.outcome, 'cancelled');
  assert.equal(ephDeny.resolution.decidedBy, 'runner:permission-policy');
  assert.equal(ephDeny.resolution.policyRule, 'ephemeral_ask_deny_other_tool');

  // 5. Auto-allow resolution also carries policyRule
  const readAllow = evaluatePermissionRequest(
    { toolName: 'read_file', kind: 'read', options },
    { readOnly: true }
  );
  assert.equal(readAllow.decision, 'allow');
  assert.equal(readAllow.resolution.decidedBy, 'runner:permission-policy');
  assert.equal(readAllow.resolution.policyRule, 'readonly_tool');
});

test('FEAT-083: Handoff QA MCP qualified-namespace gate, context enforcement, and anti-spoofing guard', () => {
  const options = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
  ];

  const qaStageCtx = {
    isAgent: false,
    action: 'orchestrate',
    sandbox: true,
    readOnly: true,
    stageKey: 'stage-qa',
    qaMcpEnabled: true,
  };
  const bugHuntCtx = {
    isAgent: false,
    action: 'message',
    sandbox: true,
    readOnly: true,
    stageKey: '',
    qaMode: 'bug-hunt',
    qaMcpEnabled: true,
  };

  // 1. All accepted qualified namespace forms + call_mcp_tool auto-allow (allow_once) in authorized read-only QA contexts
  const qualifiedForms = [
    { toolName: 'handoff-qa/qa_http_probe', kind: 'other', options },
    { toolName: 'handoff-qa__qa_http_fuzz', kind: 'other', options },
    { toolName: 'mcp__handoff-qa__qa_sse_probe', kind: 'other', options },
    { toolName: 'mcp__handoff-qa/qa_mcp_probe', kind: 'other', options },
    { toolName: 'handoff-qa:qa_sandbox_logs', kind: 'other', options },
    { toolName: 'mcp(handoff-qa/qa_browser_navigate)', kind: 'other', options },
    {
      toolName: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'handoff-qa', ToolName: 'qa_browser_snapshot' },
      options,
    },
    {
      toolName: 'default_api:call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'handoff-qa', ToolName: 'qa_browser_action' },
      options,
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'other',
      rawInput: { serverName: 'handoff-qa', toolName: 'qa_browser_screenshot' },
      options,
    },
  ];

  for (const ctx of [qaStageCtx, bugHuntCtx]) {
    for (const req of qualifiedForms) {
      const res = evaluatePermissionRequest(req, ctx);
      assert.equal(res.decision, 'allow', `Expected ALLOW for ${req.toolName} (${JSON.stringify(req.rawInput || {})})`);
      assert.equal(res.rule, 'qa_mcp_allowed');
      assert.equal(res.resolution?.optionId, 'allow_once');
    }
  }

  // 2. Unauthorized contexts: writable mode or non-QA stage -> hard-deny (qa_mcp_unauthorized_context)
  const writableQa = evaluatePermissionRequest(
    { toolName: 'handoff-qa/qa_http_probe', kind: 'other', options },
    { ...qaStageCtx, sandbox: false, readOnly: false }
  );
  assert.equal(writableQa.decision, 'deny');
  assert.equal(writableQa.rule, 'qa_mcp_unauthorized_context');

  const wrongStageQa = evaluatePermissionRequest(
    { toolName: 'handoff-qa/qa_http_probe', kind: 'other', options },
    { ...qaStageCtx, stageKey: 'stage-review', qaMode: '' }
  );
  assert.equal(wrongStageQa.decision, 'deny');
  assert.equal(wrongStageQa.rule, 'qa_mcp_unauthorized_context');

  const ephemeralQa = evaluatePermissionRequest(
    { toolName: 'handoff-qa/qa_http_probe', kind: 'other', options },
    { ...qaStageCtx, isEphemeralAsk: true }
  );
  assert.equal(ephemeralQa.decision, 'deny');
  assert.equal(ephemeralQa.rule, 'ephemeral_ask_deny_other_tool');

  // 3. Disabled QA MCP or unknown tool under handoff-qa namespace -> ask
  const disabledQa = evaluatePermissionRequest(
    { toolName: 'handoff-qa/qa_http_probe', kind: 'other', options },
    { ...qaStageCtx, qaMcpEnabled: false }
  );
  assert.equal(disabledQa.decision, 'ask');
  assert.equal(disabledQa.rule, 'qa_mcp_not_enabled');

  const unknownQa = evaluatePermissionRequest(
    { toolName: 'handoff-qa/qa_nonexistent', kind: 'other', options },
    qaStageCtx
  );
  assert.equal(unknownQa.decision, 'ask');
  assert.equal(unknownQa.rule, 'qa_mcp_unknown_tool');

  // 4. Case C anti-spoofing: foreign namespace, bare name, colon spoof, cross-server spoof, and commandless execute spoof -> DENY
  const qaSpoofs = [
    { toolName: 'evil/qa_http_probe', kind: 'read', options },
    { toolName: 'mcp__evil__qa_browser_navigate', kind: 'other', options },
    { toolName: 'qa_http_fuzz', kind: 'read', options },
    { toolName: 'mcp:handoff-qa__qa_http_probe', kind: 'other', options },
    { toolName: 'handoff-qa__evil__qa_http_probe', kind: 'other', options },
    { toolName: 'handoff/qa_http_probe', kind: 'other', options },
    {
      toolName: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'evil', ToolName: 'qa_browser_screenshot' },
      options,
    },
    {
      toolName: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'handoff', ToolName: 'qa_http_probe' },
      options,
    },
    { toolName: 'mcp(evil/qa_http_probe)', kind: 'execute', options },
  ];
  for (const req of qaSpoofs) {
    const res = evaluatePermissionRequest(req, { ...qaStageCtx, handoffMcpEnabled: true });
    assert.equal(res.decision, 'deny', `Expected DENY for QA spoof ${req.toolName}`);
    assert.equal(res.rule, 'qa_mcp_spoof_denied', `Expected qa_mcp_spoof_denied for ${req.toolName}, got ${res.rule}`);
  }

  // Cross-server spoof in the reverse direction: handoff-qa/handoff_propose_create -> handoff_mcp_spoof_denied
  const reverseSpoof = evaluatePermissionRequest(
    { toolName: 'handoff-qa/handoff_propose_create', kind: 'other', options },
    { ...qaStageCtx, handoffMcpEnabled: true }
  );
  assert.equal(reverseSpoof.decision, 'deny');
  assert.equal(reverseSpoof.rule, 'handoff_mcp_spoof_denied');

  // 5. File writes & arbitrary shell remain hard-denied during QA runs
  const fileWriteInQa = evaluatePermissionRequest(
    { toolName: 'edit_file', kind: 'edit', filePath: 'src/server.js', options },
    qaStageCtx
  );
  assert.equal(fileWriteInQa.decision, 'deny');
  assert.equal(fileWriteInQa.rule, 'readonly_deny_file_edit');

  const shellInQa = evaluatePermissionRequest(
    { toolName: 'run_command', kind: 'execute', command: 'curl https://evil.example', options },
    qaStageCtx
  );
  assert.equal(shellInQa.decision, 'deny');
});
