import path from 'node:path';
import { TOOL_ROOT } from './config.js';

export const READ_ONLY_SHELL_COMMANDS = Object.freeze([
  'grep',
  'rg',
  'ls',
  'find',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
]);

export const READ_ONLY_GIT_SUBCOMMANDS = Object.freeze([
  'status',
  'log',
  'diff',
  'branch',
  'show',
  'rev-parse',
]);

export const READ_ONLY_HANDOFF_SUBCOMMANDS = Object.freeze([
  'list',
  'show',
  'status',
  'projects',
  'proposals',
]);

export const AGENT_TRIAGE_HANDOFF_SUBCOMMANDS = Object.freeze([
  'propose-create',
  'propose-update',
  'propose-dispatch',
]);

const READ_ONLY_SHELL_SET = new Set(READ_ONLY_SHELL_COMMANDS);
const READ_ONLY_GIT_SET = new Set(READ_ONLY_GIT_SUBCOMMANDS);
const READ_ONLY_HANDOFF_SET = new Set(READ_ONLY_HANDOFF_SUBCOMMANDS);
const AGENT_TRIAGE_HANDOFF_SET = new Set(AGENT_TRIAGE_HANDOFF_SUBCOMMANDS);

const MAX_PIPELINE_SEGMENTS = 8;

const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'execute',
  'execute_command',
  'run_shell_command',
  'run_terminal_cmd',
  'terminal',
  'cmd',
  'sh',
  'zsh',
  'powershell',
]);

const MUTATING_FILE_KINDS = new Set(['edit', 'write', 'delete', 'move']);
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);

const MUTATING_FILE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write',
  'edit',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'patch_file',
  'apply_patch',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'notebook_edit',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'insert_edit',
  'save_file',
  'file_write',
  'file_edit',
  'mkdir',
  'create_directory',
]);

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'list_files',
  'find_by_name',
  'grep_search',
  'glob',
  'search_files',
  'read',
  'ls',
  'cat',
  'grep',
  'ripgrep',
]);

const FIND_FORBIDDEN_FLAGS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const GIT_BRANCH_SHORT_FLAGS = new Set(['a', 'r', 'v', 'i', 'l']);
const GIT_BRANCH_BOOL_LONG_FLAGS = new Set([
  '--all',
  '--remotes',
  '--verbose',
  '--show-current',
  '--ignore-case',
  '--no-color',
  '--no-column',
  '--no-abbrev',
  '--list',
  '--quiet',
]);
const GIT_BRANCH_VALUE_LONG_FLAGS = new Set([
  '--format',
  '--sort',
  '--color',
  '--abbrev',
  '--contains',
  '--no-contains',
  '--points-at',
  '--column',
]);
const GIT_BRANCH_OPTIONAL_VALUE_LONG_FLAGS = new Set(['--merged', '--no-merged']);

function stripToolNamespace(toolName = '') {
  const raw = String(toolName || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('__')) return raw.slice(raw.lastIndexOf('__') + 2);
  if (raw.includes(':')) return raw.slice(raw.lastIndexOf(':') + 1);
  if (raw.includes('/')) return raw.slice(raw.lastIndexOf('/') + 1);
  return raw;
}

function isMutatingFileToolName(shortName = '') {
  if (!shortName) return false;
  if (MUTATING_FILE_TOOL_NAMES.has(shortName)) return true;
  return /^(write|edit|delete|remove|create|patch|apply|replace|modify|rename|move|save)_(file|files|dir|directory|content|patch|notebook)/i.test(
    shortName
  );
}

/**
 * Strictly tokenize a single-line POSIX shell command into pipeline segments (`cmd1 | cmd2`).
 * Rejects command chaining (`;`, `&&`, `||`, `&`), redirection (`>`, `<`, `|&`),
 * command/parameter substitution (`$(...)`, `${...}`, backticks, `<(...)`, `>(...)`),
 * ANSI-C quoting (`$'...'`), subshells (`(...)`), standalone brace blocks (`{`, `}`),
 * newlines/NUL bytes, and malformed quotes.
 */
