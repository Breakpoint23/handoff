/**
 * Strictly read-only Python verification command validators (pytest & unittest)
 * and scoped leading environment-variable prefix validator for Handoff's
 * permission gate (BUG-017).
 *
 * Fail-closed design:
 * - Only explicit workspace-local / standard pytest & python executables are eligible
 *   (never `./pytest`, `./python`, `./python3`, absolute paths, or versioned binaries).
 * - Leading inline env vars are restricted strictly to
 *   { PYTHONDONTWRITEBYTECODE (0|1), PYTHONUNBUFFERED (0|1), PYTHONPATH (safe workspace-relative paths) }
 *   and ONLY when immediately preceding an eligible Python verification executable.
 * - Arbitrary Python execution (`-c`, script files, `-m pip`, `-m compileall`,
 *   `-m py_compile`, etc.) and unsafe/mutating pytest or unittest flags fail closed.
 */
import path from 'node:path';

export const ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const PYTEST_EXECUTABLES = new Set([
  'pytest',
  '.venv/bin/pytest',
  './.venv/bin/pytest',
  'venv/bin/pytest',
  './venv/bin/pytest',
]);

const PYTHON_EXECUTABLES = new Set([
  'python',
  'python3',
  '.venv/bin/python',
  './.venv/bin/python',
  '.venv/bin/python3',
  './.venv/bin/python3',
  'venv/bin/python',
  './venv/bin/python',
  'venv/bin/python3',
  './venv/bin/python3',
]);

const PYTEST_BOOL_SHORT_CHARS = new Set(['q', 'v', 'x', 's', 'l']);
const PYTEST_BOOL_LONG_FLAGS = new Set([
  '--quiet',
  '--verbose',
  '--exitfirst',
  '--showlocals',
  '--no-header',
  '--no-summary',
  '--collect-only',
  '--co',
  '--strict-markers',
  '--strict-config',
  '--continue-on-collection-errors',
  '--disable-warnings',
  '--disable-pytest-warnings',
  '--full-trace',
]);

const PYTEST_TB_MODES = new Set(['auto', 'long', 'short', 'line', 'native', 'no']);
const PYTEST_COLOR_MODES = new Set(['yes', 'no', 'auto']);
const PYTEST_CAPTURE_MODES = new Set(['fd', 'sys', 'no', 'tee-sys']);
const PYTEST_SHOW_CAPTURE_MODES = new Set(['no', 'stdout', 'stderr', 'log', 'all']);
const PYTEST_ASSERT_MODES = new Set(['plain', 'rewrite']);

const UNITTEST_BOOL_SHORT_CHARS = new Set(['v', 'q', 'f', 'c', 'b']);
const UNITTEST_BOOL_LONG_FLAGS = new Set([
  '--verbose',
  '--quiet',
  '--failfast',
  '--catch',
  '--buffer',
  '--locals',
]);

const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_REL_PATH_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*\/?$/;
const SAFE_REL_GLOB_RE = /^[A-Za-z0-9._*?[\]-]+(?:\/[A-Za-z0-9._*?[\]-]+)*\/?$/;
const SAFE_PATTERN_RE = /^[A-Za-z0-9._*?[\]-]+$/;
const DOTTED_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export function isPythonVerifyExecutable(cmd) {
  return typeof cmd === 'string' && (PYTEST_EXECUTABLES.has(cmd) || PYTHON_EXECUTABLES.has(cmd));
}

function isSafeWorkspaceRelativePath(raw, { allowDot = false, cwd = '' } = {}) {
  if (typeof raw !== 'string' || !raw) return false;
  if (
    raw.startsWith('-') ||
    raw.startsWith('/') ||
    raw.startsWith('~') ||
    raw.includes('\\') ||
    CONTROL_OR_SPACE_RE.test(raw)
  ) {
    return false;
  }
  if (raw === '.' || raw === './') {
    return Boolean(allowDot);
  }
  if (!SAFE_REL_PATH_RE.test(raw)) {
    return false;
  }
  const segments = raw.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return false;
  }
  if (segments.every((s) => s === '.')) {
    return Boolean(allowDot);
  }
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const resolved = path.resolve(resolvedCwd, raw);
    if (resolved !== resolvedCwd && !resolved.startsWith(resolvedCwd + path.sep)) {
      return false;
    }
    if (!allowDot && resolved === resolvedCwd) {
      return false;
    }
  }
  return true;
}

