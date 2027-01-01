import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SseHub } from '../src/core/sse-hub.js';
import { hashPassword } from '../src/core/auth.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import { connectMultiItemStream } from '../public/js/api.js';
import {
  buildChatPickerEntries,
  filterAndGroupChatPickerEntries,
  findSelectableIndex,
  renderChatPickerListHtml,
  createChatPickerController,
} from '../public/js/modules/chat-picker.js';
import {
  SPLIT_CANVAS_TUCK_BREAKPOINT_PX,
  isSplitChatEligible,
  computeSplitCanvasMode,
  resolveSidebarClickForSplit,
  createChatPaneController,
} from '../public/js/modules/chat-pane.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMockSsePair({ failOnWrite = false } = {}) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.headCalls = [];
  res.chunks = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.endCalls = 0;
  res.writeHead = (status, headers) => {
    res.headCalls.push({ status, headers });
  };
  res.write = (chunk) => {
    if (failOnWrite) throw new Error('broken pipe');
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.endCalls += 1;
    res.writableEnded = true;
  };
  return { req, res };
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) {
      for (const n of names) if (n) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function makeFakeNode(tagName = 'DIV', { classes = [], dataset = {}, attrs = {} } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const node = {
    tagName,
    dataset: { ...dataset },
    classList: makeClassList(classes),
    parentNode: null,
    parentElement: null,
    children: [],
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    scrollTop: 0,
    scrollHeight: 200,
    clientHeight: 200,
    offsetTop: 0,
    offsetHeight: 40,
    focused: false,
    isConnected: true,
    get firstElementChild() {
      return this.children[0] || null;
    },
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    },
    setAttribute(k, v) {
      attrMap.set(k, String(v));
    },
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    removeAttribute(k) {
      attrMap.delete(k);
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== this) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      if (!this.children.includes(child)) this.children.push(child);
      child.parentNode = this;
      child.parentElement = this;
      return child;
    },
    insertBefore(child, refNode) {
      if (!child) return child;
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      const refIdx = refNode ? this.children.indexOf(refNode) : -1;
      if (refIdx >= 0) this.children.splice(refIdx, 0, child);
      else this.children.push(child);
      child.parentNode = this;
      child.parentElement = this;
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      return child;
    },
    querySelector(sel) {
      const roleMatch = /^\[data-pane-role="([^"]+)"\]$/.exec(sel);
      if (roleMatch) {
        const want = roleMatch[1];
        const walk = (n) => {
          if (n.dataset?.paneRole === want) return n;
          for (const c of n.children || []) {
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(this);
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(
        type,
        listeners.get(type).filter((cb) => cb !== fn)
      );
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        fn(event);
      }
    },
    focus() {
      this.focused = true;
    },
    select() {},
  };
  return node;
}

function buildFakePaneTemplate() {
  const roles = {};
  const root = makeFakeNode('SECTION', { classes: ['split-chat-pane'], dataset: { paneRole: 'root' } });
  const roleNames = [
    'header',
    'threadId',
    'title',
    'summary',
    'swapBtn',
    'closeBtn',
    'pickerView',
    'pickerInput',
    'pickerList',
    'pickerCancelBtn',
    'chatView',
    'subagentsBar',
    'subagentsList',
    'pendingStrip',
    'timeline',
    'scrollBottomBtn',
    'streamingBubble',
    'streamingSender',
    'streamingContent',
    'composer',
    'modePopover',
    'modePill',
    'modePillIcon',
    'modePillLabel',
    'profileSelect',
    'input',
    'stopBtn',
    'sendBtn',
  ];
  roles.root = root;
  for (const name of roleNames) {
    const child = makeFakeNode(name === 'profileSelect' ? 'SELECT' : 'DIV', {
      classes: name === 'chatView' || name === 'streamingBubble' || name === 'modePopover' || name === 'stopBtn' ? ['hidden'] : [],
      dataset: { paneRole: name },
    });
    if (name === 'profileSelect') child.value = 'standard';
    roles[name] = child;
    root.appendChild(child);
  }
  const templateEl = {
    content: {
      cloneNode() {
        return root;
      },
    },
  };
  return { templateEl, roles };
}