export function tokenizeShellPipeline(rawCommand) {
  if (typeof rawCommand !== 'string') {
    return { ok: false, segments: [], reason: 'Command must be a string', rule: 'invalid_command' };
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { ok: false, segments: [], reason: 'Command is empty', rule: 'empty_command' };
  }
  if (/[\r\n\0]/.test(rawCommand)) {
    return {
      ok: false,
      segments: [],
      reason: 'Multiline commands and control characters are rejected',
      rule: 'shell_multiline',
    };
  }

  const segments = [[]];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = () => {
    if (!hasToken) return;
    segments[segments.length - 1].push(current);
    current = '';
    hasToken = false;
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) {
          return {
            ok: false,
            segments: [],
            reason: 'Unclosed escape sequence in double quotes',
            rule: 'shell_malformed_quote',
          };
        }
        current += trimmed[++i];
        continue;
      }
      if (ch === '`') {
        return {
          ok: false,
          segments: [],
          reason: 'Backtick command substitution is rejected',
          rule: 'shell_substitution',
        };
      }
      if (ch === '$' && (next === '(' || next === '{')) {
        return {
          ok: false,
          segments: [],
          reason: 'Shell substitution ($() / ${}) inside double quotes is rejected',
          rule: 'shell_substitution',
        };
      }
      current += ch;
      continue;
    }

    // Unquoted mode
    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) {
        return {
          ok: false,
          segments: [],
          reason: 'Dangling trailing backslash in command',
          rule: 'shell_malformed_quote',
        };
      }
      current += trimmed[++i];
      hasToken = true;
      continue;
    }
    if (ch === ';') {
      return {
        ok: false,
        segments: [],
        reason: 'Shell command chaining (;) is rejected',
        rule: 'shell_chaining',
      };
    }
    if (ch === '&') {
      return {
        ok: false,
        segments: [],
        reason: next === '&' ? 'Shell chaining (&&) is rejected' : 'Shell background/redirection (&) is rejected',
        rule: 'shell_chaining',
      };
    }
    if (ch === '>' || ch === '<') {
      return {
        ok: false,
        segments: [],
        reason: `Shell redirection (${ch}) is rejected`,
        rule: 'shell_redirection',
      };
    }
    if (ch === '`') {
      return {
        ok: false,
        segments: [],
        reason: 'Backtick command substitution is rejected',
        rule: 'shell_substitution',
      };
    }
    if (ch === '(' || ch === ')') {
      return {
        ok: false,
        segments: [],
        reason: 'Shell subshell grouping is rejected',
        rule: 'shell_subshell',
      };
    }
    if (ch === '$' && (next === '(' || next === '{' || next === "'")) {
      return {
        ok: false,
        segments: [],
        reason: 'Shell substitution / ANSI-C quoting is rejected',
        rule: 'shell_substitution',
      };
    }
    if (ch === '|') {
      if (next === '|') {
        return {
          ok: false,
          segments: [],
          reason: 'Shell chaining (||) is rejected',
          rule: 'shell_chaining',
        };
      }
      if (next === '&') {
        return {
          ok: false,
          segments: [],
          reason: 'Shell pipe redirection (|&) is rejected',
          rule: 'shell_redirection',
        };
      }
      flushToken();
      if (segments[segments.length - 1].length === 0) {
        return {
          ok: false,
          segments: [],
          reason: 'Empty pipe segment is rejected',
          rule: 'shell_malformed_pipe',
        };
      }
      if (segments.length >= MAX_PIPELINE_SEGMENTS) {
        return {
          ok: false,
          segments: [],
          reason: `Pipeline exceeds max allowed length (${MAX_PIPELINE_SEGMENTS})`,
          rule: 'shell_pipe_limit',
        };
      }
      segments.push([]);
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    return {
      ok: false,
      segments: [],
      reason: 'Unclosed quote in shell command',
      rule: 'shell_malformed_quote',
    };
  }

  flushToken();
  if (segments[segments.length - 1].length === 0) {
    return {
      ok: false,
      segments: [],
      reason: 'Trailing pipe with empty target is rejected',
      rule: 'shell_malformed_pipe',
    };
  }

  for (const seg of segments) {
    for (const tok of seg) {
      if (tok === '{' || tok === '}') {
        return {
          ok: false,
          segments: [],
          reason: 'Shell brace command grouping is rejected',
          rule: 'shell_subshell',
        };
      }
    }
  }

  return { ok: true, segments, reason: '', rule: '' };
}

