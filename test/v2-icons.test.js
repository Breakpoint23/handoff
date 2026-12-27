import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ICONS, ICON_NAMES, hasIcon, renderIcon } from '../public/js/modules/icons.js';

const ROOT = path.resolve('.');

test('ICONS registry is frozen, non-empty, has zero dead entries, and every icon emits valid 1.5px Lucide SVG', () => {
  assert.equal(Object.isFrozen(ICONS), true, 'ICONS registry must be frozen');
  assert.equal(Object.isFrozen(ICON_NAMES), true, 'ICON_NAMES list must be frozen');
  assert.ok(ICON_NAMES.length >= 25, `Expected >= 25 icons, got ${ICON_NAMES.length}`);

  for (const name of ICON_NAMES) {
    assert.equal(hasIcon(name), true, `hasIcon("${name}") must be true`);
    const svg = renderIcon(name);
    assert.ok(svg.startsWith('<svg '), `Icon "${name}" must start with <svg`);
    assert.ok(svg.endsWith('</svg>'), `Icon "${name}" must end with </svg>`);
    assert.ok(svg.includes(`class="ui-icon ui-icon-${name}"`), `Icon "${name}" missing ui-icon class`);
    assert.ok(svg.includes('width="16" height="16"'), `Icon "${name}" must default to 16x16`);
    assert.ok(svg.includes('viewBox="0 0 24 24"'), `Icon "${name}" must use 24x24 viewBox`);
    assert.ok(svg.includes('fill="none"'), `Icon "${name}" must use fill="none"`);
    assert.ok(svg.includes('stroke="currentColor"'), `Icon "${name}" must use stroke="currentColor"`);
    assert.ok(svg.includes('stroke-width="1.5"'), `Icon "${name}" must default to 1.5px stroke`);
    assert.ok(svg.includes('stroke-linecap="round"'), `Icon "${name}" must use round linecap`);
    assert.ok(svg.includes('stroke-linejoin="round"'), `Icon "${name}" must use round linejoin`);
    assert.ok(svg.includes('aria-hidden="true"'), `Unlabeled icon "${name}" must be aria-hidden`);
    assert.equal(/\son[a-z]+\s*=/i.test(svg), false, `Icon "${name}" must not have inline on*= handlers`);
    assert.equal(/\sstyle\s*=/i.test(svg), false, `Icon "${name}" must not have inline style=`);
  }

  // Zero dead entries: every icon in ICONS must be actively referenced in UI HTML/JS
  const uiSources = [
    'public/index.html',
    'public/js/app.js',
    'public/js/terminal.js',
    'public/js/modules/approvals.js',
    'public/js/modules/chat-approvals-ui.js',
    'public/js/modules/chat-workbench.js',
  ]
    .map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    .join('\n');

  const unused = ICON_NAMES.filter(
    (name) => !uiSources.includes(`'${name}'`) && !uiSources.includes(`ui-icon-${name}`)
  );
  assert.deepEqual(unused, [], `Unused icons found in ICONS registry: ${unused.join(', ')}`);
});

test('renderIcon escapes attributes strictly, clamps numeric options, and handles accessibility modes', () => {
  const labeled = renderIcon('sparkles', {
    size: 20,
    strokeWidth: 1.75,
    className: 'extra" onclick="alert(1)',
    ariaLabel: 'AI <Agent> "Live"',
    title: 'Sparkles <script>x</script>',
  });

  assert.ok(labeled.includes('width="20" height="20"'));
  assert.ok(labeled.includes('stroke-width="1.75"'));
  assert.ok(labeled.includes('class="ui-icon ui-icon-sparkles extra&quot; onclick=&quot;alert(1)"'));
  assert.ok(labeled.includes('role="img" aria-label="AI &lt;Agent&gt; &quot;Live&quot;"'));
  assert.equal(labeled.includes('aria-hidden="true"'), false);
  assert.ok(labeled.includes('<title>Sparkles &lt;script&gt;x&lt;/script&gt;</title>'));
  assert.equal(labeled.includes('<script>'), false);

  // Strip quoted attribute values and verify zero real HTML inline event handlers
  const withoutAttrVals = labeled.replace(/"[^"]*"/g, '""');
  assert.equal(/\son[a-z]+\s*=/i.test(withoutAttrVals), false);

  // Clamping & invalid numeric fallbacks
  const clampedSmall = renderIcon('check', { size: 2, strokeWidth: 0.1 });
  assert.ok(clampedSmall.includes('width="8" height="8"'));
  assert.ok(clampedSmall.includes('stroke-width="0.5"'));

  const clampedLarge = renderIcon('check', { size: 999, strokeWidth: 20 });
  assert.ok(clampedLarge.includes('width="64" height="64"'));
  assert.ok(clampedLarge.includes('stroke-width="4"'));

  const invalidNumbers = renderIcon('check', {
    size: '16" onload="alert(1)',
    strokeWidth: Number.NaN,
  });
  assert.ok(invalidNumbers.includes('width="16" height="16"'));
  assert.ok(invalidNumbers.includes('stroke-width="1.5"'));
  assert.equal(invalidNumbers.includes('onload'), false);
});

