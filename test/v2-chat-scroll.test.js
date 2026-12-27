import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createScrollController,
  captureScrollAnchor,
  restoreScrollAnchor,
  patchTimelineChildren,
} from '../public/js/modules/chat-scroll.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createFakeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      const next = force === undefined ? !set.has(c) : Boolean(force);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    },
    contains: (c) => set.has(c),
  };
}

function createFakeTimeline({ scrollHeight = 2000, clientHeight = 500, scrollTop = 1500 } = {}) {
  const listeners = new Map();
  const children = [];
  const tl = {
    scrollHeight,
    clientHeight,
    scrollTop,
    scrollToCalls: [],
    insertBeforeCalls: [],
    removeChildCalls: [],
    get children() {
      return children;
    },
    get firstElementChild() {
      return children[0] || null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const ev = typeof event === 'string' ? { type: event } : event;
      for (const fn of Array.from(listeners.get(ev.type) || [])) {
        fn(ev);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
    scrollTo(opts) {
      this.scrollToCalls.push(opts);
    },
    insertBefore(node, refNode) {
      this.insertBeforeCalls.push({ node, refNode });
      const existingIdx = children.indexOf(node);
      if (existingIdx >= 0) {
        children.splice(existingIdx, 1);
      }
      node.parentNode = tl;
      if (!refNode) {
        children.push(node);
      } else {
        const refIdx = children.indexOf(refNode);
        if (refIdx < 0) children.push(node);
        else children.splice(refIdx, 0, node);
      }
      return node;
    },
    removeChild(node) {
      this.removeChildCalls.push(node);
      const idx = children.indexOf(node);
      if (idx >= 0) children.splice(idx, 1);
      node.parentNode = null;
      return node;
    },
  };
  return tl;
}

function createFakeNode({ key = '', sig = '', html = '', offsetTop = 0, offsetHeight = 100, noAnchor = false } = {}) {
  const dataset = {};
  if (key) dataset.tlKey = key;
  if (sig !== '') dataset.tlSig = sig;
  if (noAnchor) dataset.tlNoAnchor = '1';
  const node = {
    dataset,
    html,
    offsetTop,
    offsetHeight,
    parentNode: null,
    scrollIntoViewCalls: [],
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    },
    scrollIntoView(opts) {
      this.scrollIntoViewCalls.push(opts);
    },
  };
  return node;
}

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const frames = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    scheduleFrame(fn) {
      const id = nextId++;
      frames.set(id, fn);
      return id;
    },
    cancelFrame(id) {
      frames.delete(id);
    },
    flushFrames() {
      for (const [id, fn] of Array.from(frames.entries())) {
        frames.delete(id);
        fn();
      }
    },
    flushTimers() {
      for (const [id, entry] of Array.from(timers.entries())) {
        timers.delete(id);
        entry.fn();
      }
    },
    pendingTimerCount: () => timers.size,
    pendingFrameCount: () => frames.size,
  };
}

test('createScrollController: user scroll unlatches/relatches and Latest button never mutates autoScroll', () => {
  const sched = createFakeScheduler();
  const tl = createFakeTimeline({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 });
  const btn = { classList: createFakeClassList(['hidden']) };
  const changes = [];

  const ctrl = createScrollController({
    nearBottomPx: 80,
    onAutoScrollChange: (v) => changes.push(v),
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    scheduleFrame: sched.scheduleFrame,
    cancelFrame: sched.cancelFrame,
  });

  const unbind = ctrl.bind(tl, btn);
  assert.equal(ctrl.isAutoScroll(), true);
  assert.equal(ctrl.getUserScrollGen(), 0);

  // User scrolls up into history
  tl.scrollTop = 600;
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false);
  assert.equal(btn.classList.contains('hidden'), false);
  assert.equal(ctrl.getUserScrollGen(), 1);
  assert.deepEqual(changes, [false]);

  // syncScrollButton when near bottom hides button WITHOUT re-latching autoScroll
  tl.scrollTop = 1480;
  ctrl.syncScrollButton(tl, btn);
  assert.equal(btn.classList.contains('hidden'), true);
  assert.equal(ctrl.isAutoScroll(), false);

  // Genuine user scroll to near bottom re-latches autoScroll
  tl.scrollTop = 1450;
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), true);
  assert.equal(btn.classList.contains('hidden'), true);
  assert.equal(ctrl.getUserScrollGen(), 2);
  assert.deepEqual(changes, [false, true]);

  unbind();
  assert.equal(tl.listenerCount('scroll'), 0);
  assert.equal(tl.listenerCount('wheel'), 0);
});