function isSafeWorkspaceRelativeGlob(raw, { cwd = '' } = {}) {
  if (typeof raw !== 'string' || !raw) return false;
  if (
    raw.startsWith('-') ||
    raw.startsWith('/') ||
    raw.startsWith('~') ||
    raw.includes('\\') ||
    CONTROL_OR_SPACE_RE.test(raw)
  ) {
    return false;
  }
  if (!SAFE_REL_GLOB_RE.test(raw)) {
    return false;
  }
  const segments = raw.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return false;
  }
  if (segments.every((s) => s === '.')) {
    return false;
  }
  if (cwd) {
    const resolvedCwd = path.resolve(cwd);
    const resolved = path.resolve(resolvedCwd, raw);
    if (resolved !== resolvedCwd && !resolved.startsWith(resolvedCwd + path.sep)) {
      return false;
    }
  }
  return true;
}

function isSafeUnittestPattern(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  if (
    raw === '.' ||
    raw === '..' ||
    raw.startsWith('-') ||
    raw.startsWith('~') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    CONTROL_OR_SPACE_RE.test(raw)
  ) {
    return false;
  }
  return SAFE_PATTERN_RE.test(raw);
}

function envFail(reason) {
  return {
    ok: false,
    category: 'unsafe',
    rule: 'shell_env_prefix',
    reason,
  };
}

/**
 * Validate strictly scoped leading inline environment variables before an
 * eligible Python verification executable. Fails closed on any other variable,
 * invalid value, duplicate key, path traversal, or non-Python target command.
 */
export function validateScopedPythonEnvPrefix(tokens, { cwd = '' } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { ok: true, envVars: [], rest: [] };
  }

  let envCount = 0;
  while (envCount < tokens.length && ENV_PREFIX_RE.test(tokens[envCount])) {
    envCount++;
  }

  if (envCount === 0) {
    return { ok: true, envVars: [], rest: tokens };
  }

  if (envCount >= tokens.length) {
    return envFail(
      `Inline environment variable assignment ("${tokens[0]}") without an eligible Python verification command is rejected`
    );
  }

  const cmdToken = tokens[envCount];
  if (!isPythonVerifyExecutable(cmdToken)) {
    return envFail(
      `Inline environment variable assignment ("${tokens[0]}") is rejected (only permitted on eligible Python verification commands)`
    );
  }

  const seenKeys = new Set();
  const envVars = [];

  for (let i = 0; i < envCount; i++) {
    const tok = tokens[i];
    const eqIdx = tok.indexOf('=');
    const key = tok.slice(0, eqIdx);
    const val = tok.slice(eqIdx + 1);

    if (seenKeys.has(key)) {
      return envFail(`Duplicate inline environment variable "${key}" is rejected`);
    }
    seenKeys.add(key);

    if (key === 'PYTHONDONTWRITEBYTECODE' || key === 'PYTHONUNBUFFERED') {
      if (val !== '0' && val !== '1') {
        return envFail(`Inline environment variable "${key}" must be 0 or 1`);
      }
      envVars.push({ key, value: val });
      continue;
    }

    if (key === 'PYTHONPATH') {
      if (!val) {
        return envFail('Inline PYTHONPATH must not be empty');
      }
      const entries = val.split(':');
      for (const entry of entries) {
        if (!entry || !isSafeWorkspaceRelativePath(entry, { allowDot: true, cwd })) {
          return envFail(
            `Inline PYTHONPATH entry "${entry}" must be a safe workspace-relative path without traversal`
          );
        }
      }
      envVars.push({ key, value: val });
      continue;
    }

    return envFail(
      `Inline environment variable assignment ("${key}=...") is rejected`
    );
  }

  return { ok: true, envVars, rest: tokens.slice(envCount) };
}