test('SseHub.subscribeItems deduplicates keepalives, tags itemId non-mutatingly, cleans up all keys, and closes once', () => {
  const hub = new SseHub({ keepaliveMs: 60_000 });
  try {
    const { req, res } = createMockSsePair();
    hub.subscribeItems(['feat-001', 'FEAT-002', 'FEAT-001', ''], req, res);

    assert.equal(res.headCalls.length, 1, 'Multiplexed subscription must call writeHead once');
    assert.deepEqual(res.chunks, [': connected\n\n']);
    assert.equal(hub.itemClients.size, 2);
    assert.equal(hub.itemClients.get('FEAT-001').has(res), true);
    assert.equal(hub.itemClients.get('FEAT-002').has(res), true);

    // Non-mutating additive itemId tagging
    const callerPayload = { text: 'hello' };
    hub.emitItem('feat-001', 'delta', callerPayload);
    assert.equal(Object.hasOwn(callerPayload, 'itemId'), false, 'emitItem must not mutate caller data');
    assert.equal(res.chunks.length, 2);
    const parsedLine = res.chunks[1].split('\n').find((l) => l.startsWith('data: '));
    assert.deepEqual(JSON.parse(parsedLine.slice(6)), { itemId: 'FEAT-001', text: 'hello' });

    // Non-object payloads pass through unchanged
    hub.emitItem('FEAT-002', 'ping_val', ['a', 'b']);
    const arrLine = res.chunks[2].split('\n').find((l) => l.startsWith('data: '));
    assert.deepEqual(JSON.parse(arrLine.slice(6)), ['a', 'b']);

    // Deduplicated keepalive: exactly 1 ping per tick despite 2 subscribed keys
    const beforePing = res.chunks.length;
    hub.sendKeepalive();
    assert.equal(res.chunks.length - beforePing, 1, 'Multiplexed client must receive exactly 1 ping per tick');
    assert.equal(res.chunks[beforePing], ': ping\n\n');

    // Disconnect cleans up ALL subscribed keys and prunes empty sets
    req.emit('close');
    assert.equal(hub.itemClients.size, 0, 'Disconnect must prune all subscribed item keys');

    // closeAll ends multiplexed res only once
    const pair2 = createMockSsePair();
    hub.subscribeItems(['FEAT-001', 'FEAT-002', 'FEAT-003'], pair2.req, pair2.res);
    hub.closeAll();
    assert.equal(pair2.res.endCalls, 1, 'closeAll must end multiplexed res exactly once');
    assert.equal(hub.itemClients.size, 0);
  } finally {
    hub.closeAll();
  }
});

