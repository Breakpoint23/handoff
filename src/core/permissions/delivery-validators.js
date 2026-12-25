import path from 'node:path';
import {
  SAFE_GIT_PUSH_FLAGS,
  isForbiddenGitPushFlag,
  isForbiddenGitPushRefspec,
  parsePrIdentity,
} from './merge-validators.js';

/**
 * Scoped feature-branch delivery command validators for Handoff's permission gate.
 *
 * Strictly active ONLY inside orchestrate delivery stage
 * (`action === 'orchestrate' && stageKey === 'stage-deliver' && !readOnly && !isAgent`):
 * - `git push`: non-force only, explicit `origin <featureBranch>` (or `origin HEAD:<featureBranch>`),
 *   hard-denying force/destructive flags and pushes targeting `targetBranch`, `main`, `master`, or `HEAD`.
 *   Rejects `git -C <dir>` unless resolved to exact session `cwd`.
 * - `gh pr create` / `gh pr edit`: active ONLY under `deliveryPolicy === 'pr_approval'`,
 *   enforcing `--base <targetBranch>`, forbidding `-F`/`--body-file` and `--web`, and scoping
 *   `--head`, `-R`/`--repo`, and edit targets to the active feature branch / PR.
 */

const UNSAFE_BRANCH_RE = /(?:^\s*$|^[-/]|\/$|\.lock$|\.\.|@\{|[~^:*?[\]\\]|\s)/;

export function isProtectedBranchName(branch = '', targetBranch = '') {
  const raw = String(branch || '').trim();
  if (!raw) return true;
  const normalized = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
  const lower = normalized.toLowerCase();
  if (lower === 'main' || lower === 'master' || lower === 'head') return true;
  const target = String(targetBranch || '').trim().toLowerCase();
  if (target && lower === target) return true;
  return false;
}

function isValidBranchName(branch = '') {
  const s = String(branch || '').trim();
  return Boolean(s) && !UNSAFE_BRANCH_RE.test(s);
}

function normalizeHeadBranch(rawHead = '') {
  const s = String(rawHead || '').trim();
  if (!s) return '';
  const colonIdx = s.indexOf(':');
  return colonIdx !== -1 ? s.slice(colonIdx + 1).trim() : s;
}

export function validateGitDeliverySubcommand(
  subcommand,
  subArgs,
  deliveryContext,
  { hasDirOverride = false, dirTarget = '', cwd = '' } = {}
) {
  if (subcommand !== 'push') return null;

  // Reject `git -C <other-dir>` so an agent cannot push an unrelated local repo
  if (hasDirOverride) {
    const resolvedCwd = cwd ? path.resolve(cwd) : '';
    const resolvedTarget = dirTarget ? path.resolve(resolvedCwd || process.cwd(), dirTarget) : '';
    if (!resolvedCwd || !resolvedTarget || resolvedTarget !== resolvedCwd) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_disallowed_git_dir',
        reason: `git -C "${dirTarget}" targeting another repository is not auto-allowed in delivery stage`,
        commandName: 'git',
        subcommand: 'push',
      };
    }
  }

  const targetBranch = String(deliveryContext?.targetBranch || '').trim();
  const sourceBranch = String(deliveryContext?.sourceBranch || '').trim();
  const positionals = [];
  let afterDoubleDash = false;

  for (const arg of subArgs) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (isForbiddenGitPushFlag(arg)) {
        return {
          ok: false,
          category: 'delivery_denied_force_push',
          rule: 'delivery_deny_force_push',
          reason: `Force-push or destructive git push flag "${arg}" is strictly blocked`,
          commandName: 'git',
          subcommand: 'push',
        };
      }
      if (!SAFE_GIT_PUSH_FLAGS.has(arg)) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'delivery_disallowed_git_push',
          reason: `Unrecognized git push flag "${arg}" requires user approval`,
          commandName: 'git',
          subcommand: 'push',
        };
      }
      continue;
    }
    positionals.push(arg);
  }

  for (const pos of positionals) {
    if (isForbiddenGitPushRefspec(pos)) {
      return {
        ok: false,
        category: 'delivery_denied_force_push',
        rule: 'delivery_deny_force_push',
        reason: `Force-push or remote branch deletion refspec "${pos}" is strictly blocked`,
        commandName: 'git',
        subcommand: 'push',
      };
    }
  }

  if (positionals.length !== 2) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_git_push',
      reason: 'git push in delivery stage must explicitly specify "origin <featureBranch>"',
      commandName: 'git',
      subcommand: 'push',
    };
  }

  const [remote, refspec] = positionals;
  if (remote !== 'origin') {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_git_push',
      reason: `git push to non-origin remote "${remote}" requires user approval`,
      commandName: 'git',
      subcommand: 'push',
    };
  }

  let dstRef = refspec;
  if (refspec.includes(':')) {
    const parts = refspec.split(':');
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].startsWith('+')) {
      return {
        ok: false,
        category: 'delivery_denied_force_push',
        rule: 'delivery_deny_force_push',
        reason: `Disallowed git push refspec "${refspec}"`,
        commandName: 'git',
        subcommand: 'push',
      };
    }
    dstRef = parts[1];
  }

  const dstBranch = dstRef.startsWith('refs/heads/')
    ? dstRef.slice('refs/heads/'.length)
    : dstRef;

  if (isProtectedBranchName(dstBranch, targetBranch)) {
    return {
      ok: false,
      category: 'delivery_denied_protected_branch',
      rule: 'delivery_deny_protected_branch',
      reason: `Pushing directly to protected branch "${dstBranch}" is strictly forbidden in delivery stage`,
      commandName: 'git',
      subcommand: 'push',
    };
  }

  if (!isValidBranchName(dstBranch)) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_git_push',
      reason: `Invalid git push destination branch "${dstBranch}"`,
      commandName: 'git',
      subcommand: 'push',
    };
  }

  if (sourceBranch && !isProtectedBranchName(sourceBranch, targetBranch) && dstBranch !== sourceBranch) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_branch_mismatch',
      reason: `git push destination "${dstBranch}" does not match active feature branch "${sourceBranch}"`,
      commandName: 'git',
      subcommand: 'push',
    };
  }

  return {
    ok: true,
    category: 'delivery_allowed',
    rule: 'delivery_approved_git_push',
    reason: `Approved non-force feature-branch git push to origin/${dstBranch}`,
    commandName: 'git',
    subcommand: 'push',
  };
}