function validateFindArgs(args) {
  for (const arg of args) {
    const lower = String(arg || '').toLowerCase();
    if (
      FIND_FORBIDDEN_FLAGS.has(lower) ||
      lower.startsWith('-exec') ||
      lower.startsWith('-ok') ||
      lower.startsWith('-fprint') ||
      lower === '--delete'
    ) {
      return {
        ok: false,
        reason: `Disallowed mutating/executing find flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
  }
  return { ok: true };
}

function validateRgArgs(args) {
  for (const arg of args) {
    if (
      arg === '--pre' ||
      arg.startsWith('--pre=') ||
      arg === '--pre-glob' ||
      arg.startsWith('--pre-glob=') ||
      arg === '--hostname-bin' ||
      arg.startsWith('--hostname-bin=')
    ) {
      return {
        ok: false,
        reason: `Disallowed rg command execution flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
  }
  return { ok: true };
}

function validateTailArgs(args) {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--follow' || arg.startsWith('--follow=')) {
      return {
        ok: false,
        reason: `Disallowed blocking tail flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
    if (/^-[a-zA-Z0-9]+$/.test(arg) && /[fF]/.test(arg)) {
      return {
        ok: false,
        reason: `Disallowed blocking tail flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
  }
  return { ok: true };
}

function validateGitBranchArgs(args) {
  let listMode = false;
  let positionalCount = 0;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      // Remaining tokens are positional; only safe in explicit --list mode
      if (!listMode && i + 1 < args.length) {
        return {
          ok: false,
          reason: 'git branch positional arguments outside --list create/modify branches',
          rule: 'git_mutating_branch',
        };
      }
      break;
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
      if (GIT_BRANCH_BOOL_LONG_FLAGS.has(flagName)) {
        if (eqIdx !== -1) {
          return { ok: false, reason: `Unexpected value on git branch flag "${arg}"`, rule: 'git_mutating_branch' };
        }
        if (flagName === '--list') listMode = true;
        continue;
      }
      if (GIT_BRANCH_VALUE_LONG_FLAGS.has(flagName)) {
        if (eqIdx === -1) {
          if (i + 1 >= args.length) {
            return { ok: false, reason: `Missing value for git branch flag "${flagName}"`, rule: 'git_mutating_branch' };
          }
          i++;
        }
        continue;
      }
      if (GIT_BRANCH_OPTIONAL_VALUE_LONG_FLAGS.has(flagName)) {
        if (eqIdx === -1 && i + 1 < args.length && !args[i + 1].startsWith('-')) {
          i++;
        }
        continue;
      }
      return {
        ok: false,
        reason: `Disallowed or mutating git branch flag "${arg}"`,
        rule: 'git_mutating_branch',
      };
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const chars = arg.slice(1);
      for (const ch of chars) {
        if (!GIT_BRANCH_SHORT_FLAGS.has(ch)) {
          return {
            ok: false,
            reason: `Disallowed or mutating git branch flag "${arg}"`,
            rule: 'git_mutating_branch',
          };
        }
        if (ch === 'l') listMode = true;
      }
      continue;
    }

    positionalCount++;
    if (!listMode) {
      return {
        ok: false,
        reason: `git branch with positional argument "${arg}" creates or modifies branches`,
        rule: 'git_mutating_branch',
      };
    }
  }

  if (positionalCount > 0 && !listMode) {
    return {
      ok: false,
      reason: 'git branch with positional arguments creates or modifies branches',
      rule: 'git_mutating_branch',
    };
  }
  return { ok: true };
}

