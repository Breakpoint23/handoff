import fs from 'node:fs';
import path from 'node:path';
import { TOOL_ROOT } from '../config.js';
import { tokenizeShellCommand } from './shell-parser.js';
import {
  ENV_PREFIX_RE,
  isPythonVerifyExecutable,
  validatePythonVerifySegment,
} from './python-validators.js';
import {
  parsePrIdentity,
  validateGitMergeSessionSubcommand,
  validateGhMergeSegment,
} from './merge-validators.js';
import {
  isProtectedBranchName,
  validateGitDeliverySubcommand,
  validateGhDeliverySegment,
} from './delivery-validators.js';

export { parsePrIdentity, isProtectedBranchName };

export const READ_ONLY_SHELL_COMMANDS = Object.freeze([
  // Original 9 inspection commands (preserved for backward compatibility)
  'grep',
  'rg',
  'ls',
  'find',
  'cat',
  'head',
  'tail',
  'wc',
  'stat',
  // Expanded standard non-mutating inspection commands
  'egrep',
  'fgrep',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'file',
  'tree',
  'du',
  'pwd',
  'which',
  'jq',
  'sed',
  'xargs',
  'echo',
  'printf',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'nl',
  'cmp',
  'comm',
  'paste',
  'column',
  'tac',
  'rev',
  'sha256sum',
  'md5sum',
  'shasum',
  'uname',
  'date',
  'id',
  'whoami',
  'true',
  'false',
  'test',
]);

export const READ_ONLY_GIT_SUBCOMMANDS = Object.freeze([
  // Original 6 read-only git subcommands
  'status',
  'log',
  'diff',
  'branch',
  'show',
  'rev-parse',
  // Expanded read-only git inspection subcommands
  'ls-files',
  'ls-tree',
  'rev-list',
  'merge-base',
  'describe',
  'shortlog',
  'blame',
  'grep',
  'cat-file',
  'name-rev',
  'for-each-ref',
  'tag',
  'remote',
  'stash',
]);

export const READ_ONLY_HANDOFF_SUBCOMMANDS = Object.freeze([
  'list',
  'show',
  'status',
  'projects',
  'proposals',
  'qa-seed',
]);

export const AGENT_TRIAGE_HANDOFF_SUBCOMMANDS = Object.freeze([
  'propose-create',
  'propose-update',
  'propose-dispatch',
]);

export const BUS_HANDOFF_SUBCOMMANDS = Object.freeze([
  'notify',
  'ask',
  'delegate',
]);

export const VERIFICATION_ELIGIBLE_STAGE_PREFIXES = Object.freeze([
  'stage-explore',
  'stage-plan',
  'stage-plan-revise',
  'stage-plan-review',
  'stage-review',
]);

export const DENIED_SHELL_COMMANDS = Object.freeze({
  mutatingFile: Object.freeze([
    'rm',
    'rmdir',
    'unlink',
    'mv',
    'cp',
    'touch',
    'mkdir',
    'mkfifo',
    'mknod',
    'mktemp',
    'chmod',
    'chown',
    'chgrp',
    'chattr',
    'setfacl',
    'ln',
    'tee',
    'sponge',
    'patch',
    'dd',
    'truncate',
    'shred',
    'install',
    'rename',
    'tar',
    'zip',
    'unzip',
    'gzip',
    'gunzip',
    'bzip2',
    'bunzip2',
    'xz',
    'unxz',
    'zstd',
    '7z',
    'split',
    'csplit',
    'ed',
    'ex',
    'vi',
    'vim',
    'nvim',
    'nano',
    'emacs',
    'code',
    'sd',
    'yq',
    'fd',
  ]),
  interpreter: Object.freeze([
    'sh',
    'bash',
    'zsh',
    'dash',
    'ash',
    'ksh',
    'csh',
    'tcsh',
    'fish',
    'pwsh',
    'powershell',
    'cmd',
    'busybox',
    'python',
    'python2',
    'python3',
    'pypy',
    'pypy3',
    'perl',
    'ruby',
    'irb',
    'php',
    'lua',
    'luajit',
    'awk',
    'gawk',
    'mawk',
    'nawk',
    'deno',
    'bun',
    'tsx',
    'ts-node',
    'npx',
    'pnpx',
    'yarn',
    'pnpm',
    'pip',
    'pip3',
    'uv',
    'poetry',
    'gem',
    'bundle',
    'cargo',
    'go',
    'rustc',
    'gcc',
    'g++',
    'clang',
    'clang++',
    'make',
    'cmake',
    'ninja',
    'rscript',
    'julia',
    'env',
    'printenv',
    'sudo',
    'su',
    'doas',
    'pkexec',
    'eval',
    'exec',
    'source',
    '.',
    'command',
    'builtin',
    'nohup',
    'timeout',
    'stdbuf',
    'nice',
    'ionice',
    'chrt',
    'taskset',
    'setsid',
    'strace',
    'ltrace',
    'gdb',
    'lldb',
    'script',
    'expect',
    'screen',
    'tmux',
    'at',
    'batch',
    'crontab',
    'watch',
    'parallel',
    'export',
    'unset',
    'set',
    'declare',
    'typeset',
    'alias',
    'trap',
    'umask',
    'ulimit',
    'chroot',
    'nsenter',
    'unshare',
    'bwrap',
    'firejail',
  ]),
  infra: Object.freeze([
    'docker',
    'docker-compose',
    'podman',
    'nerdctl',
    'kubectl',
    'helm',
    'kustomize',
    'terraform',
    'tofu',
    'ansible',
    'ansible-playbook',
    'vagrant',
    'aws',
    'gcloud',
    'az',
    'doctl',
    'flyctl',
    'vercel',
    'netlify',
    'heroku',
    'railway',
    'coolify',
    'systemctl',
    'service',
    'journalctl',
    'launchctl',
    'pm2',
    'supervisorctl',
    'kill',
    'killall',
    'pkill',
    'reboot',
    'shutdown',
    'poweroff',
    'halt',
    'init',
    'mount',
    'umount',
    'fdisk',
    'parted',
    'mkfs',
    'fsck',
    'iptables',
    'nft',
    'ufw',
    'firewall-cmd',
    'ip',
    'ifconfig',
    'route',
    'sysctl',
    'useradd',
    'userdel',
    'usermod',
    'passwd',
    'visudo',
    'apt',
    'apt-get',
    'dpkg',
    'yum',
    'dnf',
    'rpm',
    'pacman',
    'apk',
    'brew',
    'snap',
    'flatpak',
    'psql',
    'mysql',
    'mariadb',
    'sqlite3',
    'mongosh',
    'redis-cli',
    'pg_dump',
    'pg_restore',
    'svn',
    'hg',
  ]),
  network: Object.freeze([
    'curl',
    'wget',
    'http',
    'httpie',
    'xh',
    'fetch',
    'ssh',
    'scp',
    'sftp',
    'rsync',
    'rcp',
    'ftp',
    'lftp',
    'nc',
    'netcat',
    'ncat',
    'socat',
    'telnet',
    'nmap',
    'ping',
    'dig',
    'nslookup',
    'host',
    'whois',
    'openssl',
    'gpg',
    'mail',
    'sendmail',
  ]),
});

