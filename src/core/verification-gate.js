/**
 * Runner-Executed Verification Gate (FEAT-114).
 *
 * Security & correctness invariants:
 * - Reads `.handoff/verify.json` strictly from the trusted target branch via
 *   `git show <ref>:.handoff/verify.json` (never from the working tree or ticket HEAD).
 * - Executes declared commands strictly via `execFile(argv[0], argv.slice(1), { shell: false })`
 *   with bounded timeout, buffer, and stdout/stderr tail capture.
 * - Matches `cmd: <id>` entries inside fenced `acceptance` blocks against declared
 *   target-branch command IDs; unmatched IDs are reported as warnings and never executed.
 * - Formats deterministic `"Runner-Executed Verification Evidence"` Markdown for injection
 *   into `buildReviewStagePrompt()`.
 */
import { execFile } from 'node:child_process';
import { VERIFY_MANIFEST_REL_PATH, parseVerifyManifest } from './verify-manifest.js';

const DEFAULT_VERIFY_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_VERIFY_OUTPUT_TAIL_CHARS = 4000;
const GIT_SHOW_TIMEOUT_MS = 10_000;
const GIT_SHOW_MAX_BUFFER_BYTES = 512 * 1024;

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const ACCEPTANCE_CMD_LINE_RE = /^\s*(?:[-*+]\s+)?cmd\s*:\s*([^\s#]+)/i;

/**
 * Validate a git target branch/ref name before passing it to `git show <ref>:<path>`.
 */
export function isSafeGitBranchRef(ref) {
  if (typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (!trimmed || trimmed !== ref || trimmed.length > 256) return false;
  if (trimmed.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  if (
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /[:~^?*[\]\\]/.test(trimmed)
  ) {
    return false;
  }
  return true;
}

/**
 * Extract `cmd: <id>` entries from closed fenced `acceptance` blocks in a ticket body.
 * Linear O(n) single-pass CommonMark fence scan; LF/CRLF safe.
 *
 * @param {string} body
 * @returns {string[]}
 */
export function extractAcceptanceCommandIds(body) {
  const raw = String(body || '');
  if (!raw.trim()) return [];

  const lines = raw.split(/\r?\n/);
  const found = [];
  const seen = new Set();

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inAcceptanceFence = false;
  let pendingBlockIds = [];

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(FENCE_OPEN_RE);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] || '';
        if (marker[0] === '`' && info.includes('`')) {
          continue;
        }
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        const firstToken = info.trim().split(/\s+/)[0]?.toLowerCase() || '';
        inAcceptanceFence = firstToken === 'acceptance';
        pendingBlockIds = [];
      }
      continue;
    }

    const closeMatch = line.match(FENCE_CLOSE_RE);
    if (
      closeMatch &&
      closeMatch[1][0] === fenceChar &&
      closeMatch[1].length >= fenceLen
    ) {
      if (inAcceptanceFence) {
        for (const id of pendingBlockIds) {
          if (!seen.has(id)) {
            seen.add(id);
            found.push(id);
          }
        }
      }
      inFence = false;
      fenceChar = '';
      fenceLen = 0;
      inAcceptanceFence = false;
      pendingBlockIds = [];
      continue;
    }

    if (inAcceptanceFence) {
      const cmdMatch = line.match(ACCEPTANCE_CMD_LINE_RE);
      if (cmdMatch && cmdMatch[1]) {
        const id = cmdMatch[1].trim().replace(/[,;]+$/, '').toLowerCase();
        if (id) pendingBlockIds.push(id);
      }
    }
  }

  return found;
}

/**
 * Bounded tail capture helper so stdout/stderr snippets stay within budget.
 */
export function captureOutputTail(text, maxChars = DEFAULT_VERIFY_OUTPUT_TAIL_CHARS) {
  const raw = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (limit === 0 || !raw) return '';
  if (raw.length <= limit) return raw;
  const omitted = raw.length - limit;
  const marker = `...[truncated ${omitted} leading chars]...\n`;
  if (limit <= marker.length + 16) {
    return raw.slice(raw.length - limit);
  }
  const keep = limit - marker.length;
  return `${marker}${raw.slice(raw.length - keep)}`;
}

/**
 * Default non-shell subprocess runner using `child_process.execFile(..., { shell: false })`.
 */
