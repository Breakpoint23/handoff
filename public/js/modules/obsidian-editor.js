/**
 * Self-Hosted CodeMirror 6 Obsidian Live Preview Editor (FEAT-119)
 *
 * - Strictly lazy-loads vendored ESM bundle from `../../vendor/codemirror/cm6.esm.min.mjs`
 *   (zero top-level import so Board/Chat initial load stays untouched)
 * - Strictly CSP-compliant: zero eval, zero inline on* handlers, wires `EditorView.cspNonce`
 * - Supports Live Preview / Source modes via CM6 Compartments, synced with YAML Properties
 *   and If-Match save state
 * - Inline Obsidian Live Preview decorations: headings, bold/italic/strikethrough/inline code,
 *   live clickable task checkboxes, callout blocks (`> [!note]`), clickable `[[wikilinks]]`
 *   (revealing raw Markdown syntax on the active cursor line)
 * - Custom `@codemirror/autocomplete` sources: `[[` (notes/items/code), `#` (tags), `/` (snippets)
 * - Read-only lock for `_agent/` & `_handoff/` notes and graceful `<textarea>` fallback if CM6 fails
 */

import { applyMarkdownFormat, computeMinimalChange } from './markdown-format.js';

export const CM6_VENDOR_SPECIFIER = '../../vendor/codemirror/cm6.esm.min.mjs';

let cachedCm6Promise = null;

/**
 * Lazy-load the self-hosted CodeMirror 6 ESM bundle on first use.
 * Memoizes successful loads; resets cache on failure so retries remain possible.
 */
export function loadCodeMirror({ importer = null } = {}) {
  if (typeof importer === 'function') {
    return Promise.resolve().then(() => importer(CM6_VENDOR_SPECIFIER));
  }
  if (!cachedCm6Promise) {
    cachedCm6Promise = import(CM6_VENDOR_SPECIFIER).catch((err) => {
      cachedCm6Promise = null;
      throw err;
    });
  }
  return cachedCm6Promise;
}

/**
 * Reset the memoized loader promise (intended for unit tests).
 */
export function resetCodeMirrorLoaderForTest() {
  cachedCm6Promise = null;
}

/**
 * Resolve optional CSP nonce for `EditorView.cspNonce` (supports future nonce-only tightening).
 */
export function resolveCspNonce(explicitNonce = '') {
  const direct = String(explicitNonce || '').trim();
  if (direct) return direct;
  if (typeof document !== 'undefined') {
    const meta = document.querySelector?.('meta[name="csp-nonce"]');
    const content = String(meta?.getAttribute?.('content') || '').trim();
    if (content) return content;
  }
  const globalNonce = String(globalThis?.__HANDOFF_CSP_NONCE__ || '').trim();
  return globalNonce || '';
}

/* ---------------- Callout & Wikilink Helpers ---------------- */

const CALLOUT_LABELS = Object.freeze({
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
});

const CALLOUT_ALIASES = Object.freeze({
  note: 'note',
  abstract: 'note',
  summary: 'note',
  tldr: 'note',
  info: 'note',
  todo: 'note',
  example: 'note',
  quote: 'note',
  cite: 'note',
  tip: 'tip',
  hint: 'tip',
  success: 'tip',
  check: 'tip',
  done: 'tip',
  important: 'important',
  question: 'important',
  help: 'important',
  faq: 'important',
  warning: 'warning',
  attention: 'warning',
  caution: 'caution',
  failure: 'caution',
  fail: 'caution',
  missing: 'caution',
  danger: 'caution',
  error: 'caution',
  bug: 'caution',
});

const CALLOUT_GLYPHS = Object.freeze({
  note: 'ℹ',
  tip: '✦',
  important: '◆',
  warning: '▲',
  caution: '⊗',
});

export function normalizeCalloutKind(rawType) {
  const clean = String(rawType || '').trim().toLowerCase();
  return CALLOUT_ALIASES[clean] || 'note';
}

export function parseWikilinkInner(rawInner) {
  const trimmed = String(rawInner ?? '').trim();
  const pipeIdx = trimmed.indexOf('|');
  const linkPart = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
  const alias = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : '';
  const hashIdx = linkPart.indexOf('#');
  const target = (hashIdx >= 0 ? linkPart.slice(0, hashIdx) : linkPart).trim();
  const heading = hashIdx >= 0 ? linkPart.slice(hashIdx + 1).trim() : '';
  const displayLabel =
    alias || (heading ? (target ? `${target} › ${heading}` : heading) : target) || trimmed;
  return { target, heading, alias, displayLabel };
}

function isHexColorTag(tag) {
  const clean = String(tag || '').trim();
  if (!clean) return true;
  if (/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(clean)) return true;
  if (/^(?=[0-9a-f]{3,4}$)(?=.*\d)[0-9a-f]{3,4}$/i.test(clean)) return true;
  if (/^(?:fff|eee|ddd|ccc|bbb|aaa)$/i.test(clean)) return true;
  return false;
}

/* ---------------- Pure Live Preview Scanner ---------------- */