const READ_ONLY_SHELL_SET = new Set(READ_ONLY_SHELL_COMMANDS);
const READ_ONLY_GIT_SET = new Set(READ_ONLY_GIT_SUBCOMMANDS);
const READ_ONLY_HANDOFF_SET = new Set(READ_ONLY_HANDOFF_SUBCOMMANDS);
const AGENT_TRIAGE_HANDOFF_SET = new Set(AGENT_TRIAGE_HANDOFF_SUBCOMMANDS);
const BUS_HANDOFF_SET = new Set(BUS_HANDOFF_SUBCOMMANDS);

const DENIED_MUTATING_FILE_SET = new Set(DENIED_SHELL_COMMANDS.mutatingFile);
const DENIED_INTERPRETER_SET = new Set(DENIED_SHELL_COMMANDS.interpreter);
const DENIED_INFRA_SET = new Set(DENIED_SHELL_COMMANDS.infra);
const DENIED_NETWORK_SET = new Set(DENIED_SHELL_COMMANDS.network);
const VERSIONED_DENIED_RE =
  /^(python|perl|ruby|php|lua|bash|zsh|dash|ksh|csh|tcsh|fish|pwsh|gcc|g\+\+|clang|clang\+\+|psql|mysql|sqlite)\d*(\.\d+)*$/i;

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

const XARGS_FLAG_SAFE_TARGETS = new Set([
  'wc',
  'head',
  'cat',
  'stat',
  'file',
  'ls',
  'sha256sum',
  'md5sum',
  'shasum',
  'basename',
  'dirname',
  'echo',
]);
const XARGS_GUARDED_INSPECTION_TARGETS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'tail']);

const GH_READ_ONLY_SUBCOMMANDS = {
  pr: new Set(['view', 'list', 'diff', 'checks', 'status']),
  issue: new Set(['view', 'list', 'status']),
  repo: new Set(['view']),
  run: new Set(['list', 'view']),
  auth: new Set(['status']),
};

export function isVerificationStage(stageKey = '') {
  const key = String(stageKey || '').trim().toLowerCase();
  if (!key) return false;
  return VERIFICATION_ELIGIBLE_STAGE_PREFIXES.some(
    (prefix) => key === prefix || key.startsWith(`${prefix}-`)
  );
}

function checkExplicitDenylist(cmd) {
  const lower = String(cmd || '').toLowerCase();
  if (DENIED_MUTATING_FILE_SET.has(lower)) {
    return {
      denied: true,
      rule: 'shell_denied_mutating_file',
      reason: `Mutating file/archive command "${cmd}" is blocked in read-only mode`,
    };
  }
  if (DENIED_INTERPRETER_SET.has(lower) || VERSIONED_DENIED_RE.test(lower)) {
    return {
      denied: true,
      rule: 'shell_denied_interpreter',
      reason: `Shell/interpreter/wrapper command "${cmd}" is blocked in read-only mode`,
    };
  }
  if (DENIED_INFRA_SET.has(lower)) {
    return {
      denied: true,
      rule: 'shell_denied_infra',
      reason: `Infrastructure/process/DB command "${cmd}" is blocked in read-only mode`,
    };
  }
  if (DENIED_NETWORK_SET.has(lower)) {
    return {
      denied: true,
      rule: 'shell_denied_network',
      reason: `Network/remote command "${cmd}" is blocked in read-only mode`,
    };
  }
  return { denied: false };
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

function validateSortArgs(args) {
  for (const arg of args) {
    if (arg === '--') break;
    if (
      arg === '-o' ||
      arg === '--output' ||
      arg.startsWith('--output=') ||
      arg === '--compress-program' ||
      arg.startsWith('--compress-program=')
    ) {
      return {
        ok: false,
        reason: `Disallowed mutating/executing sort flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
    if (/^-[a-zA-Z]+$/.test(arg) && arg.includes('o')) {
      return {
        ok: false,
        reason: `Disallowed mutating sort output flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }
  }
  return { ok: true };
}

function validateUniqArgs(args) {
  const VALUE_FLAGS = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']);
  let positionals = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      if (VALUE_FLAGS.has(arg)) {
        i++;
      }
      continue;
    }
    positionals++;
    if (positionals > 1) {
      return {
        ok: false,
        reason: 'uniq with an output file argument writes to disk and is disallowed',
        rule: 'shell_mutating_flag',
      };
    }
  }
  return { ok: true };
}

function validateDuArgs(args) {
  const LONG_VALUE_FLAGS = new Set([
    '--max-depth',
    '--block-size',
    '--exclude',
    '--threshold',
    '--time-style',
  ]);
  const SHORT_VALUE_FLAGS = new Set(['d', 'B', 't']);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-') || arg === '-') continue;

    if (arg.startsWith('--')) {
      const lower = arg.toLowerCase();
      if (lower.startsWith('--f') || lower.startsWith('--exclude-')) {
        return {
          ok: false,
          reason: `Disallowed file-reading du flag "${arg}"`,
          rule: 'shell_mutating_flag',
        };
      }
      if (LONG_VALUE_FLAGS.has(arg) && i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }

    for (let j = 1; j < arg.length; j++) {
      const ch = arg[j];
      if (ch === 'X') {
        return {
          ok: false,
          reason: `Disallowed file-reading du flag "${arg}"`,
          rule: 'shell_mutating_flag',
        };
      }
      if (SHORT_VALUE_FLAGS.has(ch)) {
        if (j === arg.length - 1 && i + 1 < args.length && !args[i + 1].startsWith('-')) {
          i++;
        }
        break;
      }
    }
  }
  return { ok: true };
}

function skipSedDelimited(script, startIdx, delim) {
  let i = startIdx;
  while (i < script.length) {
    const ch = script[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === delim) {
      return i + 1;
    }
    i++;
  }
  return -1;
}