test('GET /api/items/stream enforces auth, 400/404 validation, max-8 cap, live multiplexing, and preserves single-item stream', async () => {
  const store = new MemoryDbStore();
  const hub = new SseHub({ keepaliveMs: 60_000 });
  const passwordHash = hashPassword('split-secret-123');
  const { server, baseUrl } = await startTestServer(
    store,
    { auth: { username: 'admin', passwordHash, sessionSecret: 'b'.repeat(64) } },
    { sseHub: hub }
  );

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff' });
    const itemA = await store.createItem({ project: 'handoff', type: 'feature', title: 'Pane 1 chat' });
    const itemB = await store.createItem({ project: 'handoff', type: 'feature', title: 'Pane 2 chat' });
    const itemC = await store.createItem({ project: 'handoff', type: 'bug', title: 'Other chat' });

    // 0. Unauthenticated request is rejected
    const unauthRes = await fetch(`${baseUrl}/api/items/stream?ids=${itemA.id}`);
    assert.equal(unauthRes.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'split-secret-123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const authHeaders = { Cookie: cookie };

    // 1. Fail-closed 400 on empty ids
    const emptyRes = await fetch(`${baseUrl}/api/items/stream`, { headers: authHeaders });
    assert.equal(emptyRes.status, 400);
    const blankRes = await fetch(`${baseUrl}/api/items/stream?ids=%20,%20`, { headers: authHeaders });
    assert.equal(blankRes.status, 400);

    // 2. Fail-closed 400 on > 8 distinct ids
    const nineIds = Array.from({ length: 9 }, (_, i) => `FEAT-00${i + 1}`).join(',');
    const tooManyRes = await fetch(`${baseUrl}/api/items/stream?ids=${nineIds}`, {
      headers: authHeaders,
    });
    assert.equal(tooManyRes.status, 400);

    // 3. Fail-closed 404 when any requested item is missing
    const missingRes = await fetch(`${baseUrl}/api/items/stream?ids=${itemA.id},FEAT-999`, {
      headers: authHeaders,
    });
    assert.equal(missingRes.status, 404);
    const missingJson = await missingRes.json();
    assert.deepEqual(missingJson.missingIds, ['FEAT-999']);

    // 4. Live multiplexed stream receives events for A and B (tagged with itemId), ignores C
    const ctrl = new AbortController();
    const multiRes = await fetch(`${baseUrl}/api/items/stream?ids=${itemA.id},${itemB.id}`, {
      headers: authHeaders,
      signal: ctrl.signal,
    });
    assert.equal(multiRes.status, 200);
    assert.match(multiRes.headers.get('content-type') || '', /text\/event-stream/);

    const received = [];
    const reader = multiRes.body.getReader();
    const dec = new TextDecoder();
    const readDone = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          received.push(dec.decode(value));
        }
      } catch {
        // Expected on abort
      }
    })();

    // Give stream a tick to register
    await new Promise((r) => setTimeout(r, 30));
    hub.emitItem(itemA.id, 'delta', { text: 'from-A' });
    hub.emitItem(itemC.id, 'delta', { text: 'from-C-ignored' });
    hub.emitItem(itemB.id, 'delta', { text: 'from-B' });
    await new Promise((r) => setTimeout(r, 40));
    ctrl.abort();
    await readDone;

    const joined = received.join('');
    assert.ok(joined.includes(`"itemId":"${itemA.id}"`), 'Expected FEAT-001 itemId tag');
    assert.ok(joined.includes('"text":"from-A"'));
    assert.ok(joined.includes(`"itemId":"${itemB.id}"`), 'Expected FEAT-002 itemId tag');
    assert.ok(joined.includes('"text":"from-B"'));
    assert.equal(joined.includes('from-C-ignored'), false, 'Unsubscribed item events must not leak');

    // 5. Single-item GET /api/items/:id/stream stays backward compatible
    const singleCtrl = new AbortController();
    const singleRes = await fetch(`${baseUrl}/api/items/${itemA.id}/stream`, {
      headers: authHeaders,
      signal: singleCtrl.signal,
    });
    assert.equal(singleRes.status, 200);
    const singleChunks = [];
    const sReader = singleRes.body.getReader();
    const sDone = (async () => {
      try {
        while (true) {
          const { done, value } = await sReader.read();
          if (done) break;
          singleChunks.push(dec.decode(value));
        }
      } catch {
        // Expected on abort
      }
    })();
    await new Promise((r) => setTimeout(r, 25));
    hub.emitItem(itemA.id, 'delta', { text: 'single-ok' });
    await new Promise((r) => setTimeout(r, 30));
    singleCtrl.abort();
    await sDone;
    assert.ok(singleChunks.join('').includes('"text":"single-ok"'));
  } finally {
    hub.closeAll();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('connectMultiItemStream builds deduped URL, handles empty IDs safely, and dispatches parsed events', () => {
  const OriginalES = globalThis.EventSource;
  const instances = [];

  class FakeEventSource {
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.closed = false;
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, payload) {
      for (const fn of this.listeners.get(type) || []) {
        fn({ data: JSON.stringify(payload) });
      }
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  globalThis.EventSource = FakeEventSource;
  try {
    const emptyHandle = connectMultiItemStream([], {});
    assert.equal(emptyHandle.isClosed(), true);
    assert.equal(instances.length, 0);

    const deltas = [];
    const handle = connectMultiItemStream(['feat-001', 'FEAT-002', 'FEAT-001'], {
      delta: (data) => deltas.push(data),
    });
    assert.equal(instances.length, 1);
    assert.equal(instances[0].url, './api/items/stream?ids=FEAT-001,FEAT-002');
    assert.equal(handle.isClosed(), false);

    instances[0].emit('delta', { itemId: 'FEAT-002', text: 'hi' });
    assert.deepEqual(deltas, [{ itemId: 'FEAT-002', text: 'hi' }]);

    handle.close();
    assert.equal(instances[0].closed, true);
    assert.equal(handle.isClosed(), true);
  } finally {
    globalThis.EventSource = OriginalES;
  }
});

test('chat-picker disables Pane 1 thread, initializes to first enabled row, skips disabled rows on arrows, and handles all-disabled safely', () => {
  // Pure findSelectableIndex bounded O(n) tests
  assert.equal(findSelectableIndex([], 0, 1), -1);
  assert.equal(findSelectableIndex([{ isDisabled: true }, { isDisabled: true }], 0, 1), -1);
  assert.equal(findSelectableIndex([{ isDisabled: true }, { isDisabled: false }, { isDisabled: true }], 0, 1), 1);
  assert.equal(findSelectableIndex([{ isDisabled: false }, { isDisabled: true }, { isDisabled: false }], 1, -1), 0);

  const projects = [{ slug: 'handoff', name: 'Handoff', color: '#5b5ef0' }];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
    { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
  ];
  const items = [
    { id: 'FEAT-067', project: 'handoff', type: 'feature', status: 'in_progress', title: 'Split Chat' },
  ];

  // Pane 1 is AGENT-WORKSPACE (which would normally be flat index 0!)
  const entries = buildChatPickerEntries({
    projects,
    items,
    agents,
    activeItemId: 'AGENT-WORKSPACE',
    disabledItemIds: ['AGENT-WORKSPACE'],
    disabledLabel: 'Open in Pane 1',
    secondaryItemId: 'FEAT-067',
  });
  const grouped = filterAndGroupChatPickerEntries(entries, { query: '', activeProject: 'handoff' });
  assert.equal(grouped.flatEntries[0].id, 'AGENT-WORKSPACE');
  assert.equal(grouped.flatEntries[0].isDisabled, true);
  assert.equal(grouped.flatEntries[0].disabledLabel, 'Open in Pane 1');

  // Rendered HTML marks disabled row, omits aria-selected="true" on disabled row, and includes Pane 2 pill
  const html = renderChatPickerListHtml({
    groups: grouped.groups,
    flatEntries: grouped.flatEntries,
    selectedIndex: 1,
    query: '',
  });
  assert.ok(html.includes('chat-picker-option is-disabled'));
  assert.ok(html.includes('disabled aria-disabled="true"'));
  assert.ok(html.includes('chat-picker-pill is-pane-locked">Open in Pane 1</span>'));
  assert.ok(html.includes('>Pane 2</span>'));

  // All-disabled render has zero .is-selected rows
  const allDisabledHtml = renderChatPickerListHtml({
    groups: [{ slug: 'general', name: 'Workspace', tone: 'accent', entries: [grouped.flatEntries[0]] }],
    flatEntries: [grouped.flatEntries[0]],
    selectedIndex: -1,
    query: '',
  });
  assert.equal(allDisabledHtml.includes('is-selected'), false);
  assert.equal(allDisabledHtml.includes('aria-selected="true"'), false);

  // Controller skips disabled index 0 on open, skips disabled on ArrowUp/Down, blocks Enter/click
  const inputEl = makeFakeNode('INPUT');
  const listEl = makeFakeNode('DIV');
  const picked = [];
  const ctrl = createChatPickerController({
    inputEl,
    listEl,
    getData: () => ({
      projects,
      items,
      agents,
      activeProject: 'handoff',
      disabledItemIds: ['AGENT-WORKSPACE'],
      disabledLabel: 'Open in Pane 1',
    }),
    onSelect: (entry) => picked.push(entry.id),
  });

  ctrl.open();
  assert.equal(ctrl.getState().selectedIndex, 1, 'Initial selection must skip disabled row 0');

  // ArrowUp from index 1 wraps past disabled index 0 to index 2
  inputEl.dispatch('keydown', { key: 'ArrowUp', preventDefault() {} });
  assert.equal(ctrl.getState().selectedIndex, 2);

  // ArrowDown from index 2 wraps past disabled index 0 back to index 1
  inputEl.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(ctrl.getState().selectedIndex, 1);

  // Clicking disabled button is ignored
  listEl.dispatch('click', {
    target: {
      closest: () => ({
        disabled: true,
        dataset: { pickerSelectThread: 'AGENT-WORKSPACE', pickerIndex: '0' },
        getAttribute: (k) => (k === 'aria-disabled' ? 'true' : null),
      }),
    },
  });
  assert.deepEqual(picked, []);

  // Enter selects enabled row 1
  inputEl.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(picked.length, 1);
  assert.notEqual(picked[0], 'AGENT-WORKSPACE');

  // All-disabled controller returns selectedIndex -1 and does not loop on arrows/Enter
  const allDisabledCtrl = createChatPickerController({
    inputEl: makeFakeNode('INPUT'),
    listEl: makeFakeNode('DIV'),
    getData: () => ({
      projects: [],
      items: [],
      agents: [agents[0]],
      disabledItemIds: ['AGENT-WORKSPACE'],
    }),
    onSelect: (entry) => picked.push(entry.id),
  });
  allDisabledCtrl.open();
  assert.equal(allDisabledCtrl.getState().selectedIndex, -1);
  inputEl.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(allDisabledCtrl.getState().selectedIndex, -1);
});

test('chat-pane pure helpers & createChatPaneController lifecycle, rollback, streaming, and approval delegation', async () => {
  // 1. Pure helpers
  assert.equal(SPLIT_CANVAS_TUCK_BREAKPOINT_PX, 1500);
  assert.equal(
    isSplitChatEligible({ view: 'inbox', isCompactViewport: false, isDocked: true, hasActiveItem: true }),
    true
  );
  assert.equal(
    isSplitChatEligible({ view: 'inbox', isCompactViewport: true, isDocked: true, hasActiveItem: true }),
    false
  );
  assert.equal(
    isSplitChatEligible({ view: 'board', isCompactViewport: false, isDocked: true, hasActiveItem: true }),
    false
  );

  assert.deepEqual(computeSplitCanvasMode({ splitOpen: false, canvasOpen: true, viewportWidth: 1200 }), {
    mode: 'single',
    tuckSplitPane: false,
  });
  assert.deepEqual(computeSplitCanvasMode({ splitOpen: true, canvasOpen: true, viewportWidth: 1440 }), {
    mode: 'canvas-over-split',
    tuckSplitPane: true,
  });
  assert.deepEqual(computeSplitCanvasMode({ splitOpen: true, canvasOpen: true, viewportWidth: 1500 }), {
    mode: 'side-by-side',
    tuckSplitPane: false,
  });

  assert.deepEqual(
    resolveSidebarClickForSplit({ clickedId: 'FEAT-002', pane1Id: 'FEAT-001', pane2Id: 'FEAT-002', splitOpen: true }),
    { action: 'focus-pane2' }
  );
  assert.deepEqual(
    resolveSidebarClickForSplit({ clickedId: 'FEAT-001', pane1Id: 'FEAT-001', pane2Id: 'FEAT-002', splitOpen: true }),
    { action: 'focus-pane1' }
  );
  assert.deepEqual(
    resolveSidebarClickForSplit({ clickedId: 'FEAT-003', pane1Id: 'FEAT-001', pane2Id: 'FEAT-002', splitOpen: true }),
    { action: 'open-pane1' }
  );

  // 2. Controller mount, openThread, streaming isolation, approval delegation, error rollback & destroy
  const hostEl = makeFakeNode('DIV');
  const { templateEl, roles } = buildFakePaneTemplate();
  const threadChanges = [];
  const approvalOpens = [];
  const sentMessages = [];
  const toasts = [];
  let closeCalls = 0;
  let shouldFailNextChat = false;

  const fakeApi = {
    async getItemChat(id) {
      if (shouldFailNextChat) {
        throw new Error('Item deleted');
      }
      const isAgent = /^AGENT-/i.test(id);
      return {
        item: {
          id,
          project: 'handoff',
          type: isAgent ? 'agent' : 'feature',
          status: 'in_progress',
          title: `Title ${id}`,
        },
        messages: [{ id: 10, sender_type: 'agent', sender_name: 'agy', kind: 'text', content: `Hello from ${id}` }],
        sessions: [{ id: 'sess-1', status: 'running', harness: 'agy' }],
        proposals: [{ id: 'prop-p2', item_id: id, mode: 'plan', title: 'Review plan', status: 'pending', payload: {} }],
        totalMessages: 1,
      };
    },
    async sendItemMessage(id, payload) {
      sentMessages.push({ id, payload });
      return { message: { id: 11, sender_type: 'user', sender_name: 'user', kind: 'text', content: payload.content } };
    },
    async cancelSession() {
      return { ok: true };
    },
  };

  const controller = createChatPaneController({
    hostEl,
    templateEl,
    api: fakeApi,
    getWorkspaceContext: () => ({
      projects: [{ slug: 'handoff', name: 'Handoff', color: '#5b5ef0' }],
      items: [{ id: 'FEAT-002', project: 'handoff', type: 'feature', status: 'in_progress', title: 'Title FEAT-002' }],
      agents: [],
      proposals: [],
      runners: { active: [], queued: [] },
      harnesses: null,
      chatTraceMode: 'clean',
      defaultHarness: 'agy',
      activeProject: 'handoff',
      pane1ItemId: 'FEAT-001',
    }),
    parseHtml: (html) => {
      const el = makeFakeNode('DIV');
      el.innerHTML = html;
      return el;
    },
    onThreadChanged: (id) => threadChanges.push(id),
    onOpenApprovalDetail: (opts) => approvalOpens.push(opts),
    onCloseSplit: () => {
      closeCalls += 1;
    },
    showToast: (msg, kind) => toasts.push({ msg, kind }),
    doc: null,
  });

  assert.equal(controller.mount(), true);
  controller.showPicker();
  assert.equal(controller.isPickerVisible(), true);
  assert.equal(roles.pickerView.classList.contains('hidden'), false);
  assert.equal(roles.chatView.classList.contains('hidden'), true);

  // Open FEAT-002 in Pane 2
  const opened = await controller.openThread('FEAT-002');
  assert.equal(opened, true);
  assert.equal(controller.getItemId(), 'FEAT-002');
  assert.equal(controller.isPickerVisible(), false);
  assert.deepEqual(threadChanges, ['FEAT-002']);
  assert.equal(roles.title.textContent, 'Title FEAT-002');
  assert.equal(roles.pendingStrip.classList.contains('hidden'), false);
  assert.equal(roles.profileSelect.classList.contains('hidden'), false);
  assert.equal(roles.profileSelect.value, 'standard');

  // Changing Pane 2 profile selector forwards pipelineProfile to sendItemMessage on tickets
  roles.profileSelect.value = 'thorough';
  roles.profileSelect.dispatch('change', { target: { value: 'thorough' } });
  roles.input.value = 'Ship carefully';
  roles.sendBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].id, 'FEAT-002');
  assert.equal(sentMessages[0].payload.pipelineProfile, 'thorough');

  // Stream event for Pane 1 (FEAT-001) is ignored; event for Pane 2 (FEAT-002) is processed
  assert.equal(controller.handleStreamEvent('delta', { itemId: 'FEAT-001', text: 'wrong-pane' }), false);
  assert.equal(roles.streamingContent.innerHTML, '');
  assert.equal(controller.handleStreamEvent('delta', { itemId: 'FEAT-002', text: 'pane2-live' }), true);
  assert.ok(roles.streamingContent.innerHTML.includes('pane2-live'));

  // Clicking Review All in Pane 2 pending strip delegates to onOpenApprovalDetail
  roles.pendingStrip.dispatch('click', {
    target: {
      closest: (sel) => (sel === '[data-review-all-approvals]' ? { dataset: {} } : null),
    },
  });
  assert.deepEqual(approvalOpens, [{ queueMode: true }]);

  // Error rollback: failing openThread('FEAT-999') restores FEAT-002 and profile selection ('thorough')
  shouldFailNextChat = true;
  const failedOpen = await controller.openThread('FEAT-999');
  assert.equal(failedOpen, false);
  assert.equal(controller.getItemId(), 'FEAT-002', 'Failed openThread must roll back to previous Pane 2 thread');
  assert.equal(roles.profileSelect.value, 'thorough', 'Failed openThread must roll back pipelineProfile');
  assert.deepEqual(threadChanges, ['FEAT-002', 'FEAT-999', 'FEAT-002']);
  assert.equal(toasts[toasts.length - 1]?.kind, 'error');

  // Opening an Agent channel in Pane 2 hides profileSelect and omits pipelineProfile when sending
  shouldFailNextChat = false;
  const openedAgent = await controller.openThread('AGENT-HANDOFF');
  assert.equal(openedAgent, true);
  assert.equal(roles.profileSelect.classList.contains('hidden'), true);
  roles.input.value = 'Check status';
  roles.sendBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].id, 'AGENT-HANDOFF');
  assert.equal(Object.hasOwn(sentMessages[1].payload, 'pipelineProfile'), false);

  // Close button triggers onCloseSplit
  roles.closeBtn.dispatch('click');
  assert.equal(closeCalls, 1);

  controller.destroy();
  assert.equal(controller.isMounted(), false);
  assert.equal(controller.getItemId(), null);
  assert.equal(hostEl.innerHTML, '');
});