const INLINE_TOKEN_RE =
  /`([^`\n]+)`|(?<!!)\[\[([^\]\r\n]+)\]\]|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|~~([^~\n]+)~~|(?:^|[\s([{\-,;:])#([A-Za-z][A-Za-z0-9/_-]*)/g;

/**
 * Pure line-by-line Obsidian Live Preview analyzer.
 * Produces deterministic decoration descriptors (line classes, hidden markers,
 * styled marks, clickable checkbox widgets, callout header widgets, and clickable
 * `[[wikilink]]` widgets) while revealing raw Markdown syntax on active cursor lines
 * and protecting YAML frontmatter & fenced code blocks.
 *
 * @param {string} docText
 * @param {Set<number>|number[]} activeLines 1-indexed active cursor/selection line numbers
 * @param {object} [opts]
 * @param {(target: string) => boolean} [opts.hasNote]
 * @param {Array<{from: number, to: number}>} [opts.selectionRanges]
 * @returns {Array<object>}
 */
export function computeLivePreviewDescriptors(
  docText,
  activeLines = new Set(),
  { hasNote = () => false, selectionRanges = [] } = {}
) {
  const normalized = String(docText ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const activeSet = activeLines instanceof Set ? activeLines : new Set(activeLines || []);
  const descriptors = [];

  // Detect leading YAML frontmatter lines (1-indexed)
  let frontmatterEndLine = 0;
  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (t === '---' || t === '...') {
        frontmatterEndLine = i + 1;
        break;
      }
      if (
        !t ||
        t.startsWith('#') ||
        /^[A-Za-z0-9_.-]+\s*:/.test(t) ||
        /^\s+-\s/.test(lines[i]) ||
        /^\s+[A-Za-z0-9_.-]+/.test(lines[i]) ||
        /^-\s/.test(t)
      ) {
        continue;
      }
      break;
    }
  }

  let offset = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let activeCalloutKind = '';

  const isRangeTouchedByCursor = (from, to) => {
    for (const r of selectionRanges) {
      if (r.from <= to && r.to >= from) return true;
    }
    return false;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const line = lines[idx];
    const lineFrom = offset;
    const lineTo = offset + line.length;
    offset = lineTo + 1; // +1 for '\n'

    // 1. YAML frontmatter
    if (frontmatterEndLine > 0 && lineNo <= frontmatterEndLine) {
      descriptors.push({
        type: 'line',
        from: lineFrom,
        className: 'cm-obsidian-frontmatter-line',
      });
      continue;
    }

    // 2. Fenced code blocks
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (!(marker[0] === '`' && fenceMatch[2].includes('`'))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          activeCalloutKind = '';
          descriptors.push({
            type: 'line',
            from: lineFrom,
            className: 'cm-obsidian-codeblock-line cm-obsidian-codeblock-fence',
          });
          continue;
        }
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        /^\s*$/.test(fenceMatch[2])
      ) {
        inFence = false;
        descriptors.push({
          type: 'line',
          from: lineFrom,
          className: 'cm-obsidian-codeblock-line cm-obsidian-codeblock-fence',
        });
        continue;
      }
    }

    if (inFence) {
      descriptors.push({
        type: 'line',
        from: lineFrom,
        className: 'cm-obsidian-codeblock-line',
      });
      continue;
    }

    const isActiveLine = activeSet.has(lineNo);
    let contentStartInLine = 0;

    // 3. Callouts (`> [!type] Title` and `> ...` continuation lines)
    const calloutHead = line.match(/^([ \t]*>[ \t]*)\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+(.*))?$/);
    if (calloutHead) {
      const rawType = calloutHead[2];
      const kind = normalizeCalloutKind(rawType);
      const customTitle = String(calloutHead[4] || '').trim();
      const title =
        customTitle ||
        CALLOUT_LABELS[kind] ||
        (rawType ? rawType[0].toUpperCase() + rawType.slice(1).toLowerCase() : 'Note');
      activeCalloutKind = kind;

      descriptors.push({
        type: 'line',
        from: lineFrom,
        className: `cm-obsidian-callout cm-obsidian-callout-${kind} cm-obsidian-callout-head`,
      });

      if (!isActiveLine) {
        descriptors.push({
          type: 'callout-header',
          from: lineFrom,
          to: lineTo,
          kind,
          rawType,
          title,
        });
      } else {
        descriptors.push({
          type: 'mark',
          from: lineFrom,
          to: lineFrom + calloutHead[1].length + rawType.length + 3 + (calloutHead[3] ? 1 : 0),
          className: 'cm-obsidian-syntax-marker',
        });
      }
      continue;
    }

    if (activeCalloutKind) {
      const cont = line.match(/^([ \t]*>[ \t]?)(.*)$/);
      if (cont) {
        const nextLine = idx + 1 < lines.length ? lines[idx + 1] : '';
        const isLastLine = !/^[ \t]*>/.test(nextLine);
        descriptors.push({
          type: 'line',
          from: lineFrom,
          className: `cm-obsidian-callout cm-obsidian-callout-${activeCalloutKind} cm-obsidian-callout-body${
            isLastLine ? ' cm-obsidian-callout-end' : ''
          }`,
        });
        const quotePrefixLen = cont[1].length;
        if (!isActiveLine && quotePrefixLen > 0) {
          descriptors.push({
            type: 'hide',
            from: lineFrom,
            to: lineFrom + quotePrefixLen,
          });
        } else if (quotePrefixLen > 0) {
          descriptors.push({
            type: 'mark',
            from: lineFrom,
            to: lineFrom + quotePrefixLen,
            className: 'cm-obsidian-syntax-marker',
          });
        }
        contentStartInLine = quotePrefixLen;
      } else {
        activeCalloutKind = '';
      }
    }

    const restLine = line.slice(contentStartInLine);

    // 4. Headings (`# ` .. `###### `)
    if (contentStartInLine === 0) {
      const headingMatch = restLine.match(/^(#{1,6})([ \t]+)(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const prefixLen = headingMatch[1].length + headingMatch[2].length;
        descriptors.push({
          type: 'line',
          from: lineFrom,
          className: `cm-obsidian-heading cm-obsidian-h${level}`,
        });
        if (!isActiveLine) {
          descriptors.push({
            type: 'hide',
            from: lineFrom,
            to: lineFrom + prefixLen,
          });
        } else {
          descriptors.push({
            type: 'mark',
            from: lineFrom,
            to: lineFrom + prefixLen,
            className: 'cm-obsidian-syntax-marker',
          });
        }
        contentStartInLine = prefixLen;
      }
    }

    // 5. Task Checkboxes (`- [ ] ` / `- [x] `)
    const afterHeading = line.slice(contentStartInLine);
    const taskMatch = afterHeading.match(/^([ \t]*[-*+][ \t]+)\[([ xX])\](?=[ \t]|$)/);
    if (taskMatch) {
      const checked = taskMatch[2].toLowerCase() === 'x';
      const bracketStart = lineFrom + contentStartInLine + taskMatch[1].length;
      const bracketEnd = bracketStart + 3;
      if (checked) {
        descriptors.push({
          type: 'line',
          from: lineFrom,
          className: 'cm-obsidian-task-done',
        });
      }
      // Show live clickable checkbox unless cursor is directly inside the `[ ]` bracket token
      const cursorInBracket =
        selectionRanges.length > 0
          ? isRangeTouchedByCursor(bracketStart, bracketEnd)
          : isActiveLine;
      if (!cursorInBracket) {
        descriptors.push({
          type: 'checkbox',
          from: bracketStart,
          to: bracketEnd,
          checked,
        });
      } else {
        descriptors.push({
          type: 'mark',
          from: bracketStart,
          to: bracketEnd,
          className: 'cm-obsidian-syntax-marker',
        });
      }
      contentStartInLine += taskMatch[1].length + 3;
    }

    // 6. Inline tokens (inline code, wikilinks, bold/italic/strike, #tags)
    const inlineSlice = line.slice(contentStartInLine);
    if (!inlineSlice) continue;
    const sliceOffset = lineFrom + contentStartInLine;

    INLINE_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = INLINE_TOKEN_RE.exec(inlineSlice)) !== null) {
      const tokenStart = sliceOffset + m.index;
      const tokenEnd = tokenStart + m[0].length;

      // Inline code: `code`
      if (m[1] !== undefined) {
        const innerFrom = tokenStart + 1;
        const innerTo = tokenEnd - 1;
        if (!isActiveLine) {
          descriptors.push({ type: 'hide', from: tokenStart, to: innerFrom });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-code' });
          descriptors.push({ type: 'hide', from: innerTo, to: tokenEnd });
        } else {
          descriptors.push({ type: 'mark', from: tokenStart, to: tokenEnd, className: 'cm-obsidian-code' });
        }
        continue;
      }

      // Wikilink: [[target|alias]] or [[target#heading]]
      if (m[2] !== undefined) {
        const parsed = parseWikilinkInner(m[2]);
        const resolved = Boolean(parsed.target && hasNote(parsed.target));
        if (!isActiveLine) {
          descriptors.push({
            type: 'wikilink',
            from: tokenStart,
            to: tokenEnd,
            target: parsed.target,
            heading: parsed.heading,
            alias: parsed.alias,
            displayLabel: parsed.displayLabel,
            resolved,
          });
        } else {
          descriptors.push({
            type: 'mark',
            from: tokenStart,
            to: tokenEnd,
            className: `cm-obsidian-wikilink-raw${resolved ? ' is-resolved' : ' is-unresolved'}`,
          });
        }
        continue;
      }

      // Bold + Italic: ***text***
      if (m[3] !== undefined) {
        const innerFrom = tokenStart + 3;
        const innerTo = tokenEnd - 3;
        if (!isActiveLine) {
          descriptors.push({ type: 'hide', from: tokenStart, to: innerFrom });
          descriptors.push({
            type: 'mark',
            from: innerFrom,
            to: innerTo,
            className: 'cm-obsidian-strong cm-obsidian-em',
          });
          descriptors.push({ type: 'hide', from: innerTo, to: tokenEnd });
        } else {
          descriptors.push({ type: 'mark', from: tokenStart, to: innerFrom, className: 'cm-obsidian-syntax-marker' });
          descriptors.push({
            type: 'mark',
            from: innerFrom,
            to: innerTo,
            className: 'cm-obsidian-strong cm-obsidian-em',
          });
          descriptors.push({ type: 'mark', from: innerTo, to: tokenEnd, className: 'cm-obsidian-syntax-marker' });
        }
        continue;
      }

      // Bold: **text** or __text__
      if (m[4] !== undefined || m[5] !== undefined) {
        const innerFrom = tokenStart + 2;
        const innerTo = tokenEnd - 2;
        if (!isActiveLine) {
          descriptors.push({ type: 'hide', from: tokenStart, to: innerFrom });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-strong' });
          descriptors.push({ type: 'hide', from: innerTo, to: tokenEnd });
        } else {
          descriptors.push({ type: 'mark', from: tokenStart, to: innerFrom, className: 'cm-obsidian-syntax-marker' });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-strong' });
          descriptors.push({ type: 'mark', from: innerTo, to: tokenEnd, className: 'cm-obsidian-syntax-marker' });
        }
        continue;
      }

      // Italic: *text* or _text_
      if (m[6] !== undefined || m[7] !== undefined) {
        // Avoid triggering snake_case underscore matches inside words (e.g. foo_bar_baz)
        if (m[7] !== undefined) {
          const prevCh = m.index > 0 ? inlineSlice[m.index - 1] : '';
          const nextCh = inlineSlice[m.index + m[0].length] || '';
          if (/[A-Za-z0-9]/.test(prevCh) || /[A-Za-z0-9]/.test(nextCh)) {
            continue;
          }
        }
        const innerFrom = tokenStart + 1;
        const innerTo = tokenEnd - 1;
        if (!isActiveLine) {
          descriptors.push({ type: 'hide', from: tokenStart, to: innerFrom });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-em' });
          descriptors.push({ type: 'hide', from: innerTo, to: tokenEnd });
        } else {
          descriptors.push({ type: 'mark', from: tokenStart, to: innerFrom, className: 'cm-obsidian-syntax-marker' });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-em' });
          descriptors.push({ type: 'mark', from: innerTo, to: tokenEnd, className: 'cm-obsidian-syntax-marker' });
        }
        continue;
      }

      // Strikethrough: ~~text~~
      if (m[8] !== undefined) {
        const innerFrom = tokenStart + 2;
        const innerTo = tokenEnd - 2;
        if (!isActiveLine) {
          descriptors.push({ type: 'hide', from: tokenStart, to: innerFrom });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-strike' });
          descriptors.push({ type: 'hide', from: innerTo, to: tokenEnd });
        } else {
          descriptors.push({ type: 'mark', from: tokenStart, to: innerFrom, className: 'cm-obsidian-syntax-marker' });
          descriptors.push({ type: 'mark', from: innerFrom, to: innerTo, className: 'cm-obsidian-strike' });
          descriptors.push({ type: 'mark', from: innerTo, to: tokenEnd, className: 'cm-obsidian-syntax-marker' });
        }
        continue;
      }

      // Inline #tag (non-numeric, non-hex)
      if (m[9] !== undefined) {
        const tag = m[9];
        if (!isHexColorTag(tag)) {
          const hashPos = tokenStart + m[0].indexOf('#');
          descriptors.push({
            type: 'mark',
            from: hashPos,
            to: tokenEnd,
            className: 'cm-obsidian-tag',
          });
        }
      }
    }
  }

  return descriptors;
}