function validatePytestLongValueFlag(flagName, val, { cwd = '' } = {}) {
  switch (flagName) {
    case '--maxfail':
      return /^[1-9]\d*$/.test(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --maxfail value "${val}"`,
          };
    case '--durations':
    case '--verbosity':
      return /^\d+$/.test(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest ${flagName} value "${val}"`,
          };
    case '--tb':
      return PYTEST_TB_MODES.has(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --tb mode "${val}"`,
          };
    case '--color':
      return PYTEST_COLOR_MODES.has(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --color mode "${val}"`,
          };
    case '--capture':
      return PYTEST_CAPTURE_MODES.has(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --capture mode "${val}"`,
          };
    case '--show-capture':
      return PYTEST_SHOW_CAPTURE_MODES.has(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --show-capture mode "${val}"`,
          };
    case '--assert':
      return PYTEST_ASSERT_MODES.has(val)
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest --assert mode "${val}"`,
          };
    case '--ignore':
      return isSafeWorkspaceRelativePath(val, { allowDot: false, cwd })
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_unsafe_path',
            reason: `Unsafe pytest --ignore path "${val}"`,
          };
    case '--ignore-glob':
      return isSafeWorkspaceRelativeGlob(val, { cwd })
        ? { ok: true }
        : {
            ok: false,
            rule: 'python_unsafe_path',
            reason: `Unsafe pytest --ignore-glob pattern "${val}"`,
          };
    default:
      return null;
  }
}

const PYTEST_VALUE_LONG_FLAGS = new Set([
  '--maxfail',
  '--durations',
  '--verbosity',
  '--tb',
  '--color',
  '--capture',
  '--show-capture',
  '--assert',
  '--ignore',
  '--ignore-glob',
]);

function validatePytestTarget(target, { cwd = '' } = {}) {
  if (typeof target !== 'string' || !target) return false;
  const sepIdx = target.indexOf('::');
  const filePart = sepIdx !== -1 ? target.slice(0, sepIdx) : target;
  if (!isSafeWorkspaceRelativePath(filePart, { allowDot: true, cwd })) {
    return false;
  }
  if (sepIdx !== -1) {
    const nodeId = target.slice(sepIdx + 2);
    if (!nodeId || nodeId.startsWith(':') || CONTROL_CHAR_RE.test(nodeId)) {
      return false;
    }
  }
  return true;
}

function validatePytestArgs(args, { cwd = '' } = {}) {
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && arg.startsWith('-')) {
      if (arg === '-') {
        return {
          ok: false,
          category: 'mutating',
          rule: 'python_pytest_unsafe_flag',
          reason: 'Disallowed pytest argument "-"',
          commandName: 'pytest',
        };
      }

      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        const hasEq = eqIdx !== -1;

        if (PYTEST_BOOL_LONG_FLAGS.has(flagName)) {
          if (hasEq) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_pytest_unsafe_flag',
              reason: `Unexpected value for pytest boolean flag "${arg}"`,
              commandName: 'pytest',
            };
          }
          continue;
        }

        if (PYTEST_VALUE_LONG_FLAGS.has(flagName)) {
          let val;
          if (hasEq) {
            val = arg.slice(eqIdx + 1);
          } else {
            if (i + 1 >= args.length) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'python_pytest_unsafe_flag',
                reason: `Missing value for pytest flag "${flagName}"`,
                commandName: 'pytest',
              };
            }
            val = args[++i];
          }
          const check = validatePytestLongValueFlag(flagName, val, { cwd });
          if (!check || !check.ok) {
            return {
              ok: false,
              category: 'mutating',
              rule: check?.rule || 'python_pytest_unsafe_flag',
              reason: check?.reason || `Unsafe pytest flag "${arg}"`,
              commandName: 'pytest',
            };
          }
          continue;
        }

        return {
          ok: false,
          category: 'mutating',
          rule: 'python_pytest_unsafe_flag',
          reason: `Disallowed or unsafe pytest flag "${arg}"`,
          commandName: 'pytest',
        };
      }

      // Short flags: -r<chars> / -r <chars>, -k<expr> / -k <expr>, -m<expr> / -m <expr>
      if (arg === '-r') {
        if (i + 1 >= args.length || !/^[a-zA-Z]+$/.test(args[i + 1])) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid or missing value for pytest flag "-r"`,
            commandName: 'pytest',
          };
        }
        i++;
        continue;
      }
      if (arg.startsWith('-r') && arg.length > 2) {
        if (!/^[a-zA-Z]+$/.test(arg.slice(2))) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid pytest -r summary chars "${arg}"`,
            commandName: 'pytest',
          };
        }
        continue;
      }

      if (arg === '-k' || arg === '-m') {
        if (
          i + 1 >= args.length ||
          !args[i + 1] ||
          args[i + 1].startsWith('-') ||
          CONTROL_CHAR_RE.test(args[i + 1])
        ) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid or missing expression for pytest flag "${arg}"`,
            commandName: 'pytest',
          };
        }
        i++;
        continue;
      }
      if ((arg.startsWith('-k') || arg.startsWith('-m')) && arg.length > 2) {
        if (CONTROL_CHAR_RE.test(arg.slice(2))) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_pytest_unsafe_flag',
            reason: `Invalid control character in pytest flag "${arg}"`,
            commandName: 'pytest',
          };
        }
        continue;
      }

      // Short boolean bundles: strictly {q, v, x, s, l}
      if (/^-[a-zA-Z]+$/.test(arg)) {
        const chars = arg.slice(1);
        let allSafe = true;
        for (const ch of chars) {
          if (!PYTEST_BOOL_SHORT_CHARS.has(ch)) {
            allSafe = false;
            break;
          }
        }
        if (allSafe) continue;
      }

      return {
        ok: false,
        category: 'mutating',
        rule: 'python_pytest_unsafe_flag',
        reason: `Disallowed or unsafe pytest flag "${arg}"`,
        commandName: 'pytest',
      };
    }

    if (!validatePytestTarget(arg, { cwd })) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'python_unsafe_path',
        reason: `Unsafe pytest target path "${arg}"`,
        commandName: 'pytest',
      };
    }
  }

  return {
    ok: true,
    category: 'read_only_verify',
    rule: 'stage_verify_python_pytest',
    reason: 'Verification test command (pytest)',
    commandName: 'pytest',
    subcommand: 'pytest',
  };
}

