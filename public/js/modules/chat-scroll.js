/**
 * Pure ESM scroll controller, deterministic scroll anchor, and keyed child patcher
 * for the Handoff chat timeline (#chatTimeline).
 *
 * Zero external dependencies; DOM-injectable for unit testing without a browser.
 */

const INTERACTIVE_TARGET_SELECTOR = 'button, a, input, select, textarea, summary, label';
const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

function readMetrics(tl) {
  return {
    scrollHeight: Number(tl?.scrollHeight || 0),
    clientHeight: Number(tl?.clientHeight || 0),
    scrollTop: Number(tl?.scrollTop || 0),
  };
}

function getElementKey(el) {
  if (!el) return '';
  if (el.dataset && typeof el.dataset.tlKey === 'string' && el.dataset.tlKey) {
    return el.dataset.tlKey;
  }
  if (typeof el.getAttribute === 'function') {
    return String(el.getAttribute('data-tl-key') || '');
  }
  return '';
}

function getElementSig(el) {
  if (!el) return null;
  if (el.dataset && typeof el.dataset.tlSig === 'string') {
    return el.dataset.tlSig;
  }
  if (typeof el.getAttribute === 'function') {
    return el.getAttribute('data-tl-sig');
  }
  return null;
}

function isNoAnchorElement(el) {
  if (!el) return true;
  if (el.dataset && el.dataset.tlNoAnchor === '1') return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('data-tl-no-anchor') === '1') {
    return true;
  }
  return false;
}

function defaultParseHtml(html) {
  if (typeof document === 'undefined') {
    throw new Error('patchTimelineChildren requires document or a custom parseHtml option');
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html || '').trim();
  return tpl.content.firstElementChild || null;
}

function isInteractiveChildTarget(event, tl) {
  const target = event?.target;
  if (!target || target === tl) return false;
  if (typeof target.closest !== 'function') return false;
  return Boolean(target.closest(INTERACTIVE_TARGET_SELECTOR));
}

/**
 * Create a user-intent scroll controller for #chatTimeline.
 *
 * Guarantees:
 * - Single source of truth for `autoScroll`, mirrored via `onAutoScrollChange`.
 * - Programmatic DOM updates (`withProgrammaticUpdate`) and layout-geometry changes
 *   (`scrollHeight` / `clientHeight` changes without user input) NEVER flip `autoScroll`
 *   in either direction (`false -> true` OR `true -> false`).
 * - Smooth-scroll intent (`'bottom'` | `'jump'`) is cleared by `scrollend`, a fallback
 *   timer (`smoothTimeoutMs`), or immediate user input (`wheel`, `touchstart`,
 *   `pointerdown`, `keydown`).
 * - Latest button visibility (`syncScrollButton`) is decoupled and never mutates `autoScroll`.
 */
