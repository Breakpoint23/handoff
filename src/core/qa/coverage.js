import crypto from 'node:crypto';

/**
 * QA Behavioral Oracle Rubric & Deterministic Coverage Matrix (FEAT-090).
 *
 * Pure, dependency-free module shared across `handoff doctor --qa`,
 * `.handoff/qa.json` validation, `stage-qa`, Merge Approval cards, and `bug-hunt`.
 *
 * Grounded in:
 * - Barr et al. (2015) IEEE TSE (Test Oracle Problem): declared assertions,
 *   intended-behavior guardrails, and explicit blocker vs. inconvenience vs. silence rubric.
 * - ISO/IEC/IEEE 29119-3:2021 Clause 7.4 (Test Completion Report): deterministic
 *   3-bucket Tested / Stubbed / Cannot Be Tested transparency without LLM self-reporting.
 */

export const QA_VERDICTS = Object.freeze({
  PASS: 'PASS',
  PASS_WITH_NOTES: 'PASS_WITH_NOTES',
  FAIL: 'FAIL',
});

export const QA_CRITICAL_JOURNEY_SEVERITIES = Object.freeze(['blocker', 'inconvenience']);

export const QA_FINDING_TIERS = Object.freeze({
  blocker: Object.freeze({
    id: 'blocker',
    label: 'Blocker',
    verdict: QA_VERDICTS.FAIL,
    blocking: true,
    dropped: false,
    allowFixLoop: true,
    maxFixAttempts: 1,
    surfaceOnMergeCard: true,
    proposalCategory: 'bug',
    description:
      'Verified functional regression, broken critical journey, crash, or data loss. Triggers FAIL and max-1 stage-qa-fix-1.',
  }),
  inconvenience: Object.freeze({
    id: 'inconvenience',
    label: 'Inconvenience',
    verdict: QA_VERDICTS.PASS_WITH_NOTES,
    blocking: false,
    dropped: false,
    allowFixLoop: false,
    maxFixAttempts: 0,
    surfaceOnMergeCard: true,
    proposalCategory: 'ux-friction',
    description:
      'Non-blocking UX friction or minor polish issue. Triggers PASS_WITH_NOTES and surfaces on Merge Approval cards / low-priority ux-friction proposals.',
  }),
  silence: Object.freeze({
    id: 'silence',
    label: 'Silence',
    verdict: QA_VERDICTS.PASS,
    blocking: false,
    dropped: true,
    allowFixLoop: false,
    maxFixAttempts: 0,
    surfaceOnMergeCard: false,
    proposalCategory: null,
    description:
      'Unverified speculation or declared intended behavior. Dropped without blocking or cluttering QA reports.',
  }),
});

const FINDING_TIER_ALIASES = new Map([
  ['blocker', 'blocker'],
  ['bug', 'blocker'],
  ['regression', 'blocker'],
  ['critical', 'blocker'],
  ['error', 'blocker'],
  ['fail', 'blocker'],
  ['inconvenience', 'inconvenience'],
  ['ux', 'inconvenience'],
  ['ux-friction', 'inconvenience'],
  ['ux_friction', 'inconvenience'],
  ['friction', 'inconvenience'],
  ['nit', 'inconvenience'],
  ['minor', 'inconvenience'],
  ['polish', 'inconvenience'],
  ['note', 'inconvenience'],
  ['notes', 'inconvenience'],
  ['pass_with_notes', 'inconvenience'],
  ['silence', 'silence'],
  ['silenced', 'silence'],
  ['ignore', 'silence'],
  ['ignored', 'silence'],
  ['intended', 'silence'],
  ['drop', 'silence'],
  ['dropped', 'silence'],
  ['unverified', 'silence'],
]);

const INTENDED_MATCH_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'onto',
  'are',
  'was',
  'were',
  'not',
  'when',
  'while',
  'where',
  'return',
  'returns',
  'returned',
  'returning',
  'should',
  'must',
  'will',
  'can',
  'may',
  'expected',
  'behavior',
  'behaviour',
  'intended',
  'response',
  'responses',
  'request',
  'requests',
]);

