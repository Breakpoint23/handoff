export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderMarkdown(md) {
  if (!md || !md.trim()) return '<p class="muted">No description yet.</p>';

  const escaped = escapeHtml(md).replace(/\r\n/g, '\n');

  // Extract fenced code blocks first
  const codeBlocks = [];
  const withPlaceholders = escaped.replace(/```([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${code.replace(/^\w*\n/, '')}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  const lines = withPlaceholders.split('\n');
  const out = [];
  let inList = false;

  const inline = (line) =>
    line
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(
        /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
      );

  for (const line of lines) {
    if (line.startsWith('@@CODEBLOCK_')) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(line);
      continue;
    }

    const h3 = line.match(/^###\s+(.*)$/);
    const h2 = line.match(/^##\s+(.*)$/);
    const h1 = line.match(/^#\s+(.*)$/);
    const li = line.match(/^[-*]\s+(.*)$/);

    if (h1 || h2 || h3) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      if (h3) out.push(`<h3>${inline(h3[1])}</h3>`);
      else if (h2) out.push(`<h2>${inline(h2[1])}</h2>`);
      else out.push(`<h1>${inline(h1[1])}</h1>`);
    } else if (li) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      const text = li[1]
        .replace(/^\[x\]\s*/i, '☑ ')
        .replace(/^\[\s\]\s*/, '☐ ');
      out.push(`<li>${inline(text)}</li>`);
    } else if (!line.trim()) {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
    } else {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  if (inList) out.push('</ul>');

  return out.join('\n').replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || '');
}
