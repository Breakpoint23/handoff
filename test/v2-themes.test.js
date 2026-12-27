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

  assert.equal(THEME_BY_ID.dark.swatch.bg, '#0c0e14');
  assert.equal(THEME_BY_ID.dark.swatch.surface, '#181c28');
  assert.equal(THEME_BY_ID.dark.swatch.accent, '#5b5ef0');
  assert.equal(THEME_BY_ID['sage-linen'].swatch.bg, '#f3f1ea');
  assert.equal(THEME_BY_ID['sage-linen'].swatch.surface, '#faf9f5');
  assert.equal(THEME_BY_ID['sage-linen'].swatch.accent, '#3a6b58');
  assert.equal(THEME_BY_ID['gruvbox-light'].swatch.bg, '#f2ead7');
  assert.equal(THEME_BY_ID['gruvbox-light'].swatch.surface, '#faf5e8');
  assert.equal(THEME_BY_ID['gruvbox-light'].swatch.accent, '#a65a2a');
  assert.equal(THEME_BY_ID['nordic-frost'].swatch.bg, '#1e232c');
  assert.equal(THEME_BY_ID['nordic-frost'].swatch.surface, '#2c3340');
  assert.equal(THEME_BY_ID['nordic-frost'].swatch.accent, '#88c0d0');
  assert.equal(THEME_BY_ID['gruvbox-dark'].swatch.bg, '#1d2021');
  assert.equal(THEME_BY_ID['gruvbox-dark'].swatch.surface, '#2c2a28');
  assert.equal(THEME_BY_ID['gruvbox-dark'].swatch.accent, '#d8a657');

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
  assert.ok(lightModeRules.length >= 90, `Expected >=90 [data-theme-mode="light"] rules, found ${lightModeRules.length}`);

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

/* ---------------- FEAT-058: Studio Theme Foundation Guards ---------------- */

function parseCssCustomProps(blockBody) {
  const props = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match;
  while ((match = re.exec(blockBody)) !== null) {
    props[match[1].trim()] = match[2].trim();
  }
  return props;
}

function extractCssThemeTokens(strippedCss) {
  const rootMatch = /:root\s*\{([^}]*)\}/.exec(strippedCss);
  assert.ok(rootMatch, 'Expected :root CSS token block');
  const tokensByTheme = {
    dark: parseCssCustomProps(rootMatch[1]),
  };
  for (const id of ['light', 'sage-linen', 'gruvbox-light', 'nordic-frost', 'gruvbox-dark']) {
    const m = new RegExp(`\\[data-theme="${id}"\\]\\s*\\{([^}]*)\\}`).exec(strippedCss);
    assert.ok(m, `Expected [data-theme="${id}"] CSS token block`);
    tokensByTheme[id] = parseCssCustomProps(m[1]);
  }
  return tokensByTheme;
}

function parseHexRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  assert.match(clean, /^[0-9a-f]{6}$/i, `Expected 6-digit hex color, got "${hex}"`);
  return [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
}