/* ---------------- Slash Commands & Autocomplete Sources ---------------- */

export const OBSIDIAN_SLASH_COMMANDS = Object.freeze([
  {
    command: '/adr',
    label: '/adr — Architecture Decision Record',
    detail: 'ADR template',
    keywords: 'adr architecture decision record',
    snippet: [
      '## ADR: Decision Title',
      '',
      '- **Status:** Proposed',
      '- **Date:** {{DATE}}',
      '- **Related Tickets:** [[FEAT-000]]',
      '',
      '### Context',
      'Describe the architectural problem and constraints.',
      '',
      '### Decision',
      'Describe the chosen approach and rationale.',
      '',
      '### Consequences',
      '- Positive:',
      '- Trade-offs:',
      '',
    ].join('\n'),
  },
  {
    command: '/callout',
    label: '/callout — Obsidian Note Callout',
    detail: 'Callout block',
    keywords: 'callout note admonition info',
    snippet: '> [!note] Note\n> Add callout details here.\n',
  },
  {
    command: '/callout-tip',
    label: '/callout-tip — Tip Callout',
    detail: 'Tip callout',
    keywords: 'callout tip hint best practice',
    snippet: '> [!tip] Tip\n> Add helpful guidance here.\n',
  },
  {
    command: '/callout-warning',
    label: '/callout-warning — Warning Callout',
    detail: 'Warning callout',
    keywords: 'callout warning caution alert danger',
    snippet: '> [!warning] Warning\n> Highlight edge cases or risks here.\n',
  },
  {
    command: '/mermaid',
    label: '/mermaid — Mermaid Diagram',
    detail: 'Mermaid flowchart',
    keywords: 'mermaid diagram flowchart graph sequence',
    snippet: [
      '```mermaid',
      'flowchart TD',
      '  A[Start] --> B[Process]',
      '  B --> C[Done]',
      '```',
      '',
    ].join('\n'),
  },
  {
    command: '/ticket',
    label: '/ticket — Linked Handoff Ticket Block',
    detail: 'Ticket snippet',
    keywords: 'ticket item feat bug handoff linked',
    snippet: [
      '> [!info] Linked Ticket: [[FEAT-000]]',
      '> - **Owner:** ',
      '> - **Acceptance:**',
      '>   - [ ] ',
      '',
    ].join('\n'),
  },
  {
    command: '/checklist',
    label: '/checklist — Task Checklist',
    detail: 'Markdown tasks',
    keywords: 'checklist tasks todo checkboxes',
    snippet: '- [ ] First item\n- [ ] Second item\n',
  },
  {
    command: '/table',
    label: '/table — Markdown Table',
    detail: '3-column table',
    keywords: 'table grid columns',
    snippet: [
      '| Column A | Column B | Column C |',
      '| --- | --- | --- |',
      '| Value 1 | Value 2 | Value 3 |',
      '',
    ].join('\n'),
  },
]);