export const BASELINE_SANDBOX_NOT_TESTABLE = Object.freeze([
  Object.freeze({
    id: 'sandbox-external-apis',
    area: 'Live external APIs & production LLM providers',
    reason:
      'QA sandbox enforces loopback-only egress (127.0.0.1) and strips host API keys/secrets.',
    source: 'sandbox-boundary',
  }),
  Object.freeze({
    id: 'sandbox-prod-database',
    area: 'Production database engines, migrations at scale & persisted host state',
    reason:
      'QA sandbox runs against ephemeral temp-dir / in-memory isolation (HANDOFF_QA_SANDBOX=1) without DATABASE_URL.',
    source: 'sandbox-boundary',
  }),
  Object.freeze({
    id: 'sandbox-third-party-auth-webhooks',
    area: 'Real OAuth/SSO flows, external webhooks & live payment processors',
    reason:
      'Third-party callbacks, external OAuth providers, and payment gateways cannot reach or authenticate against an isolated loopback sandbox.',
    source: 'sandbox-boundary',
  }),
  Object.freeze({
    id: 'sandbox-non-chromium-browsers',
    area: 'Non-Chromium browsers (Safari/WebKit, Firefox) & cross-browser rendering quirks',
    reason: 'Automated QA browser tooling uses headless Chromium only.',
    source: 'sandbox-boundary',
  }),
  Object.freeze({
    id: 'sandbox-native-os-mobile',
    area: 'Native mobile devices, OS-specific integrations & hardware peripherals',
    reason:
      'Host sandbox executes headless desktop runtime checks without physical mobile or OS peripheral emulation.',
    source: 'sandbox-boundary',
  }),
  Object.freeze({
    id: 'sandbox-load-concurrency',
    area: 'Multi-user load, horizontal scaling & long-duration soak/concurrency behavior',
    reason:
      'Single-instance ephemeral QA sandbox is scoped to functional correctness, not distributed load or soak testing.',
    source: 'sandbox-boundary',
  }),
]);

