/**
 * Pure Markdown Formatting Transforms (FEAT-122)
 *
 * - Pure ESM, zero DOM globals so it runs identically in browser and Node unit tests
 * - Powers the 1-row Confluence formatting toolbar on both CodeMirror 6 (via single
 *   atomic EditorView.dispatch) and the <textarea> fallback editor
 */

export const MARKDOWN_FORMAT_COMMANDS = Object.freeze([
  'h1',
  'h2',
  'h3',
  'bold',
  'italic',
  'code',
  'ul',
  'task',
  'callout',
  'codeblock',
  'wikilink',
]);

export const CONFLUENCE_FORMAT_TOOLBAR_GROUPS = Object.freeze([
  Object.freeze([
    Object.freeze({ cmd: 'h1', label: 'H1', title: 'Heading 1 (# )', styleClass: 'is-heading' }),
    Object.freeze({ cmd: 'h2', label: 'H2', title: 'Heading 2 (## )', styleClass: 'is-heading' }),
    Object.freeze({ cmd: 'h3', label: 'H3', title: 'Heading 3 (### )', styleClass: 'is-heading' }),
  ]),
  Object.freeze([
    Object.freeze({ cmd: 'bold', label: 'Bold', title: 'Bold (**text**)', styleClass: 'is-bold' }),
    Object.freeze({ cmd: 'italic', label: 'Italic', title: 'Italic (*text*)', styleClass: 'is-italic' }),
    Object.freeze({ cmd: 'code', label: 'Code', title: 'Inline code (`code`)', styleClass: 'is-code' }),
  ]),
  Object.freeze([
    Object.freeze({ cmd: 'ul', label: 'List', title: 'Bulleted list (- )', styleClass: '' }),
    Object.freeze({ cmd: 'task', label: 'Checklist', title: 'Task checklist (- [ ] )', styleClass: '' }),
  ]),
  Object.freeze([
    Object.freeze({ cmd: 'callout', label: 'Callout', title: 'Obsidian callout (> [!note])', styleClass: '' }),
    Object.freeze({ cmd: 'codeblock', label: 'Code Block', title: 'Fenced code block (```)', styleClass: '' }),
    Object.freeze({ cmd: 'wikilink', label: '[[Link]]', title: 'Wikilink ([[Page Name]])', styleClass: 'is-wikilink' }),
  ]),
]);

function clampOffset(value, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(max, Math.floor(num)));
}

function getLineBounds(text, from, to) {
  const lineStart = from > 0 ? text.lastIndexOf('\n', from - 1) + 1 : 0;
  const effectiveEnd = to > from && text[to - 1] === '\n' ? to - 1 : to;
  const nextNl = text.indexOf('\n', effectiveEnd);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return { lineStart, lineEnd };
}

function countLeadingChar(str, ch) {
  let n = 0;
  while (n < str.length && str[n] === ch) n += 1;
  return n;
}

function countTrailingChar(str, ch) {
  let n = 0;
  while (n < str.length && str[str.length - 1 - n] === ch) n += 1;
  return n;
}

function countCharsBefore(text, pos, ch) {
  let n = 0;
  while (pos - 1 - n >= 0 && text[pos - 1 - n] === ch) n += 1;
  return n;
}

function countCharsAfter(text, pos, ch) {
  let n = 0;
  while (pos + n < text.length && text[pos + n] === ch) n += 1;
  return n;
}

