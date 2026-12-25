---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's PostgreSQL-backed Handoff v2 workbench. Activate when the user asks
  to check open issues/tasks/backlog, report a bug or feature idea, or propose
  plans, status updates, and completion notes for review.
---

# Handoff v2 Tracker Skill

Handoff v2 stores items, live chats, multi-harness runs, sub-agent stages, and proposals in PostgreSQL behind the Handoff API.

## CLI Command
```bash
node {{CLI_PATH}} <command> [options]
```

## Unified 4-Mode Ticket Workflow & Dispatch Defaults
Tickets use four primary modes (plus a secondary manual merge fallback):
- **`orchestrate` (Run Pipeline — default):** Plan (skipped automatically if an approved plan already exists) → Implement → Independent Code Review → Push/PR → PR/Merge Readiness Check → Merge Approval Gate.
- **`plan` (Plan First):** Investigate and propose a reviewed plan card before editing; approving the plan card dispatches `orchestrate` (`delivery_policy=pr_approval`).
- **`work` (Quick Work):** Implement + Independent Code Review on a local branch with manual push/PR (use only when local-only work without PR automation is requested).
- **`message` (Chat):** Conversational follow-up in the linked ticket thread.
- **`merge` (Merge (Manual), secondary fallback):** Manual merge fallback — normally driven by approving a Merge Approval card.

Default to `--action orchestrate` (Run Pipeline) or `--action plan` (Plan First) when dispatching tickets:
- Propose a dispatch card (default):
  `node {{CLI_PATH}} propose-dispatch <ID> --action orchestrate --message '<concise rationale & instructions>' --author {{AUTHOR_TAG}}`
- Propose upfront design review:
  `node {{CLI_PATH}} propose-dispatch <ID> --action plan --message '<scope & design questions>' --author {{AUTHOR_TAG}}`
- Direct dispatch (when explicitly enabled/requested):
  `node {{CLI_PATH}} dispatch <ID> --action orchestrate --delivery-policy pr_approval --message '<clear instructions>'`

## Standard Workflow
1. List projects:
   `node {{CLI_PATH}} projects --json`
2. List items for a project:
   `node {{CLI_PATH}} list --project <slug> --json`
3. Inspect a specific item:
   `node {{CLI_PATH}} show <ID>`
4. Propose a new item:
   `node {{CLI_PATH}} propose-create --project <slug> --type bug --title '...' --priority medium --status todo --body '...' --author {{AUTHOR_TAG}}`
5. Propose an update / batch checkpoint (use single quotes, avoid backticks/shell expansions):
   `node {{CLI_PATH}} propose-update <ID> --status in_progress --branch <git-branch> --append-note 'Implemented in commit <sha>. Verified with <tests>.' --author {{AUTHOR_TAG}}`
6. Submit a Merge Approval card when a PR/branch is ready for review:
   `node {{CLI_PATH}} propose-merge <ID> --branch <git-branch> --target <default-branch> --pr <pr-url> --verification '<tests passed>' --summary 'Implemented in commit <sha>.' --author {{AUTHOR_TAG}}`
7. When blocked mid-run:
   `node {{CLI_PATH}} propose-update <ID> --mode approval --status in_progress --append-note 'NEEDS APPROVAL: <exact question & options>' --author {{AUTHOR_TAG}}`
8. Start & map a new project on the VPS:
   - New private GitHub repo: `node {{CLI_PATH}} init-project --name 'My App' --description 'Short summary' --private --json`
   - Clone existing repo: `node {{CLI_PATH}} init-project --name 'My App' --repo owner/repo --json`
   - Local-only git repo: `node {{CLI_PATH}} init-project --name 'My App' --local-only --json`
   - Queue provisioning on remote VPS runner: `node {{CLI_PATH}} init-project --name 'My App' --private --remote --json`
   - Provision existing unmapped project: `node {{CLI_PATH}} provision-project <slug> --json`
9. Sync Handoff skill & instructions to all detected coding harnesses:
   `node {{CLI_PATH}} sync-skills`
