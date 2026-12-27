import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  THEME_STORAGE_KEY,
  DEFAULT_THEME_ID,
  THEMES,
  THEME_BY_ID,
  resolveTheme,
  getThemePolarity,
  getNextToggleThemeId,
  renderThemePickerHtml,
  syncThemePickerSelection,
} from '../public/js/modules/themes.js';
import {
  getXtermThemeForId,
  getXtermSearchDecorations,
} from '../public/js/modules/terminal-ui.js';
import { createSidebarMenuController } from '../public/js/modules/sidebar-menu.js';

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) {
      for (const c of cls) set.add(c);
    },
    remove(...cls) {
      for (const c of cls) set.delete(c);
    },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains(c) {
      return set.has(c);
    },
  };
}

function makeFakeSwatchButton(themeId, active = false) {
  const attrs = new Map([
    ['role', 'radio'],
    ['data-theme-id', themeId],
    ['data-keep-menu-open', 'true'],
    ['aria-checked', active ? 'true' : 'false'],
    ['tabindex', active ? '0' : '-1'],
  ]);
  return {
    tagName: 'BUTTON',
    disabled: false,
    dataset: { themeId, keepMenuOpen: 'true' },
    classList: makeClassList(active ? ['theme-swatch-btn', 'active'] : ['theme-swatch-btn']),
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    closest(sel) {
      if (sel === 'button' || sel === '[data-theme-id]' || sel === '[data-keep-menu-open="true"]') {
        return this;
      }
      return null;
    },
    focus() {},
  };
}

test('THEMES registry covers 6 curated light/dark palettes with exact hexes, xterm themes, and immutability', () => {
  assert.equal(THEME_STORAGE_KEY, 'handoff_theme');
  assert.equal(DEFAULT_THEME_ID, 'dark');
  assert.equal(THEMES.length, 6);
  assert.equal(Object.isFrozen(THEMES), true);
  assert.equal(Object.isFrozen(THEME_BY_ID), true);

  const lightIds = THEMES.filter((t) => t.polarity === 'light').map((t) => t.id);
  const darkIds = THEMES.filter((t) => t.polarity === 'dark').map((t) => t.id);
  assert.deepEqual(lightIds, ['light', 'sage-linen', 'gruvbox-light']);
  assert.deepEqual(darkIds, ['dark', 'nordic-frost', 'gruvbox-dark']);

  assert.equal(THEME_BY_ID['sage-linen'].swatch.bg, '#f4f6f2');
  assert.equal(THEME_BY_ID['sage-linen'].swatch.accent, '#2f6f55');
  assert.equal(THEME_BY_ID['gruvbox-light'].swatch.bg, '#fbf1c7');
  assert.equal(THEME_BY_ID['gruvbox-light'].swatch.accent, '#af3a03');
  assert.equal(THEME_BY_ID['nordic-frost'].swatch.bg, '#1e232c');
  assert.equal(THEME_BY_ID['nordic-frost'].swatch.accent, '#88c0d0');
  assert.equal(THEME_BY_ID['gruvbox-dark'].swatch.bg, '#282828');
  assert.equal(THEME_BY_ID['gruvbox-dark'].swatch.accent, '#fe8019');

  for (const theme of THEMES) {
    assert.equal(Object.isFrozen(theme), true);
    assert.equal(Object.isFrozen(theme.swatch), true);
    assert.equal(Object.isFrozen(theme.xterm), true);
    assert.ok(theme.xterm.background && theme.xterm.foreground && theme.xterm.cursor);
  }
});

test('resolveTheme, getThemePolarity, and getNextToggleThemeId preserve dark/light backward compatibility', () => {
  assert.equal(resolveTheme('dark').id, 'dark');
  assert.equal(resolveTheme('light').id, 'light');
  assert.equal(resolveTheme('  SAGE-LINEN ').id, 'sage-linen');
  assert.equal(resolveTheme('Nordic-Frost').id, 'nordic-frost');
  assert.equal(resolveTheme('gruvbox-light').id, 'gruvbox-light');
  assert.equal(resolveTheme('gruvbox-dark').id, 'gruvbox-dark');

  // Invalid / missing values default safely to dark
  assert.equal(resolveTheme('').id, 'dark');
  assert.equal(resolveTheme(null).id, 'dark');
  assert.equal(resolveTheme(undefined).id, 'dark');
  assert.equal(resolveTheme('nonexistent-theme').id, 'dark');
  assert.equal(resolveTheme('toString').id, 'dark');

  assert.equal(getThemePolarity('light'), 'light');
  assert.equal(getThemePolarity('sage-linen'), 'light');
  assert.equal(getThemePolarity('gruvbox-light'), 'light');
  assert.equal(getThemePolarity('dark'), 'dark');
  assert.equal(getThemePolarity('nordic-frost'), 'dark');
  assert.equal(getThemePolarity('gruvbox-dark'), 'dark');
  assert.equal(getThemePolarity('unknown'), 'dark');

  assert.equal(getNextToggleThemeId('dark'), 'light');
  assert.equal(getNextToggleThemeId('nordic-frost'), 'light');
  assert.equal(getNextToggleThemeId('gruvbox-dark'), 'light');
  assert.equal(getNextToggleThemeId('light'), 'dark');
  assert.equal(getNextToggleThemeId('sage-linen'), 'dark');
  assert.equal(getNextToggleThemeId('gruvbox-light'), 'dark');
});

