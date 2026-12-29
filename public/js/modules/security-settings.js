import { escapeHtml } from '../markdown-preview.js';
import { renderTerminalAuditHtml } from '../terminal.js';

/**
 * Settings & Two-Factor Authentication (TOTP) Security UI Module.
 * Strictly CSP-compliant: zero inline event handlers, zero inline styles,
 * and safe DOMParser SVG mounting for pure-JS QR codes.
 */

function formatGraceRemaining(seconds) {
  const secs = Math.max(0, Math.floor(Number(seconds) || 0));
  if (secs <= 0) return '0s';
  if (secs < 60) return `${secs}s`;
  const mins = Math.ceil(secs / 60);
  return `${mins}m`;
}

export function renderSecurityStatusSummaryHtml(status) {
  if (!status) {
    return '<p class="muted small">Loading security settings…</p>';
  }

  const authEnabled = Boolean(status.authEnabled);
  const enabled = Boolean(status.enabled);
  const readiness = status.terminalReadiness || {};
  const recoveryCount = Number(status.recoveryCodesRemaining || 0);

  const badgeClass = !authEnabled
    ? 'sec-pill sec-pill-warn'
    : enabled
      ? 'sec-pill sec-pill-ok'
      : 'sec-pill sec-pill-muted';
  const badgeText = !authEnabled
    ? 'Auth Disabled'
    : enabled
      ? '2FA Enabled'
      : '2FA Not Enrolled';

  const items = [
    {
      ok: authEnabled,
      label: 'Server Password Auth',
      detail: authEnabled ? `Active (${escapeHtml(status.username || 'admin')})` : 'Disabled (dev mode)',
    },
    {
      ok: Boolean(readiness.isHttps || !readiness.isProduction),
      label: 'Transport Security (HTTPS)',
      detail: readiness.isHttps
        ? 'HTTPS active'
        : readiness.isProduction
          ? 'HTTPS required in production'
          : 'HTTP (non-production)',
    },
    {
      ok: enabled,
      label: 'TOTP Two-Factor Auth',
      detail: enabled
        ? `Enrolled · ${recoveryCount} recovery code${recoveryCount === 1 ? '' : 's'} left`
        : 'Not enrolled yet',
    },
    {
      ok: Boolean(readiness.ready),
      label: 'Web Terminal Security Gate',
      detail: readiness.ready
        ? `Ready (step-up via ${escapeHtml(readiness.stepUpMethod || 'password')} · ${
            Number(readiness.stepUpGraceMinutes || 0) > 0
              ? `${Number(readiness.stepUpGraceMinutes)}m grace`
              : 'strict every-connect'
          })`
        : escapeHtml(readiness.reason || 'Blocked (fail-closed)'),
    },
  ];

  const secretWarn =
    authEnabled && status.hasPersistentSessionSecret === false
      ? `<div class="sec-alert sec-alert-warn">
           <strong>Heads up:</strong> <code>HANDOFF_SESSION_SECRET</code> is not set in server config.
           Set a persistent secret so encrypted TOTP keys survive server restarts.
         </div>`
      : '';

  return `
    <div class="sec-status-header">
      <div>
        <div class="sec-section-title">Two-Factor Authentication (TOTP)</div>
        <div class="muted small">RFC 6238 authenticator app protection for login &amp; Web Terminal step-up.</div>
      </div>
      <span class="${badgeClass}">${badgeText}</span>
    </div>
    ${secretWarn}
    <div class="sec-checklist">
      ${items
        .map(
          (item) => `
          <div class="sec-check-row">
            <span class="sec-check-dot ${item.ok ? 'is-ok' : 'is-warn'}" aria-hidden="true">${item.ok ? '✓' : '!'}</span>
            <div class="sec-check-body">
              <div class="sec-check-label">${item.label}</div>
              <div class="muted small">${item.detail}</div>
            </div>
          </div>`
        )
        .join('')}
    </div>
  `;
}

export function renderRecoveryCodesHtml(codes = []) {
  if (!Array.isArray(codes) || codes.length === 0) return '';
  return `
    <div class="sec-recovery-box">
      <div class="sec-recovery-head">
        <strong>Save Your Recovery Codes</strong>
        <button type="button" class="btn btn-ghost btn-xs" id="btnCopyRecoveryCodes">Copy All</button>
      </div>
      <p class="muted small">
        These one-time codes are shown only once. Store them in your password manager in case you lose your authenticator device.
      </p>
      <div class="sec-recovery-grid">
        ${codes.map((code) => `<code class="sec-recovery-code">${escapeHtml(code)}</code>`).join('')}
      </div>
    </div>
  `;
}

