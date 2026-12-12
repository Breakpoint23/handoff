export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(line) {
  // Protect inline code spans first so formatting inside `...` isn't altered
  const codeSpans = [];
  const withCode = line.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${code}</code>`);
    return `@@INLINECODE_${idx}@@`;
  });

  const formatted = withCode
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );

  return formatted.replace(/@@INLINECODE_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)] || '');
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

export function renderMarkdown(md) {
  if (!md || !md.trim()) return '<p class="muted">No description yet.</p>';

  const escaped = escapeHtml(md).replace(/\r\n/g, '\n');

  // Extract fenced code blocks first
  const codeBlocks = [];
  const withPlaceholders = escaped.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  const lines = withPlaceholders.split('\n');
  const out = [];
  const listStack = []; // Array<{ type: 'ul' | 'ol', indent: number, hasOpenLi: boolean }>
  let inBlockquote = false;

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
    if (inBlockquote) {
      out.push('</blockquote>');
      inBlockquote = false;
    }
  };
  const openList = (type, indent, startNum) => {
    const openTag = type === 'ol' && startNum !== 1 ? `<ol start="${startNum}">` : `<${type}>`;
    out.push(openTag);
    listStack.push({ type, indent, hasOpenLi: false });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('@@CODEBLOCK_')) {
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
        const nextList = nextLine ? parseListLine(nextLine) : null;
        if (!nextList) {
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

    // Blockquote (escaped '>' becomes '&gt;')
    const bq = line.match(/^\s*&gt;\s?(.*)$/);
    if (bq) {
      closeList();
      if (!inBlockquote) {
        out.push('<blockquote>');
        inBlockquote = true;
      }
      out.push(`<p>${renderInline(bq[1])}</p>`);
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

  return out.join('\n').replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || '');
}
