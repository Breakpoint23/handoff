# Handoff v2 — Studio Design System (`DESIGN.md`)

Handoff v2 is a zero-build, strict-CSP (`script-src 'self'`, `font-src 'self'`) vanilla HTML/CSS/ESM studio workbench. All styling flows from semantic CSS custom properties in [public/styles.css](public/styles.css) synced with the frozen theme registry in [public/js/modules/themes.js](public/js/modules/themes.js).

---

## 1. Surface Elevation Ladder

Every theme defines a 4-step elevation ladder so hierarchy reads cleanly without heavy drop shadows or clashing chroma:

| Step | Token | Role |
|---|---|---|
| 0 (Canvas) | `--bg` | App canvas, recessed wells, nested code/input backgrounds |
| 1 (Chrome) | `--bg-elev` | Sidebar, topbar, drawers, modal shells |
| 2 (Card) | `--bg-card` | Primary interactive cards, popovers, message containers |
| 3 (Interactive) | `--bg-hover` | Hover states, active subtle fills (distinct from `--border`) |
| Recessed | `--term-bg` | Embedded xterm terminal surface (synced to `THEMES[*].xterm.background`) |
| Subtle | `--surface-subtle` | Barely-there tint for table/code headers and accordion hover (polarity-aware) |

---

## 2. Hairlines, Specular Highlights & Shadows

- **1px hairline borders:** Separate surfaces using `--border` (resting) and `--border-strong` (hover/focus/active container). Avoid double borders or thick colored outlines on resting chrome.
- **Specular top highlight:** Use `--specular-top` for crisp 1px top inset sheen (`box-shadow: inset 0 1px 0 var(--specular-top)`) on elevated cards, toolbars, and primary pills rather than hardcoded white alpha.
- **Polarity-aware shadows:** Elevation shadows live in `--shadow` (deeper black alpha in dark themes, soft ink-tinted alpha in light themes).

---

## 3. Semantic Theme Tokens

All 6 themes (`:root` dark, `light`, `sage-linen`, `gruvbox-light`, `nordic-frost`, `gruvbox-dark`) define the complete semantic contract:

| Group | Tokens | Usage |
|---|---|---|
| Ink | `--text`, `--text-muted` | Primary copy & secondary metadata (WCAG 2.2 AA `>= 4.5:1` on `--bg`, `--bg-elev`, `--bg-card`) |
| Accent | `--accent`, `--accent-hover`, `--accent-fg`, `--accent-fg-soft` | Primary actions, active badges, selected chips (`--accent-fg` on `--accent` `>= 4.5:1`) |
| Accent Tints | `--accent-soft`, `--accent-tint`, `--accent-border`, `--accent-border-strong`, `--accent-text` | Soft active backgrounds, subtle hover fills, accent borders, and high-contrast accent ink (`--accent-text` `>= 4.5:1` on `--bg` & `--bg-card`) |
| Chrome | `--brand-bg`, `--kbd-bg`, `--specular-top`, `--surface-subtle` | Brand mark gradient, keyboard shortcut chips, subtle highlights & hovers |
| Status | `--feat`, `--feat-soft`, `--feat-fg`, `--warn`, `--warn-soft`, `--bug`, `--bug-soft`, `--danger` | Theme-harmonized success/feature, warning, and error/bug tokens |

---

## 4. Curated Palettes & Polarity Contract

`document.documentElement` always carries both `data-theme="<id>"` (exact palette) and `data-theme-mode="light"|"dark"` (polarity for shared light-mode overrides).

