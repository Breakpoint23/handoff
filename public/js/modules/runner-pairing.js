import { escapeHtml } from '../markdown-preview.js';

/**
 * One-Time Runner Pairing Token Web UI module (FEAT-020).
 * Strictly CSP-compliant: zero inline event handlers, zero inline styles.
 */

export function renderPairingResultHtml(result) {
  if (!result || !result.token || !result.commands) return '';

  const ttl = Number(result.ttlMinutes || 15);
  const expiresText = result.pairing?.expires_at
    ? new Date(result.pairing.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  const openModeWarn = result.hasRunnerToken === false
    ? `<div class="sec-alert sec-alert-warn">
         <strong>Heads up:</strong> <code>HANDOFF_RUNNER_TOKEN</code> is not set on this server (local open mode).
         For production VPS deployments, set a strong <code>HANDOFF_RUNNER_TOKEN</code> via <code>handoff setup</code>.
       </div>`
    : '';

  return `
    <div class="pair-result-card">
      <div class="pair-result-head">
        <div>
          <strong>One-Time Pairing Command Ready</strong>
          <div class="muted small">
            Expires in ${ttl} min${expiresText ? ` (${escapeHtml(expiresText)})` : ''} · single-use · shown once
          </div>
        </div>
        <span class="sec-pill sec-pill-ok">Active</span>
      </div>
      ${openModeWarn}

      <div class="pair-cmd-block">
        <div class="pair-cmd-head">
          <span class="pair-cmd-label">1-Line Fresh VPS / Host Install</span>
          <button type="button" class="btn btn-primary btn-xs" data-pair-copy="oneLine">Copy 1-Line Install</button>
        </div>
        <pre class="code-block pair-cmd-pre" id="pairCmdOneLine">${escapeHtml(result.commands.oneLineInstall || '')}</pre>
      </div>

      <div class="pair-cmd-block">
        <div class="pair-cmd-head">
          <span class="pair-cmd-label">Already Cloned Handoff Repo</span>
          <button type="button" class="btn btn-ghost btn-xs" data-pair-copy="existing">Copy Pair Command</button>
        </div>
        <pre class="code-block pair-cmd-pre" id="pairCmdExisting">${escapeHtml(result.commands.existingClonePair || '')}</pre>
      </div>
    </div>
  `;
}

export function formatExpiresIn(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.ceil((ts - nowMs) / 1000);
  if (diffSec <= 0) return 'expired';
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.ceil(diffSec / 60);
  return `in ${mins}m`;
}

export function renderPairingTokensListHtml(
  tokens = [],
  { formatRelative = () => '', nowMs = Date.now() } = {}
) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return '<div class="muted small">No pairing tokens created yet.</div>';
  }

  return `
    <div class="pair-tokens-list">
      ${tokens
        .map((t) => {
          const status = String(t.status || 'expired');
          const pillClass =
            status === 'active'
              ? 'sec-pill sec-pill-ok'
              : status === 'used'
                ? 'sec-pill sec-pill-muted'
                : 'sec-pill sec-pill-warn';
          const statusLabel =
            status === 'active'
              ? 'Active'
              : status === 'used'
                ? 'Used'
                : status === 'revoked'
                  ? 'Revoked'
                  : 'Expired';

          const metaParts = [];
          if (t.token_prefix) metaParts.push(`${t.token_prefix}…`);
          if (t.created_at) metaParts.push(`created ${formatRelative(t.created_at) || t.created_at}`);
          if (status === 'used' && (t.redeemed_by_name || t.redeemed_by_runner_id)) {
            metaParts.push(`paired by ${t.redeemed_by_name || t.redeemed_by_runner_id}`);
          } else if (status === 'active' && t.expires_at) {
            metaParts.push(`expires ${formatExpiresIn(t.expires_at, nowMs)}`);
          }

          return `
            <div class="pair-token-row">
              <div class="pair-token-main">
                <div class="pair-token-title">
                  <strong>${escapeHtml(t.label || 'Unnamed runner')}</strong>
                  <span class="${pillClass}">${statusLabel}</span>
                </div>
                <div class="muted small">${escapeHtml(metaParts.join(' · '))}</div>
              </div>
              <div class="pair-token-actions">
                ${
                  status === 'active'
                    ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-revoke-pairing="${escapeHtml(t.id)}">Revoke</button>`
                    : ''
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

export function createRunnerPairingController({
  api,
  showToast = () => {},
  openModal = () => {},
  formatRelative = () => '',
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  const byId = (id) => (doc ? doc.getElementById(id) : null);
  let lastGenerated = null;

  function setError(message) {
    const el = byId('pairRunnerError');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
  }

  async function loadTokens() {
    const slot = byId('pairTokensListSlot');
    if (slot) slot.innerHTML = '<div class="muted small">Loading recent pairing tokens…</div>';
    try {
      const data = await api.listPairingTokens();
      if (slot) {
        slot.innerHTML = renderPairingTokensListHtml(data.tokens || [], { formatRelative });
        bindListActions();
      }
    } catch (err) {
      if (slot) {
        slot.innerHTML = `<div class="muted small">Failed to load pairing tokens: ${escapeHtml(err.message)}</div>`;
      }
    }
  }

  function bindResultActions() {
    const slot = byId('pairResultSlot');
    if (!slot) return;
    slot.querySelectorAll('[data-pair-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.pairCopy;
        const text =
          kind === 'oneLine'
            ? lastGenerated?.commands?.oneLineInstall || ''
            : lastGenerated?.commands?.existingClonePair || '';
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          showToast('Copied pairing command to clipboard', 'success');
        } catch {
          showToast('Clipboard copy failed — select and copy the command manually.', 'error');
        }
      });
    });
  }

  function bindListActions() {
    const slot = byId('pairTokensListSlot');
    if (!slot) return;
    slot.querySelectorAll('[data-revoke-pairing]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.revokePairing;
        if (!id) return;
        btn.disabled = true;
        try {
          await api.revokePairingToken(id);
          showToast('Pairing token revoked', 'success');
          if (lastGenerated?.pairing?.id === id) {
            lastGenerated = null;
            const resSlot = byId('pairResultSlot');
            if (resSlot) {
              resSlot.innerHTML = '';
              resSlot.classList.add('hidden');
            }
          }
          await loadTokens();
        } catch (err) {
          showToast(err.message || 'Failed to revoke token', 'error');
          btn.disabled = false;
        }
      });
    });
  }

  async function open() {
    setError('');
    openModal('pairRunnerModal');
    await loadTokens();
  }

  function bindEvents() {
    const form = byId('formCreatePairingToken');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError('');
      const submitBtn = byId('btnGeneratePairingToken');
      if (submitBtn) submitBtn.disabled = true;

      try {
        const label = byId('pairRunnerLabel')?.value?.trim() || '';
        const ttlMinutes = Number(byId('pairRunnerTtl')?.value || 15);
        const installService = byId('pairRunnerInstallService')?.checked !== false;

        const res = await api.createPairingToken({
          label,
          runnerName: label,
          ttlMinutes,
          installService,
        });

        lastGenerated = res;
        const resSlot = byId('pairResultSlot');
        if (resSlot) {
          resSlot.innerHTML = renderPairingResultHtml(res);
          resSlot.classList.remove('hidden');
          bindResultActions();
        }
        showToast('One-time pairing token generated', 'success');
        await loadTokens();
      } catch (err) {
        setError(err.message || 'Failed to generate pairing token');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  return {
    open,
    loadTokens,
    bindEvents,
  };
}