function validateUnittestArgs(args, { cwd = '' } = {}) {
  const isDiscover = args[0] === 'discover';
  const rest = isDiscover ? args.slice(1) : args;
  let afterDoubleDash = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];

    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && arg.startsWith('-')) {
      if (arg === '-') {
        return {
          ok: false,
          category: 'mutating',
          rule: 'python_unittest_unsafe_flag',
          reason: 'Disallowed unittest argument "-"',
          commandName: 'python',
          subcommand: 'unittest',
        };
      }

      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        const hasEq = eqIdx !== -1;

        if (UNITTEST_BOOL_LONG_FLAGS.has(flagName)) {
          if (hasEq) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unittest_unsafe_flag',
              reason: `Unexpected value for unittest boolean flag "${arg}"`,
              commandName: 'python',
              subcommand: 'unittest',
            };
          }
          continue;
        }

        if (flagName === '--durations') {
          let val;
          if (hasEq) {
            val = arg.slice(eqIdx + 1);
          } else {
            if (i + 1 >= rest.length) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'python_unittest_unsafe_flag',
                reason: 'Missing value for unittest --durations flag',
                commandName: 'python',
                subcommand: 'unittest',
              };
            }
            val = rest[++i];
          }
          if (!/^\d+$/.test(val)) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unittest_unsafe_flag',
              reason: `Invalid unittest --durations value "${val}"`,
              commandName: 'python',
              subcommand: 'unittest',
            };
          }
          continue;
        }

        if (isDiscover && (flagName === '--start-directory' || flagName === '--top-level-directory')) {
          let val;
          if (hasEq) {
            val = arg.slice(eqIdx + 1);
          } else {
            if (i + 1 >= rest.length) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'python_unsafe_path',
                reason: `Missing directory for unittest discover flag "${flagName}"`,
                commandName: 'python',
                subcommand: 'unittest discover',
              };
            }
            val = rest[++i];
          }
          if (!isSafeWorkspaceRelativePath(val, { allowDot: true, cwd })) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unsafe_path',
              reason: `Unsafe unittest discover directory "${val}" for "${flagName}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          continue;
        }

        if (isDiscover && flagName === '--pattern') {
          let val;
          if (hasEq) {
            val = arg.slice(eqIdx + 1);
          } else {
            if (i + 1 >= rest.length) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'python_unittest_unsafe_flag',
                reason: 'Missing pattern for unittest discover --pattern',
                commandName: 'python',
                subcommand: 'unittest discover',
              };
            }
            val = rest[++i];
          }
          if (!isSafeUnittestPattern(val)) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unittest_unsafe_flag',
              reason: `Unsafe unittest discover pattern "${val}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          continue;
        }

        return {
          ok: false,
          category: 'mutating',
          rule: 'python_unittest_unsafe_flag',
          reason: `Disallowed unittest flag "${arg}"`,
          commandName: 'python',
          subcommand: isDiscover ? 'unittest discover' : 'unittest',
        };
      }

      // Short flags: -k <pat> / -k<pat>
      if (arg === '-k') {
        if (
          i + 1 >= rest.length ||
          !rest[i + 1] ||
          rest[i + 1].startsWith('-') ||
          CONTROL_CHAR_RE.test(rest[i + 1])
        ) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_unittest_unsafe_flag',
            reason: 'Invalid or missing pattern for unittest flag "-k"',
            commandName: 'python',
            subcommand: isDiscover ? 'unittest discover' : 'unittest',
          };
        }
        i++;
        continue;
      }
      if (arg.startsWith('-k') && arg.length > 2) {
        if (CONTROL_CHAR_RE.test(arg.slice(2))) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'python_unittest_unsafe_flag',
            reason: `Invalid control character in unittest flag "${arg}"`,
            commandName: 'python',
            subcommand: isDiscover ? 'unittest discover' : 'unittest',
          };
        }
        continue;
      }

      if (isDiscover) {
        if (arg === '-s' || arg === '-t') {
          if (i + 1 >= rest.length) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unsafe_path',
              reason: `Missing directory for unittest discover flag "${arg}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          const val = rest[++i];
          if (!isSafeWorkspaceRelativePath(val, { allowDot: true, cwd })) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unsafe_path',
              reason: `Unsafe unittest discover directory "${val}" for "${arg}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          continue;
        }
        if ((arg.startsWith('-s') || arg.startsWith('-t')) && arg.length > 2) {
          const val = arg.slice(2);
          if (!isSafeWorkspaceRelativePath(val, { allowDot: true, cwd })) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unsafe_path',
              reason: `Unsafe unittest discover directory "${val}" for "${arg.slice(0, 2)}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          continue;
        }

        if (arg === '-p') {
          if (i + 1 >= rest.length || !isSafeUnittestPattern(rest[i + 1])) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unittest_unsafe_flag',
              reason: `Invalid or unsafe pattern for unittest discover flag "-p"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          i++;
          continue;
        }
        if (arg.startsWith('-p') && arg.length > 2) {
          if (!isSafeUnittestPattern(arg.slice(2))) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'python_unittest_unsafe_flag',
              reason: `Unsafe pattern for unittest discover flag "${arg}"`,
              commandName: 'python',
              subcommand: 'unittest discover',
            };
          }
          continue;
        }
      }

      // Short boolean bundles: strictly {v, q, f, c, b}
      if (/^-[a-zA-Z]+$/.test(arg)) {
        const chars = arg.slice(1);
        let allSafe = true;
        for (const ch of chars) {
          if (!UNITTEST_BOOL_SHORT_CHARS.has(ch)) {
            allSafe = false;
            break;
          }
        }
        if (allSafe) continue;
      }

      return {
        ok: false,
        category: 'mutating',
        rule: 'python_unittest_unsafe_flag',
        reason: `Disallowed unittest flag "${arg}"`,
        commandName: 'python',
        subcommand: isDiscover ? 'unittest discover' : 'unittest',
      };
    }

    // Positional target
    if (isDiscover) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'python_unittest_unsafe_flag',
        reason: `Unexpected positional argument "${arg}" in unittest discover`,
        commandName: 'python',
        subcommand: 'unittest discover',
      };
    }

    const validTarget =
      DOTTED_IDENT_RE.test(arg) || isSafeWorkspaceRelativePath(arg, { allowDot: false, cwd });
    if (!validTarget) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'python_unsafe_path',
        reason: `Unsafe unittest target "${arg}"`,
        commandName: 'python',
        subcommand: 'unittest',
      };
    }
  }

  return {
    ok: true,
    category: 'read_only_verify',
    rule: 'stage_verify_python_unittest',
    reason: isDiscover
      ? 'Verification test command (python -m unittest discover)'
      : 'Verification test command (python -m unittest)',
    commandName: 'python',
    subcommand: isDiscover ? 'unittest discover' : 'unittest',
  };
}