function applyHeading(text, from, to, level) {
  const prefix = `${'#'.repeat(level)} `;
  const { lineStart, lineEnd } = getLineBounds(text, from, to);
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');

  if (from === to && lines.length === 1 && lines[0].trim() === '') {
    const indent = lines[0];
    const placeholder = 'Heading';
    const insert = `${indent}${prefix}${placeholder}`;
    const anchor = lineStart + indent.length + prefix.length;
    return {
      text: text.slice(0, lineStart) + insert + text.slice(lineEnd),
      selection: { anchor, head: anchor + placeholder.length },
    };
  }

  const targetLines = lines.filter((l) => l.trim().length > 0);
  const inspectLines = targetLines.length > 0 ? targetLines : lines;
  const exactRe = new RegExp(`^([ \\t]*)#{${level}}(?:[ \\t]+|$)`);
  const anyHeadingRe = /^([ \t]*)#{1,6}(?:[ \t]+|$)(.*)$/;
  const allHaveExact = inspectLines.every((l) => exactRe.test(l));

  const nextLines = lines.map((line) => {
    if (allHaveExact) {
      return line.replace(/^([ \t]*)#{1,6}[ \t]*/, '$1');
    }
    if (lines.length > 1 && line.trim() === '') {
      return line;
    }
    const existing = line.match(anyHeadingRe);
    if (existing) {
      return `${existing[1]}${prefix}${existing[2]}`;
    }
    return line.replace(/^([ \t]*)/, `$1${prefix}`);
  });

  const replaced = nextLines.join('\n');
  const nextText = text.slice(0, lineStart) + replaced + text.slice(lineEnd);

  if (from === to && lines.length === 1) {
    const delta = nextLines[0].length - lines[0].length;
    const pos = Math.max(lineStart, Math.min(nextText.length, from + delta));
    return { text: nextText, selection: { anchor: pos, head: pos } };
  }
  return {
    text: nextText,
    selection: { anchor: lineStart, head: lineStart + replaced.length },
  };
}

function applyStarWrap(text, from, to, count, placeholder) {
  const delim = '*'.repeat(count);
  if (from === to) {
    const insert = `${delim}${placeholder}${delim}`;
    const anchor = from + count;
    return {
      text: text.slice(0, from) + insert + text.slice(to),
      selection: { anchor, head: anchor + placeholder.length },
    };
  }

  const selected = text.slice(from, to);
  const lead = countLeadingChar(selected, '*');
  const trail = countTrailingChar(selected, '*');
  const selectedWrapped =
    count === 2
      ? lead >= 2 && trail >= 2 && selected.length >= 4
      : lead % 2 === 1 && trail % 2 === 1 && lead + trail <= selected.length && selected.length >= 2;

  if (selectedWrapped) {
    const inner = selected.slice(count, selected.length - count);
    return {
      text: text.slice(0, from) + inner + text.slice(to),
      selection: { anchor: from, head: from + inner.length },
    };
  }

  const beforeStars = countCharsBefore(text, from, '*');
  const afterStars = countCharsAfter(text, to, '*');
  const surroundingWrapped =
    count === 2
      ? beforeStars >= 2 && afterStars >= 2
      : beforeStars % 2 === 1 && afterStars % 2 === 1;

  if (surroundingWrapped) {
    return {
      text: text.slice(0, from - count) + selected + text.slice(to + count),
      selection: { anchor: from - count, head: to - count },
    };
  }

  return {
    text: text.slice(0, from) + delim + selected + delim + text.slice(to),
    selection: { anchor: from + count, head: to + count },
  };
}

function applyInlineCode(text, from, to) {
  if (from === to) {
    const placeholder = 'code';
    const insert = `\`${placeholder}\``;
    return {
      text: text.slice(0, from) + insert + text.slice(to),
      selection: { anchor: from + 1, head: from + 1 + placeholder.length },
    };
  }

  const selected = text.slice(from, to);
  if (
    selected.length >= 2 &&
    selected.startsWith('`') &&
    selected.endsWith('`') &&
    !selected.startsWith('``')
  ) {
    const inner = selected.slice(1, -1);
    return {
      text: text.slice(0, from) + inner + text.slice(to),
      selection: { anchor: from, head: from + inner.length },
    };
  }

  const hasSingleBefore = from >= 1 && text[from - 1] === '`' && text[from - 2] !== '`';
  const hasSingleAfter = to < text.length && text[to] === '`' && text[to + 1] !== '`';
  if (hasSingleBefore && hasSingleAfter) {
    return {
      text: text.slice(0, from - 1) + selected + text.slice(to + 1),
      selection: { anchor: from - 1, head: to - 1 },
    };
  }

  return {
    text: `${text.slice(0, from)}\`${selected}\`${text.slice(to)}`,
    selection: { anchor: from + 1, head: to + 1 },
  };
}

function applyList(text, from, to, kind) {
  const isTask = kind === 'task';
  const prefix = isTask ? '- [ ] ' : '- ';
  const placeholder = isTask ? 'Task item' : 'List item';
  const { lineStart, lineEnd } = getLineBounds(text, from, to);
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');

  if (from === to && lines.length === 1 && lines[0].trim() === '') {
    const indent = lines[0];
    const insert = `${indent}${prefix}${placeholder}`;
    const anchor = lineStart + indent.length + prefix.length;
    return {
      text: text.slice(0, lineStart) + insert + text.slice(lineEnd),
      selection: { anchor, head: anchor + placeholder.length },
    };
  }

  const targetLines = lines.filter((l) => l.trim().length > 0);
  const inspectLines = targetLines.length > 0 ? targetLines : lines;
  const taskRe = /^([ \t]*)[-*+][ \t]+\[[ xX]\][ \t]*/;
  const ulOnlyRe = /^([ \t]*)[-*+][ \t]+(?!\[[ xX]\](?:[ \t]|$))/;
  const anyBulletRe = /^([ \t]*)[-*+][ \t]+/;

  const allActive = isTask
    ? inspectLines.every((l) => taskRe.test(l))
    : inspectLines.every((l) => ulOnlyRe.test(l));

  const nextLines = lines.map((line) => {
    if (allActive) {
      return isTask ? line.replace(taskRe, '$1') : line.replace(anyBulletRe, '$1');
    }
    if (lines.length > 1 && line.trim() === '') {
      return line;
    }
    if (isTask) {
      if (taskRe.test(line)) return line;
      if (anyBulletRe.test(line)) return line.replace(anyBulletRe, '$1- [ ] ');
      return line.replace(/^([ \t]*)/, '$1- [ ] ');
    }
    if (taskRe.test(line)) return line.replace(taskRe, '$1- ');
    if (ulOnlyRe.test(line)) return line;
    return line.replace(/^([ \t]*)/, '$1- ');
  });

  const replaced = nextLines.join('\n');
  const nextText = text.slice(0, lineStart) + replaced + text.slice(lineEnd);

  if (from === to && lines.length === 1) {
    const delta = nextLines[0].length - lines[0].length;
    const pos = Math.max(lineStart, Math.min(nextText.length, from + delta));
    return { text: nextText, selection: { anchor: pos, head: pos } };
  }
  return {
    text: nextText,
    selection: { anchor: lineStart, head: lineStart + replaced.length },
  };
}

function applyCallout(text, from, to) {
  const leadNl = from > 0 && text[from - 1] !== '\n' ? '\n' : '';
  const trailNl = to < text.length && text[to] !== '\n' ? '\n' : '';

  if (from === to) {
    const header = '> [!note] Note\n> ';
    const placeholder = 'Callout text';
    const insert = `${leadNl}${header}${placeholder}${trailNl}`;
    const anchor = from + leadNl.length + header.length;
    return {
      text: text.slice(0, from) + insert + text.slice(to),
      selection: { anchor, head: anchor + placeholder.length },
    };
  }

  const selected = text.slice(from, to);
  const quotedBody = selected
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
  const headerPrefix = '> [!note] ';
  const titlePlaceholder = 'Note';
  const insert = `${leadNl}${headerPrefix}${titlePlaceholder}\n${quotedBody}${trailNl}`;
  const anchor = from + leadNl.length + headerPrefix.length;
  return {
    text: text.slice(0, from) + insert + text.slice(to),
    selection: { anchor, head: anchor + titlePlaceholder.length },
  };
}

function applyCodeBlock(text, from, to) {
  if (from < to) {
    const selected = text.slice(from, to);
    const fencedMatch = selected.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
    if (fencedMatch) {
      const inner = fencedMatch[1];
      return {
        text: text.slice(0, from) + inner + text.slice(to),
        selection: { anchor: from, head: from + inner.length },
      };
    }

    const leadNl = from > 0 && text[from - 1] !== '\n' ? '\n' : '';
    const trailNl = to < text.length && text[to] !== '\n' ? '\n' : '';
    const open = '```\n';
    const close = '\n```';
    const insert = `${leadNl}${open}${selected}${close}${trailNl}`;
    const anchor = from + leadNl.length + open.length;
    return {
      text: text.slice(0, from) + insert + text.slice(to),
      selection: { anchor, head: anchor + selected.length },
    };
  }

  const leadNl = from > 0 && text[from - 1] !== '\n' ? '\n' : '';
  const trailNl = to < text.length && text[to] !== '\n' ? '\n' : '';
  const open = '```\n';
  const placeholder = 'code';
  const close = '\n```';
  const insert = `${leadNl}${open}${placeholder}${close}${trailNl}`;
  const anchor = from + leadNl.length + open.length;
  return {
    text: text.slice(0, from) + insert + text.slice(to),
    selection: { anchor, head: anchor + placeholder.length },
  };
}

function applyWikilink(text, from, to) {
  if (from === to) {
    const placeholder = 'Page Name';
    const insert = `[[${placeholder}]]`;
    return {
      text: text.slice(0, from) + insert + text.slice(to),
      selection: { anchor: from + 2, head: from + 2 + placeholder.length },
    };
  }

  const selected = text.slice(from, to);
  if (selected.length >= 4 && selected.startsWith('[[') && selected.endsWith(']]')) {
    const inner = selected.slice(2, -2);
    return {
      text: text.slice(0, from) + inner + text.slice(to),
      selection: { anchor: from, head: from + inner.length },
    };
  }

  if (from >= 2 && text.slice(from - 2, from) === '[[' && text.slice(to, to + 2) === ']]') {
    return {
      text: text.slice(0, from - 2) + selected + text.slice(to + 2),
      selection: { anchor: from - 2, head: to - 2 },
    };
  }

  return {
    text: `${text.slice(0, from)}[[${selected}]]${text.slice(to)}`,
    selection: { anchor: from + 2, head: to + 2 },
  };
}

/**
 * Compute minimal single-span diff `{ from, to, insert }` between two strings
 * so CodeMirror 6 can dispatch a clean atomic transaction preserving undo/redo.
 */
export function computeMinimalChange(prevText, nextText) {
  const prev = String(prevText ?? '');
  const next = String(nextText ?? '');
  if (prev === next) return null;

  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start += 1;
  }

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }

  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  };
}

