import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT, expandHome } from '../config.js';
import { defaultExecCommand, normalizeHarnessId } from './base.js';

export const HANDOFF_SKILL_START_MARKER = '<!-- handoff:skill:start -->';
export const HANDOFF_SKILL_END_MARKER = '<!-- handoff:skill:end -->';

const FALLBACK_SKILL_TEMPLATE = `---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's PostgreSQL-backed Handoff v2 workbench.
---

# Handoff v2 Tracker Skill

## CLI Command
\`\`\`bash
node {{CLI_PATH}} <command> [options]
\`\`\`

- \`node {{CLI_PATH}} projects --json\`
- \`node {{CLI_PATH}} list --project <slug> --json\`
- \`node {{CLI_PATH}} show <ID>\`
- \`node {{CLI_PATH}} propose-update <ID> --status in_progress --branch <branch> --append-note '...' --author {{AUTHOR_TAG}}\`
- \`node {{CLI_PATH}} propose-merge <ID> --branch <branch> --target <target> --summary '...' --author {{AUTHOR_TAG}}\`
`;

/**
 * Render the canonical Handoff SKILL.md content for a specific CLI path and harness.
 */
export function renderHandoffSkillContent({
  cliPath = path.join(TOOL_ROOT, 'bin', 'handoff.js'),
  harnessId = 'agent',
  templatePath = path.join(TOOL_ROOT, 'skills', 'handoff', 'SKILL.md'),
  fsImpl = fs,
} = {}) {
  const template =
    templatePath && fsImpl.existsSync(templatePath)
      ? fsImpl.readFileSync(templatePath, 'utf8')
      : FALLBACK_SKILL_TEMPLATE;
  const cleanHarness = normalizeHarnessId(harnessId, 'agent');
  const authorTag = cleanHarness === 'agent' ? 'agent' : `agent:${cleanHarness}`;
  return template
    .replace(/\{\{CLI_PATH\}\}/g, cliPath)
    .replace(/\{\{AUTHOR_TAG\}\}/g, authorTag);
}

/**
 * Build a concise, idempotent managed block for universal AGENTS.md instruction files
 * (read by Codex CLI, OpenCode, Goose, Amp, and AGENTS.md-compatible coding agents).
 */
export function buildAgentsMdBlock({ cliPath = path.join(TOOL_ROOT, 'bin', 'handoff.js') } = {}) {
  return [
    HANDOFF_SKILL_START_MARKER,
    '## Handoff v2 Workbench Integration',
    '',
    `Use the Handoff CLI (\`node ${cliPath}\`) to inspect tickets, report checkpoints, raise approval cards, and submit merge approvals:`,
    `- List projects/items: \`node ${cliPath} projects --json\` / \`node ${cliPath} list --project <slug> --json\``,
    `- Show item details: \`node ${cliPath} show <ID>\``,
    `- Report progress / checkpoint: \`node ${cliPath} propose-update <ID> --status in_progress --branch <branch> --append-note '<summary>' --author agent:<harness>\``,
    `- Request merge approval: \`node ${cliPath} propose-merge <ID> --branch <branch> --target <default-branch> --pr <url> --verification '<tests>' --summary '<summary>' --author agent:<harness>\``,
    `- Ask for user approval when blocked: \`node ${cliPath} propose-update <ID> --mode approval --status in_progress --append-note 'NEEDS APPROVAL: <question & options>' --author agent:<harness>\``,
    HANDOFF_SKILL_END_MARKER,
  ].join('\n');
}

/**
 * Idempotently insert or replace a managed section inside a Markdown file without clobbering user content.
 */
export function upsertManagedMarkdownBlock({
  targetPath,
  block,
  startMarker = HANDOFF_SKILL_START_MARKER,
  endMarker = HANDOFF_SKILL_END_MARKER,
  fsImpl = fs,
}) {
  if (!targetPath) throw new Error('upsertManagedMarkdownBlock requires targetPath.');
  const existing = fsImpl.existsSync(targetPath) ? fsImpl.readFileSync(targetPath, 'utf8') : '';
  const startIdx = existing.indexOf(startMarker);
  const endIdx = existing.indexOf(endMarker);

  let next;
  let action = 'created';
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + endMarker.length).trimStart();
    next = [before, block, after].filter(Boolean).join('\n\n') + '\n';
    action = 'updated';
  } else if (existing.trim()) {
    next = `${existing.trimEnd()}\n\n${block}\n`;
    action = 'appended';
  } else {
    next = `${block}\n`;
    action = 'created';
  }

  fsImpl.mkdirSync(path.dirname(targetPath), { recursive: true });
  fsImpl.writeFileSync(targetPath, next, 'utf8');
  return { path: targetPath, action };
}