export function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve) => {
    const safeOptions = {
      ...options,
      shell: false,
      encoding: 'utf8',
    };
    execFile(file, args, safeOptions, (err, stdout, stderr) => {
      const outStr = typeof stdout === 'string' ? stdout : String(stdout || '');
      const errStr = typeof stderr === 'string' ? stderr : String(stderr || '');
      if (!err) {
        resolve({
          ok: true,
          code: 0,
          signal: null,
          timedOut: false,
          stdout: outStr,
          stderr: errStr,
          error: '',
        });
        return;
      }
      const timedOut = Boolean(
        err.code === 'ETIMEDOUT' || (err.killed && Boolean(err.signal))
      );
      const exitCode = typeof err.code === 'number' ? err.code : 1;
      resolve({
        ok: false,
        code: exitCode,
        signal: err.signal || null,
        timedOut,
        stdout: outStr,
        stderr: errStr,
        error: err.message || String(err),
      });
    });
  });
}

async function defaultGitShow({ cwd, ref, relPath, execFileFn = defaultExecFile }) {
  const res = await execFileFn(
    'git',
    ['show', `${ref}:${relPath}`],
    {
      cwd,
      shell: false,
      timeout: GIT_SHOW_TIMEOUT_MS,
      maxBuffer: GIT_SHOW_MAX_BUFFER_BYTES,
      encoding: 'utf8',
    }
  );
  if (res && res.ok) {
    return { ok: true, exists: true, content: String(res.stdout || '') };
  }
  const combinedErr = `${res?.stderr || ''}\n${res?.error || ''}`.trim();
  if (/not a git repository/i.test(combinedErr)) {
    return { ok: false, exists: false, notGitRepo: true, error: combinedErr };
  }
  if (/does not exist in|exists on disk, but not in/i.test(combinedErr)) {
    return { ok: false, exists: false, missingRef: false, error: combinedErr };
  }
  if (/invalid object name|unknown revision|not a valid object name|bad revision/i.test(combinedErr)) {
    return { ok: false, exists: false, missingRef: true, error: combinedErr };
  }
  return { ok: false, exists: false, missingRef: false, error: combinedErr || 'git show failed' };
}

/**
 * Load and validate `.handoff/verify.json` strictly from the target branch ref.
 * Falls back to `origin/<targetBranch>` ONLY if the local `<targetBranch>` ref does not exist.
 * Never reads from the working tree or ticket HEAD.
 */
export async function loadTargetBranchVerifyManifest({
  cwd,
  targetBranch,
  gitShowFn = null,
  execFileFn = defaultExecFile,
} = {}) {
  const cleanBranch = String(targetBranch || '').trim();
  if (!isSafeGitBranchRef(cleanBranch)) {
    return {
      ok: false,
      exists: false,
      ref: '',
      manifest: null,
      errors: [`Invalid target branch ref "${cleanBranch}".`],
      reason: 'invalid_target_branch',
    };
  }
  if (!cwd || typeof cwd !== 'string') {
    return {
      ok: false,
      exists: false,
      ref: '',
      manifest: null,
      errors: ['Repository working directory (cwd) is required.'],
      reason: 'missing_cwd',
    };
  }

  const show =
    typeof gitShowFn === 'function'
      ? gitShowFn
      : (params) => defaultGitShow({ ...params, execFileFn });

  let usedRef = cleanBranch;
  let showRes = await show({
    cwd,
    ref: cleanBranch,
    relPath: VERIFY_MANIFEST_REL_PATH,
  });

  if (
    showRes &&
    !showRes.ok &&
    showRes.missingRef === true &&
    !cleanBranch.startsWith('origin/') &&
    !cleanBranch.startsWith('refs/')
  ) {
    const remoteRef = `origin/${cleanBranch}`;
    const remoteRes = await show({
      cwd,
      ref: remoteRef,
      relPath: VERIFY_MANIFEST_REL_PATH,
    });
    if (remoteRes && (remoteRes.ok || remoteRes.exists)) {
      usedRef = remoteRef;
      showRes = remoteRes;
    } else if (remoteRes && !remoteRes.missingRef) {
      usedRef = remoteRef;
      showRes = remoteRes;
    }
  }

  if (!showRes || !showRes.ok || showRes.exists === false) {
    return {
      ok: false,
      exists: false,
      ref: usedRef,
      manifest: null,
      errors: showRes?.error ? [showRes.error] : [],
      reason: showRes?.notGitRepo
        ? 'not_git_repo'
        : showRes?.missingRef
          ? 'target_branch_missing'
          : 'manifest_absent',
    };
  }

  const parsed = parseVerifyManifest(showRes.content);
  if (!parsed.ok) {
    return {
      ok: false,
      exists: true,
      ref: usedRef,
      manifest: null,
      errors: parsed.errors,
      reason: 'manifest_invalid',
    };
  }

  return {
    ok: true,
    exists: true,
    ref: usedRef,
    manifest: parsed.manifest,
    errors: [],
    reason: '',
  };
}

