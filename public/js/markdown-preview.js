import {
  handleVisualPreviewClick,
  normalizeVisualPreviewKind,
} from './modules/visual-preview.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unescapeBasicEntities(str) {
  return String(str ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/* ---------------- Callout Metadata ---------------- */

const CALLOUT_META = {
  note: {
    label: 'Note',
    iconSvg:
      '<svg class="md-callout-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M8 7.2v3.6"/><circle cx="8" cy="5" r="0.6" fill="currentColor" stroke="none"/></svg>',
  },
  tip: {
    label: 'Tip',
    iconSvg:
      '<svg class="md-callout-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 12.2h4M6.6 14h2.8M8 2a4.2 4.2 0 0 0-2.4 7.6c.5.4.9 1 .9 1.6h3c0-.6.4-1.2.9-1.6A4.2 4.2 0 0 0 8 2Z"/></svg>',
  },
  important: {
    label: 'Important',
    iconSvg:
      '<svg class="md-callout-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2.8h10a1 1 0 0 1 1 1v7.4a1 1 0 0 1-1 1H6.5L3 14.5v-2.3a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1Z"/><path d="M8 5.2v3.2"/><circle cx="8" cy="10.2" r="0.6" fill="currentColor" stroke="none"/></svg>',
  },
  warning: {
    label: 'Warning',
    iconSvg:
      '<svg class="md-callout-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.13 2.5a1 1 0 0 1 1.74 0l5.4 9.5A1 1 0 0 1 13.4 13.5H2.6a1 1 0 0 1-.87-1.5l5.4-9.5Z"/><path d="M8 6v3.2"/><circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none"/></svg>',
  },
  caution: {
    label: 'Caution',
    iconSvg:
      '<svg class="md-callout-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.2 2h5.6L14 5.2v5.6L10.8 14H5.2L2 10.8V5.2L5.2 2Z"/><path d="M8 5.2v3.6"/><circle cx="8" cy="11.1" r="0.6" fill="currentColor" stroke="none"/></svg>',
  },
};

const FILE_PILL_ICON_SVG =
  '<svg class="md-file-pill-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.2h5.2L12.8 5.8v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z"/><path d="M9.2 2.2v3.6h3.6"/></svg>';

/* ---------------- Lightweight Zero-Dependency Code & Diff Highlighting ---------------- */

const DIFF_LANGS = new Set(['diff', 'patch', 'udiff']);
const PLAIN_LANGS = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'log', 'output', 'md', 'markdown']);
const HASH_COMMENT_LANGS = new Set([
  'py',
  'python',
  'sh',
  'bash',
  'zsh',
  'shell',
  'yaml',
  'yml',
  'toml',
  'rb',
  'ruby',
  'dockerfile',
  'ini',
  'env',
  'conf',
  'makefile',
  'perl',
  'r',
]);
const SQL_LANGS = new Set(['sql', 'pgsql', 'postgres', 'postgresql', 'sqlite', 'mysql']);
const JSON_LANGS = new Set(['json', 'jsonc', 'json5']);

const COMMON_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'chan',
  'class',
  'const',
  'continue',
  'crate',
  'def',
  'default',
  'defer',
  'delete',
  'do',
  'echo',
  'elif',
  'else',
  'enum',
  'esac',
  'except',
  'exit',
  'export',
  'extends',
  'fi',
  'finally',
  'fn',
  'for',
  'from',
  'func',
  'function',
  'global',
  'go',
  'if',
  'impl',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'is',
  'lambda',
  'let',
  'local',
  'match',
  'mod',
  'mut',
  'new',
  'nonlocal',
  'not',
  'of',
  'or',
  'package',
  'pass',
  'private',
  'protected',
  'pub',
  'public',
  'raise',
  'range',
  'readonly',
  'return',
  'select',
  'static',
  'struct',
  'super',
  'switch',
  'then',
  'this',
  'throw',
  'trait',
  'try',
  'type',
  'typeof',
  'use',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'and',
  'as',
  'done',
]);