function relativeLuminance(hex) {
  const [r, g, b] = parseHexRgb(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('FEAT-058: CSS theme tokens, swatch CSS vars, and themes.js swatch/xterm registries stay strictly synced', () => {
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const tokensByTheme = extractCssThemeTokens(css);

  const requiredTokens = [
    '--bg',
    '--bg-elev',
    '--bg-card',
    '--bg-hover',
    '--border',
    '--border-strong',
    '--text',
    '--text-muted',
    '--accent',
    '--accent-hover',
    '--accent-soft',
    '--accent-tint',
    '--accent-border',
    '--accent-border-strong',
    '--accent-text',
    '--accent-fg',
    '--accent-fg-soft',
    '--brand-bg',
    '--kbd-bg',
    '--specular-top',
    '--surface-subtle',
    '--feat',
    '--feat-soft',
    '--feat-fg',
    '--warn',
    '--warn-soft',
    '--bug',
    '--bug-soft',
    '--term-bg',
  ];

  for (const theme of THEMES) {
    const tokens = tokensByTheme[theme.id];
    assert.ok(tokens, `Missing CSS token map for ${theme.id}`);
    for (const token of requiredTokens) {
      assert.ok(tokens[token], `Theme "${theme.id}" must define ${token} in public/styles.css`);
    }

    // Swatch parity: styles.css token block <-> themes.js <-> .theme-swatch-btn[data-theme-id]
    assert.equal(theme.swatch.bg, tokens['--bg'], `${theme.id} swatch.bg must match --bg`);
    assert.equal(theme.swatch.surface, tokens['--bg-card'], `${theme.id} swatch.surface must match --bg-card`);
    assert.equal(theme.swatch.accent, tokens['--accent'], `${theme.id} swatch.accent must match --accent`);
    assert.equal(theme.xterm.background, tokens['--term-bg'], `${theme.id} xterm.background must match --term-bg`);

    const swatchRe = new RegExp(`\\.theme-swatch-btn\\[data-theme-id="${theme.id}"\\]\\s*\\{([^}]*)\\}`);
    const swatchMatch = swatchRe.exec(css);
    assert.ok(swatchMatch, `Expected .theme-swatch-btn[data-theme-id="${theme.id}"] rule`);
    const swatchVars = parseCssCustomProps(swatchMatch[1]);
    assert.equal(swatchVars['--swatch-bg'], theme.swatch.bg, `${theme.id} --swatch-bg mismatch`);
    assert.equal(swatchVars['--swatch-surface'], theme.swatch.surface, `${theme.id} --swatch-surface mismatch`);
    assert.equal(swatchVars['--swatch-accent'], theme.swatch.accent, `${theme.id} --swatch-accent mismatch`);
  }

  // Distinct hover vs border in Gruvbox Dark (Material Soft/Medium)
  assert.notEqual(
    tokensByTheme['gruvbox-dark']['--bg-hover'],
    tokensByTheme['gruvbox-dark']['--border'],
    'gruvbox-dark --bg-hover must remain distinct from --border'
  );

  // Nord Aurora status tokens in Nordic Frost
  assert.equal(tokensByTheme['nordic-frost']['--feat'], '#a3be8c');
  assert.equal(tokensByTheme['nordic-frost']['--warn'], '#ebcb8b');
  assert.equal(tokensByTheme['nordic-frost']['--bug'], '#bf616a');
});

test('FEAT-058: WCAG 2.2 AA contrast (>= 4.5:1) holds for text, muted, accent-fg, accent-text, and feat-fg across all 6 themes', () => {
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const tokensByTheme = extractCssThemeTokens(css);

  for (const theme of THEMES) {
    const t = tokensByTheme[theme.id];
    const pairs = [
      ['--text on --bg', t['--text'], t['--bg']],
      ['--text on --bg-elev', t['--text'], t['--bg-elev']],
      ['--text on --bg-card', t['--text'], t['--bg-card']],
      ['--text-muted on --bg', t['--text-muted'], t['--bg']],
      ['--text-muted on --bg-elev', t['--text-muted'], t['--bg-elev']],
      ['--text-muted on --bg-card', t['--text-muted'], t['--bg-card']],
      ['--accent-fg on --accent', t['--accent-fg'], t['--accent']],
      ['--accent-text on --bg', t['--accent-text'], t['--bg']],
      ['--accent-text on --bg-card', t['--accent-text'], t['--bg-card']],
      ['--feat-fg on --feat', t['--feat-fg'], t['--feat']],
    ];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `WCAG 2.2 AA contrast failure in "${theme.id}" for ${label} (${fg} on ${bg}): ${ratio.toFixed(2)}:1 < 4.50:1`
      );
    }
  }
});