function normalizeSpacesLower(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(haystack, needle) {
  if (!haystack || !needle) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(needle)}(?![a-z0-9])`).test(haystack);
}

function extractHttpStatusCodes(normText) {
  return new Set(normText.match(/(?<![a-z0-9])[1-5]\d{2}(?![a-z0-9])/g) || []);
}

function extractNumericTokens(normText) {
  return new Set(normText.match(/(?<![a-z0-9])\d+(?![a-z0-9])/g) || []);
}

function buildTokenSet(normText) {
  const set = new Set();
  const words = normText.match(/[a-z0-9]+/g) || [];
  for (const w of words) {
    set.add(w);
    if (w.length >= 5 && w.endsWith('s')) {
      set.add(w.slice(0, -1));
    }
  }
  const paths = normText.match(/\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*/g) || [];
  for (const p of paths) {
    set.add(p);
  }
  return set;
}

function extractSignificantRuleTokens(normRule) {
  const unique = [];
  const seen = new Set();
  const words = normRule.match(/[a-z0-9]+/g) || [];
  for (const w of words) {
    if (w.length < 3 || INTENDED_MATCH_STOP_WORDS.has(w)) continue;
    if (!seen.has(w)) {
      seen.add(w);
      unique.push(w);
    }
  }
  const paths = normRule.match(/\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*/g) || [];
  for (const p of paths) {
    if (!seen.has(p)) {
      seen.add(p);
      unique.push(p);
    }
  }
  return unique;
}

function matchIntendedBehavior(findingText, intendedBehaviors) {
  const normText = normalizeSpacesLower(findingText);
  if (!normText || !Array.isArray(intendedBehaviors) || intendedBehaviors.length === 0) {
    return null;
  }

  const findingTokens = buildTokenSet(normText);
  const findingStatusCodes = extractHttpStatusCodes(normText);
  const findingNumbers = extractNumericTokens(normText);
  const findingHas5xx = [...findingStatusCodes].some((code) => code.startsWith('5'));

  for (const rawRule of intendedBehaviors) {
    if (typeof rawRule !== 'string') continue;
    const rule = rawRule.trim();
    if (!rule) continue;
    const normRule = normalizeSpacesLower(rule);
    if (!normRule) continue;

    // Enforce numeric & HTTP status-code invariants before phrase or token matching so
    // a real error (e.g. HTTP 500) can never be silenced by an intended 401/200 rule.
    const ruleStatusCodes = extractHttpStatusCodes(normRule);
    if (ruleStatusCodes.size > 0) {
      let statusInvariantOk = true;
      for (const code of ruleStatusCodes) {
        if (!findingStatusCodes.has(code)) {
          statusInvariantOk = false;
          break;
        }
      }
      if (!statusInvariantOk) continue;
      for (const code of findingStatusCodes) {
        if (!ruleStatusCodes.has(code)) {
          statusInvariantOk = false;
          break;
        }
      }
      if (!statusInvariantOk) continue;
    } else if (findingHas5xx) {
      continue;
    }

    const ruleNumbers = extractNumericTokens(normRule);
    let numbersOk = true;
    for (const num of ruleNumbers) {
      if (!findingNumbers.has(num)) {
        numbersOk = false;
        break;
      }
    }
    if (!numbersOk) continue;

    if (normText === normRule || containsWholePhrase(normText, normRule)) {
      return rule;
    }
    if (normText.length >= 16 && containsWholePhrase(normRule, normText)) {
      return rule;
    }

    const ruleTokens = extractSignificantRuleTokens(normRule);
    if (ruleTokens.length >= 2) {
      let matched = 0;
      for (const tok of ruleTokens) {
        if (
          findingTokens.has(tok) ||
          (tok.length >= 5 && tok.endsWith('s') && findingTokens.has(tok.slice(0, -1)))
        ) {
          matched += 1;
        }
      }
      const threshold = Math.min(ruleTokens.length, Math.max(2, Math.ceil(ruleTokens.length * 0.8)));
      if (matched >= threshold) {
        return rule;
      }
    }
  }

  return null;
}

/**
 * Normalize a raw finding tier/severity string into `'blocker' | 'inconvenience' | 'silence'`.
 * Returns `null` if unknown or not a string.
 */
export function normalizeQaFindingTier(rawTier) {
  if (typeof rawTier !== 'string') return null;
  const key = rawTier.trim().toLowerCase();
  if (!key) return null;
  return FINDING_TIER_ALIASES.get(key) || null;
}

/**
 * Classify a single QA finding into the 3-tier rubric (`blocker`, `inconvenience`, `silence`).
 *
 * Rules:
 * - Non-object findings, `verified === false`, `intended === true`, or findings matching a
 *   declared `surfaces.intendedBehaviors` guardrail are downgraded to `silence` (dropped).
 * - Explicit `inconvenience` / `ux` / `nit` findings classify as `inconvenience` (`PASS_WITH_NOTES`).
 * - Verified functional regressions (or unspecified default tier) classify as `blocker` (`FAIL`).
 */
export function classifyQaFinding(finding, { intendedBehaviors = [] } = {}) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    const meta = QA_FINDING_TIERS.silence;
    return {
      tier: meta.id,
      verdict: meta.verdict,
      blocking: meta.blocking,
      dropped: meta.dropped,
      reason: 'Invalid or empty finding dropped.',
      matchedIntendedBehavior: null,
      finding,
    };
  }

  if (finding.verified === false) {
    const meta = QA_FINDING_TIERS.silence;
    return {
      tier: meta.id,
      verdict: meta.verdict,
      blocking: meta.blocking,
      dropped: meta.dropped,
      reason: 'Unverified finding silenced.',
      matchedIntendedBehavior: null,
      finding,
    };
  }

  if (finding.intended === true) {
    const meta = QA_FINDING_TIERS.silence;
    return {
      tier: meta.id,
      verdict: meta.verdict,
      blocking: meta.blocking,
      dropped: meta.dropped,
      reason: 'Finding marked as intended behavior.',
      matchedIntendedBehavior: null,
      finding,
    };
  }

  const findingText = [
    finding.title,
    finding.summary,
    finding.description,
    finding.message,
    finding.behavior,
    finding.route,
    finding.path,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');

  const matchedRule = matchIntendedBehavior(findingText, intendedBehaviors);
  if (matchedRule) {
    const meta = QA_FINDING_TIERS.silence;
    return {
      tier: meta.id,
      verdict: meta.verdict,
      blocking: meta.blocking,
      dropped: meta.dropped,
      reason: `Matches declared intended behavior: "${matchedRule}".`,
      matchedIntendedBehavior: matchedRule,
      finding,
    };
  }

  const rawTier =
    finding.tier ?? finding.severity ?? finding.classification ?? finding.category ?? 'blocker';
  const normalized = normalizeQaFindingTier(rawTier) || 'blocker';
  const meta = QA_FINDING_TIERS[normalized];

  return {
    tier: meta.id,
    verdict: meta.verdict,
    blocking: meta.blocking,
    dropped: meta.dropped,
    reason:
      meta.id === 'silence'
        ? 'Explicitly classified as silence.'
        : meta.id === 'inconvenience'
          ? 'Non-blocking UX inconvenience (PASS_WITH_NOTES).'
          : 'Verified functional blocker (FAIL).',
    matchedIntendedBehavior: null,
    finding,
  };
}

/**
 * Evaluate a list of findings against the 3-tier rubric and compute the overall verdict.
 * - Any `blocker` -> `FAIL`
 * - Zero `blocker`s + >=1 `inconvenience` -> `PASS_WITH_NOTES`
 * - Zero `blocker`s + zero `inconvenience`s -> `PASS`
 */
export function evaluateQaFindingsVerdict(findings = [], { intendedBehaviors = [] } = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const blockers = [];
  const inconveniences = [];
  const silenced = [];

  for (const item of list) {
    const classified = classifyQaFinding(item, { intendedBehaviors });
    if (classified.tier === 'blocker') blockers.push(classified);
    else if (classified.tier === 'inconvenience') inconveniences.push(classified);
    else silenced.push(classified);
  }

  const verdict =
    blockers.length > 0
      ? QA_VERDICTS.FAIL
      : inconveniences.length > 0
        ? QA_VERDICTS.PASS_WITH_NOTES
        : QA_VERDICTS.PASS;

  return {
    verdict,
    blockers,
    inconveniences,
    silenced,
    counts: {
      total: list.length,
      blockers: blockers.length,
      inconveniences: inconveniences.length,
      silenced: silenced.length,
    },
  };
}

function slugifyId(prefix, text) {
  const normalized = String(text || '').trim().toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return `${prefix}-${slug || 'item'}-${digest}`;
}

function addCoverageEntry(target, seen, entry) {
  const area = String(entry?.area || '').trim();
  if (!area) return;
  const id = String(entry?.id || slugifyId(entry?.source || 'qa', area)).trim();
  const idKey = `id:${id.toLowerCase()}`;
  const areaKey = `area:${area.toLowerCase()}`;
  if (seen.has(idKey) || seen.has(areaKey)) return;
  seen.add(idKey);
  seen.add(areaKey);

  const normalized = {
    id,
    area,
    reason: String(entry?.reason || '').trim(),
    source: String(entry?.source || 'runtime').trim(),
  };
  if (entry?.remediation && String(entry.remediation).trim()) {
    normalized.remediation = String(entry.remediation).trim();
  }
  target.push(normalized);
}

function formatJourneyLabel(journey) {
  if (typeof journey === 'string') return journey.trim();
  if (!journey || typeof journey !== 'object') return '';
  const name = typeof journey.name === 'string' ? journey.name.trim() : '';
  if (!name) return '';
  const parts = [name];
  if (typeof journey.route === 'string' && journey.route.trim()) {
    parts.push(`(${journey.route.trim()})`);
  }
  if (journey.severity === 'inconvenience') {
    parts.push('[inconvenience]');
  }
  if (Array.isArray(journey.assertions) && journey.assertions.length > 0) {
    parts.push(
      `— ${journey.assertions.length} assertion${journey.assertions.length === 1 ? '' : 's'}`
    );
  }
  return parts.join(' ');
}

function cleanUniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Deterministically compute the 3-bucket QA coverage matrix (`{ tested, stubbed, notTestable }`).
 *
 * Automatically surfaces:
 * - Missing `.handoff/qa.json` or missing Python/uvicorn runtime prerequisites
 * - Missing Chromium / Playwright browser tooling (with actionable `handoff setup-qa-browser` guidance)
 * - Project-declared `surfaces.stubbedCapabilities` and `surfaces.notTestable`
 * - Post-run `executedTools`, `executedJourneys`, `activePlugins`, and `diffScopedOut`
 * - Baseline sandbox boundaries (loopback-only egress, stripped prod secrets, temp-dir DB isolation,
 *   real OAuth/webhooks/payments, non-Chromium browsers, native mobile/OS, multi-user load)
 */
export function buildQaCoverageMatrix({
  manifest = null,
  browser = null,
  python = null,
  activePlugins = null,
  executedTools = null,
  executedJourneys = null,
  diffScopedOut = null,
} = {}) {
  const tested = [];
  const stubbed = [];
  const notTestable = [];

  const testedSeen = new Set();
  const stubbedSeen = new Set();
  const notTestableSeen = new Set();

  const adapter = manifest?.runtime?.adapter || '';
  const requiresPython =
    adapter === 'python-uvicorn' ||
    adapter === 'python-module' ||
    (adapter === 'mcp-stdio' &&
      (Boolean(manifest?.runtime?.module) || /\.py$/i.test(manifest?.runtime?.entry || '')));

  // 1. Contract & sandbox runtime capability
  let runtimeRunnable = false;
  if (!manifest) {
    addCoverageEntry(notTestable, notTestableSeen, {
      id: 'qa-contract-missing',
      area: 'Declarative QA runtime & contract checks (.handoff/qa.json)',
      reason: 'No valid .handoff/qa.json contract found; sandbox runtime cannot be launched.',
      source: 'runtime',
      remediation: 'Run `handoff init-qa` to scaffold a valid .handoff/qa.json manifest.',
    });
  } else if (requiresPython && python?.available === false) {
    addCoverageEntry(notTestable, notTestableSeen, {
      id: 'runtime-python-missing',
      area: `Python sandbox runtime (${adapter})`,
      reason: `Python interpreter is unavailable${python.executable ? ` (checked ${python.executable})` : ''}.`,
      source: 'runtime',
      remediation:
        'Install Python 3 or create a repo-local .venv (`python3 -m venv .venv`) for this project.',
    });
  } else if (adapter === 'python-uvicorn' && python?.uvicornAvailable === false) {
    const pyExec = python.executable || 'python3';
    addCoverageEntry(notTestable, notTestableSeen, {
      id: 'runtime-uvicorn-missing',
      area: 'Python Uvicorn sandbox runtime (python-uvicorn)',
      reason: `uvicorn module is missing in ${pyExec}.`,
      source: 'runtime',
      remediation: `Install uvicorn (\`${pyExec} -m pip install uvicorn\`).`,
    });
  } else if (adapter === 'mcp-stdio') {
    runtimeRunnable = true;
    const target = manifest.runtime?.entry || manifest.runtime?.module || 'mcp-stdio';
    addCoverageEntry(tested, testedSeen, {
      id: 'runtime-mcp-stdio',
      area: `MCP stdio sandbox (${target})`,
      reason: 'Allowlisted shell:false MCP stdio runtime in isolated sandbox.',
      source: 'manifest',
    });
  } else {
    runtimeRunnable = true;
    const readinessDesc = manifest.readiness
      ? `${manifest.readiness.method} ${manifest.readiness.path}`
      : 'default readiness probe';
    addCoverageEntry(tested, testedSeen, {
      id: `runtime-${adapter || 'sandbox'}`,
      area: `Loopback sandbox runtime (${adapter || 'custom'}) & readiness (${readinessDesc})`,
      reason:
        'Allowlisted shell:false loopback runtime bound to 127.0.0.1 with isolated temp directory.',
      source: 'manifest',
    });
  }

  const toolsList = cleanUniqueStrings(executedTools);
  const hasExecutedJourneys = Array.isArray(executedJourneys) && executedJourneys.length > 0;
  const hasExecutionEvidence = toolsList.length > 0 || hasExecutedJourneys;

  // 2. Declared manifest HTTP / API / MCP surfaces (only when sandbox runtime is launchable)
  if (manifest && runtimeRunnable) {
    const uiRoutes = cleanUniqueStrings(manifest.surfaces?.uiRoutes);
    if (uiRoutes.length > 0) {
      addCoverageEntry(tested, testedSeen, {
        id: 'surface-ui-routes',
        area: `HTTP / UI routes (${uiRoutes.join(', ')})`,
        reason: 'Declared UI/HTTP routes reachable over loopback HTTP probes.',
        source: 'manifest',
      });
    }

    if (typeof manifest.surfaces?.apiSpecPath === 'string' && manifest.surfaces.apiSpecPath.trim()) {
      addCoverageEntry(tested, testedSeen, {
        id: 'surface-api-spec',
        area: `API contract (${manifest.surfaces.apiSpecPath.trim()})`,
        reason: 'Declared API specification available for loopback endpoint verification.',
        source: 'manifest',
      });
    }

    if (Array.isArray(manifest.mcpServers) && manifest.mcpServers.length > 0) {
      const serverNames = manifest.mcpServers
        .map((s) => (s && typeof s.name === 'string' ? s.name.trim() : ''))
        .filter(Boolean);
      if (serverNames.length > 0) {
        addCoverageEntry(tested, testedSeen, {
          id: 'surface-mcp-servers',
          area: `MCP servers (${serverNames.join(', ')})`,
          reason: 'Declared MCP stdio server contracts testable via qa_mcp_probe.',
          source: 'manifest',
        });
      }
    }
  }

  // 3. Active / declared QA plugins (only when runtime is launchable or execution evidence exists)
  const hasExplicitPlugins = Array.isArray(activePlugins);
  const pluginList = cleanUniqueStrings(hasExplicitPlugins ? activePlugins : manifest?.plugins);
  if (pluginList.length > 0 && (runtimeRunnable || hasExecutionEvidence)) {
    const isExecutionSource = hasExplicitPlugins && (!manifest || hasExecutionEvidence);
    addCoverageEntry(tested, testedSeen, {
      id: 'qa-plugins',
      area: `QA plugins (${pluginList.join(', ')})`,
      reason: isExecutionSource
        ? 'Active QA plugins selected for this run.'
        : 'Declared QA plugins configured in .handoff/qa.json.',
      source: isExecutionSource ? 'execution' : 'manifest',
    });
  }

  // 4. Post-run executed QA MCP tools
  if (toolsList.length > 0) {
    addCoverageEntry(tested, testedSeen, {
      id: 'qa-executed-tools',
      area: `Executed QA MCP tools (${toolsList.join(', ')})`,
      reason: 'Directly invoked during sandboxed QA verification.',
      source: 'execution',
    });
  }

  // 5. Critical journeys (post-run executed journeys take precedence; manifest preview gated on runtimeRunnable)
  if (hasExecutedJourneys) {
    for (const j of executedJourneys) {
      const label = formatJourneyLabel(j);
      if (!label) continue;
      addCoverageEntry(tested, testedSeen, {
        id: slugifyId('journey', label),
        area: `Critical journey: ${label}`,
        reason: 'Executed against isolated sandbox during QA run.',
        source: 'execution',
      });
    }
  } else if (runtimeRunnable && Array.isArray(manifest?.surfaces?.criticalJourneys)) {
    for (const j of manifest.surfaces.criticalJourneys) {
      const label = formatJourneyLabel(j);
      if (!label) continue;
      addCoverageEntry(tested, testedSeen, {
        id: slugifyId('journey', label),
        area: `Critical journey: ${label}`,
        reason: 'Declared critical journey in .handoff/qa.json.',
        source: 'manifest',
      });
    }
  }

  // 6. Browser UI / visual verification gate (non-mcp-stdio projects)
  if (adapter !== 'mcp-stdio') {
    if (browser?.available === true) {
      if (runtimeRunnable || hasExecutionEvidence) {
        addCoverageEntry(tested, testedSeen, {
          id: 'browser-ui-chromium',
          area: 'Browser UI, DOM interactions & visual layout (headless Chromium)',
          reason: browser.detail || `Chromium available (${browser.source || 'configured'}).`,
          source: 'runtime',
        });
      }
    } else {
      addCoverageEntry(notTestable, notTestableSeen, {
        id: 'browser-ui-chromium',
        area: 'Browser UI rendering, DOM interactions & visual screenshots (Chromium unavailable)',
        reason:
          browser?.detail ||
          'Headless Chromium / Playwright QA browser is not installed or configured.',
        source: 'runtime',
        remediation:
          browser?.hint ||
          'Run `handoff setup-qa-browser` (or set HANDOFF_QA_BROWSER_WS_ENDPOINT).',
      });
    }
  }

  // 7. Project-declared deterministic sandbox stubs
  const declaredStubs = cleanUniqueStrings(manifest?.surfaces?.stubbedCapabilities);
  for (const item of declaredStubs) {
    addCoverageEntry(stubbed, stubbedSeen, {
      id: slugifyId('stub', item),
      area: item,
      reason: 'Declared deterministic sandbox stub under HANDOFF_QA_SANDBOX=1.',
      source: 'manifest',
    });
  }

  // 8. Diff-scoped-out areas (post-run)
  if (Array.isArray(diffScopedOut)) {
    for (const item of diffScopedOut) {
      if (typeof item === 'string' && item.trim()) {
        addCoverageEntry(notTestable, notTestableSeen, {
          id: slugifyId('diff-scope', item),
          area: item.trim(),
          reason: 'Excluded from diff-scoped QA run (unchanged area).',
          source: 'diff-scope',
        });
      } else if (item && typeof item === 'object' && typeof item.area === 'string' && item.area.trim()) {
        addCoverageEntry(notTestable, notTestableSeen, {
          id: item.id || slugifyId('diff-scope', item.area),
          area: item.area.trim(),
          reason:
            typeof item.reason === 'string' && item.reason.trim()
              ? item.reason.trim()
              : 'Excluded from diff-scoped QA run (unchanged area).',
          source: 'diff-scope',
        });
      }
    }
  }

  // 9. Project-declared blind spots
  const declaredNotTestable = cleanUniqueStrings(manifest?.surfaces?.notTestable);
  for (const item of declaredNotTestable) {
    addCoverageEntry(notTestable, notTestableSeen, {
      id: slugifyId('declared-not-testable', item),
      area: item,
      reason: 'Declared project-specific QA blind spot in .handoff/qa.json.',
      source: 'manifest',
    });
  }

  // 10. Baseline sandbox boundaries (always surfaced deterministically)
  for (const baseline of BASELINE_SANDBOX_NOT_TESTABLE) {
    addCoverageEntry(notTestable, notTestableSeen, baseline);
  }

  return { tested, stubbed, notTestable };
}