function validateSedScript(script) {
  if (typeof script !== 'string' || !script.trim()) {
    return { ok: false, reason: 'Empty sed script is rejected', rule: 'shell_mutating_flag' };
  }
  if (/[\r\n]/.test(script)) {
    return {
      ok: false,
      reason: 'Multiline sed scripts containing CR/LF are rejected',
      rule: 'shell_mutating_flag',
    };
  }
  const len = script.length;
  let i = 0;

  while (i < len) {
    while (i < len && (script[i] === ' ' || script[i] === '\t' || script[i] === ';' || script[i] === '{' || script[i] === '}')) {
      i++;
    }
    if (i >= len) break;

    // Optional address range (up to 2 addresses separated by ',')
    for (let addrPass = 0; addrPass < 2 && i < len; addrPass++) {
      if (addrPass === 1) {
        while (i < len && (script[i] === ' ' || script[i] === '\t')) i++;
        if (script[i] !== ',') break;
        i++;
        while (i < len && (script[i] === ' ' || script[i] === '\t')) i++;
      }
      if (i >= len) break;

      if (script[i] === '/') {
        const nextIdx = skipSedDelimited(script, i + 1, '/');
        if (nextIdx === -1) {
          return { ok: false, reason: 'Unterminated regex address in sed script', rule: 'shell_mutating_flag' };
        }
        i = nextIdx;
        while (i < len && (script[i] === 'I' || script[i] === 'M')) i++;
      } else if (script[i] === '\\' && i + 1 < len) {
        const delim = script[i + 1];
        const nextIdx = skipSedDelimited(script, i + 2, delim);
        if (nextIdx === -1) {
          return { ok: false, reason: 'Unterminated delimited address in sed script', rule: 'shell_mutating_flag' };
        }
        i = nextIdx;
        while (i < len && (script[i] === 'I' || script[i] === 'M')) i++;
      } else if (script[i] === '$' || script[i] === '+' || script[i] === '~' || (script[i] >= '0' && script[i] <= '9')) {
        if (script[i] === '$' || script[i] === '+' || script[i] === '~') i++;
        while (i < len && ((script[i] >= '0' && script[i] <= '9') || script[i] === '~')) i++;
      } else {
        break;
      }
    }

    while (i < len && (script[i] === ' ' || script[i] === '\t' || script[i] === '!')) i++;
    if (i >= len) break;
    if (script[i] === '{' || script[i] === '}' || script[i] === ';') continue;

    const cmd = script[i++];
    if (cmd === '#') break; // comment to end of line

    if (cmd === 'e' || cmd === 'w' || cmd === 'W' || cmd === 'r' || cmd === 'R') {
      return {
        ok: false,
        reason: `Disallowed sed "${cmd}" command (file I/O or shell execution)`,
        rule: 'shell_mutating_flag',
      };
    }

    if (cmd === 's') {
      if (i >= len || script[i] === ' ' || script[i] === '\t' || script[i] === ';') {
        return { ok: false, reason: 'Malformed sed s/// command', rule: 'shell_mutating_flag' };
      }
      const delim = script[i++];
      const afterPat = skipSedDelimited(script, i, delim);
      if (afterPat === -1) {
        return { ok: false, reason: 'Unterminated sed s/// pattern', rule: 'shell_mutating_flag' };
      }
      const afterRepl = skipSedDelimited(script, afterPat, delim);
      if (afterRepl === -1) {
        return { ok: false, reason: 'Unterminated sed s/// replacement', rule: 'shell_mutating_flag' };
      }
      i = afterRepl;
      while (i < len && script[i] !== ';' && script[i] !== '}' && script[i] !== ' ' && script[i] !== '\t') {
        const flag = script[i++];
        if (flag === 'e' || flag === 'w' || flag === 'W') {
          return {
            ok: false,
            reason: `Disallowed sed s/// "${flag}" flag (file write or shell execution)`,
            rule: 'shell_mutating_flag',
          };
        }
        if (!/[gpimIM0-9]/.test(flag)) {
          return {
            ok: false,
            reason: `Unrecognized sed s/// flag "${flag}"`,
            rule: 'shell_mutating_flag',
          };
        }
      }
      continue;
    }

    if (cmd === 'y') {
      if (i >= len) {
        return { ok: false, reason: 'Malformed sed y/// command', rule: 'shell_mutating_flag' };
      }
      const delim = script[i++];
      const afterSrc = skipSedDelimited(script, i, delim);
      if (afterSrc === -1) {
        return { ok: false, reason: 'Unterminated sed y/// source', rule: 'shell_mutating_flag' };
      }
      const afterDst = skipSedDelimited(script, afterSrc, delim);
      if (afterDst === -1) {
        return { ok: false, reason: 'Unterminated sed y/// destination', rule: 'shell_mutating_flag' };
      }
      i = afterDst;
      continue;
    }

    if ('pPdDnNqQ=hHgGxlzF'.includes(cmd)) {
      if ((cmd === 'q' || cmd === 'Q') && i < len) {
        while (i < len && (script[i] === ' ' || script[i] === '\t' || (script[i] >= '0' && script[i] <= '9'))) {
          i++;
        }
      }
      continue;
    }

    if ('btT:'.includes(cmd)) {
      while (i < len && script[i] !== ';' && script[i] !== '}') i++;
      continue;
    }

    if ('aic'.includes(cmd)) {
      // Text insert/append/change only writes to stdout, never modifies files without -i
      break;
    }

    return {
      ok: false,
      reason: `Disallowed or unrecognized sed command "${cmd}"`,
      rule: 'shell_mutating_flag',
    };
  }

  return { ok: true };
}

function validateSedArgs(args) {
  const scripts = [];
  let sawExpressionFlag = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg.length > 1) {
      if (
        arg === '-i' ||
        arg.startsWith('-i') ||
        arg === '--in-place' ||
        arg.startsWith('--in-place=') ||
        arg === '--follow-symlinks' ||
        arg === '--copy' ||
        arg === '-c'
      ) {
        return {
          ok: false,
          reason: `Disallowed mutating sed flag "${arg}"`,
          rule: 'shell_mutating_flag',
        };
      }
      if (arg === '-f' || arg === '--file' || arg.startsWith('--file=') || arg.startsWith('-f')) {
        return {
          ok: false,
          reason: `Disallowed external sed script file flag "${arg}"`,
          rule: 'shell_mutating_flag',
        };
      }
      if (arg === '-e') {
        if (i + 1 >= args.length) {
          return { ok: false, reason: 'Missing sed -e expression', rule: 'shell_mutating_flag' };
        }
        sawExpressionFlag = true;
        scripts.push(args[++i]);
        continue;
      }
      if (arg.startsWith('--expression=')) {
        sawExpressionFlag = true;
        scripts.push(arg.slice('--expression='.length));
        continue;
      }
      if (arg === '--expression') {
        if (i + 1 >= args.length) {
          return { ok: false, reason: 'Missing sed --expression value', rule: 'shell_mutating_flag' };
        }
        sawExpressionFlag = true;
        scripts.push(args[++i]);
        continue;
      }
      if (
        arg === '--quiet' ||
        arg === '--silent' ||
        arg === '--regexp-extended' ||
        arg === '--posix' ||
        arg === '--separate' ||
        arg === '--unbuffered' ||
        arg === '--null-data' ||
        arg === '--sandbox'
      ) {
        continue;
      }
      // Bundled short flags (e.g. -n, -E, -r, -nE; reject any containing i, f, c)
      if (/^-[a-zA-Z]+$/.test(arg)) {
        const chars = arg.slice(1);
        for (let ci = 0; ci < chars.length; ci++) {
          const ch = chars[ci];
          if (ch === 'i' || ch === 'f' || ch === 'c') {
            return {
              ok: false,
              reason: `Disallowed mutating/file sed flag "${arg}"`,
              rule: 'shell_mutating_flag',
            };
          }
          if (ch === 'e') {
            sawExpressionFlag = true;
            const inlineExpr = chars.slice(ci + 1);
            if (inlineExpr) {
              scripts.push(inlineExpr);
            } else if (i + 1 < args.length) {
              scripts.push(args[++i]);
            } else {
              return { ok: false, reason: 'Missing sed -e expression', rule: 'shell_mutating_flag' };
            }
            break;
          }
          if (!'nErsuz'.includes(ch)) {
            return {
              ok: false,
              reason: `Disallowed or unrecognized sed flag "${arg}"`,
              rule: 'shell_mutating_flag',
            };
          }
        }
        continue;
      }
      return {
        ok: false,
        reason: `Disallowed or unrecognized sed flag "${arg}"`,
        rule: 'shell_mutating_flag',
      };
    }

    if (!sawExpressionFlag && scripts.length === 0) {
      scripts.push(arg);
    }
  }

  if (scripts.length === 0) {
    return { ok: false, reason: 'Missing sed expression', rule: 'shell_mutating_flag' };
  }
  for (const script of scripts) {
    const check = validateSedScript(script);
    if (!check.ok) return check;
  }
  return { ok: true };
}

