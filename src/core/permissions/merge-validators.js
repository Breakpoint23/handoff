/**
 * Scoped non-destructive merge-session command validators for Handoff's
 * permission gate (`action === 'merge'` & `!readOnly` & `!isAgent`).
 *
 * Strictly enforces:
 * - `gh pr merge`: matches approved PR (number, exact URL, or sourceBranch),
 *   forbids `--admin` and mismatched `-R`/`--repo`.
 * - `git push`: non-force only, explicit `origin <targetBranch>` (or
 *   `origin <src>:<targetBranch>`), hard-denying `--force`, `-f`,
 *   `--force-with-lease`, `+refspec`, `:refspec`, `--delete`, `--mirror`, etc.
 * - `git merge`, `git fetch`, `git pull`, `git checkout`/`switch`: scoped to
 *   approved source/target branches without destructive flags.
 */

export function parsePrIdentity(rawPr = '') {
  const raw = String(rawPr || '').trim();
  if (!raw) return null;

  const numMatch = raw.match(/^#?(\d+)$/);
  if (numMatch) {
    return { number: numMatch[1], url: '', ownerRepo: '' };
  }

  const urlMatch = raw.match(
    /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/(?:pull|merge_requests|pull-requests)\/(\d+)(?:\/.*)?$/i
  );
  if (urlMatch) {
    const host = urlMatch[1].toLowerCase();
    const ownerRepo = urlMatch[2].toLowerCase();
    const number = urlMatch[3];
    return {
      number,
      url: `https://${host}/${ownerRepo}/pull/${number}`,
      ownerRepo,
    };
  }

  return null;
}

export const SAFE_GIT_PUSH_FLAGS = Object.freeze(
  new Set([
    '-u',
    '--set-upstream',
    '--porcelain',
    '-v',
    '--verbose',
    '-q',
    '--quiet',
    '--progress',
    '--no-progress',
    '--atomic',
  ])
);

export function isForbiddenGitPushFlag(arg = '') {
  const lower = String(arg || '').toLowerCase();
  return (
    lower === '-f' ||
    lower === '--force' ||
    lower === '--force-with-lease' ||
    lower.startsWith('--force-with-lease=') ||
    lower === '--force-if-includes' ||
    lower === '-d' ||
    lower === '--delete' ||
    lower === '--mirror' ||
    lower === '--all' ||
    lower === '--prune' ||
    lower === '--tags' ||
    lower === '--no-verify' ||
    lower === '--exec' ||
    lower.startsWith('--exec=') ||
    lower === '--receive-pack' ||
    lower.startsWith('--receive-pack=') ||
    lower === '--repo' ||
    lower.startsWith('--repo=') ||
    (/^-[a-zA-Z]+$/.test(arg) && /[fd]/i.test(arg))
  );
}

export function isForbiddenGitPushRefspec(pos = '') {
  const s = String(pos || '');
  return s.startsWith('+') || s.startsWith(':');
}

function isProtectedMergeBranch(branch = '', targetBranch = '') {
  const raw = String(branch || '').trim();
  if (!raw) return true;
  const normalized = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
  const lower = normalized.toLowerCase();
  if (lower === 'main' || lower === 'master' || lower === 'v2' || lower === 'head') return true;
  const target = String(targetBranch || '').trim().toLowerCase();
  if (target && lower === target) return true;
  return false;
}

export function validateGitMergeSessionSubcommand(subcommand, subArgs, mergeContext) {
  const targetBranch = String(mergeContext?.targetBranch || '').trim();
  const sourceBranch = String(mergeContext?.sourceBranch || '').trim();
  const approvedBranches = new Set([targetBranch, sourceBranch].filter(Boolean));
  const approvedRefs = new Set();
  for (const b of approvedBranches) {
    approvedRefs.add(b);
    approvedRefs.add(`origin/${b}`);
    approvedRefs.add(`refs/heads/${b}`);
    approvedRefs.add(`refs/remotes/origin/${b}`);
  }

  // 1. git push — strictly non-force to origin <targetBranch>
  if (subcommand === 'push') {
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
            category: 'merge_denied_force_push',
            rule: 'merge_deny_force_push',
            reason: `Force-push or destructive git push flag "${arg}" is strictly blocked`,
            commandName: 'git',
            subcommand: 'push',
          };
        }
        if (!SAFE_GIT_PUSH_FLAGS.has(arg)) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_git_push',
            reason: `Unrecognized git push flag "${arg}" requires user approval`,
            commandName: 'git',
            subcommand: 'push',
          };
        }
        continue;
      }
      positionals.push(arg);
    }

    // Check ALL positional args for '+' force prefix or ':' remote deletion prefix
    for (const pos of positionals) {
      if (isForbiddenGitPushRefspec(pos)) {
        return {
          ok: false,
          category: 'merge_denied_force_push',
          rule: 'merge_deny_force_push',
          reason: `Force-push or remote branch deletion refspec "${pos}" is strictly blocked`,
          commandName: 'git',
          subcommand: 'push',
        };
      }
    }

    if (!targetBranch || positionals.length !== 2) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_push',
        reason: `git push in merge session must explicitly target "origin ${targetBranch || '<targetBranch>'}"`,
        commandName: 'git',
        subcommand: 'push',
      };
    }

    const [remote, refspec] = positionals;
    if (remote !== 'origin') {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_push',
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
          category: 'merge_denied_force_push',
          rule: 'merge_deny_force_push',
          reason: `Disallowed git push refspec "${refspec}"`,
          commandName: 'git',
          subcommand: 'push',
        };
      }
      dstRef = parts[1];
    }
    const normalizedDst = dstRef.startsWith('refs/heads/') ? dstRef.slice('refs/heads/'.length) : dstRef;
    if (normalizedDst !== targetBranch) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_push',
        reason: `git push destination "${dstRef}" does not match approved target branch "${targetBranch}"`,
        commandName: 'git',
        subcommand: 'push',
      };
    }

    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_push',
      reason: `Approved non-force git push to origin/${targetBranch}`,
      commandName: 'git',
      subcommand: 'push',
    };
  }

  // 2. git merge — non-destructive merge of approved branches
  if (subcommand === 'merge') {
    const BOOL_FLAGS = new Set([
      '--no-ff',
      '--ff',
      '--ff-only',
      '--squash',
      '--no-edit',
      '--edit',
      '--stat',
      '--no-stat',
      '-v',
      '--verbose',
      '-q',
      '--quiet',
      '--abort',
      '--continue',
      '--no-commit',
      '--commit',
      '--log',
      '--no-log',
      '--signoff',
    ]);
    let isAbortOrContinue = false;
    const positionals = [];
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === '-m' || arg === '--message') {
        if (i + 1 >= subArgs.length) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_git_merge',
            reason: 'Missing git merge -m message',
            commandName: 'git',
            subcommand: 'merge',
          };
        }
        i++;
        continue;
      }
      if (arg.startsWith('--message=')) continue;
      if (BOOL_FLAGS.has(arg)) {
        if (arg === '--abort' || arg === '--continue') isAbortOrContinue = true;
        continue;
      }
      if (arg.startsWith('-')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_merge',
          reason: `Unrecognized git merge flag "${arg}"`,
          commandName: 'git',
          subcommand: 'merge',
        };
      }
      positionals.push(arg);
    }

    if (isAbortOrContinue && positionals.length === 0) {
      return {
        ok: true,
        category: 'merge_allowed',
        rule: 'merge_approved_git_merge',
        reason: 'Approved git merge continuation/abort',
        commandName: 'git',
        subcommand: 'merge',
      };
    }
    if (positionals.length === 0) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_merge',
        reason: 'git merge requires an explicit approved branch/ref',
        commandName: 'git',
        subcommand: 'merge',
      };
    }
    if (approvedRefs.size > 0) {
      for (const ref of positionals) {
        if (!approvedRefs.has(ref)) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_git_merge',
            reason: `git merge ref "${ref}" does not match approved source/target branch`,
            commandName: 'git',
            subcommand: 'merge',
          };
        }
      }
    }
    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_merge',
      reason: `Approved git merge (${positionals.join(', ')})`,
      commandName: 'git',
      subcommand: 'merge',
    };
  }

  // 3. git fetch
  if (subcommand === 'fetch') {
    const SAFE_FLAGS = new Set([
      '--all',
      '--prune',
      '-p',
      '--tags',
      '--no-tags',
      '-q',
      '--quiet',
      '-v',
      '--verbose',
      '--unshallow',
    ]);
    const positionals = [];
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === '--depth') {
        i++;
        continue;
      }
      if (arg.startsWith('--depth=')) continue;
      if (SAFE_FLAGS.has(arg)) continue;
      if (arg.startsWith('-')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_fetch',
          reason: `Disallowed git fetch flag "${arg}"`,
          commandName: 'git',
          subcommand: 'fetch',
        };
      }
      if (arg.includes('://') || arg.includes('@') || arg.includes(':')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_fetch',
          reason: `Disallowed git fetch remote/refspec "${arg}"`,
          commandName: 'git',
          subcommand: 'fetch',
        };
      }
      positionals.push(arg);
    }
    if (positionals.length > 0 && positionals[0] !== 'origin') {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_fetch',
        reason: `git fetch remote "${positionals[0]}" must be origin`,
        commandName: 'git',
        subcommand: 'fetch',
      };
    }
    for (const ref of positionals.slice(1)) {
      if (approvedBranches.size > 0 && !approvedBranches.has(ref)) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_fetch',
          reason: `git fetch ref "${ref}" does not match approved branches`,
          commandName: 'git',
          subcommand: 'fetch',
        };
      }
    }
    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_fetch',
      reason: 'Approved git fetch in merge session',
      commandName: 'git',
      subcommand: 'fetch',
    };
  }

  // 4. git pull (non-rebase, non-force, origin only)
  if (subcommand === 'pull') {
    const SAFE_FLAGS = new Set([
      '--ff-only',
      '--ff',
      '--no-ff',
      '--no-rebase',
      '--no-edit',
      '--stat',
      '--no-stat',
      '-q',
      '--quiet',
      '-v',
      '--verbose',
    ]);
    const positionals = [];
    for (const arg of subArgs) {
      if (SAFE_FLAGS.has(arg)) continue;
      if (arg.startsWith('-')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_pull',
          reason: `Disallowed git pull flag "${arg}"`,
          commandName: 'git',
          subcommand: 'pull',
        };
      }
      if (arg.includes('://') || arg.includes('@') || arg.includes(':')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_pull',
          reason: `Disallowed git pull remote "${arg}"`,
          commandName: 'git',
          subcommand: 'pull',
        };
      }
      positionals.push(arg);
    }
    if (positionals.length > 0 && positionals[0] !== 'origin') {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_pull',
        reason: `git pull remote "${positionals[0]}" must be origin`,
        commandName: 'git',
        subcommand: 'pull',
      };
    }
    if (positionals.length > 2) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_pull',
        reason: 'Too many positional args to git pull',
        commandName: 'git',
        subcommand: 'pull',
      };
    }
    if (positionals.length === 2 && approvedBranches.size > 0 && !approvedBranches.has(positionals[1])) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_pull',
        reason: `git pull branch "${positionals[1]}" does not match approved branches`,
        commandName: 'git',
        subcommand: 'pull',
      };
    }
    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_pull',
      reason: 'Approved git pull in merge session',
      commandName: 'git',
      subcommand: 'pull',
    };
  }

  // 5. git checkout / git switch (non-destructive branch switching only)
  if (subcommand === 'checkout' || subcommand === 'switch') {
    let createBranch = '';
    const positionals = [];
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === '--' || arg === '.') {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_checkout',
          reason: `Destructive git ${subcommand} file restore ("${arg}") is disallowed`,
          commandName: 'git',
          subcommand,
        };
      }
      if (
        (subcommand === 'checkout' && arg === '-b') ||
        (subcommand === 'switch' && (arg === '-c' || arg === '--create'))
      ) {
        if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith('-')) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_git_checkout',
            reason: `Missing branch name for git ${subcommand} ${arg}`,
            commandName: 'git',
            subcommand,
          };
        }
        createBranch = subArgs[++i];
        continue;
      }
      if (arg === '-t' || arg === '--track' || arg === '-q' || arg === '--quiet') {
        continue;
      }
      if (arg.startsWith('-')) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_checkout',
          reason: `Disallowed or destructive git ${subcommand} flag "${arg}"`,
          commandName: 'git',
          subcommand,
        };
      }
      positionals.push(arg);
    }

    if (createBranch) {
      if (!sourceBranch || createBranch !== sourceBranch) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_checkout',
          reason: `git ${subcommand} branch creation "${createBranch}" must match approved source branch`,
          commandName: 'git',
          subcommand,
        };
      }
      if (positionals.length > 1 || (positionals.length === 1 && !approvedRefs.has(positionals[0]))) {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_git_checkout',
          reason: `git ${subcommand} start point does not match approved refs`,
          commandName: 'git',
          subcommand,
        };
      }
      return {
        ok: true,
        category: 'merge_allowed',
        rule: 'merge_approved_git_switch',
        reason: `Approved git ${subcommand} to source branch ${createBranch}`,
        commandName: 'git',
        subcommand,
      };
    }

    if (positionals.length !== 1 || !approvedBranches.has(positionals[0])) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_checkout',
        reason: `git ${subcommand} target "${positionals.join(' ')}" must be approved source or target branch`,
        commandName: 'git',
        subcommand,
      };
    }
    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_switch',
      reason: `Approved git ${subcommand} to ${positionals[0]}`,
      commandName: 'git',
      subcommand,
    };
  }

  // 6. git branch -d <sourceBranch> (strictly non-force deletion of approved source branch only)
  if (subcommand === 'branch') {
    let hasDelete = false;
    let hasForce = false;
    let unrecognizedFlag = '';
    let afterDoubleDash = false;
    const positionals = [];

    for (const arg of subArgs) {
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith('-')) {
        if (arg === '-D' || arg === '-f' || arg === '--force') {
          hasForce = true;
          continue;
        }
        if (arg === '-d' || arg === '--delete') {
          hasDelete = true;
          continue;
        }
        if (arg === '-q' || arg === '--quiet') {
          continue;
        }
        if (/^-[a-zA-Z]+$/.test(arg)) {
          if (/[Df]/.test(arg)) {
            hasForce = true;
            continue;
          }
          const chars = arg.slice(1);
          if ([...chars].every((ch) => ch === 'd' || ch === 'q')) {
            if (chars.includes('d')) hasDelete = true;
            continue;
          }
        }
        unrecognizedFlag = unrecognizedFlag || arg;
        continue;
      }
      positionals.push(arg);
    }

    if (hasForce) {
      return {
        ok: false,
        category: 'merge_denied_branch_delete',
        rule: 'merge_deny_branch_delete',
        reason: 'Force-deleting branches (`git branch -D` / `--force`) is strictly blocked in merge sessions',
        commandName: 'git',
        subcommand: 'branch',
      };
    }

    if (hasDelete) {
      for (const pos of positionals) {
        if (isProtectedMergeBranch(pos, targetBranch)) {
          return {
            ok: false,
            category: 'merge_denied_branch_delete',
            rule: 'merge_deny_branch_delete',
            reason: `Deleting protected branch "${pos}" is strictly blocked in merge sessions`,
            commandName: 'git',
            subcommand: 'branch',
          };
        }
      }
    }

    if (!hasDelete || unrecognizedFlag) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_branch',
        reason: unrecognizedFlag
          ? `Disallowed git branch flag "${unrecognizedFlag}" in merge session`
          : 'Only non-force `git branch -d <sourceBranch>` is auto-allowed in merge sessions',
        commandName: 'git',
        subcommand: 'branch',
      };
    }

    if (positionals.length !== 1) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_branch',
        reason: 'git branch -d in merge session must target a single approved source branch',
        commandName: 'git',
        subcommand: 'branch',
      };
    }

    const branchTarget = positionals[0];
    if (!sourceBranch || sourceBranch === targetBranch || branchTarget !== sourceBranch) {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_git_branch',
        reason: `git branch -d target "${branchTarget}" does not match approved source branch "${sourceBranch || '(none)'}"`,
        commandName: 'git',
        subcommand: 'branch',
      };
    }

    return {
      ok: true,
      category: 'merge_allowed',
      rule: 'merge_approved_git_branch_delete',
      reason: `Approved non-force git branch -d ${sourceBranch}`,
      commandName: 'git',
      subcommand: 'branch',
    };
  }

  return null;
}

