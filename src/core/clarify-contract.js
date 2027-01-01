/**
 * Adaptive Clarify Contract ("data, not code"), safety ceilings, secret-solicitation guard,
 * answer validation, reserved-key stripping, and <= 32 KB verbatim Q&A formatter.
 */

export const MAX_QUESTIONS_SAFETY = 25;
export const MAX_ROUNDS_SAFETY = 10;
export const MAX_OPTIONS_SAFETY = 12;
export const MAX_VISUAL_OPTIONS_SAFETY = 6;
export const MAX_UI_PREVIEW_BYTES = 16384; // 16 KB per option
export const MAX_CARD_UI_PREVIEW_BYTES = 98304; // 96 KB total per card
export const MAX_MERMAID_BYTES = 6144; // 6 KB per mermaid diagram
export const MAX_BREADBOARD_PLACES = 8;
export const MAX_CLARIFY_USER_MESSAGE_BYTES = 32768; // 32 KB verbatim Q&A cap

const MAX_SINGLE_ANSWER_CHARS = 8192;
const MAX_PRIOR_QA_BYTES = 24576;

export const RESERVED_CLARIFY_PROPOSAL_KEYS = Object.freeze([
  'clarify',
  'clarify_round',
  'clarifyRound',
  'clarify_spec',
  'clarifySpec',
  'clarify_original_request',
  'clarifyOriginalRequest',
  'clarify_prior_qa',
  'clarifyPriorQa',
  'clarify_answers',
  'clarifyAnswers',
  'clarify_force_plan',
  'clarifyForcePlan',
  'follow_up_action',
  'followUpAction',
]);

const INTERNAL_DISALLOWED_CREATE_KEYS = Object.freeze([
  'clarify_answers',
  'clarifyAnswers',
  'clarify_force_plan',
  'clarifyForcePlan',
  'follow_up_action',
  'followUpAction',
]);

const VALID_QUESTION_KINDS = new Set(['single', 'multi', 'visual', 'text']);
const CLARIFY_MARKER_REGEX =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\*{1,2})?NEEDS CLARIFICATION(?:\*{1,2})?\s*:/i;

const EXPLICIT_SECRET_SOLICITATION_RE =
  /(?:enter|paste|provide|share|supply|give|input|type|send|fill\s+in|tell\s+me|what\s+is|drop|upload)\b[^.?!\n]{0,60}\b(?:your\s+|the\s+)?(?:password|passphrase|passcode|pin\b|api[\s_-]?key|secret[\s_-]?key|private[\s_-]?key|ssh[\s_-]?key|signing[\s_-]?secret|client[\s_-]?secret|webhook[\s_-]?secret|master[\s_-]?key|encryption[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|bearer[\s_-]?token|auth[\s_-]?token|personal\s+access\s+token|\bpat\b|github\s+token|openai\s+key|anthropic\s+key|stripe\s+key|aws[\s_-]?secret|credentials?|connection\s+string|credit\s+card|card\s+number|cvv|ssn|social\s+security|seed\s+phrase|mnemonic)/i;

const POSSESSIVE_SECRET_RE =
  /\b(?:your|the\s+live|the\s+production|actual|real)\s+(?:password|passphrase|api[\s_-]?key|secret[\s_-]?key|private[\s_-]?key|ssh[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|bearer[\s_-]?token|auth[\s_-]?token|client[\s_-]?secret|webhook[\s_-]?secret|signing[\s_-]?secret|credentials?|github\s+token|openai\s+key|anthropic\s+key|stripe\s+key|token|secret)\b/i;

const ALWAYS_FORBIDDEN_SECRET_RE =
  /\b(?:ssn|social\s+security\s+number|credit\s+card\s+number|cvv\b|seed\s+phrase|private[\s_-]?key\s+pem)\b/i;

const SECRET_NOUN_RE =
  /\b(?:password|passphrase|api[\s_-]?key|secret[\s_-]?key|private[\s_-]?key|ssh[\s_-]?key|client[\s_-]?secret|webhook[\s_-]?secret|signing[\s_-]?secret|access[\s_-]?token|refresh[\s_-]?token|bearer[\s_-]?token|auth[\s_-]?token|personal\s+access\s+token|github\s+token|openai\s+key|anthropic\s+key|stripe\s+key|credentials?|credit\s+card|cvv|ssn|social\s+security)\b/i;

const ARCHITECTURAL_FRAMING_RE =
  /\b(?:how\s+should|where\s+should|which\b|should\s+we|strategy|policy|pattern|mechanism|flow|design|store|rotate|manage|support|architecture|prefer|approach|method)\b/i;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Strip reserved clarify and follow-up keys from untrusted proposal payloads.
 * When `preserveInternalClarify` is true (strictly internal runner-api path on Agent plan),
 * retain only creation-time clarify payload fields while still stripping resolution/escalation keys.
 */
export function stripReservedProposalKeys(payload, { preserveInternalClarify = false } = {}) {
  if (!isPlainObject(payload)) return {};
  const out = { ...payload };
  const keysToStrip = preserveInternalClarify
    ? INTERNAL_DISALLOWED_CREATE_KEYS
    : RESERVED_CLARIFY_PROPOSAL_KEYS;
  for (const key of keysToStrip) {
    delete out[key];
  }
  if (!preserveInternalClarify && isPlainObject(out.metadata)) {
    const cleanMeta = { ...out.metadata };
    let mutated = false;
    for (const key of RESERVED_CLARIFY_PROPOSAL_KEYS) {
      if (Object.prototype.hasOwnProperty.call(cleanMeta, key)) {
        delete cleanMeta[key];
        mutated = true;
      }
    }
    if (mutated) {
      out.metadata = cleanMeta;
    }
  }
  return out;
}

/**
 * Strip unsafe tags (<script>, CSP <meta>, <base>) from static ui-preview HTML.
 * Mirrors public/js/modules/visual-preview.js sanitization.
 */
export function stripUnsafeUiTags(html) {
  return String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '');
}

/**
 * Check whether a clarify question prompt appears to solicit secrets or credentials in-band.
 */
function isSecretSolicitationText(text, { kind = '' } = {}) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (EXPLICIT_SECRET_SOLICITATION_RE.test(s)) return true;
  if (POSSESSIVE_SECRET_RE.test(s)) return true;
  if (ALWAYS_FORBIDDEN_SECRET_RE.test(s)) return true;
  if (kind === 'text' && SECRET_NOUN_RE.test(s) && !ARCHITECTURAL_FRAMING_RE.test(s)) {
    return true;
  }
  return false;
}