function getTodayIsoDate() {
  const d = new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function collectLocalVaultTags(notes = []) {
  const tags = new Set();
  for (const n of Array.isArray(notes) ? notes : []) {
    const fmTags = n?.frontmatter?.tags;
    if (Array.isArray(fmTags)) {
      for (const t of fmTags) {
        const clean = String(t || '').replace(/^#/, '').trim();
        if (clean) tags.add(clean);
      }
    }
    const body = String(n?.body || '');
    if (body) {
      const re = /(?:^|[\s([{\-,;:])#([A-Za-z][A-Za-z0-9/_-]*)/g;
      let m;
      while ((m = re.exec(body)) !== null) {
        if (!isHexColorTag(m[1])) tags.add(m[1]);
      }
    }
  }
  return Array.from(tags).sort((a, b) => a.localeCompare(b));
}

/**
 * Custom CM6 completion source for `[[` wikilinks (vault notes, FEAT-/BUG- items, and code files).
 */
export function createWikilinkCompletionSource({ api = null, getContext = () => ({}) } = {}) {
  return async function wikilinkCompletionSource(context) {
    const match = context.matchBefore(/\[\[([^\[\]\n]*)$/);
    if (!match) return null;

    const rawQuery = match.text.slice(2);
    // Do not hijack heading/alias typing once user entered `#` or `|` inside the wikilink
    if (rawQuery.includes('|') || rawQuery.includes('#')) return null;

    const q = rawQuery.trim();
    const qLower = q.toLowerCase();
    const ctx = getContext() || {};
    const project = ctx.project && ctx.project !== 'all' ? ctx.project : '';

    // Check if closing `]]` is already immediately after the cursor
    const nextTwo = context.state?.doc?.sliceString?.(context.pos, context.pos + 2) || '';
    const closingSuffix = nextTwo === ']]' ? '' : ']]';

    const byKey = new Map();
    const addOption = (key, opt) => {
      const normKey = String(key || '').toLowerCase();
      if (!normKey || byKey.has(normKey)) return;
      byKey.set(normKey, opt);
    };

    // 1. Live query to `/api/knowledge/autocomplete` (notes, items, code files)
    if (api && typeof api.autocompleteKnowledge === 'function') {
      try {
        const res = await api.autocompleteKnowledge({
          type: 'all',
          q,
          project,
          limit: 25,
        });
        const suggestions = Array.isArray(res?.suggestions) ? res.suggestions : [];
        for (const s of suggestions) {
          if (!s || s.kind === 'tag') continue;
          if (s.kind === 'note' && s.path) {
            const target = String(s.path).replace(/\.md$/i, '');
            const label = s.title || target.split('/').pop() || target;
            addOption(`note:${target}`, {
              label,
              detail: s.path,
              type: 'class',
              boost: 3,
              apply: `${target}${closingSuffix}`,
            });
          } else if (s.kind === 'item') {
            const itemId = String(s.id || '').replace(/^item:/, '') || String(s.title || '');
            if (!itemId) continue;
            addOption(`item:${itemId}`, {
              label: itemId,
              detail: s.title && s.title !== itemId ? s.title : 'ticket',
              type: 'constant',
              boost: 2,
              apply: `${itemId}${closingSuffix}`,
            });
          } else if (s.kind === 'code') {
            const codePath = String(s.path || s.title || s.id || '').trim();
            if (!codePath) continue;
            addOption(`code:${codePath}`, {
              label: s.title || codePath.split('/').pop() || codePath,
              detail: s.project ? `code · ${s.project}/${codePath}` : `code · ${codePath}`,
              type: 'interface',
              boost: 1,
              apply: `${codePath}${closingSuffix}`,
            });
          }
        }
      } catch {
        // Gracefully fall through to local context candidates
      }
    }

    // 2. Merge local workbench notes & Handoff items so freshly-created notes/items are instant
    for (const note of Array.isArray(ctx.notes) ? ctx.notes : []) {
      if (!note?.path) continue;
      const target = String(note.path).replace(/\.md$/i, '');
      const label = note.title || target.split('/').pop() || target;
      if (qLower && !target.toLowerCase().includes(qLower) && !label.toLowerCase().includes(qLower)) {
        continue;
      }
      addOption(`note:${target}`, {
        label,
        detail: note.path,
        type: 'class',
        boost: 2,
        apply: `${target}${closingSuffix}`,
      });
    }

    for (const item of Array.isArray(ctx.items) ? ctx.items : []) {
      if (!item?.id || item.type === 'agent' || item.type === 'qa_agent') continue;
      const hay = `${item.id} ${item.title || ''}`.toLowerCase();
      if (qLower && !hay.includes(qLower)) continue;
      addOption(`item:${item.id}`, {
        label: item.id,
        detail: item.title || item.status || 'ticket',
        type: 'constant',
        boost: 1,
        apply: `${item.id}${closingSuffix}`,
      });
    }

    const options = Array.from(byKey.values()).slice(0, 30);
    if (options.length === 0) return null;

    return {
      from: match.from + 2,
      options,
      filter: false,
    };
  };
}

/**
 * Custom CM6 completion source for `#` vault tags.
 */
export function createTagCompletionSource({ api = null, getContext = () => ({}) } = {}) {
  return async function tagCompletionSource(context) {
    const match = context.matchBefore(/(?:^|[\s([{\-,;:])#([A-Za-z0-9/_-]*)$/);
    if (!match) return null;

    const hashOffsetInMatch = match.text.lastIndexOf('#');
    if (hashOffsetInMatch < 0) return null;
    const hashPos = match.from + hashOffsetInMatch;

    // Do not trigger inside an unclosed `[[wikilink#heading` on the same line
    const lineObj = context.state?.doc?.lineAt?.(context.pos);
    if (lineObj) {
      const beforeHashOnLine = lineObj.text.slice(0, hashPos - lineObj.from);
      const lastOpen = beforeHashOnLine.lastIndexOf('[[');
      const lastClose = beforeHashOnLine.lastIndexOf(']]');
      if (lastOpen >= 0 && lastOpen > lastClose) return null;
      // Do not trigger on Markdown heading `##` at start of line
      if (/^#+$/.test(beforeHashOnLine.trim())) return null;
    }

    const q = match.text.slice(hashOffsetInMatch + 1).trim();
    const qLower = q.toLowerCase();
    const ctx = getContext() || {};
    const byTag = new Map();

    const addTag = (rawTag, detail = 'vault tag') => {
      const clean = String(rawTag || '').replace(/^#/, '').trim();
      if (!clean || isHexColorTag(clean)) return;
      const lower = clean.toLowerCase();
      if (qLower && !lower.includes(qLower)) return;
      if (!byTag.has(lower)) {
        byTag.set(lower, {
          label: `#${clean}`,
          detail,
          type: 'keyword',
          apply: `#${clean}`,
        });
      }
    };

    if (api && typeof api.autocompleteKnowledge === 'function') {
      try {
        const res = await api.autocompleteKnowledge({
          type: 'tag',
          q,
          limit: 20,
        });
        for (const s of Array.isArray(res?.suggestions) ? res.suggestions : []) {
          addTag(s?.title || s?.label || String(s?.id || '').replace(/^tag:/, ''), 'vault tag');
        }
      } catch {
        // Fall through to local vault tags
      }
    }

    for (const localTag of collectLocalVaultTags(ctx.notes)) {
      addTag(localTag, 'vault tag');
    }

    const options = Array.from(byTag.values()).slice(0, 25);
    if (options.length === 0) return null;

    return {
      from: hashPos,
      options,
      filter: false,
    };
  };
}

/**
 * Custom CM6 completion source for `/` slash commands (ADR, callout, Mermaid, linked ticket).
 */
export function createSlashCompletionSource() {
  return function slashCompletionSource(context) {
    const match = context.matchBefore(/(?:^|\s)\/([a-z0-9-]*)$/i);
    if (!match) return null;

    const slashOffsetInMatch = match.text.lastIndexOf('/');
    if (slashOffsetInMatch < 0) return null;
    const slashPos = match.from + slashOffsetInMatch;

    const q = match.text.slice(slashOffsetInMatch + 1).toLowerCase();
    const today = getTodayIsoDate();

    const options = OBSIDIAN_SLASH_COMMANDS.filter((cmd) => {
      if (!q) return true;
      return (
        cmd.command.slice(1).includes(q) ||
        cmd.label.toLowerCase().includes(q) ||
        cmd.keywords.includes(q)
      );
    }).map((cmd) => ({
      label: cmd.command,
      detail: cmd.detail,
      info: cmd.label,
      type: 'function',
      apply: cmd.snippet.replace(/\{\{DATE\}\}/g, today),
    }));

    if (options.length === 0) return null;

    return {
      from: slashPos,
      options,
      filter: false,
    };
  };
}

/* ---------------- CM6 Widgets, Live Preview Plugin & Theme ---------------- */

const widgetClassCache = new WeakMap();

function getCm6Widgets(cm) {
  const cached = widgetClassCache.get(cm);
  if (cached) return cached;
  const { WidgetType } = cm;

  class ObsidianCheckboxWidget extends WidgetType {
    constructor({ checked, pos, readOnly }) {
      super();
      this.checked = Boolean(checked);
      this.pos = pos;
      this.readOnly = Boolean(readOnly);
    }

    eq(other) {
      return (
        other instanceof ObsidianCheckboxWidget &&
        other.checked === this.checked &&
        other.pos === this.pos &&
        other.readOnly === this.readOnly
      );
    }

    toDOM(view) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'cm-obsidian-checkbox';
      input.checked = this.checked;
      input.setAttribute('aria-label', this.checked ? 'Completed task' : 'Incomplete task');
      if (this.readOnly) {
        input.disabled = true;
      } else {
        input.addEventListener('mousedown', (e) => {
          e.preventDefault();
        });
        input.addEventListener('change', (e) => {
          e.preventDefault();
          const nextMark = input.checked ? 'x' : ' ';
          const from = this.pos + 1;
          const to = this.pos + 2;
          if (
            this.pos >= 0 &&
            this.pos + 3 <= view.state.doc.length &&
            /^\[[ xX]\]$/.test(view.state.doc.sliceString(this.pos, this.pos + 3))
          ) {
            view.dispatch({
              changes: { from, to, insert: nextMark },
            });
          }
        });
      }
      return input;
    }

    ignoreEvent() {
      return true;
    }
  }

  class ObsidianWikilinkWidget extends WidgetType {
    constructor({ target, heading, displayLabel, resolved, onOpenWikilink }) {
      super();
      this.target = target;
      this.heading = heading;
      this.displayLabel = displayLabel;
      this.resolved = Boolean(resolved);
      this.onOpenWikilink = onOpenWikilink;
    }

    eq(other) {
      return (
        other instanceof ObsidianWikilinkWidget &&
        other.target === this.target &&
        other.heading === this.heading &&
        other.displayLabel === this.displayLabel &&
        other.resolved === this.resolved
      );
    }

    toDOM() {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cm-obsidian-wikilink ${this.resolved ? 'is-resolved' : 'is-unresolved'}`;
      btn.textContent = this.displayLabel;
      btn.setAttribute('data-cm-wikilink', this.target);
      if (this.heading) btn.setAttribute('data-cm-wikilink-heading', this.heading);
      btn.title = this.target
        ? `Open [[${this.target}${this.heading ? `#${this.heading}` : ''}]]`
        : this.displayLabel;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onOpenWikilink?.(this.target, this.heading);
      });
      return btn;
    }

    ignoreEvent() {
      return true;
    }
  }

  class ObsidianCalloutHeaderWidget extends WidgetType {
    constructor({ kind, title }) {
      super();
      this.kind = kind;
      this.title = title;
    }

    eq(other) {
      return (
        other instanceof ObsidianCalloutHeaderWidget &&
        other.kind === this.kind &&
        other.title === this.title
      );
    }

    toDOM() {
      const wrap = document.createElement('span');
      wrap.className = `cm-obsidian-callout-badge is-${this.kind}`;
      const glyph = document.createElement('span');
      glyph.className = 'cm-obsidian-callout-glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = CALLOUT_GLYPHS[this.kind] || CALLOUT_GLYPHS.note;
      const label = document.createElement('span');
      label.className = 'cm-obsidian-callout-title';
      label.textContent = this.title;
      wrap.appendChild(glyph);
      wrap.appendChild(label);
      return wrap;
    }

    ignoreEvent() {
      return false;
    }
  }

  const widgets = {
    ObsidianCheckboxWidget,
    ObsidianWikilinkWidget,
    ObsidianCalloutHeaderWidget,
  };
  widgetClassCache.set(cm, widgets);
  return widgets;
}

/**
 * Build a CM6 `DecorationSet` from the current `EditorState` for Live Preview mode.
 */
export function buildLivePreviewDecorations(
  state,
  cm,
  { hasNote = () => false, readOnly = false, onOpenWikilink = () => {} } = {}
) {
  const { Decoration } = cm;
  const widgets = getCm6Widgets(cm);
  const doc = state.doc;
  const docText = doc.toString();

  const activeLines = new Set();
  const selectionRanges = [];
  for (const range of state.selection.ranges) {
    selectionRanges.push({ from: range.from, to: range.to });
    const startLine = doc.lineAt(range.from).number;
    const endLine = doc.lineAt(range.to).number;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      activeLines.add(ln);
    }
  }

  const descriptors = computeLivePreviewDescriptors(docText, activeLines, {
    hasNote,
    selectionRanges,
  });

  const ranges = [];
  for (const d of descriptors) {
    if (d.type === 'line') {
      ranges.push(Decoration.line({ class: d.className }).range(d.from));
    } else if (d.type === 'hide') {
      if (d.to > d.from) {
        ranges.push(Decoration.replace({}).range(d.from, d.to));
      }
    } else if (d.type === 'mark') {
      if (d.to > d.from) {
        ranges.push(Decoration.mark({ class: d.className }).range(d.from, d.to));
      }
    } else if (d.type === 'checkbox') {
      ranges.push(
        Decoration.replace({
          widget: new widgets.ObsidianCheckboxWidget({
            checked: d.checked,
            pos: d.from,
            readOnly,
          }),
        }).range(d.from, d.to)
      );
    } else if (d.type === 'wikilink') {
      ranges.push(
        Decoration.replace({
          widget: new widgets.ObsidianWikilinkWidget({
            target: d.target,
            heading: d.heading,
            displayLabel: d.displayLabel,
            resolved: d.resolved,
            onOpenWikilink,
          }),
        }).range(d.from, d.to)
      );
    } else if (d.type === 'callout-header') {
      ranges.push(
        Decoration.replace({
          widget: new widgets.ObsidianCalloutHeaderWidget({
            kind: d.kind,
            title: d.title,
          }),
        }).range(d.from, d.to)
      );
    }
  }

  return Decoration.set(ranges, true);
}

function createLivePreviewPlugin(cm, opts) {
  const { ViewPlugin } = cm;
  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = buildLivePreviewDecorations(view.state, cm, opts);
      }

      update(update) {
        if (update.docChanged || update.selectionSet) {
          this.decorations = buildLivePreviewDecorations(update.state, cm, opts);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}

function createObsidianTheme(cm) {
  const { EditorView, HighlightStyle, syntaxHighlighting, highlightTags } = cm;

  const baseTheme = EditorView.theme({
    '&': {
      backgroundColor: 'var(--bg-subtle)',
      color: 'var(--text)',
      border: '1px solid var(--border)',
      borderRadius: 'var(--radius-sm, 8px)',
      fontSize: '14px',
      lineHeight: '1.65',
      minHeight: '380px',
    },
    '&.cm-focused': {
      outline: 'none',
      borderColor: 'var(--accent)',
    },
    '.cm-scroller': {
      fontFamily: 'var(--font, system-ui, sans-serif)',
      overflow: 'auto',
      padding: '12px 6px',
    },
    '.cm-content': {
      caretColor: 'var(--accent)',
      padding: '0 10px',
      maxWidth: '78ch',
    },
    '.cm-line': {
      padding: '1px 4px',
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      borderRight: '1px solid var(--border)',
      color: 'var(--text-muted)',
      fontFamily: 'var(--mono)',
      fontSize: '11.5px',
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--accent-tint, rgba(127, 127, 127, 0.08))',
      borderRadius: '4px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
      color: 'var(--text)',
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--accent-soft, rgba(127, 127, 127, 0.25)) !important',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--bg-elev)',
      border: '1px solid var(--border-strong, var(--border))',
      borderRadius: '8px',
      boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28)',
      color: 'var(--text)',
      overflow: 'hidden',
    },
    '.cm-tooltip-autocomplete > ul': {
      fontFamily: 'var(--font, system-ui, sans-serif)',
      fontSize: '12.5px',
      maxHeight: '260px',
    },
    '.cm-tooltip-autocomplete > ul > li': {
      padding: '5px 10px',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'var(--accent)',
      color: '#ffffff',
    },
    '.cm-completionDetail': {
      marginLeft: 'auto',
      opacity: '0.72',
      fontSize: '11px',
      fontFamily: 'var(--mono)',
      fontStyle: 'normal',
    },
    '.cm-panels': {
      backgroundColor: 'var(--bg-elev)',
      color: 'var(--text)',
      borderColor: 'var(--border)',
    },
  });

  const mdHighlight = HighlightStyle.define([
    { tag: highlightTags.heading, fontWeight: '700', color: 'var(--text)' },
    { tag: highlightTags.strong, fontWeight: '700' },
    { tag: highlightTags.emphasis, fontStyle: 'italic' },
    { tag: highlightTags.strikethrough, textDecoration: 'line-through', opacity: '0.7' },
    { tag: highlightTags.link, color: 'var(--accent-text)', textDecoration: 'underline' },
    { tag: highlightTags.url, color: 'var(--accent-text)' },
    { tag: highlightTags.monospace, fontFamily: 'var(--mono)' },
    { tag: highlightTags.quote, color: 'var(--text-muted)' },
    { tag: highlightTags.meta, color: 'var(--text-muted)' },
    { tag: highlightTags.comment, color: 'var(--text-muted)' },
  ]);

  return [baseTheme, syntaxHighlighting(mdHighlight)];
}

/* ---------------- Fallback Plain Textarea Editor ---------------- */

function mountFallbackTextarea(
  hostEl,
  {
    value = '',
    readOnly = false,
    reason = '',
    onChange = () => {},
    onSave = () => {},
  } = {}
) {
  hostEl.innerHTML = '';

  const notice = document.createElement('div');
  notice.className = 'kn-cm6-fallback-notice';
  notice.setAttribute('data-kn-cm6-fallback-notice', '1');
  notice.setAttribute('role', 'status');
  notice.textContent = reason
    ? `Live Preview editor unavailable (${reason}). Using fallback source editor.`
    : 'Live Preview editor unavailable. Using fallback source editor.';

  const textarea = document.createElement('textarea');
  textarea.className = 'kn-source-textarea kn-fallback-textarea';
  textarea.id = 'knowledgeSourceTextarea';
  textarea.setAttribute('data-kn-source-editor', '1');
  textarea.setAttribute('data-kn-fallback-editor', '1');
  textarea.spellcheck = false;
  textarea.setAttribute('aria-label', 'Note markdown source (fallback editor)');
  textarea.value = String(value ?? '');
  if (readOnly) textarea.readOnly = true;

  let suppressChange = false;
  const handleInput = (e) => {
    if (suppressChange) return;
    onChange(e.target.value);
  };
  const handleKeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 's') {
      e.preventDefault();
      onSave();
    }
  };

  textarea.addEventListener('input', handleInput);
  textarea.addEventListener('keydown', handleKeydown);

  hostEl.appendChild(notice);
  hostEl.appendChild(textarea);

  return {
    backend: 'fallback',
    getValue: () => textarea.value,
    setValue: (nextVal) => {
      const str = String(nextVal ?? '');
      if (textarea.value === str) return;
      suppressChange = true;
      textarea.value = str;
      suppressChange = false;
    },
    setMode: () => {},
    setReadOnly: (nextRo) => {
      textarea.readOnly = Boolean(nextRo);
    },
    applyFormat: (cmd) => {
      if (textarea.readOnly) return false;
      const curDoc = String(textarea.value ?? '');
      const from = Number.isFinite(textarea.selectionStart)
        ? textarea.selectionStart
        : curDoc.length;
      const to = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : from;
      const result = applyMarkdownFormat(curDoc, { from, to }, cmd);
      if (result.text === curDoc) {
        textarea.focus?.();
        return false;
      }
      suppressChange = true;
      try {
        textarea.value = result.text;
        textarea.focus?.();
        if (typeof textarea.setSelectionRange === 'function') {
          textarea.setSelectionRange(result.selection.anchor, result.selection.head);
        }
        textarea.selectionStart = result.selection.anchor;
        textarea.selectionEnd = result.selection.head;
      } finally {
        suppressChange = false;
      }
      onChange(result.text);
      return true;
    },
    focus: () => textarea.focus?.(),
    scrollToLine: (lineNumber) => {
      const targetLine = Math.max(1, Number(lineNumber) || 1);
      const lines = textarea.value.split('\n');
      let pos = 0;
      for (let i = 0; i < Math.min(targetLine - 1, lines.length); i += 1) {
        pos += lines[i].length + 1;
      }
      textarea.focus?.();
      textarea.setSelectionRange?.(pos, pos);
    },
    destroy: () => {
      textarea.removeEventListener('input', handleInput);
      textarea.removeEventListener('keydown', handleKeydown);
      hostEl.innerHTML = '';
    },
  };
}

/* ---------------- Main Mount Entrypoint ---------------- */

/**
 * Mount the self-hosted CodeMirror 6 Obsidian editor into `hostEl`.
 * Cleanly falls back to `<textarea>` if the vendored CM6 bundle fails to load.
 *
 * @param {HTMLElement} hostEl
 * @param {object} options
 * @returns {Promise<object>} Editor controller instance
 */
export async function mountObsidianEditor(
  hostEl,
  {
    value = '',
    mode = 'live', // 'live' | 'source'
    readOnly = false,
    isMarkdown = true,
    cspNonce = '',
    api = null,
    getContext = () => ({}),
    hasNote = () => false,
    onChange = () => {},
    onSave = () => {},
    onOpenWikilink = () => {},
    onFallback = () => {},
    loadCm6 = null,
    isCancelled = () => false,
  } = {}
) {
  let cm;
  try {
    cm = typeof loadCm6 === 'function' ? await loadCm6() : await loadCodeMirror();
    if (isCancelled()) return null;
    if (!cm || typeof cm.EditorView !== 'function' || typeof cm.EditorState?.create !== 'function') {
      throw new Error('Invalid CodeMirror 6 module exports');
    }
  } catch (err) {
    if (isCancelled()) return null;
    const reason = err?.message || 'module load failed';
    onFallback(err);
    return mountFallbackTextarea(hostEl, {
      value,
      readOnly,
      reason,
      onChange,
      onSave,
    });
  }

  const {
    EditorState,
    EditorView,
    Compartment,
    Prec,
    keymap,
    placeholder,
    drawSelection,
    highlightActiveLine,
    highlightSpecialChars,
    lineNumbers,
    highlightActiveLineGutter,
    dropCursor,
    defaultKeymap,
    history,
    historyKeymap,
    indentWithTab,
    bracketMatching,
    indentOnInput,
    markdown,
    markdownLanguage,
    autocompletion,
    completionKeymap,
    closeBrackets,
    closeBracketsKeymap,
    search,
    searchKeymap,
    highlightSelectionMatches,
    GFM,
  } = cm;

  const modeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const autocompleteCompartment = new Compartment();

  let currentMode = mode === 'source' ? 'source' : 'live';
  let currentReadOnly = Boolean(readOnly);
  let suppressExternalChange = false;

  const buildModeExtension = (nextMode, nextReadOnly) => {
    if (nextMode === 'source' || !isMarkdown) {
      return [
        lineNumbers(),
        highlightActiveLineGutter(),
        EditorView.editorAttributes.of({ class: 'cm-obsidian-source-mode' }),
      ];
    }
    return [
      EditorView.editorAttributes.of({ class: 'cm-obsidian-live-mode' }),
      createLivePreviewPlugin(cm, {
        hasNote,
        readOnly: nextReadOnly,
        onOpenWikilink,
      }),
    ];
  };

  const buildReadOnlyExtension = (nextReadOnly) => [
    EditorState.readOnly.of(Boolean(nextReadOnly)),
    EditorView.editable.of(!nextReadOnly),
  ];

  const wikilinkSource = createWikilinkCompletionSource({ api, getContext });
  const tagSource = createTagCompletionSource({ api, getContext });
  const slashSource = createSlashCompletionSource();

  const buildAutocompleteExtension = (nextReadOnly) => {
    if (nextReadOnly || !isMarkdown) return [];
    return [
      autocompletion({
        override: [wikilinkSource, tagSource, slashSource],
        activateOnTyping: true,
        maxRenderedOptions: 25,
      }),
    ];
  };

  const effectiveNonce = resolveCspNonce(cspNonce);

  const extensions = [
    ...(effectiveNonce && EditorView.cspNonce ? [EditorView.cspNonce.of(effectiveNonce)] : []),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorView.lineWrapping,
    placeholder('Start writing Markdown… Type [[ to link, # for tags, or / for templates'),
    ...(isMarkdown
      ? [
          markdown({
            base: markdownLanguage,
            extensions: GFM ? [GFM] : [],
          }),
        ]
      : []),
    ...createObsidianTheme(cm),
    Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            onSave();
            return true;
          },
        },
      ])
    ),
    keymap.of([
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...searchKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
    modeCompartment.of(buildModeExtension(currentMode, currentReadOnly)),
    readOnlyCompartment.of(buildReadOnlyExtension(currentReadOnly)),
    autocompleteCompartment.of(buildAutocompleteExtension(currentReadOnly)),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !suppressExternalChange) {
        onChange(update.state.doc.toString());
      }
    }),
  ];

  hostEl.innerHTML = '';

  const state = EditorState.create({
    doc: String(value ?? ''),
    extensions,
  });

  const view = new EditorView({
    state,
    parent: hostEl,
  });

  return {
    backend: 'codemirror',
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (nextVal) => {
      const str = String(nextVal ?? '');
      const cur = view.state.doc.toString();
      if (cur === str) return;
      suppressExternalChange = true;
      try {
        view.dispatch({
          changes: { from: 0, to: cur.length, insert: str },
        });
      } finally {
        suppressExternalChange = false;
      }
    },
    setMode: (nextMode) => {
      const norm = nextMode === 'source' ? 'source' : 'live';
      if (norm === currentMode) return;
      currentMode = norm;
      view.dispatch({
        effects: modeCompartment.reconfigure(buildModeExtension(currentMode, currentReadOnly)),
      });
    },
    setReadOnly: (nextReadOnly) => {
      const norm = Boolean(nextReadOnly);
      if (norm === currentReadOnly) return;
      currentReadOnly = norm;
      view.dispatch({
        effects: [
          readOnlyCompartment.reconfigure(buildReadOnlyExtension(currentReadOnly)),
          autocompleteCompartment.reconfigure(buildAutocompleteExtension(currentReadOnly)),
          modeCompartment.reconfigure(buildModeExtension(currentMode, currentReadOnly)),
        ],
      });
    },
    applyFormat: (cmd) => {
      if (currentReadOnly) return false;
      const curDoc = view.state.doc.toString();
      const main = view.state.selection.main;
      const result = applyMarkdownFormat(curDoc, { from: main.from, to: main.to }, cmd);
      const change = computeMinimalChange(curDoc, result.text);
      if (!change) {
        view.focus();
        return false;
      }
      view.dispatch({
        changes: change,
        selection: {
          anchor: result.selection.anchor,
          head: result.selection.head,
        },
        scrollIntoView: true,
        userEvent: 'input.format',
      });
      view.focus();
      return true;
    },
    focus: () => view.focus(),
    scrollToLine: (lineNumber) => {
      const total = view.state.doc.lines;
      const clamped = Math.max(1, Math.min(total, Number(lineNumber) || 1));
      const line = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: 'start' }),
      });
      view.focus();
    },
    destroy: () => {
      view.destroy();
    },
  };
}