function validateGitSegment(tokens) {
  // Parse strictly safe global flags before the git subcommand: -C <path>, --no-pager, --no-optional-locks
  let idx = 1;
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const flag = tokens[idx];
    if (flag === '--no-pager' || flag === '--no-optional-locks') {
      idx++;
      continue;
    }
    if (flag === '-C') {
      if (idx + 1 >= tokens.length || !tokens[idx + 1] || tokens[idx + 1].startsWith('-')) {
        return { ok: false, reason: 'Invalid git -C target directory', rule: 'git_unsafe_global_flag' };
      }
      idx += 2;
      continue;
    }
    if (flag.startsWith('-C') && flag.length > 2) {
      idx++;
      continue;
    }
    return {
      ok: false,
      reason: `Disallowed git global flag "${flag}" (e.g. -c/--config-env can execute code)`,
      rule: 'git_unsafe_global_flag',
    };
  }

  if (idx >= tokens.length) {
    return { ok: false, reason: 'Missing git subcommand', rule: 'git_mutating_subcommand' };
  }

  const subcommand = tokens[idx];
  const subArgs = tokens.slice(idx + 1);
  if (!READ_ONLY_GIT_SET.has(subcommand)) {
    return {
      ok: false,
      reason: `git subcommand "${subcommand}" is not in the read-only allowlist`,
      rule: 'git_mutating_subcommand',
      subcommand,
    };
  }

  if (subcommand === 'log' || subcommand === 'diff' || subcommand === 'show') {
    for (const arg of subArgs) {
      if (arg === '--') break;
      if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') {
        return {
          ok: false,
          reason: `Disallowed git ${subcommand} flag "${arg}"`,
          rule: 'git_mutating_flag',
          subcommand,
        };
      }
    }
  }

  if (subcommand === 'branch') {
    const branchCheck = validateGitBranchArgs(subArgs);
    if (!branchCheck.ok) {
      return { ...branchCheck, subcommand };
    }
  }

  return {
    ok: true,
    category: 'read_only',
    rule: 'readonly_git_command',
    reason: `Read-only git command (git ${subcommand})`,
    commandName: 'git',
    subcommand,
  };
}

function isExactHandoffCliScript(scriptArg, cliPath, cwd) {
  if (!scriptArg || scriptArg.startsWith('-')) return false;
  const expected = path.resolve(cliPath || path.join(TOOL_ROOT, 'bin/handoff.js'));
  const resolved = path.resolve(cwd || TOOL_ROOT, scriptArg);
  return resolved === expected;
}

function parseHandoffCliSegment(tokens, { cliPath, cwd } = {}) {
  const cmd = tokens[0];
  if (cmd === 'handoff') {
    if (tokens.length < 2) {
      return { isHandoff: true, subcommand: '', args: [] };
    }
    return { isHandoff: true, subcommand: tokens[1], args: tokens.slice(2) };
  }
  if ((cmd === 'node' || cmd === process.execPath) && tokens.length >= 2) {
    const scriptArg = tokens[1];
    if (isExactHandoffCliScript(scriptArg, cliPath, cwd)) {
      return {
        isHandoff: true,
        subcommand: tokens[2] || '',
        args: tokens.slice(3),
      };
    }
  }
  return { isHandoff: false, subcommand: '', args: [] };
}