const SQL_KEYWORDS = new Set([
  'ADD',
  'ALL',
  'ALTER',
  'AND',
  'AS',
  'ASC',
  'BEGIN',
  'BETWEEN',
  'BY',
  'CASCADE',
  'CASE',
  'CHECK',
  'COLUMN',
  'COMMIT',
  'CONFLICT',
  'CONSTRAINT',
  'CREATE',
  'DEFAULT',
  'DELETE',
  'DESC',
  'DISTINCT',
  'DO',
  'DROP',
  'ELSE',
  'END',
  'EXISTS',
  'FOREIGN',
  'FROM',
  'FULL',
  'GROUP',
  'HAVING',
  'IF',
  'ILIKE',
  'IN',
  'INDEX',
  'INNER',
  'INSERT',
  'INTO',
  'IS',
  'JOIN',
  'KEY',
  'LATERAL',
  'LEFT',
  'LIKE',
  'LIMIT',
  'NOT',
  'NOTHING',
  'OFFSET',
  'ON',
  'OR',
  'ORDER',
  'OUTER',
  'PRIMARY',
  'REFERENCES',
  'RETURNING',
  'RIGHT',
  'ROLLBACK',
  'SELECT',
  'SET',
  'TABLE',
  'THEN',
  'UNION',
  'UNIQUE',
  'UPDATE',
  'VALUES',
  'WHEN',
  'WHERE',
  'WITH',
]);

const LITERAL_TOKENS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'NaN',
  'Infinity',
  'None',
  'True',
  'False',
  'nil',
  'NULL',
  'TRUE',
  'FALSE',
]);

const MAX_HIGHLIGHT_LENGTH = 24_000;

function looksLikeDiffCode(code) {
  const text = String(code || '');
  if (!text) return false;
  return /^(diff --git |---\s+.+\n\+\+\+\s+.+|@@\s+-\d+)/m.test(text);
}

export function highlightDiffCode(code) {
  const lines = String(code ?? '').split('\n');
  return lines
    .map((line) => {
      let cls = 'is-ctx';
      if (
        /^(?:\+\+\+|---)(?:\s|$)/.test(line) ||
        line.startsWith('diff --git ') ||
        /^index [0-9a-f]+\.\.[0-9a-f]+/i.test(line)
      ) {
        cls = 'is-meta';
      } else if (line.startsWith('@@')) {
        cls = 'is-hunk';
      } else if (line.startsWith('+')) {
        cls = 'is-add';
      } else if (line.startsWith('-')) {
        cls = 'is-del';
      }
      return `<span class="md-diff-line ${cls}">${escapeHtml(line)}</span>`;
    })
    .join('\n');
}

export function highlightCodeTokens(code, lang = '') {
  const src = String(code ?? '');
  const normLang = String(lang || '').trim().toLowerCase();
  if (!src || src.length > MAX_HIGHLIGHT_LENGTH || PLAIN_LANGS.has(normLang)) {
    return escapeHtml(src);
  }

  const isSql = SQL_LANGS.has(normLang);
  const isJson = JSON_LANGS.has(normLang);
  const supportsHashComment = HASH_COMMENT_LANGS.has(normLang);

  // Single-pass deterministic regex to avoid nested tag corruption or backtracking
  const parts = ['\\/\\*[\\s\\S]*?\\*\\/', '\\/\\/[^\\n]*'];
  if (supportsHashComment) parts.push('#[^\\n]*');
  if (isSql) parts.push('--[^\\n]*');
  parts.push(
    '"(?:\\\\.|[^"\\\\\\n])*"',
    "'(?:\\\\.|[^'\\\\\\n])*'",
    '`(?:\\\\.|[^`\\\\])*`',
    '\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b',
    '\\b[A-Za-z_$][A-Za-z0-9_$]*\\b'
  );
  const tokenRe = new RegExp(parts.join('|'), 'g');

  let out = '';
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(src)) !== null) {
    const start = match.index;
    const tok = match[0];
    if (start > lastIdx) {
      out += escapeHtml(src.slice(lastIdx, start));
    }
    lastIdx = start + tok.length;

    const escapedTok = escapeHtml(tok);
    const first = tok[0];

    if (
      tok.startsWith('//') ||
      tok.startsWith('/*') ||
      (supportsHashComment && first === '#') ||
      (isSql && tok.startsWith('--'))
    ) {
      out += `<span class="md-tok-comment">${escapedTok}</span>`;
    } else if (first === '"' || first === "'" || first === '`') {
      if (isJson && first === '"' && /^\s*:/.test(src.slice(lastIdx))) {
        out += `<span class="md-tok-key">${escapedTok}</span>`;
      } else {
        out += `<span class="md-tok-string">${escapedTok}</span>`;
      }
    } else if (first >= '0' && first <= '9') {
      out += `<span class="md-tok-number">${escapedTok}</span>`;
    } else if (LITERAL_TOKENS.has(tok) || (isSql && LITERAL_TOKENS.has(tok.toUpperCase()))) {
      out += `<span class="md-tok-literal">${escapedTok}</span>`;
    } else if (!isJson && (isSql ? SQL_KEYWORDS.has(tok.toUpperCase()) : COMMON_KEYWORDS.has(tok))) {
      out += `<span class="md-tok-keyword">${escapedTok}</span>`;
    } else if (!isJson && src[lastIdx] === '(') {
      out += `<span class="md-tok-fn">${escapedTok}</span>`;
    } else {
      out += escapedTok;
    }
  }

  if (lastIdx < src.length) {
    out += escapeHtml(src.slice(lastIdx));
  }
  return out;
}