test('createScrollController: symmetric layout-change & programmatic-update protection never flips autoScroll', () => {
  const sched = createFakeScheduler();
  const tl = createFakeTimeline({ scrollHeight: 2000, clientHeight: 500, scrollTop: 800 });
  const btn = { classList: createFakeClassList([]) };

  const ctrl = createScrollController({
    nearBottomPx: 80,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    scheduleFrame: sched.scheduleFrame,
    cancelFrame: sched.cancelFrame,
  });
  ctrl.bind(tl, btn);

  // User scrolls mid-chat -> autoScroll = false
  tl.scrollTop = 600;
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false);
  const genAfterUserScroll = ctrl.getUserScrollGen();

  // Case A: Card collapses / pending strip folds, shrinking scrollHeight so scrollTop is now at bottom.
  // Browser emits a layout-induced scroll event WITHOUT user input -> must NOT flip autoScroll to true!
  tl.scrollHeight = 1100;
  tl.scrollTop = 600; // 1100 - 600 - 500 = 0 (at bottom!)
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false);
  assert.equal(ctrl.getUserScrollGen(), genAfterUserScroll);
  assert.equal(btn.classList.contains('hidden'), true);

  // Case B: Programmatic update (re-entrant) suppresses scroll both synchronously and until animation frame
  ctrl.withProgrammaticUpdate(tl, () => {
    ctrl.withProgrammaticUpdate(tl, () => {
      tl.scrollTop = 600;
      tl.dispatchEvent('scroll');
    });
    assert.equal(ctrl.isAutoScroll(), false);
    // Still inside outer withProgrammaticUpdate, post-frame not scheduled yet
    assert.equal(sched.pendingFrameCount(), 0);
  });
  assert.equal(sched.pendingFrameCount(), 1);
  // Post-frame scroll event before RAF fires is suppressed
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false);
  assert.equal(ctrl.getUserScrollGen(), genAfterUserScroll);
  sched.flushFrames();

  // Case C: Symmetric direction — latched at bottom, flex sibling (#chatQuotaBanner / #chatStreamingBubble)
  // appears and shrinks clientHeight from 500 -> 340 so distanceFromBottom = 160 > 80.
  ctrl.scrollToBottomInstant(tl);
  sched.flushFrames();
  assert.equal(ctrl.isAutoScroll(), true);
  assert.equal(tl.scrollTop, 1100);

  tl.clientHeight = 340;
  tl.scrollTop = 600; // 1100 - 600 - 340 = 160 > 80
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), true, 'Flex-sibling appearance must NOT unlatch autoScroll');
  assert.equal(btn.classList.contains('hidden'), false);
});