function hasHarnessHomeDirectory(harnessId, homeDir, fsImpl) {
  switch (harnessId) {
    case 'agy':
      return (
        fsImpl.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli')) ||
        fsImpl.existsSync(path.join(homeDir, '.gemini', 'config'))
      );
    case 'gemini':
      return fsImpl.existsSync(path.join(homeDir, '.gemini'));
    case 'claude':
      return (
        fsImpl.existsSync(path.join(homeDir, '.claude')) ||
        fsImpl.existsSync(path.join(homeDir, '.claude.json'))
      );
    case 'codex':
      return (
        fsImpl.existsSync(path.join(homeDir, '.codex')) ||
        fsImpl.existsSync(path.join(homeDir, '.config', 'codex'))
      );
    case 'opencode':
      return (
        fsImpl.existsSync(path.join(homeDir, '.config', 'opencode')) ||
        fsImpl.existsSync(path.join(homeDir, '.local', 'share', 'opencode'))
      );
    default:
      return false;
  }
}

/**
 * Automatically install/sync the Handoff skill & universal AGENTS.md instructions across all
 * detected coding harnesses (`~/.gemini`, `~/.claude`, `~/.codex`, `~/.config/opencode`, custom).
 */
export async function syncHarnessSkills({
  registry,
  overrides = {},
  homeDir = os.homedir(),
  cliPath = path.join(TOOL_ROOT, 'bin', 'handoff.js'),
  templatePath = path.join(TOOL_ROOT, 'skills', 'handoff', 'SKILL.md'),
  includeAll = false,
  syncAgentsMd = true,
  agentsMdPaths = [],
  execFn = defaultExecCommand,
  env = {},
  fsImpl = fs,
} = {}) {
  const resolvedHome = path.resolve(expandHome(homeDir || os.homedir()));
  const mergedEnv = { ...env, HOME: resolvedHome };
  const detected = await registry.detectAll({
    overrides,
    execFn,
    env: mergedEnv,
    fsImpl,
  });

  const detectedById = new Map((detected.harnesses || []).map((h) => [h.id, h]));
  const installed = [];
  const skipped = [];
  const errors = [];

  for (const adapter of registry.list()) {
    const info = detectedById.get(adapter.id);
    const hasBinary = Boolean(info?.installed);
    const hasHomeDir = hasHarnessHomeDirectory(adapter.id, resolvedHome, fsImpl);
    const shouldInstall = includeAll || hasBinary || hasHomeDir;

    if (!shouldInstall) {
      skipped.push({
        harness: adapter.id,
        reason: 'not detected',
      });
      continue;
    }

    try {
      const content = renderHandoffSkillContent({
        cliPath,
        harnessId: adapter.id,
        templatePath,
        fsImpl,
      });
      const res = await adapter.installSkill({
        sourcePath: templatePath,
        homeDir: resolvedHome,
        content,
        fsImpl,
      });
      installed.push({
        harness: adapter.id,
        path: res.path,
        reason: hasBinary ? 'binary' : hasHomeDir ? 'config_dir' : 'all',
      });
    } catch (err) {
      errors.push({
        harness: adapter.id,
        error: err?.message || String(err),
      });
    }
  }

  const agentsMd = [];
  if (syncAgentsMd) {
    const block = buildAgentsMdBlock({ cliPath });
    const targets = new Set();

    const installedHarnessIds = new Set(installed.map((i) => i.harness));
    if (includeAll || installedHarnessIds.has('codex') || fsImpl.existsSync(path.join(resolvedHome, '.codex'))) {
      targets.add(path.join(resolvedHome, '.codex', 'AGENTS.md'));
    }
    if (
      includeAll ||
      installedHarnessIds.has('opencode') ||
      fsImpl.existsSync(path.join(resolvedHome, '.config', 'opencode'))
    ) {
      targets.add(path.join(resolvedHome, '.config', 'opencode', 'AGENTS.md'));
    }
    for (const rawPath of Array.isArray(agentsMdPaths) ? agentsMdPaths : []) {
      const clean = String(rawPath || '').trim();
      if (clean) targets.add(path.resolve(expandHome(clean)));
    }

    for (const targetPath of targets) {
      try {
        const res = upsertManagedMarkdownBlock({ targetPath, block, fsImpl });
        agentsMd.push(res);
      } catch (err) {
        errors.push({
          harness: 'agents_md',
          path: targetPath,
          error: err?.message || String(err),
        });
      }
    }
  }

  return {
    homeDir: resolvedHome,
    cliPath,
    installed,
    skipped,
    agentsMd,
    errors,
  };
}