/**
 * UTF-8 safe byte truncation helper (never splits multi-byte code points).
 */
function truncateUtf8Bytes(str, maxBytes, suffix = '…') {
  const s = String(str ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;

  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) {
    return Buffer.byteLength(suffix, 'utf8') <= maxBytes ? suffix : '';
  }

  let out = '';
  let used = 0;
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

function extractClarifyFence(textAfterMarker) {
  const lines = String(textAfterMarker || '').split(/\r?\n/);
  let openIndex = -1;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const openMatch = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*clarify(?:\s+.*)?$/i);
    if (openMatch) {
      openIndex = i;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      break;
    }
  }
  if (openIndex === -1) return null;

  const closeRe = new RegExp(`^\\s{0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
  let closeIndex = -1;
  for (let i = openIndex + 1; i < lines.length; i += 1) {
    if (closeRe.test(lines[i])) {
      closeIndex = i;
      break;
    }
  }
  const bodyLines = closeIndex === -1 ? lines.slice(openIndex + 1) : lines.slice(openIndex + 1, closeIndex);
  return {
    content: bodyLines.join('\n').trim(),
    startLine: openIndex,
    endLine: closeIndex === -1 ? lines.length - 1 : closeIndex,
    closed: closeIndex !== -1,
  };
}

function normalizeStringList(raw, { maxItems = 16, maxLen = 200 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= maxItems) break;
    const s = String(entry ?? '').trim();
    if (s) out.push(s.slice(0, maxLen));
  }
  return out;
}

function normalizeBreadboard(rawVisual) {
  const rawPlaces = Array.isArray(rawVisual.places)
    ? rawVisual.places
    : Array.isArray(rawVisual.data?.places)
      ? rawVisual.data.places
      : null;
  if (!rawPlaces || rawPlaces.length === 0) {
    return { ok: false, reason: 'breadboard visual requires a non-empty places array' };
  }
  if (rawPlaces.length > MAX_BREADBOARD_PLACES) {
    return {
      ok: false,
      reason: `breadboard exceeds MAX_BREADBOARD_PLACES (${rawPlaces.length} > ${MAX_BREADBOARD_PLACES})`,
    };
  }
  const places = [];
  for (const rawPlace of rawPlaces) {
    if (!isPlainObject(rawPlace)) {
      return { ok: false, reason: 'breadboard place must be an object' };
    }
    const name = String(rawPlace.name || '').trim();
    if (!name) {
      return { ok: false, reason: 'breadboard place requires a non-empty name' };
    }
    const inputs = normalizeStringList(rawPlace.inputs);
    const outputs = normalizeStringList(rawPlace.outputs);
    const actions = [];
    if (Array.isArray(rawPlace.actions)) {
      for (const act of rawPlace.actions) {
        if (!isPlainObject(act)) continue;
        const label = String(act.label || '').trim();
        if (!label) continue;
        const to = String(act.to || '').trim();
        actions.push({ label: label.slice(0, 160), to: to.slice(0, 160) });
      }
    }
    places.push({
      name: name.slice(0, 160),
      inputs,
      outputs,
      actions,
    });
  }
  return {
    ok: true,
    visual: {
      format: 'breadboard',
      places,
    },
  };
}

function normalizeVisualPayload(rawVisual, budgetState) {
  if (!isPlainObject(rawVisual)) {
    return { ok: false, reason: 'missing visual object' };
  }
  const format = String(rawVisual.format || rawVisual.type || '').trim().toLowerCase();
  if (format === 'breadboard') {
    return normalizeBreadboard(rawVisual);
  }
  if (format === 'ui-preview') {
    const rawHtml = rawVisual.html ?? rawVisual.code ?? rawVisual.content ?? '';
    if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
      return { ok: false, reason: 'ui-preview requires non-empty HTML string' };
    }
    if (Buffer.byteLength(rawHtml, 'utf8') > MAX_CARD_UI_PREVIEW_BYTES * 2) {
      return { ok: false, reason: 'ui-preview raw payload exceeds safety ceiling' };
    }
    const sanitized = stripUnsafeUiTags(rawHtml);
    if (!sanitized.trim()) {
      return { ok: false, reason: 'ui-preview empty after tag sanitization' };
    }
    const bytes = Buffer.byteLength(sanitized, 'utf8');
    if (bytes > MAX_UI_PREVIEW_BYTES) {
      return {
        ok: false,
        reason: `ui-preview exceeds ${MAX_UI_PREVIEW_BYTES} bytes (${bytes} bytes)`,
      };
    }
    if (budgetState.uiPreviewBytes + bytes > MAX_CARD_UI_PREVIEW_BYTES) {
      return {
        ok: false,
        reason: `card total ui-preview exceeds ${MAX_CARD_UI_PREVIEW_BYTES} bytes`,
      };
    }
    budgetState.uiPreviewBytes += bytes;
    return {
      ok: true,
      visual: {
        format: 'ui-preview',
        html: sanitized,
        bytes,
      },
    };
  }
  if (format === 'mermaid') {
    const rawCode = rawVisual.code ?? rawVisual.mermaid ?? rawVisual.content ?? '';
    if (typeof rawCode !== 'string' || !rawCode.trim()) {
      return { ok: false, reason: 'mermaid visual requires non-empty code string' };
    }
    const code = rawCode.trim();
    const bytes = Buffer.byteLength(code, 'utf8');
    if (bytes > MAX_MERMAID_BYTES) {
      return {
        ok: false,
        reason: `mermaid diagram exceeds ${MAX_MERMAID_BYTES} bytes (${bytes} bytes)`,
      };
    }
    return {
      ok: true,
      visual: {
        format: 'mermaid',
        code,
        bytes,
      },
    };
  }
  return { ok: false, reason: `unsupported visual format "${format || '(empty)'}"` };
}

function normalizeOptions(rawOptions, { kind, warnings, questionId, budgetState }) {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return [];
  const cap = kind === 'visual' ? MAX_VISUAL_OPTIONS_SAFETY : MAX_OPTIONS_SAFETY;
  let list = rawOptions;
  if (rawOptions.length > cap) {
    warnings.push(`Question "${questionId}": truncated options from ${rawOptions.length} to ${cap}.`);
    list = rawOptions.slice(0, cap);
  }

  const seenIds = new Set();
  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const rawOpt = list[i];
    let id = '';
    let label = '';
    let description = '';
    let rawVisual = null;

    if (typeof rawOpt === 'string') {
      label = rawOpt.trim();
      id = `opt_${i + 1}`;
    } else if (isPlainObject(rawOpt)) {
      id = String(rawOpt.id || '').trim() || `opt_${i + 1}`;
      label = String(rawOpt.label || rawOpt.title || rawOpt.name || rawOpt.id || '').trim();
      description = String(rawOpt.description || rawOpt.summary || rawOpt.detail || '').trim();
      rawVisual = rawOpt.visual ?? null;
    } else {
      continue;
    }
    if (!label) continue;

    let uniqueId = id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${id}_${suffix}`;
      suffix += 1;
    }
    seenIds.add(uniqueId);

    const opt = {
      id: uniqueId,
      label: label.slice(0, 240),
      description: description.slice(0, 600),
    };

    if (kind === 'visual') {
      const vRes = normalizeVisualPayload(rawVisual, budgetState);
      if (vRes.ok) {
        opt.visual = vRes.visual;
      } else {
        opt.visual = null;
        opt.downgraded = true;
        opt.downgradeReason = vRes.reason;
        warnings.push(
          `Question "${questionId}" option "${uniqueId}" downgraded to text card (${vRes.reason}).`
        );
      }
    }

    normalized.push(opt);
  }
  return normalized;
}

