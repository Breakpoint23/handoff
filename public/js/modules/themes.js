/**
 * Curated Theme Registry & CSP-safe Swatch Picker helpers (FEAT-055).
 *
 * Pure ESM with zero DOM dependencies required to import, so it is directly
 * unit-testable in Node and reusable across app.js, visual-preview.js, and
 * terminal-ui.js.
 */

export const THEME_STORAGE_KEY = 'handoff_theme';
export const DEFAULT_THEME_ID = 'dark';

function freezeTheme(theme) {
  return Object.freeze({
    ...theme,
    swatch: Object.freeze({ ...theme.swatch }),
    xterm: Object.freeze({ ...theme.xterm }),
  });
}

export const THEMES = Object.freeze([
  freezeTheme({
    id: 'light',
    name: 'Default Light',
    shortName: 'Light',
    polarity: 'light',
    swatch: {
      bg: '#f5f7fb',
      surface: '#ffffff',
      accent: '#4f46e5',
    },
    xterm: {
      background: '#f8fafc',
      foreground: '#0f172a',
      cursor: '#4f46e5',
      selectionBackground: 'rgba(99, 102, 241, 0.25)',
    },
  }),
  freezeTheme({
    id: 'sage-linen',
    name: 'Sage Linen',
    shortName: 'Sage Linen',
    polarity: 'light',
    swatch: {
      bg: '#f4f6f2',
      surface: '#ffffff',
      accent: '#2f6f55',
    },
    xterm: {
      background: '#f2f5ef',
      foreground: '#1c2820',
      cursor: '#2f6f55',
      selectionBackground: 'rgba(47, 111, 85, 0.22)',
    },
  }),
  freezeTheme({
    id: 'gruvbox-light',
    name: 'Gruvbox Light',
    shortName: 'Gruvbox Light',
    polarity: 'light',
    swatch: {
      bg: '#fbf1c7',
      surface: '#f9f5d7',
      accent: '#af3a03',
    },
    xterm: {
      background: '#f9f5d7',
      foreground: '#3c3836',
      cursor: '#af3a03',
      selectionBackground: 'rgba(175, 58, 3, 0.22)',
    },
  }),
  freezeTheme({
    id: 'dark',
    name: 'Default Dark',
    shortName: 'Dark',
    polarity: 'dark',
    swatch: {
      bg: '#0c0e14',
      surface: '#181c28',
      accent: '#6366f1',
    },
    xterm: {
      background: '#0b0e14',
      foreground: '#e5e7eb',
      cursor: '#818cf8',
      selectionBackground: 'rgba(99, 102, 241, 0.35)',
    },
  }),
  freezeTheme({
    id: 'nordic-frost',
    name: 'Nordic Frost',
    shortName: 'Nordic Frost',
    polarity: 'dark',
    swatch: {
      bg: '#1e232c',
      surface: '#2c3340',
      accent: '#88c0d0',
    },
    xterm: {
      background: '#1b2029',
      foreground: '#eceff4',
      cursor: '#88c0d0',
      selectionBackground: 'rgba(136, 192, 208, 0.28)',
    },
  }),
  freezeTheme({
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    shortName: 'Gruvbox Dark',
    polarity: 'dark',
    swatch: {
      bg: '#282828',
      surface: '#3c3836',
      accent: '#fe8019',
    },
    xterm: {
      background: '#1d2021',
      foreground: '#ebdbb2',
      cursor: '#fe8019',
      selectionBackground: 'rgba(254, 128, 25, 0.28)',
    },
  }),
]);

export const THEME_BY_ID = Object.freeze(
  Object.fromEntries(THEMES.map((theme) => [theme.id, theme]))
);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolveTheme(id) {
  const key = String(id ?? '').trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(THEME_BY_ID, key)) {
    return THEME_BY_ID[key];
  }
  return THEME_BY_ID[DEFAULT_THEME_ID];
}

export function getThemePolarity(id) {
  return resolveTheme(id).polarity;
}

export function getNextToggleThemeId(currentId) {
  return getThemePolarity(currentId) === 'dark' ? 'light' : 'dark';
}

function renderThemeSwatchButtonHtml(theme, activeId) {
  const isActive = theme.id === activeId;
  const id = escapeHtml(theme.id);
  const title = escapeHtml(theme.name);
  const shortLabel = escapeHtml(theme.shortName);
  return (
    `<button type="button" class="theme-swatch-btn${isActive ? ' active' : ''}" ` +
    `role="radio" aria-checked="${isActive ? 'true' : 'false'}" ` +
    `tabindex="${isActive ? '0' : '-1'}" ` +
    `data-theme-id="${id}" data-keep-menu-open="true" ` +
    `title="${title}" aria-label="${title}">` +
    `<span class="theme-swatch-top">` +
    `<span class="theme-swatch-preview" aria-hidden="true">` +
    `<span class="theme-swatch-bg"></span>` +
    `<span class="theme-swatch-surface"></span>` +
    `<span class="theme-swatch-accent"></span>` +
    `</span>` +
    `<span class="theme-swatch-check" aria-hidden="true">✓</span>` +
    `</span>` +
    `<span class="theme-swatch-label">${shortLabel}</span>` +
    `</button>`
  );
}

function renderThemeGroupHtml(label, polarity, activeId) {
  const buttons = THEMES.filter((theme) => theme.polarity === polarity)
    .map((theme) => renderThemeSwatchButtonHtml(theme, activeId))
    .join('');
  return (
    `<div class="theme-picker-group" data-theme-group="${escapeHtml(polarity)}">` +
    `<div class="theme-picker-group-label">${escapeHtml(label)}</div>` +
    `<div class="theme-picker-grid">${buttons}</div>` +
    `</div>`
  );
}

export function renderThemePickerHtml(activeId = DEFAULT_THEME_ID) {
  const active = resolveTheme(activeId);
  return (
    `<div class="theme-picker" role="radiogroup" aria-label="Color theme" data-keep-menu-open="true">` +
    renderThemeGroupHtml('Light', 'light', active.id) +
    renderThemeGroupHtml('Dark', 'dark', active.id) +
    `</div>`
  );
}

/**
 * Update existing [data-theme-id] buttons in place without replacing innerHTML.
 * Preserves DOM identity so clicking inside #sidebarMenuPopover never detaches
 * e.target before document click handling, and keeps focus intact during
 * keyboard radiogroup navigation.
 */
export function syncThemePickerSelection(container, activeId = DEFAULT_THEME_ID) {
  if (!container || typeof container.querySelectorAll !== 'function') return false;
  const buttons = Array.from(container.querySelectorAll('[data-theme-id]'));
  if (buttons.length === 0) return false;
  const active = resolveTheme(activeId);
  for (const btn of buttons) {
    const id = btn.dataset?.themeId || btn.getAttribute?.('data-theme-id') || '';
    const isActive = id === active.id;
    btn.classList?.toggle('active', isActive);
    btn.setAttribute?.('aria-checked', isActive ? 'true' : 'false');
    btn.setAttribute?.('tabindex', isActive ? '0' : '-1');
  }
  return true;
}
