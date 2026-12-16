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