function mountSafeQrSvg(container, qrSvgString) {
  if (!container) return false;
  container.textContent = '';
  if (!qrSvgString || typeof qrSvgString !== 'string') return false;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(qrSvgString, 'image/svg+xml');
    const svgEl = doc.documentElement;
    if (!svgEl || svgEl.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
      return false;
    }
    // Strip any unexpected script/foreignObject elements defensively
    svgEl.querySelectorAll('script, foreignObject').forEach((el) => el.remove());
    container.appendChild(document.importNode(svgEl, true));
    return true;
  } catch {
    return false;
  }
}

export function createSecuritySettingsController({
  api,
  showToast,
  openModal,
  closeModal,
  onTerminalGraceChanged = null,
}) {
  let latestStatus = null;
  let pendingEnrollment = null;
  let shownRecoveryCodes = [];

  const el = (id) => document.getElementById(id);

  function setError(msg = '') {
    const node = el('settings2faError');
    if (node) node.textContent = msg;
  }

  function renderView() {
    const summaryEl = el('settingsSecuritySummary');
    const enrollStartBox = el('settings2faStartBox');
    const enrollVerifyBox = el('settings2faVerifyBox');
    const manageBox = el('settings2faManageBox');
    const recoverySlot = el('settings2faRecoverySlot');
    const graceCard = el('settingsTerminalGraceCard');
    const graceSelect = el('settingsTerminalGraceSelect');
    const graceBadge = el('settingsTerminalGraceBadge');
    const revokeGraceBtn = el('btnRevokeTerminalGrace');

    if (summaryEl) {
      summaryEl.innerHTML = renderSecurityStatusSummaryHtml(latestStatus);
    }

    const authEnabled = Boolean(latestStatus?.authEnabled);
    const enabled = Boolean(latestStatus?.enabled);

    if (enrollStartBox) {
      enrollStartBox.classList.toggle('hidden', !authEnabled || enabled || Boolean(pendingEnrollment));
    }
    if (enrollVerifyBox) {
      enrollVerifyBox.classList.toggle('hidden', !authEnabled || enabled || !pendingEnrollment);
      if (pendingEnrollment) {
        mountSafeQrSvg(el('settings2faQrSlot'), pendingEnrollment.qrSvg);
        const secretEl = el('settings2faSecretText');
        if (secretEl) secretEl.textContent = pendingEnrollment.secret || '';
      }
    }
    if (manageBox) {
      manageBox.classList.toggle('hidden', !authEnabled || !enabled);
    }
    if (graceCard) {
      const terminalDisabled = latestStatus?.terminalReadiness?.code === 'FEATURE_DISABLED';
      graceCard.classList.toggle('hidden', !authEnabled || terminalDisabled);
      const sec = latestStatus?.terminalSecurity || latestStatus?.terminalReadiness || {};
      const mins = Number.isFinite(Number(sec.stepUpGraceMinutes))
        ? Number(sec.stepUpGraceMinutes)
        : 20;
      const active = Boolean(sec.active ?? sec.stepUpGraceActive);
      const remSecs = Number(sec.remainingSeconds ?? sec.stepUpGraceRemainingSeconds ?? 0);
      if (graceSelect) {
        const valStr = String(mins);
        if (!Array.from(graceSelect.options).some((o) => o.value === valStr)) {
          const opt = document.createElement('option');
          opt.value = valStr;
          opt.textContent = `${mins} minutes (Custom)`;
          graceSelect.appendChild(opt);
        }
        graceSelect.value = valStr;
      }
      if (graceBadge) {
        if (mins <= 0) {
          graceBadge.textContent = 'Strict (0m)';
          graceBadge.className = 'sec-pill sec-pill-muted';
        } else if (active) {
          graceBadge.textContent = `Active · ${formatGraceRemaining(remSecs)} left`;
          graceBadge.className = 'sec-pill sec-pill-ok';
        } else {
          graceBadge.textContent = `${mins}m Grace · Locked`;
          graceBadge.className = 'sec-pill sec-pill-muted';
        }
      }
      if (revokeGraceBtn) {
        revokeGraceBtn.classList.toggle('hidden', !active);
      }
    }
    if (recoverySlot) {
      recoverySlot.innerHTML = renderRecoveryCodesHtml(shownRecoveryCodes);
      recoverySlot.classList.toggle('hidden', shownRecoveryCodes.length === 0);
      const copyBtn = el('btnCopyRecoveryCodes');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(shownRecoveryCodes.join('\n'));
            showToast('Recovery codes copied to clipboard', 'success');
          } catch {
            showToast('Could not access clipboard', 'error');
          }
        });
      }
    }
  }

  async function refreshStatus() {
    setError('');
    try {
      const statusRes = await api.get2faStatus();
      const terminalDisabled = statusRes?.terminalReadiness?.code === 'FEATURE_DISABLED';
      const auditRes =
        !terminalDisabled && typeof api.listTerminalSessions === 'function'
          ? await api.listTerminalSessions({ limit: 10 }).catch(() => ({ sessions: [] }))
          : { sessions: [] };
      latestStatus = statusRes;
      renderView();
      const auditSlot = el('settingsTerminalAuditSlot');
      if (auditSlot) {
        auditSlot.classList.toggle('hidden', terminalDisabled);
        auditSlot.innerHTML = terminalDisabled
          ? ''
          : renderTerminalAuditHtml(auditRes?.sessions || [], { compact: true });
      }
    } catch (err) {
      setError(err.message || 'Failed to load security settings.');
    }
  }

  async function open() {
    pendingEnrollment = null;
    shownRecoveryCodes = [];
    setError('');
    openModal('settingsModal');
    await refreshStatus();
  }

  function bindEvents() {
    el('form2faStart')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError('');
      const pwInput = el('settings2faEnrollPassword');
      const password = pwInput?.value || '';
      try {
        pendingEnrollment = await api.enroll2fa({ password });
        if (pwInput) pwInput.value = '';
        shownRecoveryCodes = [];
        renderView();
        el('settings2faVerifyCode')?.focus();
      } catch (err) {
        setError(err.message || 'Could not start 2FA enrollment.');
      }
    });

    el('btn2faCancelEnroll')?.addEventListener('click', () => {
      pendingEnrollment = null;
      setError('');
      renderView();
    });

    el('btnCopy2faSecret')?.addEventListener('click', async () => {
      const secret = pendingEnrollment?.secret || '';
      if (!secret) return;
      try {
        await navigator.clipboard.writeText(secret);
        showToast('Copied TOTP secret key', 'success');
      } catch {
        showToast('Could not access clipboard', 'error');
      }
    });

    el('form2faVerify')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError('');
      const codeInput = el('settings2faVerifyCode');
      const code = codeInput?.value || '';
      try {
        const res = await api.verify2faEnrollment({ code });
        pendingEnrollment = null;
        if (codeInput) codeInput.value = '';
        shownRecoveryCodes = res.recoveryCodes || [];
        showToast('Two-factor authentication enabled', 'success');
        await refreshStatus();
      } catch (err) {
        setError(err.message || 'Verification failed.');
      }
    });

    el('form2faRegenRecovery')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError('');
      const pwInput = el('settings2faRegenPassword');
      const codeInput = el('settings2faRegenCode');
      try {
        const res = await api.regenerate2faRecoveryCodes({
          password: pwInput?.value || '',
          totpCode: codeInput?.value || '',
        });
        if (pwInput) pwInput.value = '';
        if (codeInput) codeInput.value = '';
        shownRecoveryCodes = res.recoveryCodes || [];
        showToast('Generated new recovery codes', 'success');
        await refreshStatus();
      } catch (err) {
        setError(err.message || 'Could not regenerate recovery codes.');
      }
    });

    el('form2faDisable')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      setError('');
      const pwInput = el('settings2faDisablePassword');
      const codeInput = el('settings2faDisableCode');
      const rawCode = String(codeInput?.value || '').trim();
      const isTotp = /^\d{6}$/.test(rawCode.replace(/[\s-]+/g, ''));
      try {
        await api.disable2fa({
          password: pwInput?.value || '',
          ...(isTotp ? { totpCode: rawCode } : { recoveryCode: rawCode }),
        });
        if (pwInput) pwInput.value = '';
        if (codeInput) codeInput.value = '';
        shownRecoveryCodes = [];
        pendingEnrollment = null;
        showToast('Two-factor authentication disabled', 'info');
        await refreshStatus();
      } catch (err) {
        setError(err.message || 'Could not disable 2FA.');
      }
    });

    el('settingsTerminalGraceSelect')?.addEventListener('change', async (e) => {
      setError('');
      const select = e.currentTarget;
      const minutes = Number(select?.value);
      if (!Number.isFinite(minutes)) return;
      select.disabled = true;
      try {
        const res = await api.updateTerminalSecurity({ stepUpGraceMinutes: minutes });
        onTerminalGraceChanged?.(res);
        showToast(
          minutes === 0
            ? 'Web Terminal set to strict every-connect verification'
            : `Web Terminal step-up grace set to ${minutes} minutes`,
          'success'
        );
        await refreshStatus();
      } catch (err) {
        setError(err.message || 'Could not update terminal grace window.');
      } finally {
        select.disabled = false;
      }
    });

    el('btnRevokeTerminalGrace')?.addEventListener('click', async () => {
      setError('');
      const btn = el('btnRevokeTerminalGrace');
      if (btn) btn.disabled = true;
      try {
        const res = await api.revokeTerminalGrace();
        onTerminalGraceChanged?.(res);
        showToast('Web Terminal step-up session locked', 'info');
        await refreshStatus();
      } catch (err) {
        setError(err.message || 'Could not lock terminal grace session.');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    el('settingsModal')?.addEventListener('click', (e) => {
      if (e.target === el('settingsModal')) closeModal('settingsModal');
    });
  }

  return {
    open,
    refreshStatus,
    bindEvents,
  };
}
