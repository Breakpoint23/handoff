/**
 * QA Functionality Tree Visuals Module (FEAT-103)
 *
 * Pure-ESM, zero-dependency, CSP-safe HTML renderers for:
 * 1. Behavioral Blind-Spots Drawer / Banner (uncovered UI surfaces, routes, CLI/MCP,
 *    shallow catch-all modules, unmapped source files, and 1-click + Cover CTAs).
 * 2. Visual Hierarchy Map (horizontal Domain -> Module -> Feature cards with
 *    verification bars and Inspector/Findings sync).
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';

function isSafeRepoRelPath(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.includes('\0') || /[\r\n]/.test(s)) return false;
  if (s.startsWith('/') || s.startsWith('\\') || s.startsWith('~') || /^[A-Za-z]:/.test(s)) {
    return false;
  }
  const parts = s.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p === '..')) return false;
  const normalized = parts.filter((p) => p !== '' && p !== '.').join('/');
  return Boolean(normalized && normalized.length <= 300);
}

function renderCoverActionButton({ moduleId = '', filePath = '', note = '', fallbackComment = '' }) {
  const cleanMod = String(moduleId || '').trim();
  const cleanPath = isSafeRepoRelPath(filePath) ? filePath.trim() : '';

  if (cleanMod) {
    return `<button type="button" class="btn btn-ghost btn-xs qa-blind-spot-btn" data-qa-cover-module="${escapeHtml(cleanMod)}" ${cleanPath ? `data-qa-cover-path="${escapeHtml(cleanPath)}"` : ''} data-qa-cover-note="${escapeHtml(note)}">${renderIcon('plus', { size: 11 })} Cover</button>`;
  }
  if (cleanPath) {
    return `<button type="button" class="btn btn-ghost btn-xs qa-blind-spot-btn" data-qa-cover-path="${escapeHtml(cleanPath)}" data-qa-cover-note="${escapeHtml(note)}">${renderIcon('plus', { size: 11 })} Cover</button>`;
  }
  const commentText = fallbackComment || note || 'Add missing behavioral coverage to .handoff/qa.json.';
  return `<button type="button" class="btn btn-ghost btn-xs qa-blind-spot-btn" data-qa-prefill-comment="${escapeHtml(commentText)}">${renderIcon('plus', { size: 11 })} Cover</button>`;
}

/**
 * Render the Behavioral Blind-Spots Banner & collapsible Drawer.
 * Returns empty string when completeness telemetry reports zero blind spots.
 */
