/**
 * WAI-ARIA Menu Button disclosure controller for #btnTopbarMore + #topbarMoreMenu (BUG-025).
 *
 * Keeps secondary workspace views (Activity / #navRunners, Usage / #navUsage) in an adjacent
 * role="menu" sibling of #viewTabs[role="tablist"] so the 5 primary tabs never overflow into
 * #btnMobileFilters. Handles keyboard navigation (Enter/Space/ArrowUp/ArrowDown/Home/End/Escape/Tab),
 * outside-click and resize dismissal, active sub-view label highlight, and live runner status dot /
 * quota alert badge rollup onto #btnTopbarMore.
 */

export const TOPBAR_MORE_VIEWS = Object.freeze({
  runners: 'Activity',
  usage: 'Usage',
});

export function isTopbarMoreView(view, viewLabels = TOPBAR_MORE_VIEWS) {
  const key = String(view || '').trim();
  return Boolean(key && viewLabels && Object.prototype.hasOwnProperty.call(viewLabels, key));
}

/**
 * Pure view-model helper for #btnTopbarMore label, active highlight, status dot, and badge rollup.
 */
export function computeTopbarMoreRollup({
  activeView = '',
  runnerOnline = 0,
  runnerRestarting = 0,
  activeRunners = 0,
  quotaAlerts = 0,
  viewLabels = TOPBAR_MORE_VIEWS,
} = {}) {
  const viewKey = String(activeView || '').trim();
  const isActiveView = isTopbarMoreView(viewKey, viewLabels);
  const triggerLabel = isActiveView ? String(viewLabels[viewKey]) : 'More';

  const onlineCount = Math.max(0, Number(runnerOnline) || 0);
  const restartingCount = Math.max(0, Number(runnerRestarting) || 0);
  const activeCount = Math.max(0, Number(activeRunners) || 0);
  const quotaAlertCount = Math.max(0, Number(quotaAlerts) || 0);

  let runnerDotState = 'offline';
  if (restartingCount > 0) {
    runnerDotState = 'warn';
  } else if (onlineCount > 0) {
    runnerDotState = 'online';
  }

  const badgeCount = activeCount + quotaAlertCount;
  const showBadge = badgeCount > 0;
  let badgeVariant = 'none';
  if (quotaAlertCount > 0) {
    badgeVariant = 'warn';
  } else if (activeCount > 0) {
    badgeVariant = 'accent';
  }

  const hasAlert = quotaAlertCount > 0 || runnerDotState === 'warn';

  const summaryParts = [];
  if (restartingCount > 0 && onlineCount === 0) {
    summaryParts.push(`${restartingCount} runner${restartingCount === 1 ? '' : 's'} restarting`);
  } else if (onlineCount > 0) {
    summaryParts.push(
      restartingCount > 0
        ? `${onlineCount} online · restarting`
        : `${onlineCount} runner${onlineCount === 1 ? '' : 's'} online`
    );
  } else {
    summaryParts.push('No runners online');
  }
  if (activeCount > 0) {
    summaryParts.push(`${activeCount} active`);
  }
  if (quotaAlertCount > 0) {
    summaryParts.push(`${quotaAlertCount} quota alert${quotaAlertCount === 1 ? '' : 's'}`);
  }

  const triggerTitle = `More views (Activity & Usage) — ${summaryParts.join(' · ')}`;
  const triggerAriaLabel = isActiveView
    ? `More views (${triggerLabel} active)`
    : 'More views';

  return {
    isActiveView,
    activeViewKey: isActiveView ? viewKey : '',
    triggerLabel,
    runnerDotState,
    badgeCount,
    badgeVariant,
    showBadge,
    hasAlert,
    triggerTitle,
    triggerAriaLabel,
  };
}

/**
 * Resolve which primary tab inside #viewTabs[role="tablist"] should hold roving tabindex="0".
 * Preserves keyboard Tab reachability when a secondary view (runners/usage) is active by keeping
 * tabindex="0" on the last-active primary tab (defaulting to 'inbox' / first available tab).
 */