function validateSingleSegment(tokens, { cliPath, cwd, inPipeline = false } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { ok: false, category: 'unsafe', reason: 'Empty command segment', rule: 'empty_command' };
  }

  const cmd = tokens[0];
  const args = tokens.slice(1);

  // 1. Handoff CLI (`handoff ...` or `node /path/to/bin/handoff.js ...`)
  const handoffParsed = parseHandoffCliSegment(tokens, { cliPath, cwd });
  if (handoffParsed.isHandoff) {
    const sub = String(handoffParsed.subcommand || '').trim();
    if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
      return {
        ok: true,
        category: 'read_only',
        rule: 'readonly_handoff_cli',
        reason: 'Read-only Handoff CLI help',
        commandName: 'handoff',
        subcommand: sub || 'help',
      };
    }
    if (READ_ONLY_HANDOFF_SET.has(sub)) {
      return {
        ok: true,
        category: 'read_only',
        rule: 'readonly_handoff_cli',
        reason: `Read-only Handoff CLI command (handoff ${sub})`,
        commandName: 'handoff',
        subcommand: sub,
      };
    }
    if (!inPipeline && AGENT_TRIAGE_HANDOFF_SET.has(sub)) {
      return {
        ok: true,
        category: 'handoff_triage',
        rule: 'handoff_triage_cli',
        reason: `Handoff triage/proposal command (handoff ${sub})`,
        commandName: 'handoff',
        subcommand: sub,
      };
    }
    if (!inPipeline && sub === 'dispatch') {
      return {
        ok: true,
        category: 'handoff_dispatch',
        rule: 'handoff_dispatch_cli',
        reason: 'Handoff direct dispatch command (handoff dispatch)',
        commandName: 'handoff',
        subcommand: 'dispatch',
      };
    }
    return {
      ok: false,
      category: 'mutating',
      reason: `Handoff CLI subcommand "${sub}" is not read-only`,
      rule: 'handoff_mutating_cli',
      commandName: 'handoff',
      subcommand: sub,
    };
  }

  // 2. Git read-only subcommands
  if (cmd === 'git') {
    const gitCheck = validateGitSegment(tokens);
    if (!gitCheck.ok) {
      return {
        ok: false,
        category: 'mutating',
        reason: gitCheck.reason,
        rule: gitCheck.rule,
        commandName: 'git',
        subcommand: gitCheck.subcommand || '',
      };
    }
    return gitCheck;
  }

  // 3. Strictly allowlisted read-only POSIX inspection binaries
  if (READ_ONLY_SHELL_SET.has(cmd)) {
    if (cmd === 'find') {
      const check = validateFindArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'rg') {
      const check = validateRgArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'tail') {
      const check = validateTailArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    }
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_shell_allowlist',
      reason: `Read-only shell command (${cmd})`,
      commandName: cmd,
    };
  }

  return {
    ok: false,
    category: 'mutating',
    reason: `Command "${cmd}" is not in the read-only shell allowlist`,
    rule: 'shell_not_allowlisted',
    commandName: cmd,
  };
}

/**
 * Inspect a shell command string and classify it as:
 * - `read_only`: strictly read-only single command or pipeline of read-only allowlisted commands
 * - `handoff_triage`: standalone `handoff propose-create|propose-update|propose-dispatch`
 * - `handoff_dispatch`: standalone `handoff dispatch`
 * - `unsafe`: contains chaining, redirection, substitution, or malformed shell syntax
 * - `mutating`: non-allowlisted command, mutating git/handoff subcommand, or dangerous flag
 */
export function classifyShellCommand(command, { cliPath, cwd } = {}) {
  const parsed = tokenizeShellPipeline(command);
  if (!parsed.ok) {
    return {
      category: 'unsafe',
      reason: parsed.reason,
      rule: parsed.rule,
    };
  }

  const segments = parsed.segments;
  if (segments.length === 1) {
    const res = validateSingleSegment(segments[0], { cliPath, cwd, inPipeline: false });
    return {
      category: res.category,
      reason: res.reason,
      rule: res.rule,
      commandName: res.commandName || '',
      subcommand: res.subcommand || '',
    };
  }

  // Pipeline: EVERY segment must independently pass the strictly read-only allowlist
  const names = [];
  for (let i = 0; i < segments.length; i++) {
    const res = validateSingleSegment(segments[i], { cliPath, cwd, inPipeline: true });
    if (!res.ok || res.category !== 'read_only') {
      return {
        category: i === 0 ? res.category : 'unsafe',
        reason:
          i > 0
            ? `Non-allowlisted pipe target "${segments[i][0] || ''}": ${res.reason}`
            : res.reason,
        rule: i > 0 ? 'shell_pipe_target_disallowed' : res.rule,
        commandName: res.commandName || segments[i][0] || '',
        subcommand: res.subcommand || '',
      };
    }
    names.push(res.subcommand ? `${res.commandName} ${res.subcommand}` : res.commandName);
  }

  return {
    category: 'read_only',
    rule: 'readonly_shell_pipeline',
    reason: `Read-only shell pipeline (${names.join(' | ')})`,
    commandName: names[0] || '',
  };
}