export function createScrollController({
  nearBottomPx = 80,
  smoothTimeoutMs = 650,
  userInputWindowMs = 400,
  onAutoScrollChange = null,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  scheduleFrame = (fn) =>
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16),
  cancelFrame = (id) =>
    typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id),
} = {}) {
  let autoScroll = true;
  let userScrollGen = 0;
  let suppressDepth = 0;
  let postFrameSuppressed = false;
  let postFrameId = null;
  let hadUserInput = false;
  let userInputTimerId = null;
  let smoothIntent = null; // null | 'bottom' | 'jump'
  let smoothTimerId = null;
  let boundTimeline = null;
  let boundButton = null;
  let lastMetrics = null;
  let unbindCurrent = null;

  function setAutoScrollInternal(next) {
    const val = Boolean(next);
    const changed = autoScroll !== val;
    autoScroll = val;
    if (changed && typeof onAutoScrollChange === 'function') {
      onAutoScrollChange(autoScroll);
    }
  }

  function cancelPostFrame() {
    postFrameSuppressed = false;
    if (postFrameId !== null) {
      cancelFrame(postFrameId);
      postFrameId = null;
    }
  }

  function clearUserInputFlag() {
    hadUserInput = false;
    if (userInputTimerId !== null) {
      clearTimer(userInputTimerId);
      userInputTimerId = null;
    }
  }

  function markUserInput() {
    clearUserInputFlag();
    hadUserInput = true;
    userInputTimerId = setTimer(() => {
      userInputTimerId = null;
      hadUserInput = false;
    }, userInputWindowMs);
  }

  function clearSmoothIntent() {
    smoothIntent = null;
    if (smoothTimerId !== null) {
      clearTimer(smoothTimerId);
      smoothTimerId = null;
    }
  }

  function isNearBottom(tl = boundTimeline) {
    if (!tl) return true;
    const distanceFromBottom =
      Number(tl.scrollHeight || 0) - Number(tl.scrollTop || 0) - Number(tl.clientHeight || 0);
    return distanceFromBottom <= nearBottomPx;
  }

  function syncScrollButton(tl = boundTimeline, btn = boundButton) {
    if (!tl || !btn) return;
    const shouldHide = isNearBottom(tl) || smoothIntent === 'bottom';
    btn.classList.toggle('hidden', shouldHide);
  }

  function startSmoothIntent(intent, tl = boundTimeline, btn = boundButton) {
    clearSmoothIntent();
    smoothIntent = intent;
    smoothTimerId = setTimer(() => {
      smoothTimerId = null;
      smoothIntent = null;
      if (tl) {
        lastMetrics = readMetrics(tl);
        syncScrollButton(tl, btn);
      }
    }, smoothTimeoutMs);
  }

  function withProgrammaticUpdate(tl, fn) {
    const target = tl || boundTimeline;
    clearUserInputFlag();
    suppressDepth += 1;
    cancelPostFrame();
    try {
      return typeof fn === 'function' ? fn() : undefined;
    } finally {
      suppressDepth = Math.max(0, suppressDepth - 1);
      if (target) {
        lastMetrics = readMetrics(target);
      }
      if (suppressDepth === 0) {
        postFrameSuppressed = true;
        postFrameId = scheduleFrame(() => {
          postFrameId = null;
          postFrameSuppressed = false;
          if (target) {
            lastMetrics = readMetrics(target);
          }
        });
      }
    }
  }

  function handleUserInput(event) {
    const type = event?.type || '';
    if (type === 'keydown' && event?.key !== undefined && !SCROLL_KEYS.has(event.key)) {
      return;
    }

    const interactiveChild = type === 'pointerdown' && isInteractiveChildTarget(event, boundTimeline);

    if (smoothIntent !== null) {
      clearSmoothIntent();
    }

    if (interactiveChild) {
      return;
    }

    if (postFrameSuppressed) {
      cancelPostFrame();
    }
    markUserInput();
  }

  function handleScroll() {
    const tl = boundTimeline;
    if (!tl) return;
    const metrics = readMetrics(tl);
    const layoutChanged =
      lastMetrics !== null &&
      (metrics.scrollHeight !== lastMetrics.scrollHeight ||
        metrics.clientHeight !== lastMetrics.clientHeight);

    if (suppressDepth > 0 || postFrameSuppressed) {
      lastMetrics = metrics;
      syncScrollButton(tl, boundButton);
      return;
    }

    if (smoothIntent === 'bottom' || smoothIntent === 'jump') {
      lastMetrics = metrics;
      syncScrollButton(tl, boundButton);
      return;
    }

    if (layoutChanged && !hadUserInput) {
      lastMetrics = metrics;
      syncScrollButton(tl, boundButton);
      return;
    }

    clearUserInputFlag();
    userScrollGen += 1;
    setAutoScrollInternal(isNearBottom(tl));
    lastMetrics = metrics;
    syncScrollButton(tl, boundButton);
  }

  function handleScrollEnd() {
    const tl = boundTimeline;
    if (!tl) return;
    if (smoothIntent !== null) {
      clearSmoothIntent();
    }
    lastMetrics = readMetrics(tl);
    syncScrollButton(tl, boundButton);
  }

  function bind(tl, btn = null) {
    if (unbindCurrent) {
      unbindCurrent();
      unbindCurrent = null;
    }
    boundTimeline = tl || null;
    boundButton = btn || null;
    if (!boundTimeline) {
      lastMetrics = null;
      return () => {};
    }

    lastMetrics = readMetrics(boundTimeline);

    boundTimeline.addEventListener('scroll', handleScroll, { passive: true });
    boundTimeline.addEventListener('scrollend', handleScrollEnd, { passive: true });
    boundTimeline.addEventListener('wheel', handleUserInput, { passive: true });
    boundTimeline.addEventListener('touchstart', handleUserInput, { passive: true });
    boundTimeline.addEventListener('pointerdown', handleUserInput, { passive: true });
    boundTimeline.addEventListener('keydown', handleUserInput);

    const targetTl = boundTimeline;
    unbindCurrent = () => {
      targetTl.removeEventListener('scroll', handleScroll);
      targetTl.removeEventListener('scrollend', handleScrollEnd);
      targetTl.removeEventListener('wheel', handleUserInput);
      targetTl.removeEventListener('touchstart', handleUserInput);
      targetTl.removeEventListener('pointerdown', handleUserInput);
      targetTl.removeEventListener('keydown', handleUserInput);
      clearSmoothIntent();
      cancelPostFrame();
      clearUserInputFlag();
      if (boundTimeline === targetTl) {
        boundTimeline = null;
        boundButton = null;
        lastMetrics = null;
      }
    };

    return unbindCurrent;
  }

  function reset(tl = boundTimeline, btn = boundButton) {
    clearSmoothIntent();
    cancelPostFrame();
    clearUserInputFlag();
    setAutoScrollInternal(true);
    if (tl) {
      lastMetrics = readMetrics(tl);
    }
    if (btn) {
      btn.classList.add('hidden');
    }
  }

  function scrollToBottomInstant(tl = boundTimeline) {
    const target = tl || boundTimeline;
    clearSmoothIntent();
    setAutoScrollInternal(true);
    if (!target) return;
    withProgrammaticUpdate(target, () => {
      target.scrollTop = Number(target.scrollHeight || 0);
    });
    syncScrollButton(target, boundButton);
  }

  function followIfLatched(tl = boundTimeline) {
    const target = tl || boundTimeline;
    if (!target) return false;
    if (!autoScroll) {
      syncScrollButton(target, boundButton);
      return false;
    }
    withProgrammaticUpdate(target, () => {
      target.scrollTop = Number(target.scrollHeight || 0);
    });
    syncScrollButton(target, boundButton);
    return true;
  }

  function jumpToBottom(tl = boundTimeline) {
    const target = tl || boundTimeline;
    if (!target) return;
    clearUserInputFlag();
    cancelPostFrame();
    setAutoScrollInternal(true);
    startSmoothIntent('bottom', target, boundButton);
    syncScrollButton(target, boundButton);
    if (typeof target.scrollTo === 'function') {
      target.scrollTo({ top: Number(target.scrollHeight || 0), behavior: 'smooth' });
    } else {
      target.scrollTop = Number(target.scrollHeight || 0);
    }
    lastMetrics = readMetrics(target);
  }

  function jumpToElement(tl = boundTimeline, el = null) {
    const target = tl || boundTimeline;
    if (!target || !el) return false;
    clearUserInputFlag();
    cancelPostFrame();
    setAutoScrollInternal(false);
    startSmoothIntent('jump', target, boundButton);
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else if (typeof el.offsetTop === 'number') {
      const targetTop = Math.max(
        0,
        Number(el.offsetTop || 0) - Math.floor(Number(target.clientHeight || 0) / 3)
      );
      if (typeof target.scrollTo === 'function') {
        target.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else {
        target.scrollTop = targetTop;
      }
    }
    lastMetrics = readMetrics(target);
    syncScrollButton(target, boundButton);
    return true;
  }

  return {
    bind,
    reset,
    isAutoScroll: () => autoScroll,
    setAutoScroll: (next) => setAutoScrollInternal(next),
    getUserScrollGen: () => userScrollGen,
    getSmoothIntent: () => smoothIntent,
    isNearBottom,
    syncScrollButton,
    withProgrammaticUpdate,
    followIfLatched,
    scrollToBottomInstant,
    jumpToBottom,
    jumpToElement,
  };
}

/**
 * Capture an ordered fallback chain of anchor candidates from direct keyed children of `container`:
 * 1. Currently visible keyed elements (top-to-bottom in document order)
 * 2. Subsequent keyed siblings below the viewport (in document order)
 * 3. Preceding keyed siblings above the viewport (nearest-to-viewport first)
 *
 * Elements matching `excludeEl` or marked `data-tl-no-anchor="1"` are skipped.
 */
export function captureScrollAnchor(container, { excludeEl = null } = {}) {
  if (!container) return null;
  const children = Array.from(container.children || []);
  if (children.length === 0) return null;

  const scrollTop = Number(container.scrollTop || 0);
  const clientHeight = Number(container.clientHeight || 0);
  const viewportBottom = scrollTop + clientHeight;

  const visible = [];
  const below = [];
  const above = [];

  for (const el of children) {
    if (!el || el === excludeEl || isNoAnchorElement(el)) continue;
    const key = getElementKey(el);
    if (!key) continue;

    const top = Number(el.offsetTop || 0);
    const height = Number(el.offsetHeight || 0);
    const bottom = top + height;
    const entry = { key, offset: top - scrollTop };

    if (clientHeight <= 0) {
      visible.push(entry);
      continue;
    }

    const isAbove = height > 0 ? bottom <= scrollTop : top < scrollTop;
    const isBelow = top >= viewportBottom;

    if (isAbove) {
      above.push(entry);
    } else if (isBelow) {
      below.push(entry);
    } else {
      visible.push(entry);
    }
  }

  above.reverse();
  const candidates = [...visible, ...below, ...above];
  if (candidates.length === 0) return null;
  return { scrollTop, candidates };
}

/**
 * Restore scroll position using the first surviving candidate in `anchor.candidates`.
 * Uses a direct-child Map lookup (O(N), no CSS.escape needed).
 */
export function restoreScrollAnchor(container, anchor) {
  if (!container || !anchor || !Array.isArray(anchor.candidates) || anchor.candidates.length === 0) {
    return false;
  }

  const byKey = new Map();
  for (const el of Array.from(container.children || [])) {
    const key = getElementKey(el);
    if (key && !byKey.has(key)) {
      byKey.set(key, el);
    }
  }

  for (const cand of anchor.candidates) {
    const el = byKey.get(cand.key);
    if (!el) continue;
    const currentTop = Number(container.scrollTop || 0);
    const nextTop = Math.max(0, Number(el.offsetTop || 0) - Number(cand.offset || 0));
    if (nextTop !== currentTop) {
      container.scrollTop = nextTop;
    }
    return true;
  }

  return false;
}

/**
 * Reconcile direct children of `container` by unique `data-tl-key` and `data-tl-sig` in O(N).
 *
 * - Deduplicates repeated keys deterministically (`key`, `key#2`, `key#3`, ...).
 * - Preserves untouched DOM nodes in place (never detaches stationary iframes/SVGs/drawers).
 * - Replaces nodes only when their `sig` changes.
 * - Returns `{ touched, total, removed }` where `touched` contains only newly inserted/replaced nodes.
 */
export function patchTimelineChildren(container, entries, { parseHtml = null } = {}) {
  if (!container) return { touched: [], total: 0, removed: 0 };

  const seenKeys = new Map();
  const normalized = [];
  for (let i = 0; i < (entries || []).length; i++) {
    const raw = entries[i];
    if (!raw || !raw.html) continue;
    const baseKey = String(raw.key || `idx:${i}`);
    const count = (seenKeys.get(baseKey) || 0) + 1;
    seenKeys.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${count}`;
    normalized.push({
      key,
      sig: String(raw.sig ?? ''),
      html: String(raw.html),
      noAnchor: Boolean(raw.noAnchor),
    });
  }

  const existingByKey = new Map();
  const unwanted = [];
  for (const child of Array.from(container.children || [])) {
    const key = getElementKey(child);
    if (key && !existingByKey.has(key)) {
      existingByKey.set(key, child);
    } else {
      unwanted.push(child);
    }
  }

  const parse = typeof parseHtml === 'function' ? parseHtml : defaultParseHtml;
  const keptNodes = new Set();
  const desiredNodes = [];
  const touched = [];

  for (const entry of normalized) {
    const existing = existingByKey.get(entry.key);
    const existingSig = getElementSig(existing);

    if (existing && existingSig === entry.sig) {
      if (entry.noAnchor) {
        if (existing.dataset) existing.dataset.tlNoAnchor = '1';
        else existing.setAttribute?.('data-tl-no-anchor', '1');
      } else if (existing.dataset && 'tlNoAnchor' in existing.dataset) {
        delete existing.dataset.tlNoAnchor;
      } else if (typeof existing.removeAttribute === 'function') {
        existing.removeAttribute('data-tl-no-anchor');
      }
      keptNodes.add(existing);
      desiredNodes.push(existing);
      continue;
    }

    const nextEl = parse(entry.html, entry);
    if (!nextEl) continue;
    if (nextEl.dataset) {
      nextEl.dataset.tlKey = entry.key;
      nextEl.dataset.tlSig = entry.sig;
      if (entry.noAnchor) nextEl.dataset.tlNoAnchor = '1';
    } else if (typeof nextEl.setAttribute === 'function') {
      nextEl.setAttribute('data-tl-key', entry.key);
      nextEl.setAttribute('data-tl-sig', entry.sig);
      if (entry.noAnchor) nextEl.setAttribute('data-tl-no-anchor', '1');
    }
    desiredNodes.push(nextEl);
    touched.push(nextEl);
  }

  let removed = 0;
  for (const child of unwanted) {
    if (child.parentNode === container) {
      container.removeChild(child);
      removed += 1;
    }
  }
  for (const child of existingByKey.values()) {
    if (!keptNodes.has(child) && child.parentNode === container) {
      container.removeChild(child);
      removed += 1;
    }
  }

  let cursor = container.firstElementChild ?? null;
  for (const node of desiredNodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling ?? null;
    } else {
      container.insertBefore(node, cursor);
    }
  }

  return {
    touched,
    total: desiredNodes.length,
    removed,
  };
}