function renderVisualCodeBlock(visualKind, displayLang, code) {
  const highlightLang =
    visualKind === 'flow-diff' ? 'json' : visualKind === 'ui-preview' ? 'html' : 'text';
  const bodyHtml = highlightCodeTokens(code, highlightLang);
  const kindClass =
    visualKind === 'flow-diff'
      ? 'md-flow-diff-block'
      : visualKind === 'mermaid'
        ? 'md-mermaid-block'
        : 'md-ui-preview-block';

  const modeControlsHtml =
    visualKind === 'flow-diff'
      ? `<div class="vp-seg-group" role="group" aria-label="Flow diff mode">
          <button type="button" class="vp-seg-btn active" data-vp-action="flow-mode" data-vp-value="diff" aria-pressed="true">Diff</button>
          <button type="button" class="vp-seg-btn" data-vp-action="flow-mode" data-vp-value="before" aria-pressed="false">Before</button>
          <button type="button" class="vp-seg-btn" data-vp-action="flow-mode" data-vp-value="after" aria-pressed="false">After</button>
        </div>`
      : '';

  const uiControlsHtml =
    visualKind === 'ui-preview'
      ? `<div class="vp-seg-group" role="group" aria-label="Preview viewport">
          <button type="button" class="vp-seg-btn active" data-vp-action="viewport" data-vp-value="desktop" aria-pressed="true" title="Desktop (960px)">Desktop</button>
          <button type="button" class="vp-seg-btn" data-vp-action="viewport" data-vp-value="tablet" aria-pressed="false" title="Tablet (640px)">Tablet</button>
          <button type="button" class="vp-seg-btn" data-vp-action="viewport" data-vp-value="mobile" aria-pressed="false" title="Mobile (375px)">Mobile</button>
        </div>
        <div class="vp-seg-group" role="group" aria-label="Preview theme">
          <button type="button" class="vp-seg-btn active" data-vp-action="ui-theme" data-vp-value="dark" aria-pressed="true">Dark</button>
          <button type="button" class="vp-seg-btn" data-vp-action="ui-theme" data-vp-value="light" aria-pressed="false">Light</button>
        </div>`
      : '';

  const viewControlsHtml = `<div class="vp-seg-group" role="group" aria-label="View mode">
    <button type="button" class="vp-seg-btn active" data-vp-action="view" data-vp-value="preview" aria-pressed="true">Preview</button>
    <button type="button" class="vp-seg-btn" data-vp-action="view" data-vp-value="source" aria-pressed="false">Source</button>
  </div>`;

  const extraAttrs =
    visualKind === 'flow-diff'
      ? ' data-vp-flow-mode="diff"'
      : visualKind === 'ui-preview'
        ? ' data-vp-viewport="desktop"'
        : '';

  const inspectorHtml =
    visualKind === 'flow-diff' ? '<div class="md-flow-inspector hidden"></div>' : '';

  return [
    `<div class="md-code-block md-visual-block ${kindClass}" data-lang="${escapeHtml(displayLang)}" data-vp-kind="${escapeHtml(visualKind)}" data-vp-view="preview"${extraAttrs}>`,
    `<div class="md-code-header md-visual-header">`,
    `<span class="md-code-lang">${escapeHtml(displayLang)}</span>`,
    `<div class="vp-toolbar">`,
    modeControlsHtml,
    uiControlsHtml,
    viewControlsHtml,
    `<button type="button" class="vp-btn" data-vp-action="expand" title="Expand preview" aria-label="Expand preview">Expand</button>`,
    `<button type="button" class="md-code-copy-btn" data-md-copy-code="1" title="Copy code" aria-label="Copy code">Copy</button>`,
    `</div>`,
    `</div>`,
    `<div class="md-visual-stage-wrap"><div class="md-visual-stage"><div class="vp-placeholder">Rendering visual preview…</div></div>${inspectorHtml}</div>`,
    `<pre class="md-visual-source hidden"><code class="language-${escapeHtml(displayLang)}">${bodyHtml}</code></pre>`,
    `</div>`,
  ].join('');
}