function validateNodeArgs(args, { viaXargs = false } = {}) {
  if (!args || args.length === 0) {
    return {
      ok: false,
      reason: 'Interactive node REPL is disallowed in read-only mode',
      rule: 'node_disallowed_exec',
    };
  }
  if (args.length === 1 && (args[0] === '-v' || args[0] === '--version')) {
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_node_version',
      reason: 'Read-only node version check',
      commandName: 'node',
      subcommand: '--version',
    };
  }

  let hasCheckFlag = false;
  let afterDoubleDash = false;
  let fileCount = 0;

  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (arg === '--check' || arg === '-c')) {
      hasCheckFlag = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      return {
        ok: false,
        reason: `Disallowed node execution/preload flag "${arg}"`,
        rule: 'node_disallowed_exec',
      };
    }
    fileCount++;
  }

  if (!hasCheckFlag) {
    return {
      ok: false,
      reason: 'Arbitrary node script execution is disallowed; only `node --check` or exact Handoff CLI is allowed',
      rule: 'node_disallowed_exec',
    };
  }
  if (!viaXargs && fileCount === 0) {
    return {
      ok: false,
      reason: 'node --check requires at least one file target',
      rule: 'node_disallowed_exec',
    };
  }

  return {
    ok: true,
    category: 'read_only',
    rule: 'readonly_node_syntax_check',
    reason: 'Read-only node syntax check (node --check)',
    commandName: 'node',
    subcommand: '--check',
  };
}

function isSafePathListingProducer(prevTokens) {
  if (!Array.isArray(prevTokens) || prevTokens.length === 0) return false;
  const cmd = prevTokens[0];
  if (cmd === 'find') {
    // Reject -printf which could emit arbitrary strings starting with '-'
    return !prevTokens.slice(1).some((a) => String(a || '').toLowerCase().startsWith('-printf'));
  }
  if (cmd === 'git') {
    let idx = 1;
    while (idx < prevTokens.length && prevTokens[idx].startsWith('-')) {
      if (prevTokens[idx] === '-C') idx += 2;
      else idx++;
    }
    if (prevTokens[idx] !== 'ls-files') return false;
    return !prevTokens
      .slice(idx + 1)
      .some((a) => a === '--format' || a.startsWith('--format='));
  }
  if (cmd === 'rg') {
    return prevTokens.slice(1).includes('--files');
  }
  return false;
}

function validateXargsArgs(args, opts = {}) {
  const { prevPipeSegment = null, xargsDepth = 0 } = opts;
  if (xargsDepth >= 1) {
    return {
      ok: false,
      category: 'mutating',
      reason: 'Nested xargs invocations are rejected',
      rule: 'xargs_disallowed_target',
      commandName: 'xargs',
    };
  }

  const BOOL_LONG = new Set(['--null', '--no-run-if-empty', '--verbose', '--exit']);
  const VALUE_LONG = new Set([
    '--max-args',
    '--max-lines',
    '--max-procs',
    '--max-chars',
    '--delimiter',
    '--eof',
    '--replace',
  ]);
  const BOOL_SHORT = new Set(['0', 'r', 't', 'x']);
  const VALUE_SHORT = new Set(['n', 'L', 'l', 'P', 's', 'd', 'E', 'e', 'I']);

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-') || arg === '-') break;

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const name = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
      if (BOOL_LONG.has(name)) {
        if (eqIdx !== -1) {
          return {
            ok: false,
            category: 'mutating',
            reason: `Unexpected value for xargs flag "${arg}"`,
            rule: 'shell_mutating_flag',
            commandName: 'xargs',
          };
        }
        i++;
        continue;
      }
      if (VALUE_LONG.has(name)) {
        if (eqIdx === -1) {
          if (i + 1 >= args.length) {
            return {
              ok: false,
              category: 'mutating',
              reason: `Missing value for xargs flag "${name}"`,
              rule: 'shell_mutating_flag',
              commandName: 'xargs',
            };
          }
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed xargs flag "${arg}"`,
        rule: 'shell_mutating_flag',
        commandName: 'xargs',
      };
    }

    // Short flags: handle bundled boolean/value flags like -0, -n1, -0r, -I{}
    const chars = arg.slice(1);
    let consumedExtra = false;
    for (let ci = 0; ci < chars.length; ci++) {
      const ch = chars[ci];
      if (BOOL_SHORT.has(ch)) continue;
      if (VALUE_SHORT.has(ch)) {
        const inlineVal = chars.slice(ci + 1);
        if (!inlineVal) {
          if (i + 1 >= args.length) {
            return {
              ok: false,
              category: 'mutating',
              reason: `Missing value for xargs flag "-${ch}"`,
              rule: 'shell_mutating_flag',
              commandName: 'xargs',
            };
          }
          consumedExtra = true;
        }
        break;
      }
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed xargs flag "${arg}"`,
        rule: 'shell_mutating_flag',
        commandName: 'xargs',
      };
    }
    i += consumedExtra ? 2 : 1;
  }

  const targetTokens = args.slice(i);
  if (targetTokens.length === 0) {
    // Bare xargs defaults to /bin/echo
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_xargs',
      reason: 'Read-only xargs (default echo)',
      commandName: 'xargs',
      subcommand: 'echo',
    };
  }

  const targetCmd = targetTokens[0];
  const targetArgs = targetTokens.slice(1);
  const hasOptionTerminator = targetArgs.includes('--');
  const safeUpstream = isSafePathListingProducer(prevPipeSegment);

  // Case 1: xargs wrapping `node --check` / `node -c`
  if (targetCmd === 'node' || targetCmd === process.execPath) {
    const nodeCheck = validateNodeArgs(targetArgs, { viaXargs: true });
    if (!nodeCheck.ok || nodeCheck.subcommand !== '--check') {
      return {
        ok: false,
        category: 'mutating',
        reason: nodeCheck.reason || 'Disallowed xargs node target',
        rule: nodeCheck.rule || 'xargs_disallowed_target',
        commandName: 'xargs',
        subcommand: 'node',
      };
    }
    if (!hasOptionTerminator && !safeUpstream) {
      return {
        ok: false,
        category: 'mutating',
        reason:
          'xargs node --check requires either `--` or a safe path-listing upstream (find, git ls-files, rg --files) to prevent --require/--import flag injection',
        rule: 'xargs_unsafe_stdin_flags',
        commandName: 'xargs',
        subcommand: 'node --check',
      };
    }
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_xargs',
      reason: 'Read-only xargs syntax check (xargs node --check)',
      commandName: 'xargs',
      subcommand: 'node --check',
    };
  }

  // Case 2: flag-safe inspection binaries
  if (XARGS_FLAG_SAFE_TARGETS.has(targetCmd)) {
    const inner = validateSingleSegment(targetTokens, {
      ...opts,
      inPipeline: true,
      viaXargs: true,
      xargsDepth: xargsDepth + 1,
    });
    if (!inner.ok || inner.category !== 'read_only') {
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed xargs target "${targetCmd}": ${inner.reason}`,
        rule: 'xargs_disallowed_target',
        commandName: 'xargs',
        subcommand: targetCmd,
      };
    }
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_xargs',
      reason: `Read-only xargs target (xargs ${targetCmd})`,
      commandName: 'xargs',
      subcommand: targetCmd,
    };
  }

  // Case 3: guarded inspection binaries (need `--` or safe path-listing upstream)
  if (XARGS_GUARDED_INSPECTION_TARGETS.has(targetCmd)) {
    if (!hasOptionTerminator && !safeUpstream) {
      return {
        ok: false,
        category: 'mutating',
        reason: `xargs ${targetCmd} requires "--" or a safe path-listing upstream to prevent flag injection`,
        rule: 'xargs_unsafe_stdin_flags',
        commandName: 'xargs',
        subcommand: targetCmd,
      };
    }
    const inner = validateSingleSegment(targetTokens, {
      ...opts,
      inPipeline: true,
      viaXargs: true,
      xargsDepth: xargsDepth + 1,
    });
    if (!inner.ok || inner.category !== 'read_only') {
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed xargs target "${targetCmd}": ${inner.reason}`,
        rule: 'xargs_disallowed_target',
        commandName: 'xargs',
        subcommand: targetCmd,
      };
    }
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_xargs',
      reason: `Read-only xargs target (xargs ${targetCmd})`,
      commandName: 'xargs',
      subcommand: targetCmd,
    };
  }

  return {
    ok: false,
    category: 'mutating',
    reason: `Disallowed xargs target command "${targetCmd}"`,
    rule: 'xargs_disallowed_target',
    commandName: 'xargs',
    subcommand: targetCmd,
  };
}