export function validateGhDeliverySegment(sub, args, deliveryContext) {
  if (sub !== 'create' && sub !== 'edit') return null;

  const deliveryPolicy = String(deliveryContext?.deliveryPolicy || '').trim().toLowerCase();
  if (deliveryPolicy !== 'pr_approval') {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_gh_pr',
      reason: `gh pr ${sub} is not auto-allowed under delivery policy "${deliveryPolicy || 'unknown'}"`,
      commandName: 'gh',
      subcommand: `pr ${sub}`,
    };
  }

  const targetBranch = String(deliveryContext?.targetBranch || '').trim();
  const sourceBranch = String(deliveryContext?.sourceBranch || '').trim();
  const repoOwnerSlug = String(deliveryContext?.repoOwnerSlug || '').trim().toLowerCase();
  const prId = parsePrIdentity(deliveryContext?.codePr || '');

  if (sub === 'create') {
    if (!targetBranch) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_missing_target_branch',
        reason: 'gh pr create requires a configured targetBranch in delivery context',
        commandName: 'gh',
        subcommand: 'pr create',
      };
    }

    const BOOL_FLAGS = new Set([
      '-d',
      '--draft',
      '-f',
      '--fill',
      '--fill-first',
      '--fill-verbose',
      '--no-maintainer-edit',
      '--dry-run',
    ]);
    const VALUE_FLAGS = new Set([
      '-B',
      '--base',
      '-H',
      '--head',
      '-t',
      '--title',
      '-b',
      '--body',
      '-l',
      '--label',
      '-a',
      '--assignee',
      '-r',
      '--reviewer',
      '-m',
      '--milestone',
      '-p',
      '--project',
      '-R',
      '--repo',
    ]);

    let baseVal = '';
    let headVal = '';
    const positionals = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (BOOL_FLAGS.has(arg)) continue;

      if (arg.startsWith('--')) {
        const eqIdx = arg.indexOf('=');
        const name = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
        if (VALUE_FLAGS.has(name)) {
          const val = eqIdx !== -1 ? arg.slice(eqIdx + 1) : args[++i];
          if (val === undefined) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_disallowed_gh_flag',
              reason: `Missing value for gh pr create flag "${name}"`,
              commandName: 'gh',
              subcommand: 'pr create',
            };
          }
          if (name === '--base') baseVal = val.trim();
          else if (name === '--head') headVal = val.trim();
          else if (name === '--repo') {
            if (!repoOwnerSlug || val.trim().toLowerCase() !== repoOwnerSlug) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'delivery_repo_mismatch',
                reason: `gh pr create --repo "${val}" does not match project repo "${repoOwnerSlug || '(unknown)'}"`,
                commandName: 'gh',
                subcommand: 'pr create',
              };
            }
          }
          continue;
        }
        return {
          ok: false,
          category: 'mutating',
          rule: 'delivery_disallowed_gh_flag',
          reason: `Disallowed gh pr create flag "${arg}"`,
          commandName: 'gh',
          subcommand: 'pr create',
        };
      }

      if (arg.startsWith('-') && arg.length > 1) {
        if (VALUE_FLAGS.has(arg)) {
          const val = args[++i];
          if (val === undefined) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_disallowed_gh_flag',
              reason: `Missing value for gh pr create flag "${arg}"`,
              commandName: 'gh',
              subcommand: 'pr create',
            };
          }
          if (arg === '-B') baseVal = val.trim();
          else if (arg === '-H') headVal = val.trim();
          else if (arg === '-R') {
            if (!repoOwnerSlug || val.trim().toLowerCase() !== repoOwnerSlug) {
              return {
                ok: false,
                category: 'mutating',
                rule: 'delivery_repo_mismatch',
                reason: `gh pr create -R "${val}" does not match project repo "${repoOwnerSlug || '(unknown)'}"`,
                commandName: 'gh',
                subcommand: 'pr create',
              };
            }
          }
          continue;
        }
        return {
          ok: false,
          category: 'mutating',
          rule: 'delivery_disallowed_gh_flag',
          reason: `Disallowed gh pr create flag "${arg}"`,
          commandName: 'gh',
          subcommand: 'pr create',
        };
      }

      positionals.push(arg);
    }

    if (positionals.length > 0) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_disallowed_gh_pr',
        reason: `Unexpected positional arguments to gh pr create: "${positionals.join(' ')}"`,
        commandName: 'gh',
        subcommand: 'pr create',
      };
    }

    if (!baseVal || baseVal !== targetBranch) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_base_mismatch',
        reason: `gh pr create must explicitly specify --base "${targetBranch}" (got "${baseVal || '(missing)'}")`,
        commandName: 'gh',
        subcommand: 'pr create',
      };
    }

    if (headVal) {
      const headBranch = normalizeHeadBranch(headVal);
      if (isProtectedBranchName(headBranch, targetBranch)) {
        return {
          ok: false,
          category: 'delivery_denied_protected_branch',
          rule: 'delivery_deny_protected_branch',
          reason: `gh pr create --head "${headVal}" cannot use protected branch "${headBranch}"`,
          commandName: 'gh',
          subcommand: 'pr create',
        };
      }
      if (
        sourceBranch &&
        !isProtectedBranchName(sourceBranch, targetBranch) &&
        headBranch !== sourceBranch
      ) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'delivery_branch_mismatch',
          reason: `gh pr create --head "${headVal}" does not match active feature branch "${sourceBranch}"`,
          commandName: 'gh',
          subcommand: 'pr create',
        };
      }
    }

    return {
      ok: true,
      category: 'delivery_allowed',
      rule: 'delivery_approved_gh_pr_create',
      reason: `Approved gh pr create targeting ${targetBranch}`,
      commandName: 'gh',
      subcommand: 'pr create',
    };
  }

  // sub === 'edit'
  const EDIT_VALUE_FLAGS = new Set([
    '-t',
    '--title',
    '-b',
    '--body',
    '-B',
    '--base',
    '--add-label',
    '--remove-label',
    '--add-assignee',
    '--remove-assignee',
    '--add-reviewer',
    '--remove-reviewer',
    '-m',
    '--milestone',
    '--add-project',
    '--remove-project',
    '-R',
    '--repo',
  ]);

  let editFlagCount = 0;
  const positionals = [];
  const expectedRepo = repoOwnerSlug || prId?.ownerRepo || '';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const name = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
      if (EDIT_VALUE_FLAGS.has(name)) {
        const val = eqIdx !== -1 ? arg.slice(eqIdx + 1) : args[++i];
        if (val === undefined) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'delivery_disallowed_gh_flag',
            reason: `Missing value for gh pr edit flag "${name}"`,
            commandName: 'gh',
            subcommand: 'pr edit',
          };
        }
        if (name === '--base') {
          if (!targetBranch || val.trim() !== targetBranch) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_base_mismatch',
              reason: `gh pr edit --base "${val}" must match target branch "${targetBranch}"`,
              commandName: 'gh',
              subcommand: 'pr edit',
            };
          }
        } else if (name === '--repo') {
          if (!expectedRepo || val.trim().toLowerCase() !== expectedRepo) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_repo_mismatch',
              reason: `gh pr edit --repo "${val}" does not match project repo "${expectedRepo || '(unknown)'}"`,
              commandName: 'gh',
              subcommand: 'pr edit',
            };
          }
        } else {
          editFlagCount++;
        }
        continue;
      }
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_disallowed_gh_flag',
        reason: `Disallowed gh pr edit flag "${arg}"`,
        commandName: 'gh',
        subcommand: 'pr edit',
      };
    }

    if (arg.startsWith('-') && arg.length > 1) {
      if (EDIT_VALUE_FLAGS.has(arg)) {
        const val = args[++i];
        if (val === undefined) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'delivery_disallowed_gh_flag',
            reason: `Missing value for gh pr edit flag "${arg}"`,
            commandName: 'gh',
            subcommand: 'pr edit',
          };
        }
        if (arg === '-B') {
          if (!targetBranch || val.trim() !== targetBranch) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_base_mismatch',
              reason: `gh pr edit -B "${val}" must match target branch "${targetBranch}"`,
              commandName: 'gh',
              subcommand: 'pr edit',
            };
          }
        } else if (arg === '-R') {
          if (!expectedRepo || val.trim().toLowerCase() !== expectedRepo) {
            return {
              ok: false,
              category: 'mutating',
              rule: 'delivery_repo_mismatch',
              reason: `gh pr edit -R "${val}" does not match project repo "${expectedRepo || '(unknown)'}"`,
              commandName: 'gh',
              subcommand: 'pr edit',
            };
          }
        } else {
          editFlagCount++;
        }
        continue;
      }
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_disallowed_gh_flag',
        reason: `Disallowed gh pr edit flag "${arg}"`,
        commandName: 'gh',
        subcommand: 'pr edit',
      };
    }

    positionals.push(arg);
  }

  if (editFlagCount === 0) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_gh_pr',
      reason: 'gh pr edit must specify at least one non-interactive update flag (e.g. --title or --body)',
      commandName: 'gh',
      subcommand: 'pr edit',
    };
  }

  if (positionals.length > 1) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_disallowed_gh_pr',
      reason: 'Too many positional targets for gh pr edit',
      commandName: 'gh',
      subcommand: 'pr edit',
    };
  }

  if (positionals.length === 1) {
    const target = positionals[0];
    if (isProtectedBranchName(target, targetBranch)) {
      return {
        ok: false,
        category: 'delivery_denied_protected_branch',
        rule: 'delivery_deny_protected_branch',
        reason: `gh pr edit target "${target}" cannot be a protected branch`,
        commandName: 'gh',
        subcommand: 'pr edit',
      };
    }
    const parsedTarget = parsePrIdentity(target);
    let matched = false;
    if (parsedTarget && prId && parsedTarget.number === prId.number) {
      if (!parsedTarget.ownerRepo || !prId.ownerRepo || parsedTarget.ownerRepo === prId.ownerRepo) {
        matched = true;
      }
    } else if (
      sourceBranch &&
      !isProtectedBranchName(sourceBranch, targetBranch) &&
      target === sourceBranch
    ) {
      matched = true;
    }
    if (!matched) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'delivery_pr_mismatch',
        reason: `gh pr edit target "${target}" does not match active feature branch or PR`,
        commandName: 'gh',
        subcommand: 'pr edit',
      };
    }
  } else if (!sourceBranch || isProtectedBranchName(sourceBranch, targetBranch)) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'delivery_pr_mismatch',
      reason: 'gh pr edit without an explicit target requires an active non-protected feature branch',
      commandName: 'gh',
      subcommand: 'pr edit',
    };
  }

  return {
    ok: true,
    category: 'delivery_allowed',
    rule: 'delivery_approved_gh_pr_edit',
    reason: 'Approved gh pr edit for feature branch PR',
    commandName: 'gh',
    subcommand: 'pr edit',
  };
}