function renderFencedCodeBlock(rawLang, rawCode) {
  const code = String(rawCode ?? '').replace(/\n$/, '');
  const langToken = String(rawLang || '').trim().split(/\s+/)[0] || '';
  const safeLang = langToken.toLowerCase().replace(/[^a-z0-9_+-]/g, '');
  const visualKind = normalizeVisualPreviewKind(safeLang);
  if (visualKind) {
    return renderVisualCodeBlock(visualKind, safeLang, code);
  }
  const isDiff = DIFF_LANGS.has(safeLang) || (!safeLang && looksLikeDiffCode(code));
  const displayLang = safeLang || (isDiff ? 'diff' : 'text');
  const bodyHtml = isDiff ? highlightDiffCode(code) : highlightCodeTokens(code, safeLang);

  return [
    `<div class="md-code-block${isDiff ? ' is-diff' : ''}" data-lang="${escapeHtml(displayLang)}">`,
    `<div class="md-code-header"><span class="md-code-lang">${escapeHtml(displayLang)}</span><button type="button" class="md-code-copy-btn" data-md-copy-code="1" title="Copy code" aria-label="Copy code">Copy</button></div>`,
    `<pre><code class="language-${escapeHtml(displayLang)}">${bodyHtml}</code></pre>`,
    `</div>`,
  ].join('');
}

/* ---------------- File Path & Item ID Pill Helpers ---------------- */

function parseFileUri(escapedUri) {
  const rawUri = unescapeBasicEntities(escapedUri);
  const stripped = rawUri.replace(/^file:\/\//i, '');
  const hashIdx = stripped.indexOf('#');
  const rawPath = hashIdx >= 0 ? stripped.slice(0, hashIdx) : stripped;
  const rawFrag = hashIdx >= 0 ? stripped.slice(hashIdx + 1) : '';

  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    decodedPath = rawPath;
  }
  // Normalize Windows file:///C:/... URIs
  if (/^\/[A-Za-z]:\//.test(decodedPath)) {
    decodedPath = decodedPath.slice(1);
  }

  let lineBadge = '';
  const lineMatch = rawFrag.match(/^L(\d+)(?:-L?(\d+))?$/i);
  if (lineMatch) {
    lineBadge = lineMatch[2] ? `L${lineMatch[1]}-L${lineMatch[2]}` : `L${lineMatch[1]}`;
  }

  const fullTarget = rawFrag ? `${decodedPath}#${rawFrag}` : decodedPath;
  const segments = decodedPath.split(/[\\/]/).filter(Boolean);
  const shortName = segments.length > 0 ? segments[segments.length - 1] : decodedPath;

  return { decodedPath, fullTarget, lineBadge, shortName };
}

function renderFilePillHtml(escapedLabel, escapedUri) {
  const { fullTarget, lineBadge, shortName } = parseFileUri(escapedUri);
  const labelText = escapedLabel && escapedLabel.trim() ? escapedLabel.trim() : escapeHtml(shortName);
  const plainLabel = unescapeBasicEntities(labelText);
  const showLineBadge = Boolean(lineBadge && !plainLabel.includes(lineBadge));
  const lineHtml = showLineBadge
    ? `<span class="md-file-pill-line">${escapeHtml(lineBadge)}</span>`
    : '';
  const escapedTarget = escapeHtml(fullTarget);
  return `<button type="button" class="md-file-pill" data-file-path="${escapedTarget}" title="Copy path: ${escapedTarget}">${FILE_PILL_ICON_SVG}<span class="md-file-pill-label">${labelText}</span>${lineHtml}</button>`;
}