/**
 * Compact machine- and human-readable summary of a QA coverage matrix.
 */
export function buildQaCoverageSummary(matrix) {
  const tested = Array.isArray(matrix?.tested) ? matrix.tested : [];
  const stubbed = Array.isArray(matrix?.stubbed) ? matrix.stubbed : [];
  const notTestable = Array.isArray(matrix?.notTestable) ? matrix.notTestable : [];

  const browserTested = tested.some((item) => item.id === 'browser-ui-chromium');
  const browserMissing = notTestable.some((item) => item.id === 'browser-ui-chromium');
  const browserNote = browserTested
    ? ' (Chromium UI enabled)'
    : browserMissing
      ? ' (Chromium UI unavailable)'
      : '';

  return {
    testedCount: tested.length,
    stubbedCount: stubbed.length,
    notTestableCount: notTestable.length,
    browserTested,
    summary: `${tested.length} tested, ${stubbed.length} stubbed, ${notTestable.length} cannot be tested${browserNote}`,
  };
}

/**
 * Render a deterministic Markdown coverage matrix with Tested / Stubbed / Cannot Be Tested buckets.
 */
export function formatQaCoverageMarkdown(
  matrix,
  {
    heading = '### QA Coverage Matrix',
    includeRemediation = true,
    testedLabel = 'Tested',
    stubbedLabel = 'Stubbed',
    notTestableLabel = 'Cannot Be Tested',
  } = {}
) {
  const tested = Array.isArray(matrix?.tested) ? matrix.tested : [];
  const stubbed = Array.isArray(matrix?.stubbed) ? matrix.stubbed : [];
  const notTestable = Array.isArray(matrix?.notTestable) ? matrix.notTestable : [];

  const lines = [];
  if (heading) {
    lines.push(heading, '');
  }

  const renderBucket = (label, items, emptyText) => {
    lines.push(`**${label} (${items.length}):**`);
    if (items.length === 0) {
      lines.push(`- ${emptyText}`);
    } else {
      for (const item of items) {
        const reasonPart = item.reason ? ` — ${item.reason}` : '';
        const remPart =
          includeRemediation && item.remediation ? ` *(Remediation: ${item.remediation})*` : '';
        lines.push(`- **${item.area}**${reasonPart}${remPart}`);
      }
    }
    lines.push('');
  };

  renderBucket(testedLabel, tested, '_None._');
  renderBucket(stubbedLabel, stubbed, '_None declared._');
  renderBucket(notTestableLabel, notTestable, '_None._');

  return lines.join('\n').trimEnd();
}