test('createScrollController: smooth-scroll bottom & jump intent race, scrollend, timeout, and user-input interrupt', () => {
  const sched = createFakeScheduler();
  const tl = createFakeTimeline({ scrollHeight: 2000, clientHeight: 500, scrollTop: 300 });
  const btn = { classList: createFakeClassList([]) };

  const ctrl = createScrollController({
    nearBottomPx: 80,
    smoothTimeoutMs: 650,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    scheduleFrame: sched.scheduleFrame,
    cancelFrame: sched.cancelFrame,
  });
  ctrl.bind(tl, btn);

  // Unlatch user first
  tl.scrollTop = 200;
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false);

  // 1. jumpToBottom sets smoothIntent='bottom', hides Latest button, and ignores intermediate scroll frames
  ctrl.jumpToBottom(tl);
  assert.equal(ctrl.isAutoScroll(), true);
  assert.equal(ctrl.getSmoothIntent(), 'bottom');
  assert.equal(btn.classList.contains('hidden'), true);
  assert.equal(tl.scrollToCalls.length, 1);

  tl.scrollTop = 500; // Mid-flight, still far from bottom
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), true, 'Intermediate smooth-scroll frame must not unlatch');
  assert.equal(btn.classList.contains('hidden'), true);

  // User interrupts smooth scroll mid-flight with wheel
  tl.dispatchEvent({ type: 'wheel' });
  assert.equal(ctrl.getSmoothIntent(), null);
  tl.scrollTop = 450;
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false, 'User wheel interrupt immediately regains scroll control');
  assert.equal(btn.classList.contains('hidden'), false);

  // 2. jumpToBottom cleared by scrollend
  ctrl.jumpToBottom(tl);
  assert.equal(ctrl.getSmoothIntent(), 'bottom');
  tl.scrollTop = 1500;
  tl.dispatchEvent('scrollend');
  assert.equal(ctrl.getSmoothIntent(), null);
  assert.equal(ctrl.isAutoScroll(), true);

  // 3. jumpToElement sets smoothIntent='jump' and landing near bottom does NOT flip autoScroll=true
  const card = createFakeNode({ key: 'prop:1', offsetTop: 1450, offsetHeight: 120 });
  ctrl.jumpToElement(tl, card);
  assert.equal(ctrl.isAutoScroll(), false);
  assert.equal(ctrl.getSmoothIntent(), 'jump');
  assert.equal(card.scrollIntoViewCalls.length, 1);

  tl.scrollTop = 1480; // Near bottom
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false, 'Landing near bottom from jumpToElement must not re-latch');

  // Fallback timer clears smoothIntent if scrollend never fires
  sched.flushTimers();
  assert.equal(ctrl.getSmoothIntent(), null);
  assert.equal(ctrl.isAutoScroll(), false);

  // 4. touchstart, pointerdown (scrollbar), and scroll keydown interrupt smooth scroll;
  //    clicking an interactive button inside timeline cancels smoothIntent without setting stale user-scroll flag;
  //    non-scroll keydown (e.g. Escape) does not interrupt.
  for (const ev of [
    { type: 'touchstart' },
    { type: 'pointerdown', target: tl },
    { type: 'keydown', key: 'PageUp' },
  ]) {
    ctrl.jumpToBottom(tl);
    assert.equal(ctrl.getSmoothIntent(), 'bottom');
    tl.dispatchEvent(ev);
    assert.equal(ctrl.getSmoothIntent(), null, `${ev.type} must interrupt smooth scroll`);
  }

  ctrl.jumpToBottom(tl);
  tl.dispatchEvent({ type: 'keydown', key: 'Shift' });
  assert.equal(ctrl.getSmoothIntent(), 'bottom', 'Non-scroll key should not interrupt');

  // pointerdown on an Approve button cancels smoothIntent but does NOT mark a scroll gesture
  const fakeApproveBtn = {
    closest: (sel) => (sel.includes('button') ? fakeApproveBtn : null),
  };
  tl.dispatchEvent({ type: 'pointerdown', target: fakeApproveBtn });
  assert.equal(ctrl.getSmoothIntent(), null);
  ctrl.setAutoScroll(false);
  tl.scrollHeight = 1000;
  tl.scrollTop = 500; // Layout collapse immediately after clicking Approve button
  tl.dispatchEvent('scroll');
  assert.equal(ctrl.isAutoScroll(), false, 'Clicking Approve button must not trick layout guard');
});