function makeUniqueSentinel(text, base) {
  let token = base;
  while (text.includes(token)) {
    token += '_';
  }
  return token;
}

function replaceInlineCodeSpans(line, stash) {
  if (!line.includes('`')) return line;

  const runs = [];
  const runsByLen = new Map();
  for (let i = 0; i < line.length; ) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === '`') i += 1;
    const len = i - start;
    const runIdx = runs.length;
    runs.push({ start, end: i, len });
    let list = runsByLen.get(len);
    if (!list) {
      list = [];
      runsByLen.set(len, list);
    }
    list.push(runIdx);
  }
  if (runs.length < 2) return line;

  const nextPosByLen = new Map();
  const out = [];
  let pos = 0;

  for (let r = 0; r < runs.length; r++) {
    const open = runs[r];
    if (open.start < pos) continue;

    const list = runsByLen.get(open.len);
    let ptr = nextPosByLen.get(open.len) || 0;
    while (ptr < list.length && list[ptr] <= r) ptr += 1;
    nextPosByLen.set(open.len, ptr);

    if (ptr >= list.length) {
      out.push(line.slice(pos, open.end));
      pos = open.end;
      continue;
    }

    const closeIdx = list[ptr];
    nextPosByLen.set(open.len, ptr + 1);
    const close = runs[closeIdx];

    if (open.start > pos) {
      out.push(line.slice(pos, open.start));
    }

    let content = line.slice(open.end, close.start);
    if (
      content.length >= 2 &&
      content[0] === ' ' &&
      content[content.length - 1] === ' ' &&
      /[^ ]/.test(content)
    ) {
      content = content.slice(1, -1);
    }

    out.push(stash(`<code>${content}</code>`));
    pos = close.end;
    r = closeIdx;
  }

  if (pos < line.length) {
    out.push(line.slice(pos));
  }
  return out.join('');
}

function renderInline(line) {
  const tokSentinel = makeUniqueSentinel(line, 'MDTOK');
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `@@${tokSentinel}_${idx}@@`;
  };

  // 1. Protect inline code spans first so formatting/pills inside `...` aren't altered
  let s = replaceInlineCodeSpans(line, stash);

  // 2. Render file:// markdown links as styled file-path pills and protect from further passes
  s = s.replace(/\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/gi, (_, label, uri) =>
    stash(renderFilePillHtml(label, uri))
  );

  // 3. Render bare file:// URIs as styled file-path pills
  s = s.replace(/(^|[\s(])(file:\/\/[^\s)<>&]+)/gi, (_, lead, uri) => {
    const trimmedUri = uri.replace(/[.,;:!?]+$/, '');
    const trailing = uri.slice(trimmedUri.length);
    return `${lead}${stash(renderFilePillHtml('', trimmedUri))}${trailing}`;
  });

  // 4. Render http/https links and protect so URLs with _, *, or item IDs aren't altered
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, label, url) =>
    stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
  );

  // 5. Inline emphasis formatting
  s = s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 6. Clickable Handoff item ID pills (e.g. FEAT-027, BUG-001)
  s = s.replace(/(?<![A-Za-z0-9_/-])((?:FEAT|BUG)-\d+)(?![A-Za-z0-9_-])/g, (_, itemId) => {
    const kindClass = itemId.startsWith('BUG-') ? 'is-bug' : 'is-feat';
    return `<button type="button" class="md-item-pill ${kindClass}" data-md-open-item="${itemId}" title="Open ${itemId}">${itemId}</button>`;
  });

  // 7. Restore protected inline tokens
  const restoreRe = new RegExp(`@@${tokSentinel}_(\\d+)@@`, 'g');
  return s.replace(restoreRe, (_, idx) => tokens[Number(idx)] || '');
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length >= 2 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c));
}

function parseTableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function measureIndent(line) {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') count += 1;
    else if (line[i] === '\t') count += 2;
    else break;
  }
  return count;
}

