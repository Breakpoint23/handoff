/**
 * Chain-aware POSIX shell subset tokenizer for Handoff's permission gate.
 *
 * Supports compound commands across `&&`, `||`, `;`, and `|` plus strictly
 * bounded stderr-only redirections (`2>/dev/null`, `2> /dev/null`, `2>&1`).
 * Fails closed on all write/input redirections (`>`, `>>`, `<`, `<<`, `<<<`,
 * `|&`, `&>`), backgrounding (`&`), command/parameter/process substitutions,
 * ANSI-C/locale quoting (`$'...'`, `$"..."`), subshells (`(...)`), standalone
 * brace blocks (`{`, `}`), non-LF control characters (including CR `\r` and NUL),
 * unquoted/escaped newlines, inline env-var prefixes (`FOO=bar`), malformed
 * quotes/chains, and excessive length/segments.
 *
 * Literal LF (`\n`) inside single quotes (`'...'`) is allowed and flagged via
 * `hasQuotedNewline: true`, and literal LF (`\n`) inside double quotes (`"..."`)
 * is allowed (with all `$`, backtick, `\<newline>`, and CR/control rejections
 * intact) and flagged via `hasDoubleQuotedNewline: true` so downstream command
 * validators can restrict each to an explicit single-segment allowlist.
 */

import { ENV_PREFIX_RE, validateScopedPythonEnvPrefix } from './python-validators.js';

export const MAX_COMMAND_LENGTH = 8192;
export const MAX_COMMAND_SEGMENTS = 12;

