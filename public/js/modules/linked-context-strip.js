/**
 * Hybrid Ticket / Agent Chat Linked Context Strip (FEAT-120)
 *
 * Compact strip rendered in ticket and agent chat headers:
 * - Shows directly linked `[[note]]` / `ADR` pills (clickable to open in Knowledge tab)
 * - `+ Link Note` inline popover picker to link any writable vault note to the ticket
 *   (appends the ticket ID to the note's YAML `items: [...]` frontmatter with RFC 9110 `If-Match`)
 * - `Open Graph →` button to dock the item's 2-hop local neighborhood graph into `canvas-sheet.js`
 *   (desktop split > 960px) with automatic compact modal fallback (<= 960px)
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import {
  isReadOnlyKnowledgeZone,
  parseNoteFrontmatterAndBody,
  serializeNoteFrontmatterAndBody,
} from './knowledge-ui.js';

function normalizePath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function isAdrNote(note) {
  const fmType = String(note?.frontmatter?.type || note?.metadata?.type || '')
    .trim()
    .toLowerCase();
  if (fmType === 'adr') return true;
  const p = String(note?.path || '');
  const t = String(note?.title || '');
  return /(?:^|\/)adr[-_ ]/i.test(p) || /^adr[-_ :\d]/i.test(t);
}

/**
 * Determine directly linked notes for a ticket (`FEAT-*` / `BUG-*`) or `AGENT-*` channel.
 */