test('FEAT-058: static CSS leak guard blocks hardcoded indigo outside default dark/light token blocks and enforces semantic chrome + DESIGN.md', () => {
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Strip :root, [data-theme="light"], and default dark/light swatch preview rules
  const cssOutsideDefaultTokens = css
    .replace(/:root\s*\{[^}]*\}/, '')
    .replace(/\[data-theme="light"\]\s*\{[^}]*\}/, '')
    .replace(/\.theme-swatch-btn\[data-theme-id="dark"\]\s*\{[^}]*\}/, '')
    .replace(/\.theme-swatch-btn\[data-theme-id="light"\]\s*\{[^}]*\}/, '');

  const forbiddenIndigoPatterns = [
    /rgba?\(\s*99\s*,\s*102\s*,\s*241\b/i,
    /rgba?\(\s*79\s*,\s*70\s*,\s*229\b/i,
    /rgba?\(\s*129\s*,\s*140\s*,\s*248\b/i,
    /rgba?\(\s*91\s*,\s*94\s*,\s*240\b/i,
    /#6366f1\b/i,
    /#4f46e5\b/i,
    /#4338ca\b/i,
    /#a5b4fc\b/i,
    /#c7d2fe\b/i,
  ];
  for (const pattern of forbiddenIndigoPatterns) {
    const leak = pattern.exec(cssOutsideDefaultTokens);
    assert.equal(
      leak,
      null,
      `Found hardcoded indigo leak outside default dark/light token blocks: ${leak?.[0] || ''}`
    );
  }

  // Semantic chrome rules (.brand-mark, .btn-secondary, .btn-success, kbd)
  assert.match(css, /\.brand-mark\s*\{[^}]*background\s*:\s*var\(--brand-bg\)/);
  assert.match(css, /\.brand-mark\s*\{[^}]*color\s*:\s*var\(--accent-fg,\s*#fff\)/);
  assert.match(css, /\.btn-secondary\s*\{[^}]*background\s*:\s*var\(--feat-soft\)[^}]*color\s*:\s*var\(--feat\)/);
  assert.match(css, /\.btn-success\s*\{[^}]*background\s*:\s*var\(--feat\)[^}]*color\s*:\s*var\(--feat-fg,\s*#fff\)/);
  assert.match(css, /(?:^|\n)\s*kbd\s*\{[^}]*background\s*:\s*var\(--kbd-bg\)/);

  // Root DESIGN.md exists and documents core studio foundation rules
  const designMd = fs.readFileSync(path.resolve('DESIGN.md'), 'utf8');
  assert.match(designMd, /Surface Elevation Ladder/i);
  assert.match(designMd, /--specular-top/);
  assert.match(designMd, /4px\s*\/\s*8px/i);
  assert.match(designMd, /Banned Anti-Patterns/i);
});

test('BUG-010: chat thinking/thought drawer and subagent cards use semantic --accent-* tokens with zero hardcoded purple leaks', () => {
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  const rules = [];
  const ruleRe = /([^{}@;}]+)\{([^{}]+)\}/g;
  let match;
  while ((match = ruleRe.exec(css)) !== null) {
    const selectors = match[1]
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    rules.push({ selectors, body: match[2] });
  }

  const forbiddenPurplePatterns = [
    /#a855f7\b/i,
    /#c084fc\b/i,
    /#7c3aed\b/i,
    /#a78bfa\b/i,
    /#9333ea\b/i,
    /#8b5cf6\b/i,
    /#6d28d9\b/i,
    /rgba?\(\s*168\s*,\s*85\s*,\s*247\b/i,
    /rgba?\(\s*124\s*,\s*58\s*,\s*237\b/i,
    /rgba?\(\s*139\s*,\s*92\s*,\s*246\b/i,
    /rgba?\(\s*192\s*,\s*132\s*,\s*252\b/i,
    /rgba?\(\s*147\s*,\s*51\s*,\s*234\b/i,
  ];

  const requiredAccentRules = [
    {
      selector: '.chat-activity-drawer.is-thinking',
      expected: [
        /border-color\s*:\s*var\(--accent-border\)/,
        /background\s*:\s*linear-gradient\([^;]*var\(--accent-tint\)/,
      ],
    },
    {
      selector: '.activity-drawer-status-icon.is-thought',
      expected: [/color\s*:\s*var\(--accent-text\)/],
    },
    {
      selector: '.activity-live-thought-preview',
      expected: [
        /border-left\s*:[^;]*var\(--accent-border-strong\)/,
        /background\s*:\s*var\(--accent-tint\)/,
      ],
    },
    {
      selector: '.activity-cat-icon.cat-thought',
      expected: [
        /color\s*:\s*var\(--accent-text\)/,
        /background\s*:\s*var\(--accent-soft\)/,
        /border-color\s*:\s*var\(--accent-border\)/,
      ],
    },
    {
      selector: '.activity-thought-body',
      expected: [/border-left\s*:[^;]*var\(--accent-border-strong\)/],
    },
    {
      selector: '.activity-thought-body.is-streaming',
      expected: [/border-color\s*:\s*var\(--accent-border\)/],
    },
    {
      selector: '.chat-msg.sender-subagent',
      expected: [
        /border-left\s*:[^;]*var\(--accent\)/,
        /background\s*:\s*var\(--accent-tint\)/,
      ],
    },
  ];

  for (const { selector, expected } of requiredAccentRules) {
    const matching = rules.filter((r) => r.selectors.includes(selector));
    assert.ok(matching.length > 0, `Expected CSS rule for ${selector}`);
    const combinedBody = matching.map((r) => r.body).join('\n');
    for (const pattern of expected) {
      assert.match(combinedBody, pattern, `${selector} must use semantic accent token matching ${pattern}`);
    }
  }

  // Guard every rule (including any [data-theme-mode="light"] or compound selector) touching thinking/thought/subagent classes
  const guardedSelectorFragments = [
    '.chat-activity-drawer.is-thinking',
    '.activity-drawer-status-icon.is-thought',
    '.activity-live-thought-preview',
    '.activity-cat-icon.cat-thought',
    '.activity-thought-body',
    '.chat-msg.sender-subagent',
  ];

  for (const rule of rules) {
    const matchedSelector = rule.selectors.find((sel) =>
      guardedSelectorFragments.some((frag) => sel.includes(frag))
    );
    if (!matchedSelector) continue;

    for (const pattern of forbiddenPurplePatterns) {
      const leak = pattern.exec(rule.body);
      assert.equal(
        leak,
        null,
        `Found hardcoded purple leak (${leak?.[0] || ''}) in rule "${matchedSelector}"`
      );
    }

    assert.equal(
      matchedSelector.includes('[data-theme-mode="light"]'),
      false,
      `Unexpected light-mode override for themed thinking/subagent rule: "${matchedSelector}"`
    );
  }

  // Syntax highlighting and markdown callout semantics remain intentionally intact
  const mdTokDark = rules.find((r) => r.selectors.includes('.md-tok-keyword'));
  assert.ok(mdTokDark, 'Expected .md-tok-keyword rule');
  assert.match(mdTokDark.body, /color\s*:\s*#c084fc/i);

  const mdTokLight = rules.find((r) => r.selectors.includes('[data-theme-mode="light"] .md-tok-keyword'));
  assert.ok(mdTokLight, 'Expected [data-theme-mode="light"] .md-tok-keyword rule');
  assert.match(mdTokLight.body, /color\s*:\s*#7c3aed/i);

  const calloutDark = rules.find((r) => r.selectors.includes('.md-callout-important'));
  assert.ok(calloutDark, 'Expected .md-callout-important rule');
  assert.match(calloutDark.body, /border-left-color\s*:\s*#a78bfa/i);
  assert.match(calloutDark.body, /rgba\(\s*139\s*,\s*92\s*,\s*246\s*,\s*0\.09\s*\)/);

  const calloutLight = rules.find((r) =>
    r.selectors.includes('[data-theme-mode="light"] .md-callout-important .md-callout-title')
  );
  assert.ok(calloutLight, 'Expected [data-theme-mode="light"] .md-callout-important .md-callout-title rule');
  assert.match(calloutLight.body, /color\s*:\s*#7c3aed/i);
});