function parseListLine(line) {
  const ul = line.match(/^([ \t]*)[-*+]\s+(.*)$/);
  if (ul) {
    return {
      type: 'ul',
      indent: measureIndent(ul[1]),
      startNum: 1,
      text: ul[2].replace(/^\[x\]\s*/i, '☑ ').replace(/^\[\s\]\s*/, '☐ '),
    };
  }
  const ol = line.match(/^([ \t]*)(\d+)\.\s+(.*)$/);
  if (ol) {
    return {
      type: 'ol',
      indent: measureIndent(ol[1]),
      startNum: Math.max(1, Number(ol[2]) || 1),
      text: ol[3],
    };
  }
  return null;
}

function parseOpeningFence(line) {
  const match = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const indent = match[1];
  const fence = match[2];
  const fenceChar = fence[0];
  const info = match[3];
  // CommonMark §4.5: backtick info strings cannot contain backticks
  if (fenceChar === '`' && info.includes('`')) return null;
  return {
    indent,
    indentCols: measureIndent(indent),
    fenceChar,
    fenceLen: fence.length,
    info,
  };
}

function isClosingFence(line, fenceChar, minLen) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  let count = 0;
  while (i < line.length && line[i] === fenceChar) {
    count += 1;
    i += 1;
  }
  if (count < minLen) return false;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i === line.length;
}