function validateGitBranchArgs(args) {
  let listMode = false;
  let positionalCount = 0;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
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
          return {
            ok: false,
            reason: `Unexpected value on git branch flag "${arg}"`,
            rule: 'git_mutating_branch',
          };
        }
        if (flagName === '--list') listMode = true;
        continue;
      }
      if (GIT_BRANCH_VALUE_LONG_FLAGS.has(flagName)) {
        if (eqIdx === -1) {
          if (i + 1 >= args.length) {
            return {
              ok: false,
              reason: `Missing value for git branch flag "${flagName}"`,
              rule: 'git_mutating_branch',
            };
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

function validateGitTagArgs(args) {
  let listMode = false;
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (!listMode && i + 1 < args.length) {
        return { ok: false, reason: 'git tag positional arguments outside --list create tags', rule: 'git_mutating_subcommand' };
      }
      break;
    }
    if (arg === '-l' || arg === '--list') {
      listMode = true;
      continue;
    }
    if (arg === '-n' || /^-(n\d+)$/.test(arg) || arg === '--sort' || arg.startsWith('--sort=') || arg === '--contains' || arg.startsWith('--contains=') || arg === '--merged' || arg === '--no-merged' || arg === '--points-at' || arg.startsWith('--points-at=') || arg === '--format' || arg.startsWith('--format=')) {
      if ((arg === '--sort' || arg === '--contains' || arg === '--points-at' || arg === '--format') && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, reason: `Disallowed or mutating git tag flag "${arg}"`, rule: 'git_mutating_subcommand' };
    }
    positionals++;
    if (!listMode) {
      return { ok: false, reason: `git tag "${arg}" creates a tag; use -l/--list to inspect`, rule: 'git_mutating_subcommand' };
    }
  }
  if (positionals > 0 && !listMode) {
    return { ok: false, reason: 'git tag with positional arguments creates tags', rule: 'git_mutating_subcommand' };
  }
  return { ok: true };
}

function validateGitRemoteArgs(args) {
  if (args.length === 0) return { ok: true };
  if (args.length === 1 && (args[0] === '-v' || args[0] === '--verbose')) return { ok: true };
  if (args[0] === 'show' || args[0] === 'get-url') {
    for (const a of args.slice(1)) {
      if (a === '--push' || a === '--all' || a === '-n') continue;
      if (a.startsWith('-')) {
        return { ok: false, reason: `Disallowed git remote flag "${a}"`, rule: 'git_mutating_subcommand' };
      }
    }
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Mutating git remote subcommand "${args[0]}" is disallowed in read-only mode`,
    rule: 'git_mutating_subcommand',
  };
}

function validateGitStashArgs(args) {
  if (args.length >= 1 && (args[0] === 'list' || args[0] === 'show')) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Mutating git stash subcommand "${args[0] || '(push)'}" is disallowed in read-only mode`,
    rule: 'git_mutating_subcommand',
  };
}

function parseGitSafeGlobalFlags(tokens, cwd = '') {
  let idx = 1;
  let hasDirOverride = false;
  let dirTarget = '';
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
      hasDirOverride = true;
      dirTarget = path.resolve(dirTarget || cwd || process.cwd(), tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (flag.startsWith('-C') && flag.length > 2) {
      hasDirOverride = true;
      dirTarget = path.resolve(dirTarget || cwd || process.cwd(), flag.slice(2));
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
  return {
    ok: true,
    subcommand: tokens[idx],
    subArgs: tokens.slice(idx + 1),
    hasDirOverride,
    dirTarget,
  };
}

function validateGitSegment(tokens, { mergeContext = null, deliveryContext = null, cwd = '' } = {}) {
  const parsed = parseGitSafeGlobalFlags(tokens, cwd);
  if (!parsed.ok) return parsed;

  const { subcommand, subArgs, hasDirOverride, dirTarget } = parsed;
  if (!READ_ONLY_GIT_SET.has(subcommand)) {
    if (mergeContext?.approved) {
      const mergeRes = validateGitMergeSessionSubcommand(subcommand, subArgs, mergeContext);
      if (mergeRes) return mergeRes;
    }
    if (deliveryContext?.approved) {
      const deliveryRes = validateGitDeliverySubcommand(subcommand, subArgs, deliveryContext, {
        hasDirOverride,
        dirTarget,
        cwd,
      });
      if (deliveryRes) return deliveryRes;
    }
    return {
      ok: false,
      category: 'mutating',
      reason: `git subcommand "${subcommand}" is not in the read-only allowlist`,
      rule: 'git_mutating_subcommand',
      commandName: 'git',
      subcommand,
    };
  }

  if (subcommand === 'log' || subcommand === 'diff' || subcommand === 'show') {
    for (const arg of subArgs) {
      if (arg === '--') break;
      if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') {
        return {
          ok: false,
          category: 'mutating',
          reason: `Disallowed git ${subcommand} flag "${arg}"`,
          rule: 'git_mutating_flag',
          commandName: 'git',
          subcommand,
        };
      }
    }
  } else if (subcommand === 'grep') {
    for (const arg of subArgs) {
      if (arg === '--') break;
      if (
        arg === '-O' ||
        arg.startsWith('-O') ||
        arg === '--open-files-in-pager' ||
        arg.startsWith('--open-files-in-pager=')
      ) {
        return {
          ok: false,
          category: 'mutating',
          reason: `Disallowed git grep pager execution flag "${arg}"`,
          rule: 'git_mutating_flag',
          commandName: 'git',
          subcommand,
        };
      }
    }
  } else if (subcommand === 'branch') {
    const branchCheck = validateGitBranchArgs(subArgs);
    if (!branchCheck.ok) {
      if (mergeContext?.approved) {
        const mergeRes = validateGitMergeSessionSubcommand(subcommand, subArgs, mergeContext);
        if (mergeRes) return mergeRes;
      }
      return { ...branchCheck, category: 'mutating', commandName: 'git', subcommand };
    }
  } else if (subcommand === 'tag') {
    const tagCheck = validateGitTagArgs(subArgs);
    if (!tagCheck.ok) {
      return { ...tagCheck, category: 'mutating', commandName: 'git', subcommand };
    }
  } else if (subcommand === 'remote') {
    const remoteCheck = validateGitRemoteArgs(subArgs);
    if (!remoteCheck.ok) {
      return { ...remoteCheck, category: 'mutating', commandName: 'git', subcommand };
    }
  } else if (subcommand === 'stash') {
    const stashCheck = validateGitStashArgs(subArgs);
    if (!stashCheck.ok) {
      return { ...stashCheck, category: 'mutating', commandName: 'git', subcommand };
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

function validateGhSegment(tokens, { mergeContext = null, deliveryContext = null } = {}) {
  const args = tokens.slice(1);
  if (args.length === 0) {
    return { ok: false, category: 'mutating', reason: 'Missing gh subcommand', rule: 'gh_mutating_subcommand', commandName: 'gh' };
  }
  const group = args[0];
  if (group === '--version' || group === 'version' || group === 'status') {
    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_gh_command',
      reason: `Read-only gh command (gh ${group})`,
      commandName: 'gh',
      subcommand: group,
    };
  }

  const sub = args[1] || '';
  const rest = args.slice(2);

  if (group === 'pr' && sub === 'merge' && mergeContext?.approved) {
    return validateGhMergeSegment(rest, mergeContext);
  }
  if (group === 'pr' && (sub === 'create' || sub === 'edit') && deliveryContext?.approved) {
    const deliveryRes = validateGhDeliverySegment(sub, rest, deliveryContext);
    if (deliveryRes) return deliveryRes;
  }

  const allowedSubs = GH_READ_ONLY_SUBCOMMANDS[group];
  if (!allowedSubs || !allowedSubs.has(sub)) {
    return {
      ok: false,
      category: 'mutating',
      reason: `Mutating or unapproved gh command "gh ${group}${sub ? ` ${sub}` : ''}" is blocked`,
      rule: 'gh_mutating_subcommand',
      commandName: 'gh',
      subcommand: sub ? `${group} ${sub}` : group,
    };
  }

  for (const flag of rest) {
    if (flag === '--web' || flag === '-w' || flag === '--watch') {
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed interactive/blocking gh flag "${flag}"`,
        rule: 'shell_mutating_flag',
        commandName: 'gh',
        subcommand: `${group} ${sub}`,
      };
    }
  }

  return {
    ok: true,
    category: 'read_only',
    rule: 'readonly_gh_command',
    reason: `Read-only gh command (gh ${group} ${sub})`,
    commandName: 'gh',
    subcommand: `${group} ${sub}`,
  };
}

function validateNpmSegment(tokens, { cliPath, cwd, npmScriptDepth = 0 } = {}) {
  if (npmScriptDepth >= 1) {
    return {
      ok: false,
      category: 'mutating',
      reason: 'Nested npm script invocation is disallowed',
      rule: 'npm_script_recursion',
      commandName: 'npm',
    };
  }

  const args = tokens.slice(1);
  if (args.length === 0) {
    return {
      ok: false,
      category: 'mutating',
      reason: 'Missing npm subcommand',
      rule: 'npm_mutating_subcommand',
      commandName: 'npm',
    };
  }

  // Reject '--' pass-through args (prevents `npm test -- --require=/tmp/evil.js` RCE)
  // and reject all flags except safe output/presence modifiers.
  const ALLOWED_FLAGS = new Set(['-s', '--silent', '--if-present']);
  const positionals = [];
  for (const arg of args) {
    if (arg === '--') {
      return {
        ok: false,
        category: 'mutating',
        reason: 'Pass-through "--" arguments to npm are disallowed to prevent runner flag injection',
        rule: 'npm_mutating_subcommand',
        commandName: 'npm',
      };
    }
    if (arg.startsWith('-')) {
      if (ALLOWED_FLAGS.has(arg)) continue;
      return {
        ok: false,
        category: 'mutating',
        reason: `Disallowed npm flag "${arg}"`,
        rule: 'npm_mutating_subcommand',
        commandName: 'npm',
      };
    }
    positionals.push(arg);
  }

  const isNpmTest =
    (positionals.length === 1 && (positionals[0] === 'test' || positionals[0] === 't')) ||
    (positionals.length === 2 && positionals[0] === 'run' && positionals[1] === 'test');

  if (isNpmTest) {
    return {
      ok: true,
      category: 'read_only_verify',
      rule: 'stage_verify_npm_test',
      reason: 'Verification test command (npm test)',
      commandName: 'npm',
      subcommand: 'test',
    };
  }

  if (positionals.length === 2 && positionals[0] === 'run') {
    const scriptName = positionals[1];
    if (!scriptName || /[\x00-\x20\x7f]/.test(scriptName)) {
      return {
        ok: false,
        category: 'mutating',
        reason: `Invalid npm script name "${scriptName}"`,
        rule: 'npm_mutating_subcommand',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    if (!cwd || typeof cwd !== 'string') {
      return {
        ok: false,
        category: 'mutating',
        reason: `Cannot verify "npm run ${scriptName}" without a workspace cwd`,
        rule: 'npm_script_missing_package_json',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    let pkg;
    try {
      const realCwd = fs.realpathSync(cwd);
      const pkgPath = path.join(realCwd, 'package.json');
      const realPkg = fs.realpathSync(pkgPath);
      if (realPkg !== pkgPath && !realPkg.startsWith(realCwd + path.sep)) {
        return {
          ok: false,
          category: 'mutating',
          reason: `package.json resolves outside workspace "${cwd}"`,
          rule: 'npm_script_unsafe_package_json',
          commandName: 'npm',
          subcommand: `run ${scriptName}`,
        };
      }
      if (!fs.statSync(realPkg).isFile()) {
        return {
          ok: false,
          category: 'mutating',
          reason: 'package.json is not a regular file',
          rule: 'npm_script_unsafe_package_json',
          commandName: 'npm',
          subcommand: `run ${scriptName}`,
        };
      }
      pkg = JSON.parse(fs.readFileSync(realPkg, 'utf8'));
    } catch {
      return {
        ok: false,
        category: 'mutating',
        reason: `Unable to read or parse package.json at "${cwd}" for "npm run ${scriptName}"`,
        rule: 'npm_script_missing_package_json',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      return {
        ok: false,
        category: 'mutating',
        reason: 'Invalid package.json root object',
        rule: 'npm_script_missing_package_json',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    const scripts = pkg.scripts;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) {
      return {
        ok: false,
        category: 'mutating',
        reason: `package.json has no valid scripts map for "npm run ${scriptName}"`,
        rule: 'npm_script_not_found',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    if (
      !Object.hasOwn(scripts, scriptName) ||
      typeof scripts[scriptName] !== 'string' ||
      !scripts[scriptName].trim()
    ) {
      return {
        ok: false,
        category: 'mutating',
        reason: `npm script "${scriptName}" is not defined in package.json`,
        rule: 'npm_script_not_found',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    const preHook = `pre${scriptName}`;
    const postHook = `post${scriptName}`;
    if (Object.hasOwn(scripts, preHook) || Object.hasOwn(scripts, postHook)) {
      const hookName = Object.hasOwn(scripts, preHook) ? preHook : postHook;
      return {
        ok: false,
        category: 'mutating',
        reason: `npm script "${scriptName}" has lifecycle hook "${hookName}" and is disallowed`,
        rule: 'npm_script_lifecycle_hook',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    // Validate resolved script body at depth 1 without mergeContext/deliveryContext leakage
    const bodyRes = classifyShellCommand(scripts[scriptName], {
      cliPath,
      cwd,
      npmScriptDepth: npmScriptDepth + 1,
    });
    if (bodyRes.category !== 'read_only' && bodyRes.category !== 'read_only_verify') {
      return {
        ok: false,
        category: 'mutating',
        reason: `npm script "${scriptName}" body failed read-only verification (${bodyRes.rule || bodyRes.category}: ${bodyRes.reason})`,
        rule:
          bodyRes.rule === 'npm_script_recursion'
            ? 'npm_script_recursion'
            : 'npm_script_unsafe_body',
        commandName: 'npm',
        subcommand: `run ${scriptName}`,
      };
    }

    return {
      ok: true,
      category: 'read_only_verify',
      rule: 'stage_verify_npm_script',
      reason: `Verification npm script (npm run ${scriptName})`,
      commandName: 'npm',
      subcommand: `run ${scriptName}`,
    };
  }

  return {
    ok: false,
    category: 'mutating',
    reason: `npm command "npm ${positionals.join(' ')}" is not allowed; only \`npm test\` and verified read-only \`npm run <script>\` are verification-eligible`,
    rule: 'npm_mutating_subcommand',
    commandName: 'npm',
    subcommand: positionals.join(' '),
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

export function validateSingleSegment(
  tokens,
  {
    cliPath,
    cwd,
    inPipeline = false,
    prevPipeSegment = null,
    mergeContext = null,
    deliveryContext = null,
    xargsDepth = 0,
    npmScriptDepth = 0,
  } = {}
) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { ok: false, category: 'unsafe', reason: 'Empty command segment', rule: 'empty_command' };
  }

  const cmd = tokens[0];
  const args = tokens.slice(1);

  // Scoped read-only Python verification commands & leading env-var prefixes
  // (must run before path-qualified guard & interpreter denylist so `.venv/bin/pytest`
  // and `python3 [-B] -m pytest|unittest` are validated strictly while arbitrary python stays denied)
  if (ENV_PREFIX_RE.test(cmd) || isPythonVerifyExecutable(cmd)) {
    return validatePythonVerifySegment(tokens, { cwd });
  }

  // Path-qualified executable guard: reject any '/' except exact process.execPath
  if (cmd.includes('/') && cmd !== process.execPath) {
    return {
      ok: false,
      category: 'mutating',
      reason: `Path-qualified executable "${cmd}" is blocked in read-only mode`,
      rule: 'shell_denied_path_exec',
      commandName: cmd,
    };
  }

  // 1. Explicit Denylist (mutating file utilities, shells/interpreters/wrappers, infra/DB, network)
  const denied = checkExplicitDenylist(cmd);
  if (denied.denied) {
    return {
      ok: false,
      category: 'mutating',
      reason: denied.reason,
      rule: denied.rule,
      commandName: cmd,
    };
  }

  // 2. Handoff CLI (`handoff ...` or `node /path/to/bin/handoff.js ...`)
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
    if (!inPipeline && sub === 'notify') {
      return {
        ok: true,
        category: 'handoff_bus_notify',
        rule: 'handoff_bus_notify_cli',
        reason: 'Inter-Agent Bus async peer note (handoff notify)',
        commandName: 'handoff',
        subcommand: 'notify',
      };
    }
    if (!inPipeline && sub === 'ask') {
      return {
        ok: true,
        category: 'handoff_bus_ask',
        rule: 'handoff_bus_ask_cli',
        reason: 'Inter-Agent Bus read-only query (handoff ask)',
        commandName: 'handoff',
        subcommand: 'ask',
      };
    }
    if (!inPipeline && sub === 'delegate') {
      return {
        ok: true,
        category: 'handoff_bus_delegate',
        rule: 'handoff_bus_delegate_cli',
        reason: 'Inter-Agent Bus delegation (handoff delegate)',
        commandName: 'handoff',
        subcommand: 'delegate',
      };
    }
    const isStandaloneOnlyHandoff =
      AGENT_TRIAGE_HANDOFF_SET.has(sub) || sub === 'dispatch' || BUS_HANDOFF_SET.has(sub);
    return {
      ok: false,
      category: inPipeline && isStandaloneOnlyHandoff ? 'unsafe' : 'mutating',
      reason:
        inPipeline && isStandaloneOnlyHandoff
          ? `Handoff CLI "${sub}" cannot be chained or piped`
          : `Handoff CLI subcommand "${sub}" is not read-only`,
      rule:
        inPipeline && isStandaloneOnlyHandoff
          ? 'handoff_cli_chained'
          : 'handoff_mutating_cli',
      commandName: 'handoff',
      subcommand: sub,
    };
  }

  // 3. Node (`node --check` / `node -c` / `node -v`; arbitrary scripts & eval/require blocked)
  if (cmd === 'node' || cmd === process.execPath) {
    const nodeRes = validateNodeArgs(args, { viaXargs: false });
    if (!nodeRes.ok) {
      return {
        ok: false,
        category: 'mutating',
        reason: nodeRes.reason,
        rule: nodeRes.rule,
        commandName: 'node',
      };
    }
    return nodeRes;
  }

  // 4. Git (strict read-only subcommands + optional approved merge/delivery subcommands)
  if (cmd === 'git') {
    return validateGitSegment(tokens, { mergeContext, deliveryContext, cwd });
  }

  // 5. GitHub CLI `gh` (strict read-only subcommands + optional approved `gh pr merge` / `create` / `edit`)
  if (cmd === 'gh') {
    return validateGhSegment(tokens, { mergeContext, deliveryContext });
  }

  // 6. npm (`npm test` / `npm run test` and verified read-only `npm run <script>`)
  if (cmd === 'npm') {
    return validateNpmSegment(tokens, { cliPath, cwd, npmScriptDepth });
  }

  // 7. Strict inspection command validators & curated read-only shell registry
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
    } else if (cmd === 'sed') {
      const check = validateSedArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'sort') {
      const check = validateSortArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'uniq') {
      const check = validateUniqArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'du') {
      const check = validateDuArgs(args);
      if (!check.ok) {
        return { ok: false, category: 'mutating', reason: check.reason, rule: check.rule, commandName: cmd };
      }
    } else if (cmd === 'xargs') {
      return validateXargsArgs(args, { cliPath, cwd, prevPipeSegment, mergeContext, xargsDepth });
    }

    return {
      ok: true,
      category: 'read_only',
      rule: 'readonly_shell_allowlist',
      reason: `Read-only shell command (${cmd})`,
      commandName: cmd,
    };
  }

  // 8. Fail-closed on unknown binaries
  return {
    ok: false,
    category: 'mutating',
    reason: `Command "${cmd}" is not recognized as a safe read-only command`,
    rule: 'shell_unknown_command',
    commandName: cmd,
  };
}

const HARD_DENY_SHELL_CATEGORIES = new Set([
  'merge_denied_force_push',
  'merge_denied_branch_delete',
  'delivery_denied_force_push',
  'delivery_denied_protected_branch',
]);

function isDoubleQuotedNewlineAllowed(res) {
  return Boolean(
    res &&
      res.ok &&
      res.category === 'delivery_allowed' &&
      res.commandName === 'gh' &&
      (res.subcommand === 'pr create' || res.subcommand === 'pr edit')
  );
}

function isQuotedNewlineAllowed(res) {
  if (!res || !res.ok) return false;
  if (res.category === 'handoff_triage' || res.category === 'handoff_dispatch') {
    return true;
  }
  if (typeof res.category === 'string' && res.category.startsWith('handoff_bus_')) {
    return true;
  }
  return isDoubleQuotedNewlineAllowed(res);
}

/**
 * Inspect a shell command string (single command, pipeline, or compound chain)
 * and classify it as:
 * - `read_only`: strictly read-only command, pipeline, or chain
 * - `read_only_verify`: read-only chain containing a verification command (e.g. `npm test`)
 * - `merge_allowed`: approved non-destructive merge command/chain in an `action=merge` session
 * - `merge_denied_force_push`: force-push or remote-branch-deletion attempt in an `action=merge` session
 * - `handoff_triage`: standalone `handoff propose-create|propose-update|propose-dispatch`
 * - `handoff_dispatch`: standalone `handoff dispatch`
 * - `unsafe`: disallowed shell syntax (redirection, backgrounding, substitution, env prefix, etc.)
 * - `mutating`: denied command, unknown binary, or dangerous flag
 */
export function classifyShellCommand(
  command,
  { cliPath, cwd, mergeContext = null, deliveryContext = null, npmScriptDepth = 0 } = {}
) {
  const parsed = tokenizeShellCommand(command);
  if (!parsed.ok) {
    return {
      category: 'unsafe',
      reason: parsed.reason,
      rule: parsed.rule,
    };
  }

  const { segments, operators, hasQuotedNewline, hasDoubleQuotedNewline } = parsed;
  if (segments.length === 1) {
    const res = validateSingleSegment(segments[0], {
      cliPath,
      cwd,
      inPipeline: false,
      mergeContext,
      deliveryContext,
      npmScriptDepth,
    });
    if (HARD_DENY_SHELL_CATEGORIES.has(res.category)) {
      return {
        category: res.category,
        reason: res.reason,
        rule: res.rule,
        commandName: res.commandName || '',
        subcommand: res.subcommand || '',
      };
    }
    if (hasDoubleQuotedNewline && (!res.ok || !isDoubleQuotedNewlineAllowed(res))) {
      return {
        category: 'unsafe',
        reason: 'Multiline commands inside double quotes are rejected',
        rule: 'shell_multiline',
        commandName: res.commandName || segments[0][0] || '',
        subcommand: res.subcommand || '',
      };
    }
    if (hasQuotedNewline && res.ok && !isQuotedNewlineAllowed(res)) {
      return {
        category: 'unsafe',
        reason: `Single-quoted multiline arguments are not allowed for "${res.subcommand ? `${res.commandName} ${res.subcommand}` : res.commandName || segments[0][0] || 'command'}"`,
        rule: 'shell_multiline_disallowed',
        commandName: res.commandName || segments[0][0] || '',
        subcommand: res.subcommand || '',
      };
    }
    return {
      category: res.category,
      reason: res.reason,
      rule: res.rule,
      commandName: res.commandName || '',
      subcommand: res.subcommand || '',
    };
  }

  if (hasQuotedNewline || hasDoubleQuotedNewline) {
    return {
      category: 'unsafe',
      reason: 'Quoted multiline arguments cannot be used in piped or chained commands',
      rule: 'shell_multiline_chain',
      commandName: segments[0][0] || '',
      subcommand: '',
    };
  }

  // Compound command (`&&`, `||`, `;`, `|`): EVERY segment must independently pass
  const names = [];
  let hasVerify = false;
  let hasMerge = false;
  let hasDelivery = false;

  for (let i = 0; i < segments.length; i++) {
    const prevOp = i > 0 ? operators[i - 1] : '';
    const prevPipeSegment = prevOp === '|' ? segments[i - 1] : null;
    const res = validateSingleSegment(segments[i], {
      cliPath,
      cwd,
      inPipeline: true,
      prevPipeSegment,
      mergeContext,
      deliveryContext,
      npmScriptDepth,
    });

    const segmentAllowed =
      res.ok &&
      (res.category === 'read_only' ||
        res.category === 'read_only_verify' ||
        res.category === 'merge_allowed' ||
        res.category === 'delivery_allowed');

    if (!segmentAllowed) {
      if (HARD_DENY_SHELL_CATEGORIES.has(res.category)) {
        return {
          category: res.category,
          reason: res.reason,
          rule: res.rule,
          commandName: res.commandName || segments[i][0] || '',
          subcommand: res.subcommand || '',
        };
      }
      return {
        category: res.category === 'unsafe' ? 'unsafe' : i === 0 ? res.category : 'mutating',
        reason:
          i > 0
            ? `Disallowed segment "${segments[i][0] || ''}" after "${prevOp}": ${res.reason}`
            : res.reason,
        rule: res.rule || (prevOp === '|' ? 'shell_pipe_target_disallowed' : 'shell_chain_segment_disallowed'),
        commandName: res.commandName || segments[i][0] || '',
        subcommand: res.subcommand || '',
      };
    }

    if (res.category === 'read_only_verify') hasVerify = true;
    if (res.category === 'merge_allowed') hasMerge = true;
    if (res.category === 'delivery_allowed') hasDelivery = true;
    names.push(res.subcommand ? `${res.commandName} ${res.subcommand}` : res.commandName);
  }

  const allPipes = operators.every((op) => op === '|');
  const summary = names
    .map((n, idx) => (idx === 0 ? n : `${operators[idx - 1]} ${n}`))
    .join(' ');

  if (hasMerge) {
    return {
      category: 'merge_allowed',
      rule: 'merge_approved_chain',
      reason: `Approved merge command chain (${summary})`,
      commandName: names[0] || '',
    };
  }
  if (hasDelivery) {
    return {
      category: 'delivery_allowed',
      rule: 'delivery_approved_chain',
      reason: `Approved delivery command chain (${summary})`,
      commandName: names[0] || '',
    };
  }
  if (hasVerify) {
    return {
      category: 'read_only_verify',
      rule: 'stage_verify_chain',
      reason: `Read-only verification chain (${summary})`,
      commandName: names[0] || '',
    };
  }
  return {
    category: 'read_only',
    rule: allPipes ? 'readonly_shell_pipeline' : 'readonly_shell_chain',
    reason: allPipes
      ? `Read-only shell pipeline (${names.join(' | ')})`
      : `Read-only shell chain (${summary})`,
    commandName: names[0] || '',
  };
}