test('renderThemePickerHtml outputs CSP-safe ARIA radiogroup with single active selection and roving tabindex', () => {
  const html = renderThemePickerHtml('sage-linen');

  assert.match(html, /role="radiogroup"/);
  assert.match(html, /data-theme-group="light"/);
  assert.match(html, /data-theme-group="dark"/);

  // Strict CSP: zero inline on* handlers and zero inline style= attributes
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Picker HTML must have zero inline on* handlers');
  assert.equal(/\sstyle\s*=/i.test(html), false, 'Picker HTML must style swatches via static CSS, not inline style=');

  const radioMatches = html.match(/role="radio"/g) || [];
  assert.equal(radioMatches.length, 6);

  const checkedMatches = html.match(/aria-checked="true"/g) || [];
  assert.equal(checkedMatches.length, 1);

  const uncheckedMatches = html.match(/aria-checked="false"/g) || [];
  assert.equal(uncheckedMatches.length, 5);

  const zeroTabindex = html.match(/tabindex="0"/g) || [];
  const negTabindex = html.match(/tabindex="-1"/g) || [];
  assert.equal(zeroTabindex.length, 1);
  assert.equal(negTabindex.length, 5);

  for (const theme of THEMES) {
    assert.ok(html.includes(`data-theme-id="${theme.id}"`), `Expected swatch for ${theme.id}`);
  }
  assert.match(
    html,
    /class="theme-swatch-btn active"[^>]*aria-checked="true"[^>]*tabindex="0"[^>]*data-theme-id="sage-linen"[^>]*data-keep-menu-open="true"/
  );
});

test('syncThemePickerSelection updates swatches in place and keeps #sidebarMenuPopover open on click', () => {
  const buttons = THEMES.map((t) => makeFakeSwatchButton(t.id, t.id === 'dark'));
  const targetBtn = buttons.find((b) => b.dataset.themeId === 'nordic-frost');

  const listeners = {
    trigger: new Map(),
    popover: new Map(),
    doc: new Map(),
  };

  function makeEventHost(map) {
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      emit(type, evt) {
        for (const fn of map.get(type) || []) fn(evt);
      },
    };
  }

  const triggerEl = {
    ...makeEventHost(listeners.trigger),
    classList: makeClassList(),
    setAttribute() {},
    getBoundingClientRect: () => ({ left: 12, right: 180, top: 680, bottom: 712 }),
    contains: (node) => node === triggerEl,
    focus() {},
  };

  const popoverEl = {
    ...makeEventHost(listeners.popover),
    classList: makeClassList(['sidebar-menu-popover', 'hidden']),
    style: {},
    dataset: {},
    offsetWidth: 264,
    offsetHeight: 360,
    setAttribute() {},
    getBoundingClientRect: () => ({ width: 264, height: 360 }),
    querySelectorAll(sel) {
      if (sel === '[data-theme-id]' || sel === 'button') return buttons;
      return [];
    },
    contains(node) {
      return node === popoverEl || buttons.includes(node);
    },
  };

  const documentRef = {
    ...makeEventHost(listeners.doc),
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    activeElement: null,
  };
  const windowRef = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };

  const controller = createSidebarMenuController({
    triggerEl,
    popoverEl,
    documentRef,
    windowRef,
  });
  controller.bindEvents();
  controller.open();
  assert.equal(controller.isOpen(), true);

  // Simulate clicking the Nordic Frost swatch -> in-place sync -> popover click -> document click
  const synced = syncThemePickerSelection(popoverEl, 'nordic-frost');
  assert.equal(synced, true);
  assert.equal(popoverEl.contains(targetBtn), true, 'In-place sync must never detach clicked button');
  assert.equal(targetBtn.classList.contains('active'), true);
  assert.equal(targetBtn.getAttribute('aria-checked'), 'true');
  assert.equal(targetBtn.getAttribute('tabindex'), '0');

  const darkBtn = buttons.find((b) => b.dataset.themeId === 'dark');
  assert.equal(darkBtn.classList.contains('active'), false);
  assert.equal(darkBtn.getAttribute('aria-checked'), 'false');
  assert.equal(darkBtn.getAttribute('tabindex'), '-1');

  const clickEvent = { target: targetBtn };
  popoverEl.emit('click', clickEvent);
  documentRef.emit('click', clickEvent);
  assert.equal(controller.isOpen(), true, '#sidebarMenuPopover must remain open after swatch click');

  controller.destroy();
});

