/**
 * Compact, sandbox-safe, stage-tailored engineering & solution design rubrics.
 *
 * All rubric blocks are self-contained (zero host filesystem path assumptions)
 * so every coding harness behaves identically even inside read-only cross-repo
 * sandboxes. Each block targets ~150-250 tokens (~100-140 for project_agent).
 */

export const DESIGN_RUBRIC_STAGES = Object.freeze([
  'plan',
  'explore',
  'implement',
  'review',
  'review_fix',
  'plan_review',
  'agent_research_plan',
  'agent_plan_review',
  'plan_revision',
  'project_agent',
  'product_ux',
]);

export const DESIGN_RUBRIC_BLOCKS = Object.freeze({
  plan: `### Engineering & Solution Design Rubric
Scale: **Tier 1** (fix), **Tier 2** (feature), **Tier 3** (arch/perf).
1. **Reuse:** repo helpers/modules first.
2. **Invariants:** clean state, schema/store parity.
3. **Complexity:** no O(n^2), N+1, unbounded/blocking I/O.
4. **Deps:** stdlib/repo libs over custom parsers; obey \`AGENTS.md\`.
5. **YAGNI:** simplest option; no speculative abstractions.
6. **Failure modes & tests:** edge cases, cleanup paths, deterministic tests.
**Empirical Probes:** Tier 2/3 perf/query: run non-mutating tests or \`/tmp\` benchmarks on synthetic data; keep \`git status\` clean, never mutate repo/DB, never install deps, log in options table.
**External Docs (Opt-In):** Tier 2/3 APIs/protocols/RFCs/libs: verify via read-only web search (skip Tier 1 fixes; disclose if unavailable; never fabricate URLs).
**Visuals (Opt-In):** Tier 2/3 flow/UI: optional \`flow-diff\`, \`mermaid\`, or zero-JS \`ui-preview\` (omit for trivial Tier 1).
**Scope:** If oversized for one slice, halt with \`NEEDS SPLIT:\`.`,

  explore: `### Exploration Design Lens
Stay strictly read-only and surface the concrete engineering facts downstream stages need to avoid slop:
- Existing helpers, modules, and conventions to reuse (prevent reinventing utilities).
- Core data structures, state invariants, and schema/store/UI parity points (e.g. DB + in-memory test stores).
- Repo \`AGENTS.md\` dependency/architecture rules and large-file boundaries (flag where new logic should be extracted instead of bloating god-files).
- Hot paths, algorithmic/I/O constraints, failure edge cases, and exact verification commands (tests, syntax/type checks, builds).`,

  implement: `### Implementation & Pre-Commit Anti-Slop Audit
Deliver the simplest optimal solution aligned with the approved plan and repo \`AGENTS.md\`:
- Reuse existing helpers and patterns; prefer stdlib or existing repo libraries over hand-rolled crypto, parsers, or complex protocols.
- Keep modules small and cohesive (extract focused modules rather than bloating god-files) and maintain schema/store/test parity.
- Guard state invariants, error/timeout/cleanup paths, and complexity/I/O (no accidental O(n^2), N+1 queries, or unbounded memory).
- Apply YAGNI: skip speculative abstractions, unused flags, and premature indirection.
- **Pre-commit self-audit:** inspect \`git diff\` and \`git status\` before committing to catch logic bugs, edge cases, security flaws, missing critical tests, or unintended file edits.
- **Oversized scope:** if scope exceeds one clean vertical slice, stop with \`NEEDS SPLIT:\` and propose smaller tickets.`,

  review: `### Objective Two-Bucket Review Rubric
Classify every finding strictly into Blocking vs. Non-blocking so reviews catch real slop without nitpick loops:
- **Blocking (\`CHANGES_REQUESTED\`)** — request changes ONLY for concrete defects:
  - Functional bugs, race conditions, state corruption, or security flaws (injection, auth/path traversal, unsafe eval, secret leaks).
  - Material complexity/I/O slop (O(n^2) on non-trivial inputs, N+1 queries, hot-path blocking I/O, leaked handles/timers).
  - Reinvented helpers duplicating existing repo utilities, or unsafe hand-rolled crypto, parsers, or protocols.
  - God-file bloat violating repo boundaries, broken schema/store parity, or missing tests for critical/changed behavior.
- **Non-blocking (\`APPROVE\`)** — NEVER block for tiny-input micro-optimizations, speculative abstractions, subjective naming, or style nits. You may list optional suggestions under \`APPROVE\`, never \`CHANGES_REQUESTED\`.`,

  review_fix: `### Review Fix & False-Positive Pushback Guardrails
Fix every verified blocking finding (bugs, races, security flaws, material complexity/I/O slop, parity gaps, missing critical tests) cleanly without introducing speculative abstractions or unrelated refactors.
- **False-positive pushback:** If a review finding is factually incorrect, misreads code/invariants, conflicts with repo \`AGENTS.md\`, or requests a non-blocking style nit or tiny-input micro-optimization that adds complexity without real benefit, do NOT apply a harmful workaround — concisely cite file/line evidence explaining why you declined it, fix all legitimate blocking issues, and re-verify tests and \`git diff\`.`,

  plan_review: `### Objective Plan Review Rubric
Audit the plan read-only against engineering & product/UX criteria proportional to tier (Tier 1 fix / Tier 2 feature / Tier 3 arch):
- **Blocking (\`CHANGES_REQUESTED\`)** — request revisions ONLY for concrete defects:
  - Missed reuse, broken invariants, missing schema/store parity, O(n^2)/N+1/blocking I/O, unsafe custom crypto/parsers, or \`AGENTS.md\` violations.
  - YAGNI over-engineering, missing failure modes/test plan, or unverified Tier 2/3 perf claims needing a non-mutating empirical probe.
  - Unverified/fabricated external API/doc/RFC citations or URLs (verify via read-only web search), or missing web-tool unavailability disclosure.
  - Product/UX gaps (unless internal-only): missing user-facing operational I/O, unasked product assumptions silently treated as settled, user-vision drift, or missing Decision Ledger classifications.
- **Non-blocking (\`APPROVE\`)** — never block for wording tweaks, speculative future-proofing, or tiny-input micro-optimizations.`,

  agent_research_plan: `### External Research & Solution Design Rubric
Lead with **External State-of-the-Art Research**, then ground recommendations in our repos:
- **External Research First:** Survey methodologies, papers, RFCs/specs, official docs, and benchmarks via read-only web search. Cite dates, versions, and verifiable URLs; if web tools are unavailable, disclose honestly and never fabricate URLs.
- **6-Point Lens (Tier 1 fix / Tier 2 feature / Tier 3 architecture):**
  1. Reuse existing repo helpers/modules first.
  2. Preserve clean data/state invariants and schema/store parity.
  3. Avoid O(n^2), N+1 queries, and blocking hot-path I/O.
  4. Prefer stdlib/repo deps over custom crypto/parsers; honor \`AGENTS.md\`.
  5. Apply YAGNI: prefer simpler options over hype.
  6. Cover failure modes, tests, and non-mutating empirical probes.
- **Visual Previews (Opt-In):** For Tier 2/3 flow/UI plans, optionally include \`flow-diff\`, \`mermaid\`, or static zero-JS \`ui-preview\` (omit for Tier 1 fixes).
- **Ticket Sizing:** Keep tickets small vertical slices with clear acceptance criteria.`,

  agent_plan_review: `### Objective Agent Research & Plan Review Rubric
Audit external research, product/UX brief, architecture, and Proposed Ticket Breakdown read-only:
- **Blocking (\`CHANGES_REQUESTED\`)** — request revisions ONLY for concrete defects:
  - Unverified/fabricated external citations or URLs, stale versions/recency, or poor methodology fit.
  - Unverified cross-repo impacts, missed reuse, broken invariants, or \`AGENTS.md\` violations.
  - Overlapping/misordered/oversized ticket boundaries (favor small vertical slices), missing dependencies, wrong \`branch_only\` vs \`pr_approval\` ordering, YAGNI over-engineering, missing failure modes/verification, or unverified Tier 2/3 perf claims needing a non-mutating empirical probe.
  - Product/UX gaps (unless internal-only): missing Section 0/operational I/O, unasked product assumptions silently treated as settled, user-vision drift, or missing Decision Ledger classifications.
- **Non-blocking (\`APPROVE\`)** — never block for wording tweaks, speculative future-proofing, or tiny-input micro-optimizations.`,

  plan_revision: `### Plan Revision Guardrails
Revise the plan to resolve every verified blocking finding while keeping the design surgical and YAGNI-aligned:
- Tighten codebase reuse, data/state invariants, modularity, schema/store parity, failure modes, and concrete verification steps.
- If a Tier 2/3 performance, algorithm, or query choice remains unverified, run a fast non-mutating empirical probe (read-only tests or inline/\`/tmp\` micro-benchmark on bounded synthetic data; keep \`git status\` clean, never mutate repo/prod DB or install deps) and report measured numbers in the options table.
- Decline false-positive or speculative review items concisely with file/line evidence instead of over-engineering the plan.`,

  project_agent: `### Engineering Design Lens
Apply proportionate rigor (**Tier 1** fix / **Tier 2** feature / **Tier 3** architecture) when advising or drafting tickets. Audit downstream callers and validators before pitching security, parser, or schema changes; favor reuse, clean invariants, \`AGENTS.md\` compliance, YAGNI, and testable failure modes. Escalate Tier 2/3 topics to read-only **Research & Plan** before \`orchestrate\`/\`work\`. For Tier 2/3 flow or UI concepts, optionally include \`flow-diff\`, \`mermaid\`, or static zero-JS \`ui-preview\` (omit for trivial Tier 1 fixes).`,

  product_ux: `### Product & UX Clarity Rubric
Anchor user-facing features in real workflows before locking architecture:
- **Workflow & Trigger:** State daily workflow, user trigger, and what this replaces or simplifies.
- **Operational I/O:** Specify exact inputs, actions, and outputs required to operate the feature.
- **Key States:** Cover empty, loading, active, and error/fallback UI/system states.
- **User Vision Fidelity:** Quote user goals verbatim and trace design choices back to them.
- **Decision Ledger:** Tag every significant choice as \`USER-DECIDED\`, \`AGENT-PROPOSED\`, or \`UNRESOLVED-DEFAULTED\`.
- **Internal-Only Opt-Out:** Pure internal/backend refactors with zero user-facing or operational UX surface may state a 1-line opt-out instead of fabricating UI breadboards.`,
});

/**
 * Check whether a stage key has a defined design rubric block.
 */
export function hasDesignRubricStage(stage) {
  const key = String(stage || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(DESIGN_RUBRIC_BLOCKS, key);
}

/**
 * Retrieve the compact, sandbox-safe rubric block for a given stage.
 * Returns an empty string for unknown stages so prompt builders fail safe.
 */
export function getDesignRubric(stage) {
  const key = String(stage || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(DESIGN_RUBRIC_BLOCKS, key)
    ? DESIGN_RUBRIC_BLOCKS[key]
    : '';
}