export function validateGhMergeSegment(args, mergeContext) {
  const prId = parsePrIdentity(mergeContext?.codePr || '');
  const sourceBranch = String(mergeContext?.sourceBranch || '').trim();
  if (!prId) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'merge_missing_approved_pr',
      reason: 'gh pr merge requires an approved PR URL or number in merge context',
      commandName: 'gh',
      subcommand: 'pr merge',
    };
  }

  const BOOL_FLAGS = new Set([
    '-m',
    '--merge',
    '-s',
    '--squash',
    '-r',
    '--rebase',
    '-d',
    '--delete-branch',
    '--auto',
    '--disable-auto',
  ]);
  const VALUE_FLAGS = new Set([
    '-t',
    '--subject',
    '-b',
    '--body',
    '--match-head-commit',
    '-R',
    '--repo',
  ]);

  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--admin') {
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_admin',
        reason: 'gh pr merge --admin bypasses branch protection and is never auto-approved',
        commandName: 'gh',
        subcommand: 'pr merge',
      };
    }
    if (BOOL_FLAGS.has(arg)) continue;

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const name = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
      if (name === '--admin') {
        return {
          ok: false,
          category: 'mutating',
          rule: 'merge_disallowed_admin',
          reason: 'gh pr merge --admin bypasses branch protection and is never auto-approved',
          commandName: 'gh',
          subcommand: 'pr merge',
        };
      }
      if (VALUE_FLAGS.has(name)) {
        const val = eqIdx !== -1 ? arg.slice(eqIdx + 1) : args[++i];
        if (val === undefined) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_gh_flag',
            reason: `Missing value for gh pr merge flag "${name}"`,
            commandName: 'gh',
            subcommand: 'pr merge',
          };
        }
        if (name === '--repo' && prId.ownerRepo && val.toLowerCase() !== prId.ownerRepo) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_pr_mismatch',
            reason: `gh pr merge --repo "${val}" does not match approved repo "${prId.ownerRepo}"`,
            commandName: 'gh',
            subcommand: 'pr merge',
          };
        }
        continue;
      }
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_gh_flag',
        reason: `Disallowed gh pr merge flag "${arg}"`,
        commandName: 'gh',
        subcommand: 'pr merge',
      };
    }

    if (arg.startsWith('-') && arg.length > 1) {
      if (VALUE_FLAGS.has(arg)) {
        const val = args[++i];
        if (val === undefined) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_disallowed_gh_flag',
            reason: `Missing value for gh pr merge flag "${arg}"`,
            commandName: 'gh',
            subcommand: 'pr merge',
          };
        }
        if (arg === '-R' && prId.ownerRepo && val.toLowerCase() !== prId.ownerRepo) {
          return {
            ok: false,
            category: 'mutating',
            rule: 'merge_pr_mismatch',
            reason: `gh pr merge -R "${val}" does not match approved repo "${prId.ownerRepo}"`,
            commandName: 'gh',
            subcommand: 'pr merge',
          };
        }
        continue;
      }
      return {
        ok: false,
        category: 'mutating',
        rule: 'merge_disallowed_gh_flag',
        reason: `Disallowed gh pr merge flag "${arg}"`,
        commandName: 'gh',
        subcommand: 'pr merge',
      };
    }

    positionals.push(arg);
  }

  if (positionals.length !== 1) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'merge_pr_mismatch',
      reason: 'gh pr merge must explicitly specify the approved PR number, URL, or branch',
      commandName: 'gh',
      subcommand: 'pr merge',
    };
  }

  const target = positionals[0];
  const parsedTarget = parsePrIdentity(target);
  let matched = false;
  if (parsedTarget) {
    if (parsedTarget.number === prId.number) {
      if (!parsedTarget.ownerRepo || !prId.ownerRepo || parsedTarget.ownerRepo === prId.ownerRepo) {
        matched = true;
      }
    }
  } else if (sourceBranch && target === sourceBranch) {
    matched = true;
  }

  if (!matched) {
    return {
      ok: false,
      category: 'mutating',
      rule: 'merge_pr_mismatch',
      reason: `gh pr merge target "${target}" does not match approved PR "${mergeContext.codePr}"`,
      commandName: 'gh',
      subcommand: 'pr merge',
    };
  }

  return {
    ok: true,
    category: 'merge_allowed',
    rule: 'merge_approved_gh_pr_merge',
    reason: `Approved gh pr merge for PR #${prId.number}`,
    commandName: 'gh',
    subcommand: 'pr merge',
  };
}