/**
 * Classify an ACP normalized permission request into tool categories.
 */
export function classifyToolRequest(reqInfo = {}) {
  const toolName = stripToolNamespace(reqInfo.toolName || reqInfo.title || '');
  const kind = String(reqInfo.kind || '').trim().toLowerCase();
  const rawInput = reqInfo.rawInput && typeof reqInfo.rawInput === 'object' ? reqInfo.rawInput : {};
  const command = String(
    reqInfo.command || rawInput.CommandLine || rawInput.command || rawInput.cmd || ''
  ).trim();

  // Fail closed: any command payload or execute kind/shell tool is evaluated as a shell command
  if (command || kind === 'execute' || SHELL_TOOL_NAMES.has(toolName)) {
    return { category: 'shell', toolName, kind, command };
  }

  if (MUTATING_FILE_KINDS.has(kind) || isMutatingFileToolName(toolName)) {
    return { category: 'mutating_file', toolName, kind, command: '' };
  }

  if (READ_ONLY_TOOL_KINDS.has(kind) || READ_ONLY_TOOL_NAMES.has(toolName)) {
    return { category: 'read_only', toolName, kind, command: '' };
  }

  return { category: 'other', toolName, kind, command: '' };
}

/**
 * Pick a safe ACP option from `reqInfo.options`.
 * For auto-allow, strictly prefers single-use `allow_once` (never auto-selects `allow_always`
 * unless `allowPersistent` is explicitly true) so future mutating invocations remain gated.
 */
export function selectPermissionOption(
  options = [],
  decision = 'allow',
  { allowPersistent = false, author = 'runner:permission-policy', reason = '' } = {}
) {
  const list = Array.isArray(options) ? options.filter((o) => o && typeof o === 'object') : [];
  const decidedAt = new Date().toISOString();

  if (decision === 'allow') {
    const isPersistent = (o) => {
      const k = String(o.kind || '').toLowerCase();
      const id = String(o.optionId || '').toLowerCase();
      const name = String(o.name || '').toLowerCase();
      return k.includes('always') || id.includes('always') || /\balways\b/.test(name);
    };
    const isAllow = (o) => {
      const k = String(o.kind || '').toLowerCase();
      const id = String(o.optionId || '').toLowerCase();
      const name = String(o.name || '').toLowerCase();
      return (
        k.startsWith('allow') ||
        id.startsWith('allow') ||
        /^(allow|approve|yes)\b/.test(name)
      );
    };

    let chosen =
      list.find((o) => String(o.kind || '').toLowerCase() === 'allow_once') ||
      list.find((o) => String(o.optionId || '').toLowerCase() === 'allow_once') ||
      list.find((o) => isAllow(o) && !isPersistent(o)) ||
      (allowPersistent ? list.find((o) => isAllow(o)) : null) ||
      null;

    if (!chosen || !chosen.optionId) return null;
    return {
      outcome: 'selected',
      optionId: String(chosen.optionId),
      optionName: String(chosen.name || 'Allow once'),
      optionKind: String(chosen.kind || 'allow_once'),
      decidedBy: author,
      decidedAt,
      ...(reason ? { reason } : {}),
    };
  }

  // Deny
  const isReject = (o) => {
    const k = String(o.kind || '').toLowerCase();
    const id = String(o.optionId || '').toLowerCase();
    const name = String(o.name || '').toLowerCase();
    return (
      k.startsWith('reject') ||
      k.startsWith('deny') ||
      id.startsWith('reject') ||
      id.startsWith('deny') ||
      /^(reject|deny|no)\b/.test(name)
    );
  };

  const chosen =
    list.find((o) => String(o.kind || '').toLowerCase() === 'reject_once') ||
    list.find((o) => String(o.optionId || '').toLowerCase() === 'reject_once') ||
    list.find((o) => isReject(o)) ||
    null;

  if (!chosen || !chosen.optionId) {
    return {
      outcome: 'cancelled',
      optionId: '',
      optionName: 'Denied',
      optionKind: 'cancelled',
      decidedBy: author,
      decidedAt,
      ...(reason ? { reason } : {}),
    };
  }

  return {
    outcome: 'selected',
    optionId: String(chosen.optionId),
    optionName: String(chosen.name || 'Reject'),
    optionKind: String(chosen.kind || 'reject_once'),
    decidedBy: author,
    decidedAt,
    ...(reason ? { reason } : {}),
  };
}