function stripFenceIndent(line, indentCols) {
  if (indentCols <= 0 || !line) return line;
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < indentCols) {
    if (line[i] === ' ') {
      cols += 1;
      i += 1;
    } else if (line[i] === '\t') {
      if (cols + 2 > indentCols) {
        return ` ${line.slice(i + 1)}`;
      }
      cols += 2;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function extractFencedCodeBlocks(normalized, codeSentinel) {
  const rawLines = normalized.split('\n');
  const outLines = [];
  const codeBlocks = [];
  let open = null;
  let bodyLines = [];

  const flushFence = () => {
    const idx = codeBlocks.length;
    const rawCode = bodyLines.length > 0 ? `${bodyLines.join('\n')}\n` : '';
    codeBlocks.push(renderFencedCodeBlock(open.info, rawCode));
    outLines.push(`${open.indent}@@${codeSentinel}_${idx}@@`);
    open = null;
    bodyLines = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!open) {
      const opener = parseOpeningFence(line);
      if (opener) {
        open = opener;
        bodyLines = [];
        continue;
      }
      outLines.push(line);
      continue;
    }

    if (isClosingFence(line, open.fenceChar, open.fenceLen)) {
      flushFence();
      continue;
    }

    bodyLines.push(stripFenceIndent(line, open.indentCols));
  }

  // Live streaming safety: close any trailing unclosed fence cleanly at EOF
  if (open) {
    flushFence();
  }

  return { text: outLines.join('\n'), codeBlocks };
}

export function renderMarkdown(md) {
  if (!md || !md.trim()) return '<p class="muted">No description yet.</p>';

  const normalized = String(md).replace(/\r\n?/g, '\n');
  const codeSentinel = makeUniqueSentinel(normalized, 'HCB');

  // Extract fenced code blocks from raw text before HTML-escaping so token & diff highlighters
  // see exact source characters and escape every emitted span safely.
  const { text: withRawPlaceholders, codeBlocks } = extractFencedCodeBlocks(normalized, codeSentinel);

  const escaped = escapeHtml(withRawPlaceholders);
  const lines = escaped.split('\n');
  const out = [];
  const listStack = []; // Array<{ type: 'ul' | 'ol', indent: number, hasOpenLi: boolean }>
  let blockquoteMode = null; // null | 'quote' | 'callout'

  const closeTopList = () => {
    const frame = listStack.pop();
    if (!frame) return;
    if (frame.hasOpenLi) out.push('</li>');
    out.push(`</${frame.type}>`);
  };
  const closeList = () => {
    while (listStack.length > 0) closeTopList();
  };
  const closeBlockquote = () => {
    if (blockquoteMode === 'callout') {
      out.push('</div>\n</div>');
      blockquoteMode = null;
    } else if (blockquoteMode === 'quote') {
      out.push('</blockquote>');
      blockquoteMode = null;
    }
  };
  const openList = (type, indent, startNum) => {
    const openTag = type === 'ol' && startNum !== 1 ? `<ol start="${startNum}">` : `<${type}>`;
    out.push(openTag);
    listStack.push({ type, indent, hasOpenLi: false });
  };
  const openCallout = (typeKey, inlineText) => {
    const meta = CALLOUT_META[typeKey] || CALLOUT_META.note;
    out.push(`<div class="md-callout md-callout-${typeKey}" role="note">`);
    out.push(`<div class="md-callout-title">${meta.iconSvg}<span>${meta.label}</span></div>`);
    out.push('<div class="md-callout-body">');
    if (inlineText && inlineText.trim()) {
      out.push(`<p>${renderInline(inlineText.trim())}</p>`);
    }
    blockquoteMode = 'callout';
  };

  const placeholderLineRe = new RegExp(`^@@${codeSentinel}_\\d+@@$`);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (placeholderLineRe.test(trimmed)) {
      closeBlockquote();
      const top = listStack[listStack.length - 1];
      if (top && top.hasOpenLi && measureIndent(line) > top.indent) {
        out.push(trimmed);
      } else {
        closeList();
        out.push(trimmed);
      }
      continue;
    }

    // Blank line
    if (!trimmed) {
      closeBlockquote();
      if (listStack.length > 0) {
        // Keep the list open across blank lines if the next non-blank line continues the list
        let nextIdx = i + 1;
        while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx++;
        const nextLine = nextIdx < lines.length ? lines[nextIdx] : '';
        const top = listStack[listStack.length - 1];
        const nextList = nextLine ? parseListLine(nextLine) : null;
        const nextIsIndentedContinuation = Boolean(
          nextLine && top && top.hasOpenLi && measureIndent(nextLine) > top.indent
        );
        if (!nextList && !nextIsIndentedContinuation) {
          closeList();
        }
      }
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      closeList();
      closeBlockquote();
      out.push('<hr />');
      continue;
    }

    // Markdown table (header row + separator row)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      closeList();
      closeBlockquote();
      const headers = parseTableCells(line);
      i += 1; // skip separator
      const bodyRows = [];
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
        i += 1;
        bodyRows.push(parseTableCells(lines[i]));
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows
            .map(
              (row) =>
                `<tr>${headers.map((_, idx) => `<td>${renderInline(row[idx] || '')}</td>`).join('')}</tr>`
            )
            .join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Headings h1..h6
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      closeBlockquote();
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    // Blockquote & GitHub-style alert callouts (escaped '>' becomes '&gt;')
    const bq = line.match(/^\s*&gt;\s?(.*)$/);
    if (bq) {
      closeList();
      const bqText = bq[1];
      const calloutMatch = bqText.trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i);
      if (calloutMatch && (!blockquoteMode || blockquoteMode === 'callout')) {
        if (blockquoteMode === 'callout') {
          closeBlockquote();
        }
        openCallout(calloutMatch[1].toLowerCase(), calloutMatch[2] || '');
        continue;
      }
      if (!blockquoteMode) {
        out.push('<blockquote>');
        blockquoteMode = 'quote';
      }
      if (blockquoteMode === 'callout') {
        if (bqText.trim()) {
          out.push(`<p>${renderInline(bqText)}</p>`);
        }
      } else {
        out.push(`<p>${renderInline(bqText)}</p>`);
      }
      continue;
    }
    closeBlockquote();

    // Unordered or ordered list item (supports nested lists and preserves <ol start="N">)
    const listItem = parseListLine(line);
    if (listItem) {
      while (listStack.length > 0 && listStack[listStack.length - 1].indent > listItem.indent) {
        closeTopList();
      }
      let top = listStack[listStack.length - 1];
      if (!top || listItem.indent > top.indent) {
        openList(listItem.type, listItem.indent, listItem.startNum);
        top = listStack[listStack.length - 1];
      } else if (top.type !== listItem.type) {
        closeTopList();
        openList(listItem.type, listItem.indent, listItem.startNum);
        top = listStack[listStack.length - 1];
      } else if (top.hasOpenLi) {
        out.push('</li>');
        top.hasOpenLi = false;
      }
      out.push(`<li>${renderInline(listItem.text)}`);
      top.hasOpenLi = true;
      continue;
    }

    // Indented continuation line inside an open list item
    const top = listStack[listStack.length - 1];
    if (top && top.hasOpenLi && measureIndent(line) > top.indent) {
      out.push(`<p>${renderInline(trimmed)}</p>`);
      continue;
    }

    closeList();
    out.push(`<p>${renderInline(line)}</p>`);
  }

  closeList();
  closeBlockquote();

  const restoreCodeRe = new RegExp(`@@${codeSentinel}_(\\d+)@@`, 'g');
  return out.join('\n').replace(restoreCodeRe, (_, idx) => codeBlocks[Number(idx)] || '');
}