/**
 * Validate a single tokenized shell segment for eligible read-only Python
 * verification commands (with optional scoped leading env-var prefixes).
 */
export function validatePythonVerifySegment(tokens, { cwd = '' } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return {
      ok: false,
      category: 'unsafe',
      rule: 'empty_command',
      reason: 'Empty command segment',
    };
  }

  const envCheck = validateScopedPythonEnvPrefix(tokens, { cwd });
  if (!envCheck.ok) {
    return envCheck;
  }

  const rest = envCheck.rest;
  const cmd = rest[0];
  const args = rest.slice(1);

  if (PYTEST_EXECUTABLES.has(cmd)) {
    return validatePytestArgs(args, { cwd });
  }

  if (PYTHON_EXECUTABLES.has(cmd)) {
    let idx = 0;
    if (args[idx] === '-B') {
      idx++;
    }
    if (args[idx] !== '-m') {
      return {
        ok: false,
        category: 'mutating',
        rule: 'python_disallowed_exec',
        reason: `Arbitrary Python execution ("${cmd}${args[idx] ? ` ${args[idx]}` : ''}") is blocked; only \`-m pytest\` and \`-m unittest\` verification commands are permitted`,
        commandName: cmd,
      };
    }
    const mod = args[idx + 1] || '';
    if (mod === 'pytest') {
      return validatePytestArgs(args.slice(idx + 2), { cwd });
    }
    if (mod === 'unittest') {
      return validateUnittestArgs(args.slice(idx + 2), { cwd });
    }
    return {
      ok: false,
      category: 'mutating',
      rule: 'python_disallowed_module',
      reason: `Python module "${mod || '(missing)'}" is blocked; only read-only \`pytest\` and \`unittest\` verification modules are permitted`,
      commandName: cmd,
      subcommand: mod ? `-m ${mod}` : '-m',
    };
  }

  return {
    ok: false,
    category: 'mutating',
    rule: 'python_disallowed_exec',
    reason: `Executable "${cmd}" is not an eligible Python verification command`,
    commandName: cmd,
  };
}
