/**
 * Stage 1 Plan Quality Contract (BUG-024 / G1):
 * Validates that Planner outputs contain actionable structure rather than
 * narration-only stubs or permission-aborted refusals, and builds targeted
 * single-retry recovery prompts listing missing requirements.
 */

const PERMISSION_ABORT_RE =
  /\b(?:permission\s+(?:was\s+)?denied|permissions?\s+blocked|tool\s+(?:call\s+)?(?:was\s+)?denied|cannot\s+(?:proceed|continue|complete|inspect|access|read|run)|can['’]?t\s+(?:proceed|continue|complete|inspect|access|read|run)|unable\s+to\s+(?:proceed|continue|complete|inspect|access|read|run)|blocked\s+by\s+(?:permission|policy|sandbox)|i\s+(?:was\s+)?(?:blocked|denied)|aborted?\s+due\s+to\s+(?:permission|denied|policy|error)|not\s+permitted\s+to)\b/i;

const OPENING_NARRATION_RE =
  /^(?:i(?:'ll|\s+will|\s+am\s+going\s+to|'m\s+going\s+to)|let\s+me|starting\s+by|first,?\s+i(?:'ll|\s+will)|sure,?\s+i(?:'ll|\s+will)|okay,?\s+i(?:'ll|\s+will)|i\s+tried\s+(?:to\s+)?(?:check|inspect|read|run|open|explore))/i;

const MARKDOWN_HEADING_RE = /^\s*#{1,6}\s+\S/m;
const MARKDOWN_LIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+\S/m;

const URL_STRIP_RE = /https?:\/\/\S+/gi;

const TARGET_FILE_PATH_RE =
  /(?:`[^`\n]*(?:\/[\w.-]+|\b[\w.-]+\.(?:m?[jt]sx?|cjs|json|sql|css|html|md|py|go|rs|sh|ya?ml|toml|rb|java|kt|cpp?|hpp?|php|vue|svelte))`|(?:^|[\s([{"'])(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+(?:\.[\w.-]+)?|(?:^|[\s([{"'])[\w.-]+\.(?:m?[jt]sx?|cjs|json|sql|css|html|md|py|go|rs|sh|ya?ml|toml|rb|java|kt|cpp?|hpp?|php|vue|svelte)(?=$|[\s)\]}"',:;]))/i;

const TICKET_VERIFICATION_RE =
  /(?:(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:\d+[.)]\s*)?(?:verification|testing|test\s+plan|tests?\b|checks?\b)|\b(?:npm\s+(?:test|run\s+(?:test|lint|build|check|typecheck))|yarn\s+(?:test|build|lint)|pnpm\s+(?:test|build|lint)|node\s+--test|node\s+--check|pytest|go\s+test|cargo\s+test|jest|vitest|mocha|rspec|phpunit|unit\s+tests?|integration\s+tests?|regression\s+tests?|syntax\s+check|verify\s+(?:with|by|that)|verification\s+(?:steps?|commands?))\b)/im;

const AGENT_INTERNAL_ONLY_OPTOUT_RE =
  /(?:internal[\s-]*only\s*:\s*no\s+user[\s-]*facing(?:\s+or\s+operational\s+ux)?\s+surface|\binternal[\s-]*only\b[^\n]{0,120}\b(?:opt[\s-]*out|no\s+user[\s-]*facing|backend\s+refactor))/i;

const AGENT_SECTION_CHECKS = Object.freeze([
  {
    label: 'Section 0: Intent & Interaction Brief (or internal-only opt-out)',
    test: (raw) =>
      AGENT_INTERNAL_ONLY_OPTOUT_RE.test(raw) ||
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?0[\s.):—-]+)?(?:intent\s*(?:&|and)\s*interaction\s*brief|product\s*(?:&|and)\s*ux\s*(?:brief|intent)|interaction\s*brief|user\s*intent\s*(?:&|and)\s*(?:workflow|interaction))/im.test(
        raw
      ),
  },
  {
    label: 'Section 1: External Research & Synthesis',
    test: (raw) =>
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?1[\s.):—-]+)?(?:external\s+research|state[\s-]*of[\s-]*the[\s-]*art|research\s*(?:&|and)\s*(?:synthesis|findings|prior\s+art)|research\s+synthesis|literature\s+review)/im.test(
        raw
      ),
  },
  {
    label: 'Section 2: Architecture & Analysis',
    test: (raw) =>
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?2[\s.):—-]+)?(?:architecture|cross[\s-]*repo\s+analysis|codebase\s+(?:grounding|analysis)|technical\s+analysis|system\s+design)/im.test(
        raw
      ),
  },
  {
    label: 'Section 3: Options & Trade-offs',
    test: (raw) =>
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?3[\s.):—-]+)?(?:options?\s*(?:&|and|\/)\s*trade[\s-]*offs?|design\s+options|alternatives?\s*(?:&|and)\s*trade[\s-]*offs?|trade[\s-]*offs?\s*(?:&|and)\s*options?)/im.test(
        raw
      ),
  },
  {
    label: 'Section 4: Risks, Failure Modes & Verification',
    test: (raw) =>
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?4[\s.):—-]+)?(?:risks?|failure\s+modes?|verification\s*(?:strategy|plan)?|testing\s*(?:strategy|plan)|rollout\s*(?:&|and)\s*risks?)/im.test(
        raw
      ),
  },
  {
    label: 'Section 5: Proposed Ticket Breakdown',
    test: (raw) =>
      /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?(?:(?:section\s*)?5[\s.):—-]+)?(?:proposed\s+)?(?:ticket|work|task|execution)\s+breakdown/im.test(
        raw
      ),
  },
]);

/**
 * Validate Stage 1 plan output against scope-appropriate structure and anti-stub rules.
 *
 * @param {object} opts
 * @param {string} [opts.text]
 * @param {'agent'|'ticket'} [opts.planScope]
 * @param {Array} [opts.deniedActions]
 * @param {Array} [opts.deniedPermissions]
 * @returns {{ ok: boolean, reasons: string[], missingSections: string[], deniedCount: number }}
 */
export function validatePlanContract({
  text = '',
  planScope = 'ticket',
  deniedActions = [],
  deniedPermissions = [],
} = {}) {
  const scope = planScope === 'agent' ? 'agent' : 'ticket';
  const raw = String(text ?? '').trim();
  const deniedCount =
    (Array.isArray(deniedActions) ? deniedActions.length : 0) +
    (Array.isArray(deniedPermissions) ? deniedPermissions.length : 0);
  const reasons = [];
  const missingSections = [];

  if (!raw) {
    reasons.push('Plan output is empty.');
    return { ok: false, reasons, missingSections, deniedCount };
  }

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hasStructure = MARKDOWN_HEADING_RE.test(raw) || MARKDOWN_LIST_RE.test(raw);
  const hasPermissionAbortProse = PERMISSION_ABORT_RE.test(raw);
  const hasOpeningNarration = OPENING_NARRATION_RE.test(raw);

  if (scope === 'agent') {
    if (raw.length < 240) {
      reasons.push(
        `Agent Research & Plan output is too short (${raw.length} chars; minimum 240).`
      );
    }
    if (lines.length < 5) {
      reasons.push(
        `Agent Research & Plan output has too few lines (${lines.length}; minimum 5).`
      );
    }
    if (!hasStructure) {
      reasons.push('Agent Research & Plan output lacks Markdown headings or structured lists.');
    }
  } else {
    if (raw.length < 120) {
      reasons.push(
        `Ticket implementation plan is too short (${raw.length} chars; minimum 120).`
      );
    }
    if (lines.length < 3) {
      reasons.push(
        `Ticket implementation plan has too few lines (${lines.length}; minimum 3).`
      );
    }
    if (!hasStructure) {
      reasons.push('Ticket implementation plan lacks Markdown headings or bullet/numbered steps.');
    }
  }

  if (deniedCount > 0 && (hasPermissionAbortProse || raw.length < 400 || lines.length <= 4)) {
    reasons.push(
      `Plan turn had ${deniedCount} permission/tool denial(s) and produced an incomplete or aborted response.`
    );
  } else if (lines.length <= 3 && (hasPermissionAbortProse || hasOpeningNarration)) {
    reasons.push(
      'Plan output appears to be a narration-only or permission-aborted stub rather than a complete plan.'
    );
  }

  if (scope === 'agent') {
    for (const check of AGENT_SECTION_CHECKS) {
      if (!check.test(raw)) {
        missingSections.push(check.label);
      }
    }
    if (missingSections.length > 0) {
      reasons.push(
        `Agent Research & Plan is missing required section(s): ${missingSections.join(', ')}.`
      );
    }
  } else {
    const textWithoutUrls = raw.replace(URL_STRIP_RE, '');
    if (!TARGET_FILE_PATH_RE.test(textWithoutUrls)) {
      missingSections.push('Concrete target file paths');
      reasons.push('Ticket implementation plan must include concrete target file path(s).');
    }
    if (!TICKET_VERIFICATION_RE.test(raw)) {
      missingSections.push('Verification / test steps');
      reasons.push('Ticket implementation plan must include explicit verification or test steps.');
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    missingSections,
    deniedCount,
  };
}

/**
 * Build a targeted 1x recovery prompt when Stage 1 plan output fails `validatePlanContract()`.
 */
export function buildPlanContractRetryPrompt({
  originalPrompt = '',
  planScope = 'ticket',
  validation = null,
} = {}) {
  const scope = planScope === 'agent' ? 'agent' : 'ticket';
  const reasons = Array.isArray(validation?.reasons) ? validation.reasons : [];
  const missingSections = Array.isArray(validation?.missingSections)
    ? validation.missingSections
    : [];
  const deniedCount = Number(validation?.deniedCount || 0);

  const lines = [
    'Your previous Stage 1 plan response failed plan-contract validation and was NOT delivered.',
    'Do NOT emit a narration-only stub, apology, or refusal. Stay strictly read-only and output the complete, finalized Markdown plan now.',
  ];

  if (deniedCount > 0) {
    lines.push(
      `Note: ${deniedCount} tool/permission request(s) were denied in the prior turn. Do NOT retry blocked commands; use allowed read-only file reads (\`read_file\`) and simple inspection commands, or base your plan on verified files and state any gaps explicitly.`
    );
  }

  if (reasons.length > 0) {
    lines.push('', '### Validation Issues to Fix');
    for (const r of reasons) {
      lines.push(`- ${r}`);
    }
  }

  if (missingSections.length > 0) {
    lines.push('', '### Required Missing Sections / Elements');
    for (const s of missingSections) {
      lines.push(`- ${s}`);
    }
  }

  if (scope === 'agent') {
    lines.push(
      '',
      '### Required Agent Research & Plan Structure',
      'Include clear Markdown sections covering:',
      '0. **Intent & Interaction Brief** (or 1-line `Internal-only: no user-facing or operational UX surface.`)',
      '1. **External Research & State-of-the-Art Synthesis**',
      '2. **Architecture & Analysis**',
      '3. **Options & Trade-offs**',
      '4. **Risks, Failure Modes & Verification Strategy**',
      '5. **Proposed Ticket Breakdown**'
    );
  } else {
    lines.push(
      '',
      '### Required Ticket Implementation Plan Structure',
      'Include structured Markdown headings/steps with concrete target file paths (e.g. `src/...`, `test/...`), key invariants/edge cases, and explicit verification/test commands.'
    );
  }

  const trimmedPrompt = String(originalPrompt || '').trim();
  if (trimmedPrompt) {
    lines.push('', '---', '', '### Original Task Context', trimmedPrompt.slice(0, 6000));
  }

  return lines.join('\n');
}

const APPROVED_BRIEF_HEADING_RE =
  /^[ ]{0,3}#{1,6}\s+(?:(?:section\s*)?0[\s.):—-]+)?(?:intent\s*(?:&|and)\s*interaction\s*brief|approved(?:\s+agent)?\s+brief|brief\s*(?:&|and)\s*macro\s*baseline|macro\s*baseline)\b/i;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Detect whether a ticket body carries forward an approved Workspace/Project Agent Brief
 * (unfenced Brief / Macro Baseline heading) AND a closed, non-empty fenced `acceptance` block
 * (`cmd: <id>` lines are treated as informational content).
 *
 * Linear O(n) single-pass CommonMark fence scan; CRLF/LF safe.
 * Intentionally separate from `hasExistingPlan()`, which remains strictly for finalized
 * ticket micro-plan headings / `kind === 'plan'` messages.
 */
export function hasApprovedAgentBrief(body) {
  const raw = String(body || '');
  if (!raw.trim()) return false;

  const lines = raw.split(/\r?\n/);
  let hasBriefHeading = false;
  let hasClosedAcceptanceBlock = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inAcceptanceFence = false;
  let acceptanceHasContent = false;

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(FENCE_OPEN_RE);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] || '';
        // CommonMark: backtick fence info strings cannot contain backticks
        if (marker[0] === '`' && info.includes('`')) {
          if (!hasBriefHeading && APPROVED_BRIEF_HEADING_RE.test(line)) {
            hasBriefHeading = true;
          }
          continue;
        }
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        const firstToken = info.trim().split(/\s+/)[0]?.toLowerCase() || '';
        inAcceptanceFence = firstToken === 'acceptance';
        acceptanceHasContent = false;
        continue;
      }
      if (!hasBriefHeading && APPROVED_BRIEF_HEADING_RE.test(line)) {
        hasBriefHeading = true;
      }
      continue;
    }

    const closeMatch = line.match(FENCE_CLOSE_RE);
    if (
      closeMatch &&
      closeMatch[1][0] === fenceChar &&
      closeMatch[1].length >= fenceLen
    ) {
      if (inAcceptanceFence && acceptanceHasContent) {
        hasClosedAcceptanceBlock = true;
      }
      inFence = false;
      fenceChar = '';
      fenceLen = 0;
      inAcceptanceFence = false;
      acceptanceHasContent = false;
      continue;
    }

    if (inAcceptanceFence && !acceptanceHasContent && line.trim().length > 0) {
      acceptanceHasContent = true;
    }
  }

  return hasBriefHeading && hasClosedAcceptanceBlock;
}