function formatArgvDisplay(argv) {
  return argv
    .map((part) => (/[\s"'`$\\]/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}

/**
 * Format deterministic Runner-Executed Verification Evidence Markdown for code review prompts.
 */
export function formatVerificationEvidence(
  result,
  { maxTailChars = DEFAULT_VERIFY_OUTPUT_TAIL_CHARS } = {}
) {
  if (!result || typeof result !== 'object') return '';

  const lines = ['### Runner-Executed Verification Evidence'];

  if (result.skipped || result.status === 'skipped') {
    lines.push(
      `- **Status:** \`SKIPPED\``,
      `- **Reason:** ${result.skippedReason || 'Verification gate skipped.'}`
    );
    return lines.join('\n');
  }

  const statusLabel = result.passed ? 'PASS' : 'FAIL';
  const refLabel = result.manifestRef
    ? `${result.manifestRef}:${VERIFY_MANIFEST_REL_PATH}`
    : VERIFY_MANIFEST_REL_PATH;
  lines.push(
    `- **Status:** \`${statusLabel}\` (manifest read strictly from \`${refLabel}\`, executed via \`execFile\` with \`shell: false\`)`
  );

  if (Array.isArray(result.matchedAcceptanceIds) && result.matchedAcceptanceIds.length > 0) {
    lines.push(
      `- **Matched Acceptance \`cmd:\` IDs:** ${result.matchedAcceptanceIds.map((id) => `\`${id}\``).join(', ')}`
    );
  }
  if (Array.isArray(result.unmatchedAcceptanceIds) && result.unmatchedAcceptanceIds.length > 0) {
    lines.push(
      `- **Warning — Undeclared Acceptance \`cmd:\` IDs (not executed):** ${result.unmatchedAcceptanceIds.map((id) => `\`${id}\``).join(', ')}`
    );
  }

  const cmdResults = Array.isArray(result.results) ? result.results : [];
  for (const entry of cmdResults) {
    const verdict = entry.ok ? 'PASS' : entry.timedOut ? 'TIMEOUT' : 'FAIL';
    const cmdText = formatArgvDisplay(Array.isArray(entry.argv) ? entry.argv : []);
    const acceptTag = entry.matchedAcceptance ? ' · acceptance' : '';
    const durTag = Number.isFinite(entry.durationMs) ? ` · ${entry.durationMs}ms` : '';
    lines.push(
      '',
      `#### \`${entry.id}\` — **${verdict}** (exit \`${entry.code}\`${acceptTag}${durTag})`,
      `Command: \`${cmdText}\``
    );

    const stdoutTail = captureOutputTail(entry.stdout || '', maxTailChars).trim();
    const stderrTail = captureOutputTail(entry.stderr || '', maxTailChars).trim();
    const errNote = !entry.ok && entry.error && !stderrTail ? String(entry.error).trim() : '';

    if (stdoutTail) {
      lines.push('', 'stdout tail:', '```text', stdoutTail, '```');
    }
    if (stderrTail) {
      lines.push('', 'stderr tail:', '```text', stderrTail, '```');
    } else if (errNote) {
      lines.push('', `error: ${errNote}`);
    }
  }

  return lines.join('\n');
}

/**
 * Run the target-branch verification gate for a workspace checkout.
 */