const NON_LF_CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/;
const PARAM_EXPANSION_START_RE = /^[A-Za-z_0-9@*#?$!-]/;

function isShellBoundary(ch) {
  return ch === '' || ch === ' ' || ch === '\t' || ch === ';' || ch === '|' || ch === '&';
}

function fail(reason, rule) {
  return {
    ok: false,
    segments: [],
    operators: [],
    hasQuotedNewline: false,
    hasDoubleQuotedNewline: false,
    reason,
    rule,
  };
}

/**
 * Strictly tokenize a POSIX shell command into segments separated by `&&`, `||`,
 * `;`, or `|`, stripping only verified stderr-only redirections (`2>/dev/null`,
 * `2> /dev/null`, `2>&1`). Rejects unquoted/escaped newlines and all non-LF
 * control chars; allows literal LF inside single quotes (`hasQuotedNewline: true`)
 * and inside double quotes (`hasDoubleQuotedNewline: true`, keeping `$`, backtick,
 * `\<newline>`, and CR/control rejections intact) on the parse result.
 */
export function tokenizeShellCommand(rawCommand) {
  if (typeof rawCommand !== 'string') {
    return fail('Command must be a string', 'invalid_command');
  }
  if (rawCommand.length > MAX_COMMAND_LENGTH) {
    return fail(
      `Command exceeds max allowed length (${MAX_COMMAND_LENGTH} chars)`,
      'shell_command_too_long'
    );
  }
  if (NON_LF_CONTROL_CHAR_RE.test(rawCommand)) {
    return fail('Multiline CR and control characters are rejected', 'shell_multiline');
  }
  const trimmed = rawCommand.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!trimmed) {
    return fail('Command is empty', 'empty_command');
  }

  const segments = [[]];
  const operators = [];
  let current = '';
  let hasToken = false;
  let tokenWasQuoted = false;
  let inSingle = false;
  let inDouble = false;
  let hasQuotedNewline = false;
  let hasDoubleQuotedNewline = false;

  const flushToken = () => {
    if (!hasToken) return;
    segments[segments.length - 1].push(current);
    current = '';
    hasToken = false;
    tokenWasQuoted = false;
  };

  const pushOperator = (op) => {
    flushToken();
    if (segments[segments.length - 1].length === 0) {
      return fail(
        op === '|' ? 'Empty pipe segment is rejected' : `Empty command segment before "${op}" is rejected`,
        op === '|' ? 'shell_malformed_pipe' : 'shell_malformed_chain'
      );
    }
    if (segments.length >= MAX_COMMAND_SEGMENTS) {
      return fail(
        `Command exceeds max allowed segments (${MAX_COMMAND_SEGMENTS})`,
        op === '|' ? 'shell_pipe_limit' : 'shell_segment_limit'
      );
    }
    operators.push(op);
    segments.push([]);
    return null;
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        if (ch === '\n') {
          hasQuotedNewline = true;
        }
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '\r') {
        return fail('Multiline CR and control characters are rejected', 'shell_multiline');
      }
      if (ch === '\n') {
        hasDoubleQuotedNewline = true;
        current += ch;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) {
          return fail('Unclosed escape sequence in double quotes', 'shell_malformed_quote');
        }
        const escaped = trimmed[++i];
        if (escaped === '\n' || escaped === '\r') {
          return fail('Escaped newlines inside double quotes are rejected', 'shell_multiline');
        }
        current += escaped;
        continue;
      }
      if (ch === '`') {
        return fail('Backtick command substitution is rejected', 'shell_substitution');
      }
      if (ch === '$') {
        if (next === '(' || next === '{') {
          return fail(
            'Shell substitution ($() / ${}) inside double quotes is rejected',
            'shell_substitution'
          );
        }
        if (PARAM_EXPANSION_START_RE.test(next)) {
          return fail(
            'Shell parameter expansion ($VAR) inside double quotes is rejected',
            'shell_substitution'
          );
        }
      }
      current += ch;
      continue;
    }

    // Unquoted mode
    if (ch === '\n' || ch === '\r') {
      return fail('Unquoted multiline commands are rejected', 'shell_multiline');
    }
    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      tokenWasQuoted = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      tokenWasQuoted = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) {
        return fail('Dangling trailing backslash in command', 'shell_malformed_quote');
      }
      const escaped = trimmed[++i];
      if (escaped === '\n' || escaped === '\r') {
        return fail('Escaped multiline line continuations are rejected', 'shell_multiline');
      }
      current += escaped;
      hasToken = true;
      tokenWasQuoted = true;
      continue;
    }
    if (ch === ';') {
      if (next === ';') {
        return fail('Double semicolon (;;) syntax is rejected', 'shell_malformed_chain');
      }
      const err = pushOperator(';');
      if (err) return err;
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        const err = pushOperator('&&');
        if (err) return err;
        i++;
        continue;
      }
      return fail('Shell backgrounding/redirection (&) is rejected', 'shell_background');
    }
    if (ch === '|') {
      if (next === '|') {
        const err = pushOperator('||');
        if (err) return err;
        i++;
        continue;
      }
      if (next === '&') {
        return fail('Shell pipe redirection (|&) is rejected', 'shell_redirection');
      }
      const err = pushOperator('|');
      if (err) return err;
      continue;
    }
    if (ch === '<') {
      return fail('Shell input redirection (<) is rejected', 'shell_redirection');
    }
    if (ch === '>') {
      // Allow ONLY exact unquoted stderr-only redirects: `2>&1`, `2>/dev/null`, `2> /dev/null`
      if (hasToken && current === '2' && !tokenWasQuoted) {
        const j = i + 1;
        // Exact `2>&1` followed by boundary
        if (trimmed.startsWith('&1', j) && isShellBoundary(trimmed[j + 2] || '')) {
          current = '';
          hasToken = false;
          tokenWasQuoted = false;
          i = j + 1;
          continue;
        }
        // Exact `2>/dev/null` or `2> /dev/null` (never `2>>/dev/null`, never `2>/dev/null/extra`)
        let targetIdx = j;
        while (
          targetIdx < trimmed.length &&
          (trimmed[targetIdx] === ' ' || trimmed[targetIdx] === '\t')
        ) {
          targetIdx++;
        }
        if (
          trimmed.startsWith('/dev/null', targetIdx) &&
          isShellBoundary(trimmed[targetIdx + 9] || '')
        ) {
          current = '';
          hasToken = false;
          tokenWasQuoted = false;
          i = targetIdx + 8;
          continue;
        }
        return fail(
          'Only safe stderr-only redirections (2>/dev/null, 2>&1) are allowed',
          'shell_redirection'
        );
      }
      return fail('Shell output redirection (>) is rejected', 'shell_redirection');
    }
    if (ch === '`') {
      return fail('Backtick command substitution is rejected', 'shell_substitution');
    }
    if (ch === '(' || ch === ')') {
      return fail('Shell subshell grouping is rejected', 'shell_subshell');
    }
    if (ch === '$') {
      if (next === '(' || next === '{' || next === "'" || next === '"') {
        return fail('Shell substitution / ANSI-C quoting is rejected', 'shell_substitution');
      }
      if (PARAM_EXPANSION_START_RE.test(next)) {
        return fail('Shell parameter expansion ($VAR) is rejected', 'shell_substitution');
      }
    }

    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    return fail('Unclosed quote in shell command', 'shell_malformed_quote');
  }

  flushToken();
  if (segments[segments.length - 1].length === 0) {
    const lastOp = operators[operators.length - 1] || '';
    return fail(
      lastOp === '|'
        ? 'Trailing pipe with empty target is rejected'
        : lastOp
          ? `Trailing "${lastOp}" with empty command segment is rejected`
          : 'Command has no executable tokens',
      lastOp === '|' ? 'shell_malformed_pipe' : lastOp ? 'shell_malformed_chain' : 'empty_command'
    );
  }

  for (const seg of segments) {
    if (seg.length === 0) {
      return fail('Empty command segment is rejected', 'empty_command');
    }
    if (ENV_PREFIX_RE.test(seg[0])) {
      const envCheck = validateScopedPythonEnvPrefix(seg);
      if (!envCheck.ok) {
        return fail(envCheck.reason, 'shell_env_prefix');
      }
    }
    for (const tok of seg) {
      if (tok === '{' || tok === '}') {
        return fail('Shell brace command grouping is rejected', 'shell_subshell');
      }
    }
  }

  return {
    ok: true,
    segments,
    operators,
    hasQuotedNewline,
    hasDoubleQuotedNewline,
    reason: '',
    rule: '',
  };
}

/**
 * Backward-compatible alias for `tokenizeShellCommand`.
 */
export const tokenizeShellPipeline = tokenizeShellCommand;
