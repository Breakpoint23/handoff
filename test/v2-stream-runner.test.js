import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AgyStreamParser,
  normalizeUsage,
  formatCompactNumber,
  formatDuration,
} from '../src/core/stream-parser.js';
import { buildRunnerPrompt, buildAgyStreamArgs } from '../src/core/runner.js';
import { buildOrchestratorPrompt, hasExistingPlan } from '../src/core/orchestrator.js';

test('AgyStreamParser extracts conversation ID, deltas, tool calls, sub-agents, and usage', () => {
  const parser = new AgyStreamParser();

  const lines = [
    JSON.stringify({ type: 'init', conversation_id: 'conv-abc-123' }),
    JSON.stringify({ type: 'delta', delta: 'Investigating ' }),
    JSON.stringify({ type: 'delta', delta: 'the codebase...' }),
    JSON.stringify({
      type: 'tool_use',
      id: 'call-1',
      name: 'read_file',
      input: { Path: '/repo/src/app.js' },
    }),
    JSON.stringify({
      type: 'tool_result',
      tool_use_id: 'call-1',
      content: 'export function hello() {}',
    }),
    JSON.stringify({
      type: 'tool_use',
      id: 'sub-call-1',
      name: 'invoke_subagent',
      input: {
        TypeName: 'research',
        Model: 'flash',
        Role: 'Codebase Explorer',
        Prompt: 'Find auth routes',
      },
    }),
    JSON.stringify({
      type: 'tool_result',
      tool_use_id: 'sub-call-1',
      content: JSON.stringify({ conversationId: 'sub-conv-999', summary: 'Found auth in src/server.js' }),
    }),
    JSON.stringify({
      type: 'result',
      conversation_id: 'conv-abc-123',
      response: 'All done! Auth is in src/server.js.',
      num_turns: 4,
      duration_seconds: 12.4,
      usage: {
        input_tokens: 12000,
        output_tokens: 1500,
        cache_read_tokens: 8000,
        total_tokens: 13500,
      },
    }),
  ];

  // Feed in arbitrary split chunks to test line buffering
  const fullPayload = lines.join('\n') + '\n';
  const events = [];
  for (let i = 0; i < fullPayload.length; i += 37) {
    events.push(...parser.pushChunk(fullPayload.slice(i, i + 37)));
  }
  events.push(...parser.flush());

  const convEv = events.find((e) => e.type === 'conversation_id');
  assert.equal(convEv.conversationId, 'conv-abc-123');

  const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(deltas, 'Investigating the codebase...');

  const toolCalls = events.filter((e) => e.type === 'message' && e.kind === 'tool_call');
  assert.equal(toolCalls.length, 1);
  assert.match(toolCalls[0].content, /read_file/);

  const subEvents = events.filter((e) => e.type === 'subagent');
  assert.equal(subEvents.length, 2);
  assert.equal(subEvents[0].role, 'Codebase Explorer');
  assert.equal(subEvents[0].model, 'flash');
  assert.equal(subEvents[0].status, 'running');
  assert.equal(subEvents[1].status, 'completed');
  assert.equal(subEvents[1].conversationId, 'sub-conv-999');

  const summary = parser.getSummary();
  assert.equal(summary.conversationId, 'conv-abc-123');
  assert.equal(summary.response, 'All done! Auth is in src/server.js.');
  assert.equal(summary.numTurns, 4);
  assert.equal(summary.usage.total_tokens, 13500);
  assert.equal(summary.usage.cache_read_tokens, 8000);
});

test('Orchestrator & Runner prompts adapt to action and existing plans', () => {
  const item = {
    id: 'FEAT-001',
    project: 'handoff',
    type: 'feature',
    status: 'todo',
    priority: 'high',
    title: 'Add live chat',
    body: 'Initial request',
  };

  assert.equal(hasExistingPlan(item.body, []), false);
  assert.equal(hasExistingPlan(item.body, [{ kind: 'plan', content: 'Plan details' }]), true);

  const orchFresh = buildOrchestratorPrompt({
    item,
    project: { name: 'Handoff', repo: 'https://github.com/Breakpoint23/handoff' },
    session: { id: 'sess-1', action: 'orchestrate', user_message: 'Build it' },
    recentMessages: [],
  });
  assert.match(orchFresh, /Codebase Explorer/);
  assert.match(orchFresh, /Independent Code Reviewer/);

  const orchWithPlan = buildOrchestratorPrompt({
    item,
    project: { name: 'Handoff' },
    session: { id: 'sess-2', action: 'orchestrate', user_message: 'Build it' },
    recentMessages: [{ kind: 'plan', content: '#### Proposed Plan\n1. Do X' }],
  });
  assert.match(orchWithPlan, /SKIP REDUNDANT EXPLORATION/);

  const planPrompt = buildRunnerPrompt({
    item,
    project: { name: 'Handoff' },
    session: { id: 'sess-3', action: 'plan', user_message: 'Check files' },
  });
  assert.match(planPrompt, /PLAN FIRST/);
  assert.match(planPrompt, /READ-ONLY/);

  const args = buildAgyStreamArgs({
    prompt: 'hello',
    resumeChatId: 'conv-1',
    sandbox: true,
    addDir: '',
  });
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('stream-json'));
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('--sandbox'));
});

test('Formatting & usage helpers work accurately', () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(formatCompactNumber(12500), '12.5k');
  assert.equal(formatCompactNumber(1500000), '1.5M');
  assert.equal(formatDuration(125000), '2m 5s');
});