/* ---------------- CSP-Safe Delegated Event Binding ---------------- */

const boundMarkdownContainers = new WeakMap();
const mdCopyResetTimers = new WeakMap();

async function copyTextWithFeedback(el, text, { clipboard, resetDelayMs, defaultLabel, onCopy, kind }) {
  if (!text) return;
  const clip = clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null);
  let ok = false;
  try {
    if (clip && typeof clip.writeText === 'function') {
      await clip.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }

  if (ok && el) {
    const existing = mdCopyResetTimers.get(el);
    if (existing) clearTimeout(existing);
    if (defaultLabel) {
      el.textContent = 'Copied';
    }
    el.classList?.add('is-copied');
    const timer = setTimeout(() => {
      if (defaultLabel) {
        el.textContent = defaultLabel;
      }
      el.classList?.remove('is-copied');
      mdCopyResetTimers.delete(el);
    }, resetDelayMs);
    if (timer.unref) timer.unref();
    mdCopyResetTimers.set(el, timer);
  }

  if (typeof onCopy === 'function') {
    onCopy(ok, { kind, text });
  }
}

/**
 * Bind delegated CSP-safe handlers for rendered markdown interactions:
 * - Fenced code block Copy button (`.md-code-copy-btn`)
 * - Styled file:// path pills (`.md-file-pill[data-file-path]`)
 * - Clickable Handoff item ID pills (`.md-item-pill[data-md-open-item]`)
 * Safe to call repeatedly on the same container; attaches only one click listener per container.
 */
export function bindMarkdownEvents(
  container,
  {
    onOpenItem = null,
    onCopy = null,
    onJumpToDiffFile = null,
    clipboard = null,
    resetDelayMs = 1400,
    theme = null,
    mermaidLoader = null,
  } = {}
) {
  if (!container || typeof container.addEventListener !== 'function') return;

  const opts = { onOpenItem, onCopy, onJumpToDiffFile, clipboard, resetDelayMs, theme, mermaidLoader };
  if (boundMarkdownContainers.has(container)) {
    boundMarkdownContainers.set(container, opts);
    return;
  }

  boundMarkdownContainers.set(container, opts);

  container.addEventListener('click', async (event) => {
    const currentOpts = boundMarkdownContainers.get(container) || opts;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;

    const copyBtn = target.closest('.md-code-copy-btn');
    if (copyBtn) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const block = copyBtn.closest?.('.md-code-block');
      const codeText =
        copyBtn.dataset?.copyText ||
        block?.querySelector?.('code')?.textContent ||
        '';
      await copyTextWithFeedback(copyBtn, codeText, {
        clipboard: currentOpts.clipboard,
        resetDelayMs: currentOpts.resetDelayMs,
        defaultLabel: 'Copy',
        onCopy: currentOpts.onCopy,
        kind: 'code',
      });
      return;
    }

    const filePill = target.closest('.md-file-pill[data-file-path]');
    if (filePill) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const filePath = filePill.dataset?.filePath || '';
      await copyTextWithFeedback(filePill, filePath, {
        clipboard: currentOpts.clipboard,
        resetDelayMs: currentOpts.resetDelayMs,
        defaultLabel: '',
        onCopy: currentOpts.onCopy,
        kind: 'file',
      });
      return;
    }

    const itemPill = target.closest('.md-item-pill[data-md-open-item]');
    if (itemPill) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const itemId = itemPill.dataset?.mdOpenItem || '';
      if (itemId && typeof currentOpts.onOpenItem === 'function') {
        currentOpts.onOpenItem(itemId);
      }
      return;
    }

    await handleVisualPreviewClick(event, container, {
      theme: currentOpts.theme,
      mermaidLoader: currentOpts.mermaidLoader,
      onJumpToDiffFile: currentOpts.onJumpToDiffFile,
    });
  });
}