test('captureScrollAnchor & restoreScrollAnchor: card fold fallback, load-more no-anchor pagination, and excludeEl', () => {
  // 1. Card fold fallback: Card A is visible at top, Card B is next sibling, Card C below
  const tl = createFakeTimeline({ scrollHeight: 1200, clientHeight: 400, scrollTop: 220 });
  const n0 = createFakeNode({ key: 'msg:1', offsetTop: 20, offsetHeight: 180 });
  const n1 = createFakeNode({ key: 'prop:1', offsetTop: 210, offsetHeight: 150 });
  const n2 = createFakeNode({ key: 'msg:2', offsetTop: 370, offsetHeight: 160 });
  const n3 = createFakeNode({ key: 'msg:3', offsetTop: 540, offsetHeight: 160 });
  tl.insertBefore(n0, null);
  tl.insertBefore(n1, null);
  tl.insertBefore(n2, null);
  tl.insertBefore(n3, null);

  const anchor = captureScrollAnchor(tl);
  assert.deepEqual(
    anchor.candidates.map((c) => c.key),
    ['prop:1', 'msg:2', 'msg:3', 'msg:1']
  );

  // Fold/remove prop:1 -> msg:2 shifts up from offsetTop 370 to 210
  tl.removeChild(n1);
  n2.offsetTop = 210;
  n3.offsetTop = 380;

  const restored = restoreScrollAnchor(tl, anchor);
  assert.equal(restored, true);
  // msg:2 originally had offset = 370 - 220 = 150; new scrollTop = 210 - 150 = 60 -> msg:2 remains at 150px!
  assert.equal(tl.scrollTop, 60);
  assert.equal(n2.offsetTop - tl.scrollTop, 150);

  // 2. Pagination prepend with load-more (data-tl-no-anchor="1") remaining at index 0
  const tl2 = createFakeTimeline({ scrollHeight: 800, clientHeight: 400, scrollTop: 0 });
  const loadMore = createFakeNode({ key: 'load-more', offsetTop: 16, offsetHeight: 32, noAnchor: true });
  const m201 = createFakeNode({ key: 'msg:201', offsetTop: 60, offsetHeight: 100 });
  const m202 = createFakeNode({ key: 'msg:202', offsetTop: 172, offsetHeight: 100 });
  tl2.insertBefore(loadMore, null);
  tl2.insertBefore(m201, null);
  tl2.insertBefore(m202, null);

  const pagAnchor = captureScrollAnchor(tl2);
  assert.equal(pagAnchor.candidates[0].key, 'msg:201', 'load-more must be skipped as an anchor');

  // Prepend older messages shifting m201 down by 2000px while load-more stays at 16px
  const m100 = createFakeNode({ key: 'msg:100', offsetTop: 60, offsetHeight: 2000 });
  tl2.insertBefore(m100, m201);
  m201.offsetTop = 2060;
  m202.offsetTop = 2172;

  assert.equal(restoreScrollAnchor(tl2, pagAnchor), true);
  assert.equal(tl2.scrollTop, 2000);
  assert.equal(m201.offsetTop - tl2.scrollTop, 60);

  // 3. excludeEl for top-straddling visual preview block
  const tl3 = createFakeTimeline({ scrollHeight: 1200, clientHeight: 400, scrollTop: 250 });
  const mermaidNode = createFakeNode({ key: 'msg:50', offsetTop: 100, offsetHeight: 300 });
  const belowNode = createFakeNode({ key: 'msg:51', offsetTop: 412, offsetHeight: 120 });
  tl3.insertBefore(mermaidNode, null);
  tl3.insertBefore(belowNode, null);

  const previewAnchor = captureScrollAnchor(tl3, { excludeEl: mermaidNode });
  assert.equal(previewAnchor.candidates[0].key, 'msg:51');

  // Mermaid grows by +400px -> belowNode shifts from 412 to 812
  mermaidNode.offsetHeight = 700;
  belowNode.offsetTop = 812;
  assert.equal(restoreScrollAnchor(tl3, previewAnchor), true);
  assert.equal(tl3.scrollTop, 650);
  assert.equal(belowNode.offsetTop - tl3.scrollTop, 162);
});

