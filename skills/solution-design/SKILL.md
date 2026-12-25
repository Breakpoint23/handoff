---
name: solution-design
description: >-
  Handoff-scoped engineering & solution design skill to prevent slop engineering
  across planning, implementation, and review. Scales rigor by complexity tier,
  enforces a 6-point design rubric with YAGNI guardrails, defines non-mutating
  empirical probes for plan runs, and establishes objective two-bucket review
  criteria.
---

# Solution Design & Anti-Slop Engineering Skill

> **Scope:** Handoff-scoped portable reference (`skills/solution-design/SKILL.md`).
> Do **not** globally sync into `~/.gemini`, `~/.claude`, or `~/.codex` — Handoff
> injects concise, sandbox-safe slices from `src/core/design-rubric.js` directly
> into stage prompts so every harness behaves identically in cross-repo sandboxes.

## 1. Complexity Tiers (Scale Ceremony to the Task)

| Tier | Scope | Expected Design Rigor |
|---|---|---|
| **Tier 1 — Local Fix** | Isolated bug fix, copy/config tweak, single-module change | Stay surgical. Confirm root cause, reuse existing patterns, add targeted regression test. Skip heavy multi-option matrices. |
| **Tier 2 — Standard Feature** | Multi-file feature, API/UI/DB change, non-trivial state or query | Compare 2–3 concrete options with pros/cons, verify reuse, invariants, complexity/I/O, parity, and failure modes. Run non-mutating probes if perf/query choices are non-obvious. |
| **Tier 3 — Architecture / Perf-Critical** | Core subsystem, concurrency/streaming, protocol/schema redesign, hot path | Full trade-off table, explicit state machine/invariants, modularity boundaries, failure/recovery strategy, and measured non-mutating empirical probes before committing to a design. |

## 2. Six-Point Engineering Rubric

1. **Codebase Reuse First**
   - Search for existing helpers, domain modules, validation utilities, and UI/API patterns before writing new code.
   - Never duplicate logic or reinvent utilities that already exist in the repository.
2. **Data Structures & State Invariants**
   - Choose data structures that match access patterns (`Map`/`Set`, indexed lookups, normalized state) rather than linear scans over ad-hoc arrays.
   - Preserve a single source of truth, make illegal states unrepresentable, and keep schema/DB/test-store/UI parity intact.
3. **Algorithms, Complexity & I/O**
   - Watch time and space complexity on non-trivial inputs: avoid accidental `O(n^2)` loops, N+1 DB/API queries, unbounded caches/buffers, chatty round-trips, and blocking I/O on hot paths.
4. **Stdlib / Proven Library vs. Custom (Defer to Repo `AGENTS.md`)**
   - Prefer built-in runtime stdlib and already-installed proven libraries over hand-rolled cryptography, parsers, sanitizers, or complex protocols.
   - Always defer to the target repository's `AGENTS.md` and dependency policy (for example, zero-dependency or minimal-dependency rules).
5. **Simplest Optimal Option (YAGNI Anti-Over-Engineering Guardrails)**
   - Pick the cleanest, smallest design that solves today's actual requirements cleanly and maintains cohesion.
   - Reject speculative plugin frameworks, premature factories, unused configuration knobs, and needless indirection.
6. **Failure Modes & Testability**
   - Identify boundary conditions, error/timeout/cleanup paths, idempotency, and concurrency hazards up front.
   - Keep external boundaries (process spawning, network, filesystem, clock) injectable so unit tests remain fast, offline, and deterministic.

## 3. Empirical Plan Probes (Non-Mutating Guardrails)

For **Tier 2 or Tier 3** plans where an algorithmic, query, or performance trade-off is genuinely non-obvious:
- Run fast, **strictly non-mutating** probes to replace guesswork with numbers:
  - Read-only existing tests or query plans (`EXPLAIN`), or
  - Ephemeral inline (`node -e ...`, `python3 -c ...`) or `/tmp` micro-benchmarks on **bounded synthetic data**.
- **Hard Guardrails:**
  - Keep `git status` completely clean (no leftover files, no repo edits, no branch creation).
  - Never mutate repository files, production/staging databases, or external services.
  - Never install packages or alter lockfiles.
  - Report the exact workload size and measured numbers directly inside your plan's options table.

## 4. Objective Two-Bucket Review Criteria

Reviews exist to catch real engineering defects and slop — not to trigger nitpick churn.

### Blocking (`CHANGES_REQUESTED`)
Request changes **only** for concrete, material issues:
- **Correctness & Security:** functional bugs, race conditions, state corruption, auth/path traversal, injection, unsafe `eval`, or secret leaks.
- **Material Complexity / I/O Slop:** `O(n^2)` on non-trivial inputs, N+1 queries, hot-path blocking I/O, unbounded memory, or leaked timers/handles.
- **Reuse & Safety Violations:** reinvented helpers duplicating existing repo utilities, or unsafe hand-rolled crypto, parsers, or protocols.
- **Architecture & Verification Gaps:** god-file bloat violating repo `AGENTS.md` boundaries, broken schema/store parity, or missing tests for critical/changed behavior.

### Non-Blocking (`APPROVE`)
Do **not** block approval for:
- Micro-optimizations on tiny or strictly bounded inputs.
- Speculative abstractions, hypothetical future extensibility, or extra indirection.
- Subjective naming alternatives or cosmetic style nits.

### False-Positive Pushback (During Review Fix)
When addressing `CHANGES_REQUESTED`, fix every verified blocking defect cleanly. If a finding is factually mistaken, misreads an invariant, violates repo `AGENTS.md`, or asks for a non-blocking nit that degrades simplicity, decline it concisely with concrete file/line evidence rather than applying a harmful workaround.