export async function runVerificationGate({
  cwd,
  targetBranch = 'main',
  itemBody = '',
  enabled = true,
  disabledReason = '',
  gitShowFn = null,
  execFileFn = defaultExecFile,
  nowFn = () => Date.now(),
  maxBufferBytes = DEFAULT_VERIFY_MAX_BUFFER_BYTES,
  maxOutputTailChars = DEFAULT_VERIFY_OUTPUT_TAIL_CHARS,
} = {}) {
  const startedAt = nowFn();

  if (!enabled) {
    const skippedReason =
      disabledReason || 'Verification gate is disabled by security profile or configuration.';
    return {
      status: 'skipped',
      ok: true,
      passed: false,
      skipped: true,
      skippedReason,
      targetBranch: String(targetBranch || '').trim(),
      manifestRef: '',
      durationMs: Math.max(0, nowFn() - startedAt),
      results: [],
      matchedAcceptanceIds: [],
      unmatchedAcceptanceIds: [],
      evidenceMarkdown: '',
    };
  }

  const loaded = await loadTargetBranchVerifyManifest({
    cwd,
    targetBranch,
    gitShowFn,
    execFileFn,
  });

  if (!loaded.exists) {
    const skippedReason =
      loaded.reason === 'invalid_target_branch'
        ? `Skipped verification gate: ${loaded.errors[0]}`
        : loaded.reason === 'not_git_repo'
          ? `Skipped verification gate: ${cwd} is not a git repository.`
          : `No ${VERIFY_MANIFEST_REL_PATH} found on target branch "${targetBranch}".`;
    return {
      status: 'skipped',
      ok: true,
      passed: false,
      skipped: true,
      skippedReason,
      targetBranch: String(targetBranch || '').trim(),
      manifestRef: loaded.ref || '',
      durationMs: Math.max(0, nowFn() - startedAt),
      results: [],
      matchedAcceptanceIds: [],
      unmatchedAcceptanceIds: [],
      evidenceMarkdown: '',
    };
  }

  if (!loaded.ok || !loaded.manifest) {
    const skippedReason = `Invalid ${VERIFY_MANIFEST_REL_PATH} on target branch "${loaded.ref}": ${loaded.errors.join('; ')}`;
    return {
      status: 'skipped',
      ok: true,
      passed: false,
      skipped: true,
      skippedReason,
      targetBranch: String(targetBranch || '').trim(),
      manifestRef: loaded.ref || '',
      durationMs: Math.max(0, nowFn() - startedAt),
      results: [],
      matchedAcceptanceIds: [],
      unmatchedAcceptanceIds: [],
      evidenceMarkdown: '',
    };
  }

  if (loaded.manifest.commands.length === 0) {
    return {
      status: 'skipped',
      ok: true,
      passed: false,
      skipped: true,
      skippedReason: `${VERIFY_MANIFEST_REL_PATH} on target branch "${loaded.ref}" declares 0 commands.`,
      targetBranch: String(targetBranch || '').trim(),
      manifestRef: loaded.ref,
      durationMs: Math.max(0, nowFn() - startedAt),
      results: [],
      matchedAcceptanceIds: [],
      unmatchedAcceptanceIds: [],
      evidenceMarkdown: '',
    };
  }

  const acceptanceCommandIds = extractAcceptanceCommandIds(itemBody);
  const declaredIds = new Set(loaded.manifest.commands.map((c) => c.id));
  const matchedAcceptanceIds = [];
  const unmatchedAcceptanceIds = [];
  for (const id of acceptanceCommandIds) {
    if (declaredIds.has(id)) {
      matchedAcceptanceIds.push(id);
    } else {
      unmatchedAcceptanceIds.push(id);
    }
  }
  const matchedSet = new Set(matchedAcceptanceIds);

  const results = [];
  for (const cmd of loaded.manifest.commands) {
    const cmdStart = nowFn();
    let execRes;
    try {
      execRes = await execFileFn(cmd.argv[0], cmd.argv.slice(1), {
        cwd,
        shell: false,
        timeout: cmd.timeoutSec * 1000,
        maxBuffer: maxBufferBytes,
        encoding: 'utf8',
      });
    } catch (err) {
      execRes = {
        ok: false,
        code: typeof err?.code === 'number' ? err.code : 1,
        signal: err?.signal || null,
        timedOut: Boolean(err?.code === 'ETIMEDOUT' || (err?.killed && err?.signal)),
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || ''),
        error: err?.message || String(err),
      };
    }

    const durationMs = Math.max(0, nowFn() - cmdStart);
    const ok = Boolean(execRes?.ok);
    const code = ok ? 0 : typeof execRes?.code === 'number' ? execRes.code : 1;

    results.push({
      id: cmd.id,
      argv: [...cmd.argv],
      timeoutSec: cmd.timeoutSec,
      matchedAcceptance: matchedSet.has(cmd.id),
      ok,
      code,
      signal: execRes?.signal || null,
      timedOut: Boolean(execRes?.timedOut),
      durationMs,
      stdout: captureOutputTail(execRes?.stdout || '', maxOutputTailChars),
      stderr: captureOutputTail(execRes?.stderr || '', maxOutputTailChars),
      error: ok ? '' : String(execRes?.error || ''),
    });
  }

  const allPassed = results.every((r) => r.ok);
  const gateResult = {
    status: allPassed ? 'passed' : 'failed',
    ok: allPassed,
    passed: allPassed,
    skipped: false,
    skippedReason: '',
    targetBranch: String(targetBranch || '').trim(),
    manifestRef: loaded.ref,
    durationMs: Math.max(0, nowFn() - startedAt),
    results,
    matchedAcceptanceIds,
    unmatchedAcceptanceIds,
    evidenceMarkdown: '',
  };

  gateResult.evidenceMarkdown = formatVerificationEvidence(gateResult, {
    maxTailChars: maxOutputTailChars,
  });

  return gateResult;
}