test('restoreScrollAnchor skips no-op scrollTop writes and jumpToElement survives concurrent streaming updates', () => {
  const sched = createFakeScheduler();
  let scrollTopValue = 400;
  let scrollTopWrites = 0;

  const baseTl = createFakeTimeline({ scrollHeight: 2000, clientHeight: 500, scrollTop: scrollTopValue });
  Object.defineProperty(baseTl, 'scrollTop', {
    get() {
      return scrollTopValue;
    },
    set(v) {
      scrollTopWrites += 1;
      scrollTopValue = v;
    },
    enumerable: true,
    configurable: true,
  });

  const btn = { classList: createFakeClassList(['hidden']) };
  const ctrl = createScrollController({
    nearBottomPx: 80,
    smoothTimeoutMs: 650,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    scheduleFrame: sched.scheduleFrame,
    cancelFrame: sched.cancelFrame,
  });
  ctrl.bind(baseTl, btn);

  const n1 = createFakeNode({ key: 'msg:1', offsetTop: 300, offsetHeight: 150 });
  const n2 = createFakeNode({ key: 'prop:target', offsetTop: 1200, offsetHeight: 150 });
  baseTl.insertBefore(n1, null);
  baseTl.insertBefore(n2, null);

  // 1. No-op restoreScrollAnchor must NOT write container.scrollTop when offset hasn't changed
  const noopAnchor = captureScrollAnchor(baseTl);
  assert.equal(restoreScrollAnchor(baseTl, noopAnchor), true);
  assert.equal(scrollTopWrites, 0, 'No-op restoreScrollAnchor must not write scrollTop');

  // When offset DOES shift, restoreScrollAnchor writes scrollTop once
  n1.offsetTop = 360;
  assert.equal(restoreScrollAnchor(baseTl, noopAnchor), true);
  assert.equal(scrollTopWrites, 1);
  assert.equal(baseTl.scrollTop, 460);

  // 2. Active jumpToElement smooth scroll survives concurrent streaming updates without writing scrollTop
  scrollTopWrites = 0;
  ctrl.jumpToElement(baseTl, n2);
  assert.equal(ctrl.getSmoothIntent(), 'jump');
  assert.equal(ctrl.isAutoScroll(), false);

  // Simulate mid-flight smooth scroll frame + concurrent delta / renderChatPane programmatic update
  scrollTopValue = 820; // browser advancing smooth scroll internally
  baseTl.dispatchEvent('scroll');
  assert.equal(ctrl.getSmoothIntent(), 'jump');

  const isJumping = ctrl.getSmoothIntent() === 'jump';
  const anchorDuringJump = !ctrl.isAutoScroll() && !isJumping ? captureScrollAnchor(baseTl) : null;
  ctrl.withProgrammaticUpdate(baseTl, () => {
    // Flex sibling (#chatStreamingBubble) shrinks clientHeight during jump
    baseTl.clientHeight = 420;
    if (ctrl.getSmoothIntent() !== 'jump') {
      restoreScrollAnchor(baseTl, anchorDuringJump);
    }
    ctrl.syncScrollButton(baseTl, btn);
  });

  assert.equal(scrollTopWrites, 0, 'Concurrent updates during jump smooth scroll must not write scrollTop');
  assert.equal(ctrl.getSmoothIntent(), 'jump');
  assert.equal(ctrl.isAutoScroll(), false);

  // Smooth scroll completes via scrollend at target card
  scrollTopValue = 1150;
  baseTl.dispatchEvent('scrollend');
  assert.equal(ctrl.getSmoothIntent(), null);
  assert.equal(ctrl.isAutoScroll(), false);
});