/**
 * Apply a Markdown formatting command to `doc` at `{ from, to }`.
 *
 * Supported commands:
 *   h1, h2, h3, bold, italic, code, ul, task, callout, codeblock, wikilink
 *
 * @param {string} doc
 * @param {{ from?: number, to?: number }} range
 * @param {string} cmd
 * @returns {{ text: string, selection: { anchor: number, head: number } }}
 */
export function applyMarkdownFormat(doc, range = {}, cmd = '') {
  const text = String(doc ?? '');
  const rawFrom = clampOffset(range?.from ?? 0, text.length);
  const rawTo = clampOffset(range?.to ?? rawFrom, text.length);
  const from = Math.min(rawFrom, rawTo);
  const to = Math.max(rawFrom, rawTo);
  const command = String(cmd || '').trim().toLowerCase();

  switch (command) {
    case 'h1':
      return applyHeading(text, from, to, 1);
    case 'h2':
      return applyHeading(text, from, to, 2);
    case 'h3':
      return applyHeading(text, from, to, 3);
    case 'bold':
      return applyStarWrap(text, from, to, 2, 'bold text');
    case 'italic':
      return applyStarWrap(text, from, to, 1, 'italic text');
    case 'code':
      return applyInlineCode(text, from, to);
    case 'ul':
      return applyList(text, from, to, 'ul');
    case 'task':
      return applyList(text, from, to, 'task');
    case 'callout':
      return applyCallout(text, from, to);
    case 'codeblock':
      return applyCodeBlock(text, from, to);
    case 'wikilink':
      return applyWikilink(text, from, to);
    default:
      return { text, selection: { anchor: from, head: to } };
  }
}