function normalizeRecommended(rawRec, kind, options) {
  const validOptionIds = new Set(options.map((o) => o.id));
  if (kind === 'multi') {
    if (Array.isArray(rawRec)) {
      return [...new Set(rawRec.map((v) => String(v || '').trim()).filter((id) => validOptionIds.has(id)))];
    }
    if (typeof rawRec === 'string' && validOptionIds.has(rawRec.trim())) {
      return [rawRec.trim()];
    }
    return [];
  }
  if (kind === 'single' || kind === 'visual') {
    const rec = String(rawRec || '').trim();
    return validOptionIds.has(rec) ? rec : '';
  }
  return typeof rawRec === 'string' ? rawRec.trim().slice(0, 400) : '';
}

function parseFallbackProseQuestions(textAfterMarker, fenceInfo, warnings) {
  const lines = String(textAfterMarker || '').split(/\r?\n/);
  const filteredLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (fenceInfo && i >= fenceInfo.startLine && i <= fenceInfo.endLine) continue;
    filteredLines.push(lines[i]);
  }

  // Strip the leading "NEEDS CLARIFICATION:" prefix from the first line if present
  if (filteredLines.length > 0) {
    filteredLines[0] = filteredLines[0].replace(
      /^\s*(?:#{1,4}\s*)?(?:\*{1,2})?NEEDS CLARIFICATION(?:\*{1,2})?\s*:\s*/i,
      ''
    );
  }

  const questions = [];
  let secretRejectedCount = 0;
  for (const rawLine of filteredLines) {
    if (questions.length >= MAX_QUESTIONS_SAFETY) break;
    const listMatch = rawLine.match(/^\s*(?:\d+[.)]|[-*•])\s+(.+?)\s*$/);
    if (!listMatch) continue;
    const prompt = listMatch[1].trim();
    if (!prompt) continue;
    if (isSecretSolicitationText(prompt, { kind: 'text' })) {
      secretRejectedCount += 1;
      warnings.push('Removed fallback clarification question because it solicited a secret.');
      continue;
    }
    questions.push({
      id: `q${questions.length + 1}`,
      group: '',
      kind: 'text',
      prompt: prompt.slice(0, 600),
      why: '',
      recommended: '',
      allowCustom: true,
      options: [],
    });
  }

  if (questions.length === 0) {
    const prose = filteredLines
      .map((l) => l.trim())
      .filter((l) => l && !/^```|^~~~/.test(l))
      .join(' ')
      .trim();
    if (prose) {
      if (isSecretSolicitationText(prose, { kind: 'text' })) {
        secretRejectedCount += 1;
        warnings.push('Removed fallback clarification prompt because it solicited a secret.');
      } else {
        questions.push({
          id: 'q1',
          group: '',
          kind: 'text',
          prompt: prose.slice(0, 600),
          why: '',
          recommended: '',
          allowCustom: true,
          options: [],
        });
      }
    }
  }

  return { questions, secretRejectedCount };
}

/**
 * Detect `NEEDS CLARIFICATION:` and parse/validate the fenced `clarify` JSON block
 * with high DoS/OOM safety ceilings, secret-solicitation rejection, and graceful fallbacks.
 * Returns `null` if no `NEEDS CLARIFICATION:` marker is present.
 */
export function detectAndParseClarify(text, { round = 1 } = {}) {
  const raw = String(text || '');
  const markerMatch = raw.match(CLARIFY_MARKER_REGEX);
  if (!markerMatch) return null;

  const effectiveRound = Math.max(1, Math.floor(Number(round) || 1));
  const afterMarker = raw.slice(markerMatch.index || 0);
  const fence = extractClarifyFence(afterMarker);
  const warnings = [];
  const budgetState = { uiPreviewBytes: 0 };

  let parsedJson = null;
  let jsonParseFailed = false;
  if (fence && fence.content) {
    try {
      const parsed = JSON.parse(fence.content);
      if (isPlainObject(parsed)) {
        parsedJson = parsed;
      } else {
        jsonParseFailed = true;
        warnings.push('Clarify fenced JSON must be an object; falling back to text questions.');
      }
    } catch (err) {
      jsonParseFailed = true;
      warnings.push(`Malformed clarify JSON (${err.message}); falling back to text questions.`);
    }
  } else {
    warnings.push('Missing fenced clarify JSON block; falling back to text questions.');
  }

  let questions = [];
  let secretRejectedCount = 0;
  let fallback = false;

  if (parsedJson && Array.isArray(parsedJson.questions)) {
    let rawQuestions = parsedJson.questions;
    if (rawQuestions.length > MAX_QUESTIONS_SAFETY) {
      warnings.push(
        `Truncated clarify questions from ${rawQuestions.length} to ${MAX_QUESTIONS_SAFETY}.`
      );
      rawQuestions = rawQuestions.slice(0, MAX_QUESTIONS_SAFETY);
    }

    const seenQIds = new Set();
    for (let i = 0; i < rawQuestions.length; i += 1) {
      const rq = rawQuestions[i];
      if (!isPlainObject(rq)) continue;
      const prompt = String(rq.prompt || rq.question || '').trim();
      if (!prompt) continue;

      const rawKind = String(rq.kind || rq.type || 'text').trim().toLowerCase();
      let kind = VALID_QUESTION_KINDS.has(rawKind) ? rawKind : 'text';
      const why = String(rq.why || rq.rationale || '').trim();

      if (
        isSecretSolicitationText(prompt, { kind }) ||
        (why && isSecretSolicitationText(why, { kind }))
      ) {
        secretRejectedCount += 1;
        warnings.push(
          `Rejected question "${String(rq.id || `q${i + 1}`)}" because it appears to solicit a secret or credential.`
        );
        continue;
      }

      const baseId = String(rq.id || '').trim() || `q${i + 1}`;
      let qId = baseId;
      let suffix = 2;
      while (seenQIds.has(qId)) {
        qId = `${baseId}_${suffix}`;
        suffix += 1;
      }
      seenQIds.add(qId);

      const group = String(rq.group || '').trim().slice(0, 120);
      let options = [];
      if (kind !== 'text') {
        options = normalizeOptions(rq.options, {
          kind,
          warnings,
          questionId: qId,
          budgetState,
        });
        if (options.length === 0) {
          warnings.push(`Question "${qId}" had no valid options; downgraded to kind="text".`);
          kind = 'text';
        }
      }

      const recommended = normalizeRecommended(rq.recommended, kind, options);
      const allowCustom = rq.allowCustom !== undefined ? Boolean(rq.allowCustom) : true;

      questions.push({
        id: qId,
        group,
        kind,
        prompt: prompt.slice(0, 1000),
        why: why.slice(0, 600),
        recommended,
        allowCustom,
        options,
      });
    }
  }

  // Fallback to prose bullets/numbered lines if JSON was missing/malformed or had no questions
  // (but NEVER bypass secret filtering if all JSON questions were dropped solely as secrets)
  if (questions.length === 0 && (jsonParseFailed || !parsedJson || secretRejectedCount === 0)) {
    const fb = parseFallbackProseQuestions(afterMarker, fence, warnings);
    questions = fb.questions;
    secretRejectedCount += fb.secretRejectedCount;
    fallback = questions.length > 0;
  }

  if (questions.length === 0) {
    return {
      detected: true,
      valid: false,
      reason: secretRejectedCount > 0 ? 'secret_solicitation' : 'no_valid_questions',
      round: effectiveRound,
      spec: null,
      fallback: false,
      warnings,
    };
  }

  return {
    detected: true,
    valid: true,
    round: effectiveRound,
    spec: {
      round: effectiveRound,
      questions,
    },
    fallback,
    warnings,
  };
}

/**
 * Validate user-submitted `clarifyAnswers` against a clarify spec.
 * Returns `{ ok: true, normalized }` or `{ ok: false, error }`.
 */
export function validateClarifyAnswers(spec, answers, { allowEmpty = false } = {}) {
  const questions = Array.isArray(spec?.questions) ? spec.questions : [];
  const questionMap = new Map(questions.map((q) => [String(q.id), q]));

  if (answers === undefined || answers === null) {
    if (allowEmpty || questions.length === 0) {
      return { ok: true, normalized: {} };
    }
    return {
      ok: false,
      error:
        'clarifyAnswers is required when approving a clarify card (or pass stopClarifying: true).',
    };
  }

  if (!isPlainObject(answers)) {
    return {
      ok: false,
      error: 'clarifyAnswers must be a JSON object keyed by question id.',
    };
  }

  const normalized = {};
  let answeredCount = 0;

  for (const [qId, rawVal] of Object.entries(answers)) {
    const q = questionMap.get(qId);
    if (!q) {
      return {
        ok: false,
        error: `Unknown clarify question id "${qId}".`,
      };
    }

    const validOptionIds = new Set(
      (Array.isArray(q.options) ? q.options : []).map((o) => String(o.id))
    );

    if (q.kind === 'single' || q.kind === 'visual') {
      let optionId = '';
      let customText = '';
      if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (trimmed.length > MAX_SINGLE_ANSWER_CHARS) {
          return { ok: false, error: `Answer for "${qId}" exceeds maximum length.` };
        }
        if (trimmed) {
          if (validOptionIds.has(trimmed)) {
            optionId = trimmed;
          } else if (q.allowCustom !== false) {
            customText = trimmed;
          } else {
            return {
              ok: false,
              error: `Invalid option "${trimmed}" for question "${qId}" (custom answers disabled).`,
            };
          }
        }
      } else if (isPlainObject(rawVal)) {
        const rawOpt =
          rawVal.optionId !== undefined
            ? rawVal.optionId
            : rawVal.selected !== undefined
              ? rawVal.selected
              : '';
        const rawCustom =
          rawVal.customText !== undefined
            ? rawVal.customText
            : rawVal.custom !== undefined
              ? rawVal.custom
              : '';
        if (rawOpt !== '' && rawOpt !== null && typeof rawOpt !== 'string') {
          return { ok: false, error: `optionId for "${qId}" must be a string.` };
        }
        if (rawCustom !== '' && rawCustom !== null && typeof rawCustom !== 'string') {
          return { ok: false, error: `customText for "${qId}" must be a string.` };
        }
        optionId = String(rawOpt || '').trim();
        customText = String(rawCustom || '').trim();
        if (customText.length > MAX_SINGLE_ANSWER_CHARS) {
          return { ok: false, error: `Custom answer for "${qId}" exceeds maximum length.` };
        }
        if (optionId && !validOptionIds.has(optionId)) {
          return {
            ok: false,
            error: `Invalid optionId "${optionId}" for question "${qId}".`,
          };
        }
        if (customText && q.allowCustom === false) {
          return {
            ok: false,
            error: `Custom text is not allowed for question "${qId}".`,
          };
        }
      } else {
        return {
          ok: false,
          error: `Answer for "${qId}" (${q.kind}) must be a string or { optionId, customText } object.`,
        };
      }

      if (optionId || customText) {
        answeredCount += 1;
        normalized[qId] = {
          kind: q.kind,
          ...(optionId ? { optionId } : {}),
          ...(customText ? { customText } : {}),
        };
      }
    } else if (q.kind === 'multi') {
      let optionIds = [];
      let customText = '';
      if (Array.isArray(rawVal)) {
        for (const item of rawVal) {
          if (typeof item !== 'string') {
            return { ok: false, error: `All selected options for "${qId}" must be strings.` };
          }
          const trimmed = item.trim();
          if (!trimmed) continue;
          if (!validOptionIds.has(trimmed)) {
            return { ok: false, error: `Invalid option "${trimmed}" for multi question "${qId}".` };
          }
          if (!optionIds.includes(trimmed)) optionIds.push(trimmed);
        }
      } else if (isPlainObject(rawVal)) {
        const rawList =
          rawVal.optionIds !== undefined
            ? rawVal.optionIds
            : rawVal.selected !== undefined
              ? rawVal.selected
              : [];
        if (rawList !== undefined && rawList !== null && !Array.isArray(rawList)) {
          return { ok: false, error: `optionIds for "${qId}" must be an array of strings.` };
        }
        for (const item of rawList || []) {
          if (typeof item !== 'string') {
            return { ok: false, error: `All selected options for "${qId}" must be strings.` };
          }
          const trimmed = item.trim();
          if (!trimmed) continue;
          if (!validOptionIds.has(trimmed)) {
            return { ok: false, error: `Invalid option "${trimmed}" for multi question "${qId}".` };
          }
          if (!optionIds.includes(trimmed)) optionIds.push(trimmed);
        }
        const rawCustom =
          rawVal.customText !== undefined
            ? rawVal.customText
            : rawVal.custom !== undefined
              ? rawVal.custom
              : '';
        if (rawCustom !== '' && rawCustom !== null && typeof rawCustom !== 'string') {
          return { ok: false, error: `customText for "${qId}" must be a string.` };
        }
        customText = String(rawCustom || '').trim();
        if (customText.length > MAX_SINGLE_ANSWER_CHARS) {
          return { ok: false, error: `Custom answer for "${qId}" exceeds maximum length.` };
        }
        if (customText && q.allowCustom === false) {
          return { ok: false, error: `Custom text is not allowed for question "${qId}".` };
        }
      } else {
        return {
          ok: false,
          error: `Answer for "${qId}" (multi) must be an array of option IDs or { optionIds, customText }.`,
        };
      }

      if (optionIds.length > 0 || customText) {
        answeredCount += 1;
        normalized[qId] = {
          kind: 'multi',
          optionIds,
          ...(customText ? { customText } : {}),
        };
      }
    } else {
      // kind === 'text'
      let textVal = '';
      if (typeof rawVal === 'string') {
        textVal = rawVal.trim();
      } else if (isPlainObject(rawVal)) {
        const candidate =
          rawVal.text !== undefined
            ? rawVal.text
            : rawVal.value !== undefined
              ? rawVal.value
              : rawVal.customText !== undefined
                ? rawVal.customText
                : '';
        if (candidate !== '' && candidate !== null && typeof candidate !== 'string') {
          return { ok: false, error: `Text answer for "${qId}" must be a string.` };
        }
        textVal = String(candidate || '').trim();
      } else {
        return {
          ok: false,
          error: `Answer for "${qId}" (text) must be a string or { text } object.`,
        };
      }
      if (textVal.length > MAX_SINGLE_ANSWER_CHARS) {
        return { ok: false, error: `Text answer for "${qId}" exceeds maximum length.` };
      }
      if (textVal) {
        answeredCount += 1;
        normalized[qId] = {
          kind: 'text',
          text: textVal,
        };
      }
    }
  }

  if (!allowEmpty && questions.length > 0 && answeredCount === 0) {
    return {
      ok: false,
      error:
        'At least one clarification answer is required (or pass stopClarifying: true to proceed directly to plan).',
    };
  }

  return { ok: true, normalized };
}

function formatSingleAnswerValue(question, ans) {
  if (!ans) return '';
  const optionById = new Map(
    (Array.isArray(question?.options) ? question.options : []).map((o) => [String(o.id), o])
  );
  if (ans.kind === 'text') {
    return ans.text || '';
  }
  if (ans.kind === 'multi') {
    const parts = (ans.optionIds || []).map((id) => {
      const opt = optionById.get(id);
      return opt ? `${opt.label} (${id})` : id;
    });
    if (ans.customText) parts.push(`Custom: ${ans.customText}`);
    return parts.join('; ');
  }
  const parts = [];
  if (ans.optionId) {
    const opt = optionById.get(ans.optionId);
    parts.push(opt ? `${opt.label} (${ans.optionId})` : ans.optionId);
  }
  if (ans.customText) {
    parts.push(parts.length > 0 ? `Custom: ${ans.customText}` : ans.customText);
  }
  return parts.join(' — ');
}

/**
 * Format the follow-up `user_message` embedding the original request + verbatim Q&A
 * across rounds without duplicating headers, capped at <= 32 KB UTF-8 bytes.
 */
export function formatClarifyFollowUpMessage({
  originalRequest = '',
  priorQa = '',
  round = 1,
  spec = null,
  answers = {},
  note = '',
  stopClarifying = false,
} = {}) {
  const effectiveRound = Math.max(1, Math.floor(Number(round) || 1));
  const cleanOriginal = String(originalRequest || '').trim() || '(No original request recorded)';
  const cleanPriorQa = String(priorQa || '').trim();
  const cleanNote = String(note || '').trim();
  const questions = Array.isArray(spec?.questions) ? spec.questions : [];
  const normalizedAnswers = isPlainObject(answers) ? answers : {};

  const roundLines = [`### Clarification Round ${effectiveRound}`];
  let renderedEntries = 0;

  for (const q of questions) {
    const ans = normalizedAnswers[q.id];
    const formattedAns = formatSingleAnswerValue(q, ans);
    if (!formattedAns) continue;
    renderedEntries += 1;
    const groupPrefix = q.group ? `[${q.group}] ` : '';
    roundLines.push(`- **Q (${q.id}):** ${groupPrefix}${q.prompt}`);
    roundLines.push(`  **A:** ${formattedAns}`);
  }

  // Include any answered entries even if spec was omitted
  if (questions.length === 0) {
    for (const [qId, ans] of Object.entries(normalizedAnswers)) {
      const formattedAns =
        typeof ans === 'string'
          ? ans.trim()
          : formatSingleAnswerValue(null, isPlainObject(ans) ? ans : null);
      if (!formattedAns) continue;
      renderedEntries += 1;
      roundLines.push(`- **Q (${qId}):**`);
      roundLines.push(`  **A:** ${formattedAns}`);
    }
  }

  if (cleanNote) {
    roundLines.push(`- **User Note:** ${cleanNote}`);
    renderedEntries += 1;
  }

  if (renderedEntries === 0 && stopClarifying) {
    roundLines.push(
      '- *(User chose Proceed to Plan Now without additional answers; use explicit `UNRESOLVED-DEFAULTED` Decision Ledger rows for remaining open choices.)*'
    );
  }

  const currentRoundBlock = roundLines.join('\n');
  let qaHistory = cleanPriorQa ? `${cleanPriorQa}\n\n${currentRoundBlock}` : currentRoundBlock;

  const instructionBlock = stopClarifying
    ? [
        '## Instruction',
        'The user selected **Proceed to Plan Now** (`clarify_force_plan=true`). Do NOT emit `NEEDS CLARIFICATION:` again. Produce the complete Research & Plan now and record any remaining open items as `UNRESOLVED-DEFAULTED` rows in the Section 0 Decision Ledger.',
      ].join('\n')
    : [
        '## Instruction',
        'Continue Research & Plan incorporating all clarifications verbatim above. Record user answers as `USER-DECIDED` rows in the Section 0 Decision Ledger.',
      ].join('\n');

  const assemble = (origText, qaText) =>
    [
      '## Original User Request',
      origText,
      '',
      '## Clarifications Provided',
      qaText,
      '',
      instructionBlock,
    ].join('\n');

  let finalOriginal = cleanOriginal;
  let finalQa = qaHistory;
  let message = assemble(finalOriginal, finalQa);

  if (Buffer.byteLength(message, 'utf8') > MAX_CLARIFY_USER_MESSAGE_BYTES) {
    const shellOverhead = Buffer.byteLength(assemble('', ''), 'utf8');
    const maxTotalContent = Math.max(256, MAX_CLARIFY_USER_MESSAGE_BYTES - shellOverhead);
    const maxOriginalBytes = Math.min(8192, Math.floor(maxTotalContent * 0.3));
    finalOriginal = truncateUtf8Bytes(cleanOriginal, maxOriginalBytes, '… [truncated]');
    const remainingForQa = Math.max(
      128,
      MAX_CLARIFY_USER_MESSAGE_BYTES - Buffer.byteLength(assemble(finalOriginal, ''), 'utf8')
    );

    // Keep the most recent clarifications when trimming to <= 32 KB
    const truncPrefix = '[Earlier clarifications truncated to fit 32 KB limit]\n';
    const prefixBytes = Buffer.byteLength(truncPrefix, 'utf8');
    const tailBudget = Math.max(64, remainingForQa - prefixBytes);
    if (Buffer.byteLength(qaHistory, 'utf8') > remainingForQa) {
      // Slice from the end preserving valid UTF-8 characters
      const chars = Array.from(qaHistory);
      let kept = '';
      let used = 0;
      for (let i = chars.length - 1; i >= 0; i -= 1) {
        const ch = chars[i];
        const b = Buffer.byteLength(ch, 'utf8');
        if (used + b > tailBudget) break;
        kept = ch + kept;
        used += b;
      }
      finalQa = truncPrefix + kept.trimStart();
    }
    message = assemble(finalOriginal, finalQa);
    if (Buffer.byteLength(message, 'utf8') > MAX_CLARIFY_USER_MESSAGE_BYTES) {
      message = truncateUtf8Bytes(message, MAX_CLARIFY_USER_MESSAGE_BYTES, '…');
    }
  }

  // Keep persisted qaHistory bounded for multi-round metadata storage
  if (Buffer.byteLength(qaHistory, 'utf8') > MAX_PRIOR_QA_BYTES) {
    qaHistory = finalQa;
  }

  return {
    message,
    qaHistory,
    bytes: Buffer.byteLength(message, 'utf8'),
  };
}