test('patchTimelineChildren: keyed reconciliation preserves untouched nodes, replaces changed sigs, and deduplicates keys', () => {
  const tl = createFakeTimeline();
  const parseHtml = (html, entry) => createFakeNode({ html, key: entry.key, sig: entry.sig });

  // Initial render with duplicate base keys
  const r1 = patchTimelineChildren(
    tl,
    [
      { key: 'load-more', sig: 'loading:0', html: '<div>load</div>', noAnchor: true },
      { key: 'msg:1', sig: 'v1', html: '<div>m1</div>' },
      { key: 'prop:dup', sig: 'p1', html: '<div>p1</div>' },
      { key: 'prop:dup', sig: 'p2', html: '<div>p2</div>' },
    ],
    { parseHtml }
  );

  assert.equal(r1.total, 4);
  assert.equal(r1.touched.length, 4);
  assert.deepEqual(
    tl.children.map((c) => c.dataset.tlKey),
    ['load-more', 'msg:1', 'prop:dup', 'prop:dup#2']
  );
  assert.equal(tl.children[0].dataset.tlNoAnchor, '1');

  const [loadMoreNode, msg1Node, prop1Node, prop2Node] = tl.children;
  tl.insertBeforeCalls.length = 0;
  tl.removeChildCalls.length = 0;

  // Second render: only prop:dup sig changes + msg:2 appended; load-more, msg:1, prop:dup#2 stay stationary!
  const r2 = patchTimelineChildren(
    tl,
    [
      { key: 'load-more', sig: 'loading:0', html: '<div>load</div>', noAnchor: true },
      { key: 'msg:1', sig: 'v1', html: '<div>m1</div>' },
      { key: 'prop:dup', sig: 'p1-resolved', html: '<div>p1-resolved</div>' },
      { key: 'prop:dup', sig: 'p2', html: '<div>p2</div>' },
      { key: 'msg:2', sig: 'v1', html: '<div>m2</div>' },
    ],
    { parseHtml }
  );

  assert.equal(r2.total, 5);
  assert.equal(r2.removed, 1);
  assert.equal(r2.touched.length, 2);
  assert.equal(tl.children[0], loadMoreNode, 'load-more stayed mounted');
  assert.equal(tl.children[1], msg1Node, 'msg:1 stayed mounted');
  assert.notEqual(tl.children[2], prop1Node, 'changed prop:dup was replaced');
  assert.equal(tl.children[2].dataset.tlSig, 'p1-resolved');
  assert.equal(tl.children[3], prop2Node, 'prop:dup#2 stayed mounted');
  assert.equal(tl.children[4].dataset.tlKey, 'msg:2');

  // Verify stationary nodes were NEVER passed to insertBefore
  const insertedNodes = new Set(tl.insertBeforeCalls.map((c) => c.node));
  assert.equal(insertedNodes.has(loadMoreNode), false);
  assert.equal(insertedNodes.has(msg1Node), false);
  assert.equal(insertedNodes.has(prop2Node), false);

  // Prepending older messages keeps existing nodes stationary
  tl.insertBeforeCalls.length = 0;
  const r3 = patchTimelineChildren(
    tl,
    [
      { key: 'load-more', sig: 'loading:0', html: '<div>load</div>', noAnchor: true },
      { key: 'msg:0', sig: 'v0', html: '<div>m0</div>' },
      { key: 'msg:1', sig: 'v1', html: '<div>m1</div>' },
      { key: 'prop:dup', sig: 'p1-resolved', html: '<div>p1-resolved</div>' },
      { key: 'prop:dup', sig: 'p2', html: '<div>p2</div>' },
      { key: 'msg:2', sig: 'v1', html: '<div>m2</div>' },
    ],
    { parseHtml }
  );
  assert.equal(r3.touched.length, 1);
  assert.equal(r3.touched[0].dataset.tlKey, 'msg:0');
  assert.equal(tl.insertBeforeCalls.length, 1);
  assert.equal(tl.insertBeforeCalls[0].node.dataset.tlKey, 'msg:0');
  assert.equal(tl.insertBeforeCalls[0].refNode, msg1Node);
  assert.equal(tl.children[2], msg1Node);
});

test('BUG-008 integration: app.js and styles.css wire scroll controller, preserveScroll, and overflow-anchor: none', () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const chatTimelineBlock = stylesCss.match(/\.chat-timeline\s*\{[^}]*\}/);
  assert.ok(chatTimelineBlock, '.chat-timeline CSS block must exist');
  assert.ok(
    chatTimelineBlock[0].includes('overflow-anchor: none;'),
    '.chat-timeline must disable browser heuristic overflow-anchor'
  );
  assert.ok(
    chatTimelineBlock[0].includes('position: relative;'),
    '.chat-timeline must establish an explicit offsetParent for child offsetTop anchoring'
  );

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes("from './modules/chat-scroll.js'"));
  assert.ok(appJs.includes('createScrollController'));
  assert.ok(appJs.includes('captureScrollAnchor'));
  assert.ok(appJs.includes('restoreScrollAnchor'));
  assert.ok(appJs.includes('patchTimelineChildren'));
  assert.ok(appJs.includes('hydrateTimelineVisualPreviews'));
  assert.ok(appJs.includes('if (!node || !node.isConnected) continue;'));
  assert.ok(appJs.includes('if (!node.isConnected) continue;'));
  assert.ok(appJs.includes("chatScrollController.getSmoothIntent() !== 'jump'"));
  assert.ok(appJs.includes("bindMarkdownEvents($('chatTimeline')"));
  assert.ok(appJs.includes('loadItemChat(state.activeItemId, { preserveScroll: true })'));
  assert.equal(
    appJs.includes('timeline.innerHTML ='),
    false,
    'renderChatPane must not wipe timeline.innerHTML'
  );

  const chatScrollJs = fs.readFileSync(path.join(ROOT, 'public/js/modules/chat-scroll.js'), 'utf8');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(chatScrollJs), false, 'chat-scroll.js must remain strict-CSP safe');
  assert.equal(/\bon(?:click|scroll|load|error|change|input)\s*=/i.test(chatScrollJs), false);
});