test('hasIcon and renderIcon safely reject unknown, empty, non-string, and Object.prototype keys', () => {
  const badKeys = [
    '',
    '   ',
    'nonexistent-icon',
    'toString',
    '__proto__',
    'constructor',
    'valueOf',
    'hasOwnProperty',
    null,
    undefined,
    42,
    {},
  ];

  for (const key of badKeys) {
    assert.equal(hasIcon(key), false, `hasIcon(${String(key)}) must be false`);
    assert.equal(renderIcon(key), '', `renderIcon(${String(key)}) must return empty string`);
  }

  // Trimmed valid name works
  assert.equal(hasIcon('  zap  '), true);
  assert.ok(renderIcon('  zap  ').includes('ui-icon-zap'));
});

test('Self-hosted variable fonts, OFL license, CSS typography rules, and zero external font CDNs', () => {
  const fontsDir = path.join(ROOT, 'public/vendor/fonts');
  for (const fontFile of ['Inter-Variable.woff2', 'JetBrainsMono-Variable.woff2']) {
    const buf = fs.readFileSync(path.join(fontsDir, fontFile));
    assert.ok(buf.length > 10_000 && buf.length < 300_000, `${fontFile} unexpected size: ${buf.length}`);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `${fontFile} must start with wOF2 magic bytes`);
  }

  const ofl = fs.readFileSync(path.join(fontsDir, 'OFL.txt'), 'utf8');
  assert.match(ofl, /SIL OPEN FONT LICENSE Version 1\.1/i);
  assert.match(ofl, /Inter/i);
  assert.match(ofl, /JetBrains Mono/i);

  const rawCss = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Self-hosted @font-face declarations with font-display: swap
  assert.match(
    css,
    /@font-face\s*\{[^}]*font-family:\s*"Inter"[^}]*Inter-Variable\.woff2[^}]*font-weight:\s*100\s+900[^}]*font-display:\s*swap/s
  );
  assert.match(
    css,
    /@font-face\s*\{[^}]*font-family:\s*"JetBrains Mono"[^}]*JetBrainsMono-Variable\.woff2[^}]*font-weight:\s*100\s+800[^}]*font-display:\s*swap/s
  );

  // :root stacks lead with self-hosted families
  assert.match(css, /--font:\s*"Inter",/);
  assert.match(css, /--mono:\s*"JetBrains Mono",/);

  // Refined negative heading tracking
  assert.match(css, /\.page-title\s*\{[^}]*letter-spacing:\s*-0\.02em/);
  assert.match(css, /\.modal-header h2\s*\{[^}]*letter-spacing:\s*-0\.02em/);
  assert.match(css, /\.approval-detail-title\s*\{[^}]*letter-spacing:\s*-0\.02em/);
  assert.match(css, /\.brand-title\s*\{[^}]*letter-spacing:\s*-0\.015em/);
  assert.match(css, /\.agent-ov-title\s*\{[^}]*letter-spacing:\s*-0\.015em/);

  // Tabular numerals on numeric UI chrome
  for (const selector of [
    /\.column-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.badge\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.bottom-nav-badge\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.chat-stats-foot\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.session-history-meta\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.inspector-telemetry-item\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.approval-queue-counter\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.term-search-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.term-font-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
    /\.approvals-summary-pill strong\s*\{[^}]*font-variant-numeric:\s*tabular-nums/,
  ]) {
    assert.match(css, selector);
  }

  // Optical icon alignment rule
  assert.match(css, /\.ui-icon\s*\{[^}]*vertical-align:\s*-0\.15em/);

  // Zero third-party font/icon CDNs in CSS or HTML
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  for (const forbidden of [/fonts\.googleapis\.com/i, /fonts\.gstatic\.com/i, /unpkg\.com/i, /cdn\.jsdelivr\.net/i]) {
    assert.equal(forbidden.test(css), false, `styles.css must not reference external CDN: ${forbidden}`);
    assert.equal(forbidden.test(indexHtml), false, `index.html must not reference external CDN: ${forbidden}`);
  }

  // Zero added icon/font runtime deps in package.json
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const depNames = Object.keys(pkg.dependencies || {});
  assert.equal(
    depNames.some((d) => /lucide|font|icon/i.test(d)),
    false,
    `package.json must not add icon/font runtime dependencies: ${depNames.join(', ')}`
  );
});