export function extractLinkedNotesForItem(item, notes = [], graphNodes = [], graphEdges = []) {
  if (!item || !item.id) return [];
  const itemId = String(item.id).trim().toUpperCase();
  const isAgent = item.type === 'agent' || /^AGENT-/i.test(itemId);
  const proj = String(item.project || '').trim();
  const noteByPath = new Map();
  for (const n of Array.isArray(notes) ? notes : []) {
    if (n?.path) noteByPath.set(normalizePath(n.path).toLowerCase(), n);
  }

  const linkedMap = new Map(); // lowerPath -> entry

  const addEntry = (note, source = 'frontmatter') => {
    if (!note?.path) return;
    const norm = normalizePath(note.path);
    const key = norm.toLowerCase();
    if (linkedMap.has(key)) return;
    const base = (norm.split('/').pop() || norm).replace(/\.md$/i, '');
    linkedMap.set(key, {
      path: norm,
      title: String(note.title || base),
      isAdr: isAdrNote(note),
      zone: note.zone || '',
      project: note.project || note.frontmatter?.project || '',
      source,
    });
  };

  if (!isAgent) {
    // 1. Direct graph edges connecting `item:<ID>` and `note:<path>`
    const seedId = `item:${itemId}`;
    const nodeById = new Map((Array.isArray(graphNodes) ? graphNodes : []).map((n) => [n.id, n]));
    for (const e of Array.isArray(graphEdges) ? graphEdges : []) {
      let otherId = '';
      if (e.src_id === seedId && String(e.dst_id || '').startsWith('note:')) {
        otherId = e.dst_id;
      } else if (e.dst_id === seedId && String(e.src_id || '').startsWith('note:')) {
        otherId = e.src_id;
      }
      if (!otherId) continue;
      const p = normalizePath(otherId.slice(5));
      const fullNote = noteByPath.get(p.toLowerCase()) || nodeById.get(otherId) || { path: p };
      addEntry(fullNote, 'graph');
    }

    // 2. Frontmatter `items` array containing itemId
    for (const n of Array.isArray(notes) ? notes : []) {
      const fmItems = n?.frontmatter?.items;
      const arr = Array.isArray(fmItems)
        ? fmItems
        : typeof fmItems === 'string'
          ? fmItems.split(',')
          : [];
      if (arr.some((v) => String(v || '').trim().toUpperCase() === itemId)) {
        addEntry(n, 'frontmatter');
      }
    }
  } else {
    // For Project/Workspace Agent channels, surface project ADRs, MOCs, and key notes
    const candidates = (Array.isArray(notes) ? notes : []).filter((n) => {
      if (!n?.path || /\.(?:base|canvas)$/i.test(n.path)) return false;
      if (isReadOnlyKnowledgeZone(n.zone || n.path) && n.zone !== 'agent') return false;
      if (proj && proj !== 'general') {
        return n.project === proj || n.frontmatter?.project === proj || n.path.startsWith(`projects/${proj}/`);
      }
      return n.zone === 'shared' || isAdrNote(n) || String(n.frontmatter?.type || '').toLowerCase() === 'moc';
    });

    candidates.sort((a, b) => {
      const aAdr = isAdrNote(a) ? 0 : String(a.frontmatter?.type || '').toLowerCase() === 'moc' ? 1 : 2;
      const bAdr = isAdrNote(b) ? 0 : String(b.frontmatter?.type || '').toLowerCase() === 'moc' ? 1 : 2;
      if (aAdr !== bAdr) return aAdr - bAdr;
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });

    for (const n of candidates.slice(0, 6)) {
      addEntry(n, 'project');
    }
  }

  return Array.from(linkedMap.values()).sort((a, b) => {
    if (a.isAdr !== b.isAdr) return a.isAdr ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
}

/**
 * Filter writable human vault notes for the `+ Link Note` picker.
 */
export function buildLinkNoteCandidates(
  notes = [],
  linkedPaths = [],
  { project = '', query = '', limit = 18 } = {}
) {
  const linkedSet = new Set(
    (Array.isArray(linkedPaths) ? linkedPaths : []).map((p) => normalizePath(p).toLowerCase())
  );
  const q = String(query || '').trim().toLowerCase();
  const proj = String(project || '').trim();

  const out = [];
  for (const n of Array.isArray(notes) ? notes : []) {
    if (!n?.path) continue;
    const norm = normalizePath(n.path);
    if (!norm.toLowerCase().endsWith('.md')) continue;
    if (isReadOnlyKnowledgeZone(n.zone || norm)) continue;
    if (linkedSet.has(norm.toLowerCase())) continue;

    const title = String(n.title || (norm.split('/').pop() || norm).replace(/\.md$/i, ''));
    if (q) {
      const hay = `${title} ${norm}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const sameProj = Boolean(proj && proj !== 'general' && (n.project === proj || n.frontmatter?.project === proj));
    out.push({
      path: norm,
      title,
      isAdr: isAdrNote(n),
      project: n.project || n.frontmatter?.project || '',
      sameProj,
    });
  }

  out.sort((a, b) => {
    if (a.sameProj !== b.sameProj) return a.sameProj ? -1 : 1;
    if (a.isAdr !== b.isAdr) return a.isAdr ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return out.slice(0, Math.max(1, Number(limit) || 18));
}

/**
 * Pure helper to add a ticket ID into a markdown note's YAML frontmatter `items` array.
 */
export function addItemIdToNoteFrontmatter(markdown, itemId) {
  const cleanId = String(itemId || '').trim().toUpperCase();
  if (!cleanId) return String(markdown ?? '');
  const { frontmatter, body } = parseNoteFrontmatterAndBody(markdown);
  const existing = Array.isArray(frontmatter.items)
    ? frontmatter.items.map((v) => String(v || '').trim()).filter(Boolean)
    : typeof frontmatter.items === 'string' && frontmatter.items.trim()
      ? frontmatter.items
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      : [];
  if (!existing.some((v) => v.toUpperCase() === cleanId)) {
    existing.push(cleanId);
  }
  const nextFm = { ...frontmatter, items: existing };
  return serializeNoteFrontmatterAndBody(nextFm, body);
}

/**
 * Render the compact Linked Context Strip HTML for ticket and agent chat headers.
 */
export function renderLinkedContextStripHtml({
  item = null,
  linkedNotes = [],
  loading = false,
  linking = false,
  pickerOpen = false,
  pickerQuery = '',
  pickerCandidates = [],
  featureDisabled = false,
} = {}) {
  if (!item || !item.id || featureDisabled) return '';
  const isAgent = item.type === 'agent' || /^AGENT-/i.test(String(item.id));
  const pills = Array.isArray(linkedNotes) ? linkedNotes : [];

  const pillsHtml =
    pills.length > 0
      ? pills
          .slice(0, 8)
          .map((n) => {
            const prefix = n.isAdr ? 'ADR' : '[[';
            const suffix = n.isAdr ? '' : ']]';
            return `
              <button
                type="button"
                class="ctx-note-pill${n.isAdr ? ' is-adr' : ''}"
                data-open-knowledge-note="${escapeHtml(n.path)}"
                title="Open ${escapeHtml(n.path)} in Knowledge"
              >${n.isAdr ? `<span class="ctx-adr-tag">${prefix}</span>` : `<span class="ctx-wiki-bracket" aria-hidden="true">${prefix}</span>`}<span class="ctx-note-label">${escapeHtml(n.title)}</span>${suffix ? `<span class="ctx-wiki-bracket" aria-hidden="true">${suffix}</span>` : ''}</button>
            `;
          })
          .join('')
      : `<span class="ctx-empty muted small">${loading ? 'Loading linked notes…' : 'No linked notes yet'}</span>`;

  const moreCount = pills.length > 8 ? pills.length - 8 : 0;
  const moreHtml =
    moreCount > 0 ? `<span class="ctx-more-pill muted small">+${moreCount} more</span>` : '';

  const pickerHtml = pickerOpen
    ? `
      <div class="ctx-link-popover" data-ctx-popover="1" role="dialog" aria-label="Link vault note">
        <div class="ctx-link-popover-head">
          <input
            type="search"
            class="ctx-link-search"
            data-ctx-picker-search="1"
            value="${escapeHtml(pickerQuery)}"
            placeholder="Filter writable notes…"
            aria-label="Filter notes to link"
          />
          <button type="button" class="icon-btn ctx-popover-close" data-ctx-action="close-picker" aria-label="Close note picker">&times;</button>
        </div>
        <div class="ctx-link-popover-list">
          ${
            pickerCandidates.length === 0
              ? '<div class="muted small ctx-popover-empty">No matching writable notes.</div>'
              : pickerCandidates
                  .map(
                    (c) => `
                      <button
                        type="button"
                        class="ctx-link-option"
                        data-ctx-link-note="${escapeHtml(c.path)}"
                        ${linking ? ' disabled' : ''}
                      >
                        <span class="ctx-link-option-title">${c.isAdr ? '<span class="ctx-adr-tag">ADR</span> ' : ''}${escapeHtml(c.title)}</span>
                        <code class="ctx-link-option-path">${escapeHtml(c.path)}</code>
                      </button>
                    `
                  )
                  .join('')
          }
        </div>
      </div>
    `
    : '';

  return `
    <div class="linked-context-strip" data-linked-context-strip="1" data-ctx-item-id="${escapeHtml(item.id)}">
      <div class="ctx-strip-pills" role="list" aria-label="Linked knowledge notes">
        <span class="ctx-strip-icon" aria-hidden="true">${renderIcon('map', { size: 12 })}</span>
        ${pillsHtml}
        ${moreHtml}
      </div>
      <div class="ctx-strip-actions">
        ${
          !isAgent
            ? `<div class="ctx-picker-anchor">
                <button
                  type="button"
                  class="btn btn-ghost btn-xs ctx-link-btn"
                  data-ctx-action="toggle-picker"
                  aria-expanded="${pickerOpen ? 'true' : 'false'}"
                  title="Link a vault note to ${escapeHtml(item.id)}"
                >+ Link Note</button>
                ${pickerHtml}
              </div>`
            : ''
        }
        <button
          type="button"
          class="btn btn-ghost btn-xs ctx-graph-btn"
          data-ctx-action="open-graph"
          title="Open 2-hop local knowledge graph in side sheet"
        >Open Graph →</button>
      </div>
    </div>
  `;
}

/**
 * Stateful controller for `#chatLinkedContextStrip`.
 */
export function createLinkedContextStripController({
  api,
  getHostEl,
  getKnowledgeNotes = () => [],
  isKnowledgeDisabled = () => false,
  showToast = () => {},
  onOpenNote = () => {},
  onOpenGraph = () => {},
  onNoteLinked = () => {},
} = {}) {
  let activeItem = null;
  let linkedNotes = [];
  let loading = false;
  let linking = false;
  let pickerOpen = false;
  let pickerQuery = '';
  let loadSeq = 0;
  let bound = false;

  function render() {
    const host = getHostEl?.();
    if (!host) return;
    if (!activeItem || isKnowledgeDisabled()) {
      host.classList.add('hidden');
      host.innerHTML = '';
      return;
    }

    const notes = getKnowledgeNotes() || [];
    const candidates = pickerOpen
      ? buildLinkNoteCandidates(
          notes,
          linkedNotes.map((n) => n.path),
          { project: activeItem.project || '', query: pickerQuery }
        )
      : [];

    host.classList.remove('hidden');
    host.innerHTML = renderLinkedContextStripHtml({
      item: activeItem,
      linkedNotes,
      loading,
      linking,
      pickerOpen,
      pickerQuery,
      pickerCandidates: candidates,
      featureDisabled: false,
    });
    bindOnce(host);
  }

  function bindOnce(host) {
    if (bound || !host) return;
    bound = true;

    host.addEventListener('input', (e) => {
      const inp = e.target?.closest?.('[data-ctx-picker-search]');
      if (!inp) return;
      pickerQuery = inp.value;
      render();
      const nextInp = host.querySelector('[data-ctx-picker-search]');
      if (nextInp) {
        nextInp.focus();
        nextInp.setSelectionRange?.(nextInp.value.length, nextInp.value.length);
      }
    });

    host.addEventListener('click', async (e) => {
      const openNoteEl = e.target?.closest?.('[data-open-knowledge-note]');
      if (openNoteEl) {
        pickerOpen = false;
        onOpenNote(openNoteEl.dataset.openKnowledgeNote);
        return;
      }

      const linkNoteEl = e.target?.closest?.('[data-ctx-link-note]');
      if (linkNoteEl && activeItem) {
        await linkNoteToActiveItem(linkNoteEl.dataset.ctxLinkNote);
        return;
      }

      const actionEl = e.target?.closest?.('[data-ctx-action]');
      if (!actionEl) return;
      const act = actionEl.dataset.ctxAction;
      if (act === 'toggle-picker') {
        pickerOpen = !pickerOpen;
        pickerQuery = '';
        render();
        if (pickerOpen) {
          host.querySelector('[data-ctx-picker-search]')?.focus?.();
        }
      } else if (act === 'close-picker') {
        pickerOpen = false;
        render();
      } else if (act === 'open-graph' && activeItem) {
        pickerOpen = false;
        render();
        onOpenGraph(activeItem);
      }
    });
  }

  async function linkNoteToActiveItem(notePath) {
    const targetItem = activeItem;
    if (!targetItem || !notePath || linking) return;
    linking = true;
    render();
    try {
      const res = await api.getKnowledgeNote(notePath);
      const note = res?.note;
      if (!note) throw new Error(`Note "${notePath}" not found.`);
      if (isReadOnlyKnowledgeZone(note.zone || note.path)) {
        throw new Error('Cannot link directly to a read-only _agent/ or _handoff/ note.');
      }
      const updated = addItemIdToNoteFrontmatter(note.body || '', targetItem.id);
      await api.saveKnowledgeNote(
        note.path,
        { content: updated },
        { ifMatch: note.rev_sha ? `"${note.rev_sha}"` : '' }
      );
      if (activeItem?.id === targetItem.id) {
        pickerOpen = false;
        pickerQuery = '';
      }
      showToast(`Linked ${note.path} to ${targetItem.id}`, 'success');
      await onNoteLinked(note.path, targetItem);
      if (activeItem?.id === targetItem.id) {
        await loadForItem(targetItem);
      }
    } catch (err) {
      showToast(err?.message || 'Failed to link note', 'error');
    } finally {
      linking = false;
      render();
    }
  }

  async function loadForItem(item, { preservePicker = false } = {}) {
    const sameItem = Boolean(activeItem && item && activeItem.id === item.id);
    activeItem = item || null;
    if (!preservePicker || !sameItem) {
      pickerOpen = false;
      pickerQuery = '';
    }
    const seq = ++loadSeq;

    if (!activeItem || isKnowledgeDisabled()) {
      linkedNotes = [];
      loading = false;
      render();
      return;
    }

    const notes = getKnowledgeNotes() || [];
    // Instant local match from cached notes first
    linkedNotes = extractLinkedNotesForItem(activeItem, notes);
    const isAgent = activeItem.type === 'agent' || /^AGENT-/i.test(String(activeItem.id));
    loading = !isAgent;
    render();

    if (isAgent) return;

    try {
      const res = await api.queryKnowledge({
        seedIds: `item:${String(activeItem.id).toUpperCase()}`,
        maxDepth: 1,
        maxNodes: 40,
        maxEdges: 80,
      });
      if (seq !== loadSeq) return;
      linkedNotes = extractLinkedNotesForItem(
        activeItem,
        getKnowledgeNotes() || notes,
        res?.nodes || [],
        res?.edges || []
      );
    } catch {
      // Keep local frontmatter matches silently on transient errors
    } finally {
      if (seq === loadSeq) {
        loading = false;
        render();
      }
    }
  }

  return {
    loadForItem,
    render,
    refresh() {
      if (activeItem) return loadForItem(activeItem, { preservePicker: true });
      return Promise.resolve();
    },
    clear() {
      activeItem = null;
      linkedNotes = [];
      pickerOpen = false;
      render();
    },
  };
}
