import { escapeHtml } from './minimal-views.js';
import { renderDiscoveredReposListHtml } from './multi-runner-ui.js';

/**
 * Easy Deployment Phase 2 — Guided First-Run Web Onboarding Screen (FEAT-021).
 * Shown automatically when a fresh Handoff instance has no runners or projects yet.
 * Pure ESM helpers, strictly CSP-compliant (zero inline handlers, zero inline scripts).
 */

export function getOnboardingState({
  runners = [],
  projects = [],
  items = [],
  discoveredUnmapped = [],
  dismissed = false,
} = {}) {
  const runnerList = Array.isArray(runners) ? runners : [];
  const onlineRunners = runnerList.filter((r) => r && r.is_online);
  const userProjects = (Array.isArray(projects) ? projects : []).filter(
    (p) => p && p.slug && p.slug !== 'general'
  );
  const itemList = Array.isArray(items) ? items : [];
  const unmappedList = Array.isArray(discoveredUnmapped) ? discoveredUnmapped : [];

  const hasRunners = runnerList.length > 0;
  const hasOnlineRunner = onlineRunners.length > 0;
  const hasProjects = userProjects.length > 0;
  const hasItems = itemList.length > 0;

  const completedSteps = (hasRunners ? 1 : 0) + (hasProjects ? 1 : 0) + (hasItems ? 1 : 0);
  const shouldShow = !dismissed && !hasItems && (!hasRunners || !hasProjects);

  return {
    shouldShow,
    hasRunners,
    hasOnlineRunner,
    runnersCount: runnerList.length,
    onlineRunnersCount: onlineRunners.length,
    hasProjects,
    projectsCount: userProjects.length,
    hasItems,
    unmappedCount: unmappedList.length,
    completedSteps,
    totalSteps: 3,
  };
}

export function renderOnboardingViewHtml({
  state,
  discoveredUnmapped = [],
  selectedImportKeys = new Set(),
  importing = false,
  workspaceRootsByRunner = {},
} = {}) {
  const s = state || getOnboardingState({});
  const step1Status = s.hasRunners
    ? `<span class="onboarding-step-badge is-done">✓ ${s.onlineRunnersCount}/${s.runnersCount} connected</span>`
    : `<span class="onboarding-step-badge is-next">Step 1 · Required</span>`;

  const step2Status = s.hasProjects
    ? `<span class="onboarding-step-badge is-done">✓ ${s.projectsCount} project${s.projectsCount === 1 ? '' : 's'} ready</span>`
    : s.unmappedCount > 0
      ? `<span class="onboarding-step-badge is-ready">${s.unmappedCount} local repo${s.unmappedCount === 1 ? '' : 's'} found</span>`
      : `<span class="onboarding-step-badge">Step 2</span>`;

  const step3Status = s.hasItems
    ? `<span class="onboarding-step-badge is-done">✓ Active</span>`
    : `<span class="onboarding-step-badge">Step 3</span>`;

  const step2DiscoveryHtml =
    s.hasRunners && discoveredUnmapped.length > 0
      ? `
        <div class="onboarding-discover-box">
          ${renderDiscoveredReposListHtml({
            unmapped: discoveredUnmapped,
            selectedKeys: selectedImportKeys,
            importing,
            compact: true,
            workspaceRootsByRunner,
          })}
        </div>
      `
      : s.hasRunners
        ? `<p class="muted small onboarding-tip">Tip: Configure <code>HANDOFF_WORKSPACE_ROOTS=~/github,~/code</code> on your host runner to auto-discover existing local <code>.git</code> repos for 1-click import.</p>`
        : `<p class="muted small onboarding-tip">Once a runner connects, Handoff automatically scans its workspace roots for local <code>.git</code> repositories and lists them here for 1-click checkbox import.</p>`;

  return `
    <div class="onboarding-screen" id="firstRunOnboarding">
      <div class="onboarding-hero">
        <div class="onboarding-hero-top">
          <div>
            <span class="onboarding-kicker">First-Run Setup · ${s.completedSteps}/${s.totalSteps} Complete</span>
            <h2 class="onboarding-title">Welcome to Handoff v2</h2>
            <p class="muted onboarding-subtitle">
              Connect a host runner where your code &amp; AI CLIs live, import your local git repositories in one click, and start dispatching tasks.
            </p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btnDismissOnboarding">
            Skip to Workspace →
          </button>
        </div>
      </div>

      <div class="onboarding-steps">
        <section class="onboarding-card ${s.hasRunners ? 'is-completed' : 'is-active'}">
          <div class="onboarding-card-head">
            <div class="onboarding-step-num">${s.hasRunners ? '✓' : '1'}</div>
            <div class="onboarding-card-title-wrap">
              <h3>Connect Your Host Runner</h3>
              <p class="muted small">
                Pair a VPS, laptop, or build server using a 1-line pairing command. Multiple runners can connect simultaneously and own different repos.
              </p>
            </div>
            ${step1Status}
          </div>
          <div class="onboarding-card-actions">
            <button type="button" class="btn btn-primary btn-sm" data-onboarding-action="pair-runner">
              + Pair Host Runner
            </button>
            <button type="button" class="btn btn-ghost btn-sm" data-onboarding-action="view-runners">
              Open Runners &amp; Routing
            </button>
          </div>
        </section>

        <section class="onboarding-card ${s.hasProjects ? 'is-completed' : s.hasRunners ? 'is-active' : ''}">
          <div class="onboarding-card-head">
            <div class="onboarding-step-num">${s.hasProjects ? '✓' : '2'}</div>
            <div class="onboarding-card-title-wrap">
              <h3>Import Local Git Repos or Create a Project</h3>
              <p class="muted small">
                Select discovered repositories from any connected runner below for 1-click import, or create/clone a brand new repository.
              </p>
            </div>
            ${step2Status}
          </div>
          ${step2DiscoveryHtml}
          <div class="onboarding-card-actions">
            <button type="button" class="btn ${s.hasRunners && discoveredUnmapped.length === 0 ? 'btn-primary' : 'btn-ghost'} btn-sm" data-onboarding-action="new-project">
              + Create / Clone Project
            </button>
          </div>
        </section>

        <section class="onboarding-card ${s.hasRunners && s.hasProjects ? 'is-active' : ''}">
          <div class="onboarding-card-head">
            <div class="onboarding-step-num">3</div>
            <div class="onboarding-card-title-wrap">
              <h3>Dispatch Your First Agent Task</h3>
              <p class="muted small">
                Log a bug or feature to stream live agent sessions, or chat with the cross-project Workspace Agent. Dispatches route automatically to the runner that owns the repo.
              </p>
            </div>
            ${step3Status}
          </div>
          <div class="onboarding-card-actions">
            <button type="button" class="btn btn-primary btn-sm" data-onboarding-action="new-item">
              + Create First Item
            </button>
            <button type="button" class="btn btn-ghost btn-sm" data-onboarding-action="workspace-agent">
              ✦ Open Workspace Agent
            </button>
          </div>
        </section>
      </div>
    </div>
  `;
}