test('FEAT-067 static invariants: zero duplicate IDs in template, strict CSP, light-mode parity, and lifecycle wiring', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const paneMod = fs.readFileSync(path.join(ROOT, 'public/js/modules/chat-pane.js'), 'utf8');

  // 1. #btnToggleSplitChat, #chatSplitHost, and template#chatPaneTemplate exist; zero workbench-split
  assert.ok(indexHtml.includes('id="btnToggleSplitChat"'));
  assert.ok(indexHtml.includes('id="chatSplitHost"'));
  assert.ok(indexHtml.includes('<template id="chatPaneTemplate">'));
  assert.equal(indexHtml.includes('workbench-split'), false);

  // 2. Zero duplicate DOM IDs, zero style=, zero on*= inside template#chatPaneTemplate
  const tplMatch = /<template id="chatPaneTemplate">([\s\S]*?)<\/template>/.exec(indexHtml);
  assert.ok(tplMatch, 'Expected <template id="chatPaneTemplate">');
  const tplInner = tplMatch[1];
  assert.equal(/\sid\s*=/i.test(tplInner), false, 'template#chatPaneTemplate must use data-pane-role, zero id= attributes');
  assert.equal(/\sstyle\s*=/i.test(tplInner), false, 'template#chatPaneTemplate must have zero inline style=');
  assert.equal(/\son[a-z]+\s*=/i.test(tplInner), false, 'template#chatPaneTemplate must have zero inline on*=');
  assert.ok(tplInner.includes('data-pane-role="root"'));
  assert.ok(tplInner.includes('data-pane-role="pickerInput"'));
  assert.ok(tplInner.includes('data-pane-role="timeline"'));
  assert.ok(tplInner.includes('data-pane-role="profileSelect"'));

  // 3. Strict CSP in chat-pane.js
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(paneMod), false);
  assert.equal(/<[^>]*\sstyle\s*=\s*['"]/i.test(paneMod), false);

  // 4. CSS light-mode parity & Canvas/narrow-viewport coordination
  assert.match(css, /\.workbench-body\.is-canvas-over-split\s+\.chat-split-host\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.chat-split-host/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.sidebar-thread-row\.active-pane2/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.decision-ledger-pill\.is-user-decided/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.plan-review-warning-banner\.is-unreviewed/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.composer-profile-select/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.dispatch-profile-select/);
  assert.equal(/\[data-theme="light"\]\s+\.(split-chat|chat-split)/.test(css), false);

  // 5. app.js lifecycle & multiplexing wiring
  assert.ok(appJs.includes('connectMultiItemStream('));
  assert.ok(appJs.includes('function ensureProjectAgentMaterialized('));
  assert.ok(appJs.includes('function syncActiveChatStream('));
  assert.ok(appJs.includes('function openSplitChat('));
  assert.ok(appJs.includes('function closeSplitChat('));
  assert.ok(appJs.includes('function syncSplitCanvasCoordination('));
  assert.ok(appJs.includes('async function reloadOpenChatsAfterMutation('));
  assert.ok(appJs.includes('function getApprovalSourceChat('));
  assert.ok(appJs.includes('resolveSidebarClickForSplit('));
  assert.ok(appJs.includes("matchMedia('(max-width: 1499px)')"));
});