| Theme ID | Polarity | Canvas (`--bg`) | Chrome (`--bg-elev`) | Card (`--bg-card`) | Accent (`--accent`) | Accent Ink (`--accent-fg`) |
|---|---|---|---|---|---|---|
| `dark` (`:root`) | `dark` | `#0c0e14` | `#131620` | `#181c28` | `#5b5ef0` | `#ffffff` |
| `light` | `light` | `#f5f7fb` | `#ffffff` | `#ffffff` | `#4f46e5` | `#ffffff` |
| `sage-linen` | `light` | `#f3f1ea` | `#eae6dc` | `#faf9f5` | `#3a6b58` | `#ffffff` |
| `gruvbox-light` | `light` | `#f2ead7` | `#e8dec6` | `#faf5e8` | `#a65a2a` | `#ffffff` |
| `nordic-frost` | `dark` | `#1e232c` | `#252b36` | `#2c3340` | `#88c0d0` | `#13171e` |
| `gruvbox-dark` | `dark` | `#1d2021` | `#242322` | `#2c2a28` | `#d8a657` | `#1d2021` |

When adding or adjusting a palette, keep `[data-theme="<id>"]`, `.theme-swatch-btn[data-theme-id="<id>"]`, and `THEMES` in [public/js/modules/themes.js](public/js/modules/themes.js) strictly synced (`test/v2-themes.test.js` enforces parity and WCAG 2.2 AA contrast).

---

## 5. Spacing Rhythm, Radii, Typography & Icons

- **4px / 8px spacing rhythm:** Use multiples of `4px` (`4`, `8`, `12`, `16`, `20`, `24`) for padding, gaps, and section margins; reserve `2px`/`6px`/`10px` only for micro-controls (badges, compact pills, icon buttons).
- **Radii:** `--radius: 10px` (cards, modals, drawers), `--radius-sm: 7px` (buttons, inputs, nav rows), `999px` (status pills & chips).
- **Typography (strict `font-src 'self'`):** Never load external web fonts or CDN stylesheets. Self-hosted Latin variable `.woff2` bundles live in `public/vendor/fonts/` (`Inter-Variable.woff2` `100 900`, `JetBrainsMono-Variable.woff2` `100 800`, SIL OFL 1.1 `OFL.txt`) with `font-display: swap`. Use `--font` (`"Inter"`, system fallback; `14px` body / `1.45` line-height, `-0.02em`/`-0.015em` negative heading tracking) and `--mono` (`"JetBrains Mono"`, monospace fallback for code, diffs, item IDs, and `kbd`). Apply `font-variant-numeric: tabular-nums` to counts, token badges, durations, and numeric telemetry.
- **Icons:** Uniform 1.5px-stroke 24×24 Lucide vector SVGs (`stroke="currentColor"`, `fill="none"`) served from the pure-ESM, CSP-safe registry in [public/js/modules/icons.js](public/js/modules/icons.js) (`renderIcon(name, opts)`) and optically aligned via `.ui-icon`—no external icon fonts, third-party icon CDNs, or mismatched Unicode/emoji chrome.

---

## 6. Banned Anti-Patterns

1. **No raw indigo outside default dark/light token blocks:** Never write `rgba(99, 102, 241, ...)`, `rgba(79, 70, 229, ...)`, `#6366f1`, `#4f46e5`, `#a5b4fc`, `#c7d2fe`, or `#4338ca` in component rules—use `--accent`, `--accent-soft`, `--accent-tint`, `--accent-border`, `--accent-border-strong`, and `--accent-text`.
2. **No hardcoded `#fff` on `var(--accent)` or `var(--feat)`:** Always pair filled accent/success surfaces with `var(--accent-fg, #fff)` or `var(--feat-fg, #fff)` so light-accent dark themes (`nordic-frost`, `gruvbox-dark`) remain readable.
3. **No dark-only white-alpha surfaces or dark-only status hexes:** Replace `rgba(255, 255, 255, 0.03)` and hardcoded `#34d399`/`#10b981` button rules with `--surface-subtle`, `--kbd-bg`, `--feat`, and `--feat-soft`.
4. **No descendant `[data-theme="light"] .foo` selectors:** Shared light-mode rules must target `[data-theme-mode="light"]` so `sage-linen` and `gruvbox-light` inherit polarity adjustments automatically.
5. **No inline `style=` or `on*=` attributes:** All theme styling and swatch previews live in static CSS under strict CSP.