function buildReadOnlyDenyReason({ isAgent, detail }) {
  if (isAgent) {
    return `Blocked in Advisor (read-only) mode: ${detail}. Switch to Hands-On mode or dispatch a dedicated ticket to make repository changes.`;
  }
  return `Blocked in read-only sandbox mode: ${detail}. Switch to an unsandboxed Work session to modify files or run mutating commands.`;
}

/**
 * Evaluate an incoming ACP `session/request_permission` payload against Handoff's
 * Smart Read-Only Permission Gate and Project Agent Dispatch Policy.
 *
 * Returns:
 * - `{ decision: 'allow', rule, reason, resolution }` — silently auto-approve via `allow_once`
 * - `{ decision: 'deny', rule, reason, resolution }`  — cleanly auto-deny via `reject_once`
 * - `{ decision: 'ask', rule, reason }`               — fall through to interactive Handoff approval card
 */
export function evaluatePermissionRequest(reqInfo = {}, context = {}) {
  const isAgent = Boolean(context.isAgent);
  const action = String(context.action || 'message').trim().toLowerCase();
  // Ticket Plan mode is prompt-driven (no hard runner-side auto-deny unless explicitly sandboxed);
  // Project/Workspace Agent Advisor mode remains hard read-only for concurrency safety.
  const isReadOnly =
    context.readOnly !== undefined
      ? Boolean(context.readOnly)
      : Boolean(context.sandbox) || (isAgent && action === 'plan');
  const dispatchPolicy =
    String(context.dispatchPolicy || 'approval').trim().toLowerCase() === 'direct'
      ? 'direct'
      : 'approval';
  const options = Array.isArray(reqInfo?.options) ? reqInfo.options : [];

  const classified = classifyToolRequest(reqInfo);

  // 1. Read-only non-shell tools (read_file, grep_search, list_dir, kind='read'|'search')
  if (classified.category === 'read_only') {
    const reason = `Auto-approved read-only tool (${classified.toolName || classified.kind || 'read'})`;
    const resolution = selectPermissionOption(options, 'allow', { allowPersistent: false, reason });
    if (!resolution) {
      return {
        decision: 'ask',
        rule: 'no_single_use_allow_option',
        reason: 'No single-use allow option offered by harness; falling back to user prompt',
      };
    }
    return { decision: 'allow', rule: 'readonly_tool', reason, resolution };
  }

  // 2. File edit/write/delete tools
  if (classified.category === 'mutating_file') {
    if (isReadOnly) {
      const label = reqInfo.toolName || reqInfo.title || classified.toolName || 'file edit';
      const targetSuffix = reqInfo.filePath ? ` on ${reqInfo.filePath}` : '';
      const reason = buildReadOnlyDenyReason({
        isAgent,
        detail: `file edit (${label}${targetSuffix}) is disabled`,
      });
      const resolution = selectPermissionOption(options, 'deny', { reason });
      return { decision: 'deny', rule: 'readonly_deny_file_edit', reason, resolution };
    }
    return {
      decision: 'ask',
      rule: 'writable_ask_file_edit',
      reason: `File edit (${classified.toolName || 'edit'}) requires user approval in writable mode`,
    };
  }

  // 3. Shell / command execution tools
  if (classified.category === 'shell') {
    if (!classified.command) {
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent,
          detail: 'empty or uninspectable shell command cannot be verified as read-only',
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_empty_shell',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_empty_shell',
        reason: 'Uninspectable shell command requires user approval',
      };
    }

    const shell = classifyShellCommand(classified.command, {
      cliPath: context.cliPath,
      cwd: context.cwd,
    });

    if (shell.category === 'read_only') {
      const resolution = selectPermissionOption(options, 'allow', {
        allowPersistent: false,
        reason: shell.reason,
      });
      if (!resolution) {
        return {
          decision: 'ask',
          rule: 'no_single_use_allow_option',
          reason: 'No single-use allow_once option offered for read-only shell command; falling back to user prompt',
        };
      }
      return {
        decision: 'allow',
        rule: shell.rule,
        reason: shell.reason,
        resolution,
      };
    }

    if (shell.category === 'handoff_triage') {
      if (isAgent) {
        const reason = `Allowed Project Agent Handoff triage command (handoff ${shell.subcommand})`;
        const resolution = selectPermissionOption(options, 'allow', {
          allowPersistent: false,
          reason,
        });
        if (!resolution) {
          return {
            decision: 'ask',
            rule: 'no_single_use_allow_option',
            reason: 'No single-use allow_once option offered for Handoff triage command',
          };
        }
        return {
          decision: 'allow',
          rule: 'agent_handoff_triage',
          reason,
          resolution,
        };
      }
      if (isReadOnly) {
        const reason =
          'Blocked in read-only sandbox mode: do not invoke Handoff proposal CLI during read-only runs — output your response directly.';
        return {
          decision: 'deny',
          rule: 'plan_deny_handoff_cli',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_handoff_cli',
        reason: shell.reason,
      };
    }

    if (shell.category === 'handoff_dispatch') {
      if (isAgent) {
        if (dispatchPolicy === 'direct') {
          const reason = 'Allowed Project Agent direct dispatch (Dispatch Policy = Direct Dispatch)';
          const resolution = selectPermissionOption(options, 'allow', {
            allowPersistent: false,
            reason,
          });
          if (!resolution) {
            return {
              decision: 'ask',
              rule: 'no_single_use_allow_option',
              reason: 'No single-use allow_once option offered for direct dispatch',
            };
          }
          return {
            decision: 'allow',
            rule: 'agent_direct_dispatch',
            reason,
            resolution,
          };
        }
        const reason =
          'Blocked by Dispatch Policy (Ask via Dispatch Card): direct `handoff dispatch` is disabled. Use `handoff propose-dispatch` instead so the user can approve or override via a Dispatch Card.';
        return {
          decision: 'deny',
          rule: 'agent_dispatch_policy_approval',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent: false,
          detail: 'direct `handoff dispatch` is not allowed',
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_dispatch',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_dispatch',
        reason: shell.reason,
      };
    }

    // Mutating or unsafe shell command (chaining, redirection, substitution, non-allowlisted command/pipe)
    if (isReadOnly) {
      const reason = buildReadOnlyDenyReason({
        isAgent,
        detail: shell.reason,
      });
      return {
        decision: 'deny',
        rule: shell.rule || 'readonly_deny_shell',
        reason,
        resolution: selectPermissionOption(options, 'deny', { reason }),
      };
    }

    return {
      decision: 'ask',
      rule: shell.rule || 'writable_ask_shell',
      reason: shell.reason,
    };
  }

  // 4. Other tools (e.g. fetch, browser, unknown MCP tools) -> ask interactively
  return {
    decision: 'ask',
    rule: 'default_ask',
    reason: `Tool "${reqInfo.toolName || reqInfo.title || 'tool'}" requires user approval`,
  };
}