export function resolvePrimaryTabRovingView({
  activeView = '',
  primaryViews = ['inbox', 'board', 'proposals', 'qa', 'knowledge'],
  lastPrimaryView = 'inbox',
} = {}) {
  const normalizedActive = activeView === 'list' ? 'board' : String(activeView || '').trim();
  const views = Array.isArray(primaryViews) ? primaryViews : [];
  if (views.includes(normalizedActive)) return normalizedActive;
  const normalizedLast = lastPrimaryView === 'list' ? 'board' : String(lastPrimaryView || '').trim();
  if (views.includes(normalizedLast)) return normalizedLast;
  if (views.includes('inbox')) return 'inbox';
  return views[0] || '';
}

export function createTopbarMoreMenuController({
  triggerEl,
  menuEl,
  labelEl = null,
  statusDotEl = null,
  badgeEl = null,
  viewLabels = TOPBAR_MORE_VIEWS,
  onSelectView = null,
  documentRef = typeof document !== 'undefined' ? document : null,
  windowRef = typeof window !== 'undefined' ? window : null,
} = {}) {
  let openState = false;
  let bound = false;

  function isElementHidden(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute?.('aria-disabled') === 'true') return true;
    if (el.classList?.contains('hidden')) return true;
    if (typeof el.closest === 'function' && el.closest('.hidden')) return true;
    return false;
  }

  function getAllMenuItems() {
    if (!menuEl || typeof menuEl.querySelectorAll !== 'function') return [];
    const roleItems = Array.from(
      menuEl.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')
    );
    if (roleItems.length > 0) return roleItems;
    return Array.from(menuEl.querySelectorAll('button'));
  }

  function getFocusableItems() {
    return getAllMenuItems().filter((el) => !isElementHidden(el));
  }

  function focusItemAt(index) {
    const items = getFocusableItems();
    if (items.length === 0) return null;
    const resolved = index < 0 ? items.length + index : index;
    const clamped = Math.max(0, Math.min(items.length - 1, resolved));
    items[clamped]?.focus?.();
    return items[clamped] || null;
  }

  function isOpen() {
    return Boolean(openState && menuEl && !menuEl.classList?.contains('hidden'));
  }

  function open({ focusFirst = false, focusLast = false } = {}) {
    if (!triggerEl || !menuEl) return false;
    openState = true;
    menuEl.classList?.remove('hidden');
    triggerEl.setAttribute?.('aria-expanded', 'true');
    triggerEl.classList?.add('is-open');
    if (focusLast) {
      focusItemAt(-1);
    } else if (focusFirst) {
      focusItemAt(0);
    }
    return true;
  }

  function close({ returnFocus = false } = {}) {
    const wasOpen = openState || Boolean(menuEl && !menuEl.classList?.contains('hidden'));
    openState = false;
    menuEl?.classList?.add('hidden');
    triggerEl?.setAttribute?.('aria-expanded', 'false');
    triggerEl?.classList?.remove('is-open');
    if (wasOpen && returnFocus) {
      triggerEl?.focus?.();
    }
    return wasOpen;
  }

  function toggle(opts = {}) {
    if (isOpen()) {
      close(opts);
      return false;
    }
    return open(opts);
  }

  function syncState(stateOpts = {}) {
    const rollup = computeTopbarMoreRollup({ ...stateOpts, viewLabels });
    const resolvedLabelEl = labelEl || triggerEl?.querySelector?.('.topbar-more-label') || null;
    const resolvedDotEl = statusDotEl || triggerEl?.querySelector?.('.topbar-more-dot') || null;
    const resolvedBadgeEl = badgeEl || triggerEl?.querySelector?.('.topbar-more-badge') || null;

    if (triggerEl) {
      triggerEl.classList?.toggle('active', rollup.isActiveView);
      triggerEl.classList?.toggle('has-alert', rollup.hasAlert);
      triggerEl.title = rollup.triggerTitle;
      triggerEl.setAttribute?.('aria-label', rollup.triggerAriaLabel);
    }
    if (resolvedLabelEl) {
      resolvedLabelEl.textContent = rollup.triggerLabel;
    }
    if (resolvedDotEl) {
      resolvedDotEl.classList?.add('dot', 'topbar-more-dot');
      resolvedDotEl.classList?.toggle('warn', rollup.runnerDotState === 'warn');
      resolvedDotEl.classList?.toggle('offline', rollup.runnerDotState === 'offline');
    }
    if (resolvedBadgeEl) {
      resolvedBadgeEl.textContent = String(rollup.badgeCount);
      resolvedBadgeEl.classList?.toggle('hidden', !rollup.showBadge);
      resolvedBadgeEl.classList?.toggle('badge-warn', rollup.badgeVariant === 'warn');
      resolvedBadgeEl.classList?.toggle('badge-accent', rollup.badgeVariant === 'accent');
    }

    for (const item of getAllMenuItems()) {
      const itemView = item.dataset?.view || item.getAttribute?.('data-view') || '';
      const isChecked = Boolean(itemView && itemView === rollup.activeViewKey);
      item.classList?.toggle('active', isChecked);
      item.setAttribute?.('aria-checked', isChecked ? 'true' : 'false');
    }

    return rollup;
  }

  function onTriggerClick(e) {
    e?.stopPropagation?.();
    toggle();
  }

  function onTriggerKeydown(e) {
    if (!e) return;
    const key = e.key;
    const isSpace = key === ' ' || key === 'Spacebar';

    if (!isOpen()) {
      if (key === 'Enter' || isSpace || key === 'ArrowDown') {
        e.preventDefault?.();
        open({ focusFirst: true });
      } else if (key === 'ArrowUp') {
        e.preventDefault?.();
        open({ focusLast: true });
      }
      return;
    }

    if (key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      close({ returnFocus: true });
    } else if (key === 'ArrowDown') {
      e.preventDefault?.();
      focusItemAt(0);
    } else if (key === 'ArrowUp') {
      e.preventDefault?.();
      focusItemAt(-1);
    } else if (key === 'Enter' || isSpace) {
      e.preventDefault?.();
      close({ returnFocus: true });
    } else if (key === 'Tab') {
      close({ returnFocus: false });
    }
  }

  function onMenuClick(e) {
    const target = e?.target;
    const item =
      typeof target?.closest === 'function'
        ? target.closest('[role="menuitemradio"], [role="menuitem"], button')
        : null;
    if (!item || isElementHidden(item)) return;
    const selectedView = item.dataset?.view || item.getAttribute?.('data-view') || '';
    close({ returnFocus: false });
    if (selectedView && typeof onSelectView === 'function') {
      onSelectView(selectedView);
    }
  }

  function onMenuKeydown(e) {
    if (!e || !isOpen()) return;
    const key = e.key;
    if (key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      close({ returnFocus: true });
      return;
    }
    if (key === 'Tab') {
      close({ returnFocus: false });
      return;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      const items = getFocusableItems();
      if (items.length === 0) return;
      e.preventDefault?.();
      const active = documentRef?.activeElement || null;
      const currentIdx = items.indexOf(active);
      let nextIdx = 0;
      if (key === 'ArrowDown') {
        nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      } else if (key === 'ArrowUp') {
        nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
      } else if (key === 'Home') {
        nextIdx = 0;
      } else if (key === 'End') {
        nextIdx = items.length - 1;
      }
      items[nextIdx]?.focus?.();
    }
  }

  function onDocumentClick(e) {
    if (!isOpen()) return;
    const target = e?.target;
    if (
      target &&
      ((typeof menuEl?.contains === 'function' && menuEl.contains(target)) ||
        (typeof triggerEl?.contains === 'function' && triggerEl.contains(target)))
    ) {
      return;
    }
    close({ returnFocus: false });
  }

  function onWindowResize() {
    if (!isOpen()) return;
    close({ returnFocus: false });
  }

  function bindEvents() {
    if (bound) return;
    bound = true;
    triggerEl?.addEventListener?.('click', onTriggerClick);
    triggerEl?.addEventListener?.('keydown', onTriggerKeydown);
    menuEl?.addEventListener?.('click', onMenuClick);
    menuEl?.addEventListener?.('keydown', onMenuKeydown);
    documentRef?.addEventListener?.('click', onDocumentClick);
    windowRef?.addEventListener?.('resize', onWindowResize);
  }

  function destroy() {
    if (!bound) return;
    bound = false;
    triggerEl?.removeEventListener?.('click', onTriggerClick);
    triggerEl?.removeEventListener?.('keydown', onTriggerKeydown);
    menuEl?.removeEventListener?.('click', onMenuClick);
    menuEl?.removeEventListener?.('keydown', onMenuKeydown);
    documentRef?.removeEventListener?.('click', onDocumentClick);
    windowRef?.removeEventListener?.('resize', onWindowResize);
  }

  return {
    bindEvents,
    destroy,
    open,
    close,
    toggle,
    isOpen,
    syncState,
  };
}