test('terminal-ui xterm theme and search decorations map accurately across all 6 curated themes', () => {
  for (const theme of THEMES) {
    const xtermTheme = getXtermThemeForId(theme.id);
    assert.deepEqual(xtermTheme, theme.xterm);
    // Must return a fresh copy so mutations cannot corrupt the frozen registry
    xtermTheme.background = '#000000';
    assert.notEqual(getXtermThemeForId(theme.id).background, '#000000');

    const dec = getXtermSearchDecorations(theme.id);
    if (theme.polarity === 'light') {
      assert.equal(dec.matchBackground, '#fde68a');
      assert.equal(dec.activeMatchBackground, '#fb923c');
    } else {
      assert.equal(dec.matchBackground, '#4b3f19');
      assert.equal(dec.activeMatchBackground, '#9a3412');
    }
  }
});

test('FEAT-055 static checks: HTML slots, CSS tokens & light-mode polarity selectors, contrast vars, and app.js wiring', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const themesJs = fs.readFileSync(path.resolve('public/js/modules/themes.js'), 'utf8');
  const sidebarMenuJs = fs.readFileSync(path.resolve('public/js/modules/sidebar-menu.js'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');

  // Strict CSP on themes.js and index.html
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(themesJs), false);

  // Dual attributes on <html> + inline swatch picker mounts in existing FEAT-056 slots
  assert.match(indexHtml, /<html\b[^>]*data-theme="dark"[^>]*data-theme-mode="dark"/);
  assert.match(indexHtml, /id="sidebarThemeSlot"[\s\S]*?id="btnTheme"[\s\S]*?id="sidebarThemePicker"[^>]*data-keep-menu-open="true"/);
  assert.match(indexHtml, /id="mobileThemeSlot"[\s\S]*?id="btnSheetTheme"[\s\S]*?id="mobileThemePicker"/);

  // All 5 explicit theme token blocks + complete palette tokens
  for (const id of ['light', 'sage-linen', 'gruvbox-light', 'nordic-frost', 'gruvbox-dark']) {
    const blockMatch = new RegExp(`\\[data-theme="${id}"\\]\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(blockMatch, `Expected CSS token block for [data-theme="${id}"]`);
    assert.match(blockMatch[1], /--accent-soft\s*:/, `[data-theme="${id}"] must define --accent-soft`);
    assert.match(blockMatch[1], /--term-bg\s*:/, `[data-theme="${id}"] must define --term-bg`);
    if (id === 'light' || id === 'sage-linen' || id === 'gruvbox-light') {
      assert.match(blockMatch[1], /--shadow\s*:/, `Light theme [data-theme="${id}"] must define light --shadow`);
    }
    if (id === 'nordic-frost' || id === 'gruvbox-dark') {
      assert.match(blockMatch[1], /--accent-fg\s*:/, `[data-theme="${id}"] must define dark --accent-fg`);
      assert.match(blockMatch[1], /--accent-fg-soft\s*:/, `[data-theme="${id}"] must define --accent-fg-soft`);
    }
  }

  // Zero leftover descendant [data-theme="light"] rules — all light overrides must use [data-theme-mode="light"]
  const leftoverDescendant = /\[data-theme="light"\]\s+[.#a-zA-Z[]/g.exec(css);
  assert.equal(
    leftoverDescendant,
    null,
    `Found leftover descendant [data-theme="light"] selector: ${leftoverDescendant?.[0] || ''}`
  );
  const lightModeRules = css.match(/\[data-theme-mode="light"\]\s+\./g) || [];
  assert.ok(lightModeRules.length >= 100, `Expected >=100 [data-theme-mode="light"] rules, found ${lightModeRules.length}`);

  // All 6 #fff-on-var(--accent) contrast sites use var(--accent-fg, #fff)
  assert.match(css, /\.btn-primary\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.badge-accent\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.bottom-nav-badge\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.mobile-project-chip\.active\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.mobile-project-chip\.active\s+\.mobile-project-chip-dot\.is-all\s*\{[^}]*background\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.mobile-project-chip\.active\s+\.mobile-chip-count\s*\{[^}]*background\s*:\s*var\(--accent-fg-soft,\s*rgba\(255,\s*255,\s*255,\s*0\.22\)\)[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.onboarding-card\.is-active\s+\.onboarding-step-num\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);

  // Popover width synced between styles.css and sidebar-menu.js
  const popoverCssBlock = /(?:^|\n)\s*\.sidebar-menu-popover\s*\{([^}]*)\}/.exec(css);
  assert.ok(popoverCssBlock);
  assert.match(popoverCssBlock[1], /width\s*:\s*264px\b/);
  assert.match(sidebarMenuJs, /popoverEl\.offsetWidth\s*\|\|\s*264\b/);

  // app.js wiring
  assert.match(appJs, /from '\.\/modules\/themes\.js'/);
  assert.match(appJs, /document\.documentElement\.dataset\.themeMode\s*=\s*theme\.polarity/);
  assert.match(appJs, /syncThemePickerSelection\(/);
});
