import { computeSidebarMenuPosition } from './workspace-nav.js';

/**
 * WAI-ARIA Disclosure Popover controller for #sidebarMenuPopover (FEAT-056).
 *
 * Mounted at top-level <body> scope (sibling of .app-shell) with `position: fixed`
 * and `z-index: 48` so `.sidebar` overflow/transform never clips or traps it.
 * Supports FEAT-055 inline swatch slots via `data-keep-menu-open="true"`.
 */
export function createSidebarMenuController({
  triggerEl,
  popoverEl,
  sidebarEl = null,
  backdropEl = null,
  isCollapsed = () => false,
  onCloseSidebar = null,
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

  function getFocusableButtons() {
    if (!popoverEl || typeof popoverEl.querySelectorAll !== 'function') return [];
    return Array.from(popoverEl.querySelectorAll('button')).filter((el) => !isElementHidden(el));
  }

  function isOpen() {
    return Boolean(openState && popoverEl && !popoverEl.classList?.contains('hidden'));
  }

  function reposition() {
    if (!triggerEl || !popoverEl) return null;
    const triggerRect =
      typeof triggerEl.getBoundingClientRect === 'function'
        ? triggerEl.getBoundingClientRect()
        : { left: 8, right: 8, top: 8, bottom: 8 };
    const popoverRect =
      typeof popoverEl.getBoundingClientRect === 'function'
        ? popoverEl.getBoundingClientRect()
        : {};
    const menuWidth = popoverRect.width || popoverEl.offsetWidth || 236;
    const menuHeight = popoverRect.height || popoverEl.offsetHeight || 260;
    const viewportWidth =
      windowRef?.innerWidth || documentRef?.documentElement?.clientWidth || 1024;
    const viewportHeight =
      windowRef?.innerHeight || documentRef?.documentElement?.clientHeight || 768;
    const collapsed =
      typeof isCollapsed === 'function' ? Boolean(isCollapsed()) : Boolean(isCollapsed);

    const pos = computeSidebarMenuPosition({
      triggerRect,
      menuWidth,
      menuHeight,
      viewportWidth,
      viewportHeight,
      collapsed,
    });

    if (popoverEl.style) {
      popoverEl.style.left = `${pos.left}px`;
      popoverEl.style.top = `${pos.top}px`;
    }
    if (popoverEl.dataset) {
      popoverEl.dataset.placement = pos.placement;
    }
    popoverEl.setAttribute?.('data-placement', pos.placement);
    return pos;
  }

  function open({ focusFirst = false } = {}) {
    if (!triggerEl || !popoverEl) return false;
    openState = true;
    popoverEl.classList?.remove('hidden');
    triggerEl.setAttribute?.('aria-expanded', 'true');
    triggerEl.classList?.add('is-open');
    reposition();
    if (focusFirst) {
      const items = getFocusableButtons();
      items[0]?.focus?.();
    }
    return true;
  }

  function close({ returnFocus = false } = {}) {
    const wasOpen = openState || Boolean(popoverEl && !popoverEl.classList?.contains('hidden'));
    openState = false;
    popoverEl?.classList?.add('hidden');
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

  function onTriggerClick(e) {
    e?.stopPropagation?.();
    toggle();
  }

  function onTriggerKeydown(e) {
    if (!e || isOpen()) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault?.();
      open({ focusFirst: true });
    }
  }

  function onPopoverClick(e) {
    const target = e?.target;
    const btn = typeof target?.closest === 'function' ? target.closest('button') : null;
    if (!btn || btn.disabled) return;
    const keepOpen =
      btn.dataset?.keepMenuOpen === 'true' ||
      btn.getAttribute?.('data-keep-menu-open') === 'true' ||
      Boolean(btn.closest?.('[data-keep-menu-open="true"]'));
    if (keepOpen) return;
    close({ returnFocus: false });
    if (typeof onCloseSidebar === 'function') {
      onCloseSidebar();
    }
  }

  function onPopoverKeydown(e) {
    if (!e || !isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      close({ returnFocus: true });
      return;
    }
    if (
      e.key === 'ArrowDown' ||
      e.key === 'ArrowUp' ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
      const items = getFocusableButtons();
      if (items.length === 0) return;
      e.preventDefault?.();
      const active = documentRef?.activeElement || null;
      const currentIdx = items.indexOf(active);
      let nextIdx = 0;
      if (e.key === 'ArrowDown') {
        nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      } else if (e.key === 'ArrowUp') {
        nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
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
      ((typeof popoverEl?.contains === 'function' && popoverEl.contains(target)) ||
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

  function onSidebarScroll() {
    if (!isOpen()) return;
    close({ returnFocus: false });
  }

  function onBackdropClick() {
    if (!isOpen()) return;
    close({ returnFocus: false });
  }

  function bindEvents() {
    if (bound) return;
    bound = true;
    triggerEl?.addEventListener?.('click', onTriggerClick);
    triggerEl?.addEventListener?.('keydown', onTriggerKeydown);
    popoverEl?.addEventListener?.('click', onPopoverClick);
    popoverEl?.addEventListener?.('keydown', onPopoverKeydown);
    documentRef?.addEventListener?.('click', onDocumentClick);
    windowRef?.addEventListener?.('resize', onWindowResize);
    sidebarEl?.addEventListener?.('scroll', onSidebarScroll);
    backdropEl?.addEventListener?.('click', onBackdropClick);
  }

  function destroy() {
    if (!bound) return;
    bound = false;
    triggerEl?.removeEventListener?.('click', onTriggerClick);
    triggerEl?.removeEventListener?.('keydown', onTriggerKeydown);
    popoverEl?.removeEventListener?.('click', onPopoverClick);
    popoverEl?.removeEventListener?.('keydown', onPopoverKeydown);
    documentRef?.removeEventListener?.('click', onDocumentClick);
    windowRef?.removeEventListener?.('resize', onWindowResize);
    sidebarEl?.removeEventListener?.('scroll', onSidebarScroll);
    backdropEl?.removeEventListener?.('click', onBackdropClick);
  }

  return {
    bindEvents,
    destroy,
    open,
    close,
    toggle,
    isOpen,
    reposition,
  };
}