export function renderBlindSpotsDrawerHtml({
  completeness = null,
  open = false,
  projectSlug = '',
} = {}) {
  if (!completeness || typeof completeness !== 'object') return '';

  const uncoveredUi = Array.isArray(completeness.uncoveredUiSurfaces)
    ? completeness.uncoveredUiSurfaces
    : [];
  const uncoveredRoutes = Array.isArray(completeness.uncoveredRoutes)
    ? completeness.uncoveredRoutes
    : [];
  const uncoveredCliMcp = Array.isArray(completeness.uncoveredCliAndMcp)
    ? completeness.uncoveredCliAndMcp
    : [];
  const shallowModules = Array.isArray(completeness.shallowCatchAllModules)
    ? completeness.shallowCatchAllModules
    : [];
  const unmappedFiles = Array.isArray(completeness.unmappedFiles)
    ? completeness.unmappedFiles
    : [];

  const totals = completeness.totals && typeof completeness.totals === 'object' ? completeness.totals : {};
  const computedCount =
    uncoveredUi.length +
    uncoveredRoutes.length +
    uncoveredCliMcp.length +
    shallowModules.length +
    unmappedFiles.length;
  const blindSpotCount = Number(completeness.blindSpotCount ?? computedCount);
  if (blindSpotCount <= 0 && computedCount <= 0) return '';

  const completenessPct = Number.isFinite(Number(completeness.completenessPct))
    ? Math.max(0, Math.min(100, Math.round(Number(completeness.completenessPct))))
    : 0;

  const uiCount = Number(totals.uncoveredUiSurfaces ?? uncoveredUi.length);
  const routesCount = Number(totals.uncoveredRoutes ?? uncoveredRoutes.length);
  const cliMcpCount = Number(totals.uncoveredCliAndMcp ?? uncoveredCliMcp.length);
  const shallowCount = Number(totals.shallowCatchAllModules ?? shallowModules.length);
  const unmappedCount = Number(totals.unmappedFiles ?? unmappedFiles.length);

  const summaryBits = [];
  if (uiCount > 0) summaryBits.push(`${uiCount} UI surface${uiCount === 1 ? '' : 's'}`);
  if (routesCount > 0) summaryBits.push(`${routesCount} route${routesCount === 1 ? '' : 's'}`);
  if (cliMcpCount > 0) summaryBits.push(`${cliMcpCount} CLI/MCP`);
  if (shallowCount > 0) summaryBits.push(`${shallowCount} shallow module${shallowCount === 1 ? '' : 's'}`);
  if (unmappedCount > 0) summaryBits.push(`${unmappedCount} unmapped file${unmappedCount === 1 ? '' : 's'}`);

  let drawerHtml = '';
  if (open) {
    const sections = [];

    if (shallowModules.length > 0) {
      sections.push(`
        <section class="qa-blind-spot-group">
          <div class="qa-blind-spot-group-head">
            <span class="qa-inspector-heading qa-text-warn">${renderIcon('alert-triangle', { size: 12 })} Shallow / Catch-All Modules (${shallowCount})</span>
          </div>
          <ul class="qa-blind-spot-list">
            ${shallowModules
              .map((m) => {
                const modId = String(m.moduleId || '').trim();
                const name = String(m.name || modId || 'Module');
                const filesCount = Number(m.resolvedFileCount || 0);
                const behCount = Number(m.behaviorCount || 0);
                const uncoveredDirs = Array.isArray(m.uncoveredDirectories) ? m.uncoveredDirectories : [];
                const note = `Deepen shallow catch-all module "${modId}" (${filesCount} files, ${behCount} behaviors${uncoveredDirs.length > 0 ? `; uncovered dirs: ${uncoveredDirs.join(', ')}` : ''}).`;
                return `
                  <li class="qa-blind-spot-item">
                    <div class="qa-blind-spot-item-main">
                      <button type="button" class="qa-blind-spot-link" data-qa-jump-node="${escapeHtml(modId)}">${escapeHtml(name)}</button>
                      <span class="qa-pill qa-pill-warn">${filesCount} files · ${behCount} behaviors</span>
                      ${uncoveredDirs.length > 0 ? `<span class="muted small">Dirs: <code>${escapeHtml(uncoveredDirs.slice(0, 3).join(', '))}</code></span>` : ''}
                    </div>
                    ${renderCoverActionButton({ moduleId: modId, note })}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </section>
      `);
    }

    if (uncoveredUi.length > 0) {
      sections.push(`
        <section class="qa-blind-spot-group">
          <div class="qa-blind-spot-group-head">
            <span class="qa-inspector-heading">${renderIcon('layout-grid', { size: 12 })} Uncovered UI Surfaces (${uiCount})</span>
          </div>
          <ul class="qa-blind-spot-list">
            ${uncoveredUi
              .map((u) => {
                const label = String(u.label || u.id || 'UI Surface');
                const kind = String(u.kind || 'ui');
                const file = String(u.file || '');
                const note = `Add surface="ui" behaviors covering ${kind} "${label}" (${file || u.id || ''}).`;
                return `
                  <li class="qa-blind-spot-item">
                    <div class="qa-blind-spot-item-main">
                      <span class="qa-pill qa-pill-accent">${escapeHtml(kind)}</span>
                      <span class="qa-blind-spot-label">${escapeHtml(label)}</span>
                      ${file ? `<code class="qa-inline-code">${escapeHtml(file)}</code>` : ''}
                    </div>
                    ${renderCoverActionButton({ filePath: file, note })}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </section>
      `);
    }

    if (uncoveredRoutes.length > 0) {
      sections.push(`
        <section class="qa-blind-spot-group">
          <div class="qa-blind-spot-group-head">
            <span class="qa-inspector-heading">${renderIcon('zap', { size: 12 })} Uncovered HTTP Routes (${routesCount})</span>
          </div>
          <ul class="qa-blind-spot-list">
            ${uncoveredRoutes
              .map((r) => {
                const method = String(r.method || 'ANY').toUpperCase();
                const routePath = String(r.path || '');
                const file = String(r.file || '');
                const note = `Add L2/L3 API behavior assertions for ${method} ${routePath}${file ? ` (${file})` : ''}.`;
                return `
                  <li class="qa-blind-spot-item">
                    <div class="qa-blind-spot-item-main">
                      <span class="qa-pill qa-pill-muted">${escapeHtml(method)}</span>
                      <code class="qa-inline-code">${escapeHtml(routePath)}</code>
                      ${file ? `<span class="muted small">${escapeHtml(file)}</span>` : ''}
                    </div>
                    ${renderCoverActionButton({ filePath: file, note })}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </section>
      `);
    }

    if (uncoveredCliMcp.length > 0) {
      sections.push(`
        <section class="qa-blind-spot-group">
          <div class="qa-blind-spot-group-head">
            <span class="qa-inspector-heading">${renderIcon('terminal', { size: 12 })} Uncovered CLI &amp; MCP Surfaces (${cliMcpCount})</span>
          </div>
          <ul class="qa-blind-spot-list">
            ${uncoveredCliMcp
              .map((item) => {
                const kind = String(item.kind || 'cli').toLowerCase();
                const name = String(item.name || '');
                const file = String(item.file || '');
                const note = `Add surface="${kind}" behaviors covering ${kind.toUpperCase()} "${name}"${file ? ` (${file})` : ''}.`;
                return `
                  <li class="qa-blind-spot-item">
                    <div class="qa-blind-spot-item-main">
                      <span class="qa-pill qa-pill-muted">${escapeHtml(kind.toUpperCase())}</span>
                      <code class="qa-inline-code">${escapeHtml(name)}</code>
                      ${file ? `<span class="muted small">${escapeHtml(file)}</span>` : ''}
                    </div>
                    ${renderCoverActionButton({ filePath: file, note })}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </section>
      `);
    }

    if (unmappedFiles.length > 0) {
      sections.push(`
        <section class="qa-blind-spot-group">
          <div class="qa-blind-spot-group-head">
            <span class="qa-inspector-heading">${renderIcon('compass', { size: 12 })} Unmapped Source Files (${unmappedCount})</span>
          </div>
          <ul class="qa-blind-spot-list">
            ${unmappedFiles
              .map((filePath) => {
                const clean = String(filePath || '');
                const note = `Map source file "${clean}" into a domain module with explicit L2/L3 behaviors.`;
                return `
                  <li class="qa-blind-spot-item">
                    <div class="qa-blind-spot-item-main">
                      <code class="qa-inline-code">${escapeHtml(clean)}</code>
                    </div>
                    ${renderCoverActionButton({ filePath: clean, note })}
                  </li>
                `;
              })
              .join('')}
          </ul>
        </section>
      `);
    }

    drawerHtml = `<div class="qa-blind-spots-drawer" data-qa-blind-spots-drawer="true">${sections.join('')}</div>`;
  }

  return `
    <section class="qa-blind-spots-panel" data-qa-blind-spots="true" aria-label="Behavioral Blind Spots">
      <div class="qa-blind-spots-banner">
        <div class="qa-blind-spots-summary">
          <span class="qa-blind-spots-title">${renderIcon('alert-triangle', { size: 14 })} Behavioral Blind Spots (${blindSpotCount})</span>
          <span class="qa-pill ${completenessPct >= 80 ? 'qa-pill-ok' : completenessPct >= 50 ? 'qa-pill-warn' : 'qa-pill-danger'}">Tree Completeness ${completenessPct}%</span>
          ${summaryBits.length > 0 ? `<span class="muted small">${escapeHtml(summaryBits.join(' · '))}</span>` : ''}
        </div>
        <div class="qa-blind-spots-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-qa-toggle-blind-spots="true" aria-expanded="${open ? 'true' : 'false'}">
            ${renderIcon(open ? 'chevron-down' : 'chevron-right', { size: 12 })} ${open ? 'Hide Blind Spots' : 'Inspect Blind Spots'}
          </button>
          <button type="button" class="btn btn-primary btn-xs" data-qa-cover-blind-spots="true" data-qa-project="${escapeHtml(projectSlug)}">
            ${renderIcon('sparkles', { size: 12 })} Cover Blind Spots (PR)
          </button>
        </div>
      </div>
      ${drawerHtml}
    </section>
  `;
}

/**
 * Render zero-dependency HTML/CSS horizontal Domain -> Module -> Feature Visual Hierarchy Map.
 */
export function renderVisualHierarchyMapHtml({
  domainGroups = [],
  selectedNodeId = '',
  qaPluginsEnabled = true,
} = {}) {
  const groups = Array.isArray(domainGroups) ? domainGroups : [];
  if (groups.length === 0) return '';

  return `
    <div class="qa-vmap-root" data-qa-visual-map="true" role="region" aria-label="Visual Hierarchy Map">
      ${groups
        .map((group) => {
          const mods = Array.isArray(group.modules) ? group.modules : [];
          return `
            <section class="qa-vmap-domain" data-qa-domain="${escapeHtml(group.domain)}">
              <div class="qa-vmap-domain-head">
                <span class="qa-vmap-domain-title">${renderIcon('map', { size: 13 })} ${escapeHtml(group.label)}</span>
                <span class="qa-pill qa-pill-muted">${mods.length} module${mods.length === 1 ? '' : 's'}</span>
              </div>
              <div class="qa-vmap-modules-row">
                ${mods
                  .map((mod) => {
                    const modSelected = mod.nodeId === selectedNodeId;
                    const verifiedPct = Number(mod.verifiedPct || 0);
                    const verifiedLabel =
                      mod.verifiedCount > 0 || mod.failingExecutionCount > 0
                        ? `${verifiedPct}% verified`
                        : '0% (Untested)';
                    const barToneClass =
                      mod.failingCount > 0 || mod.failingExecutionCount > 0
                        ? 'is-danger'
                        : verifiedPct > 0
                          ? 'is-ok'
                          : 'is-untested';
                    const features = Array.isArray(mod.children) ? mod.children : [];

                    return `
                      <article class="qa-vmap-module-card ${modSelected ? 'is-selected' : ''}" data-qa-vmap-module="${escapeHtml(mod.id)}">
                        <div class="qa-vmap-module-head" data-qa-select-node="${escapeHtml(mod.nodeId)}">
                          <div class="qa-vmap-module-title-row">
                            <strong class="qa-vmap-module-name">${escapeHtml(mod.name)}</strong>
                            ${mod.surface ? `<span class="qa-pill qa-pill-accent">${escapeHtml(mod.surface)}</span>` : ''}
                          </div>
                          <div class="qa-vmap-module-pills">
                            <span class="qa-pill ${mod.isStale ? 'qa-pill-warn' : 'qa-pill-ok'}">${mod.staleUnknownBase ? 'Unknown Base' : mod.isStale ? 'Stale' : 'Fresh'}</span>
                            ${mod.shallowWarning ? '<span class="qa-pill qa-pill-warn" title="Shallow catch-all module">Shallow</span>' : ''}
                            ${mod.failingCount > 0 ? `<span class="qa-pill qa-pill-danger">${mod.failingCount} failing</span>` : ''}
                          </div>
                          <div class="qa-vmap-health">
                            <span class="qa-vmap-bar" aria-hidden="true"><span class="qa-vmap-bar-fill ${barToneClass}" style="width:${verifiedPct}%"></span></span>
                            <span class="qa-vmap-health-label">${escapeHtml(verifiedLabel)}</span>
                          </div>
                        </div>
                        <div class="qa-vmap-module-actions">
                          <button type="button" class="btn btn-ghost btn-xs" data-qa-deepen-module="${escapeHtml(mod.id)}" title="Deepen this module's behaviors via PR">${renderIcon('sparkles', { size: 11 })} Deepen Module</button>
                          <button type="button" class="btn btn-ghost btn-xs" data-qa-hunt-module="${escapeHtml(mod.id)}" ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('play', { size: 11 })} Hunt</button>
                        </div>
                        <div class="qa-vmap-features">
                          ${
                            features.length > 0
                              ? features
                                  .map((feat) => {
                                    const featSelected = feat.nodeId === selectedNodeId;
                                    const featBehCount = Array.isArray(feat.children) ? feat.children.length : 0;
                                    const featVerified = Number(feat.verifiedCount || 0);
                                    const featAssertions = Number(feat.assertionsCount || 0);
                                    const hasUnit = Boolean(feat.hasUnitTests);
                                    const statusBadge =
                                      feat.failingCount > 0 || feat.failingExecutionCount > 0
                                        ? `<span class="qa-pill qa-pill-danger">✗ Failing</span>`
                                        : featVerified > 0
                                          ? `<span class="qa-pill qa-pill-ok">✓ ${featVerified}/${featAssertions || featBehCount}</span>`
                                          : '<span class="qa-pill qa-pill-muted">○ Untested</span>';
                                    return `
                                      <div class="qa-vmap-feature-card ${featSelected ? 'is-selected' : ''}" data-qa-select-node="${escapeHtml(feat.nodeId)}">
                                        <div class="qa-vmap-feature-top">
                                          <span class="qa-vmap-feature-name">${escapeHtml(feat.name)}</span>
                                          <button type="button" class="btn btn-ghost btn-xs qa-vmap-hunt-feat-btn" data-qa-hunt-feature="${escapeHtml(feat.nodeId)}" ${qaPluginsEnabled ? '' : 'disabled '}title="${qaPluginsEnabled ? 'Run feature-scoped Bug Hunt' : 'QA plugins disabled'}">${renderIcon('play', { size: 10 })} Hunt</button>
                                        </div>
                                        <div class="qa-vmap-feature-meta">
                                          ${statusBadge}
                                          ${hasUnit ? '<span class="qa-pill qa-pill-accent">🧪 Unit</span>' : ''}
                                          <span class="muted small">${featBehCount} behavior${featBehCount === 1 ? '' : 's'}</span>
                                        </div>
                                      </div>
                                    `;
                                  })
                                  .join('')
                              : '<div class="muted small qa-vmap-empty-feat">No features mapped</div>'
                          }
                        </div>
                      </article>
                    `;
                  })
                  .join('')}
              </div>
            </section>
          `;
        })
        .join('')}
    </div>
  `;
}
