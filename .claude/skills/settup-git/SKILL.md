---
name: settup-git
description: Set up how agents work with Git and the Git host (GitHub, GitLab and others) in a project — host CLI, branches, merge strategy, CI, issues and PRs/MRs, worktrees and a guard against destructive git commands.
disable-model-invocation: true
argument-hint: "[parts to set up]"
---

# Set up Git

Request: $ARGUMENTS

> Think of this SKILL as a minimum route that must be taken, not a target.

Record the project's Git and Git-host facts and rules where the project already keeps instructions, so every agent and command, `/git` included, reads them from there. Explore, propose, confirm, then write.

## Scope

- **Host:** the host, its CLI (e.g. `gh`, `glab`, a specific bot shell or wrapper) and the account that posts; a fallback when the CLI is missing.
- **Branches:** the default branch, branch naming and the merge strategy — e.g. squash with the PR/MR title and body as the commit message verbatim, so filling them from commits (`gh pr create --fill`) is wrong.
- **Checks:** whether CI exists or checks run locally.
- **Work:** the methodology for issues and PRs/MRs, their labels, types and fields, rules for PRs/MRs and review threads.
- **Worktrees**: the install command, the worktree root, gitignored files to copy, the default base and finish (`PR`, `merge` or `push`).
- **[Guard](references/guard.md):** approval for destructive git commands from the agent runtime.

Don't forget to check with the user about disabling Harness attributions (co-authored-by and in-message). Recommended option: `All attribution is disabled; the instruction line "Do not add co-authored-by and any other harness attribution."`

It is one scenario: take the parts from the request; otherwise, after [Explore](#explore), propose the parts the project lacks and let the user confirm the scope.

## Explore

- **Instruction homes:** any harness context (e.g. `<AGENT>.md` files, `.claude/rules/`, other instructions, hooks, plugins etc.), scope (user, org, groups, project, sub-dirs, and local (gitignored) variants), contributing guidelines (e.g. `contributing/<AGENT>.md`), PR/MR and issue templates (it is generally recommended not to set a rigid template), commitlint and CI config. Note what each says about Git and the host, and which ones agents load.
- **Repository and host:** `git remote -v`, `git symbolic-ref refs/remotes/origin/HEAD`, the host CLI and its auth status (e.g. `gh auth status`), the merge settings, labels, issue types and fields the host reports.
- **Earlier setup:** `skills/tracker/`, or a `<project_overrides>` section in `skills/git/SKILL.md`, in the project or user agent root — load [changelog/migration-agreement-2.md](changelog/migration-agreement-2.md).
- Other org or user remote/local repos (only with the user's consent).

## Propose

Summarize the findings per part in scope and offer options with a recommendation where the project leaves a choice. Record only what an agent cannot infer safely from the repository; ask the user whenever the environment gives no reliable answer. Change nothing until the user approves the drafts.

Put each fact or rule in every place it belongs, with one home per fact and pointers from the others:
- Avoid creating a parallel `CLAUDE.md` / `AGENTS.md` or a competing rule system.
- If the harness provides its own guidelines, study them as well.
- ith no fitting home, propose one and let the user confirm it.

Unless the project already covers them, propose these agent rules, adapted to it:

```md
- Anything posted to the Git host is visible to others and deleting it later does not undo that: unless a rule allows posting directly, post only on a clear command from the user and show the text first unless the user already approved it.
- Name the repository explicitly in every write command; do not rely on the current directory.
- Pass any multi-line body through a file.
- Before opening an issue or a PR/MR, search for an existing one.
- On every issue and PR/MR you open, set the labels, type and fields the host supports for it.
```

For PRs/MRs, understand whether the agent waits for checks and auto-review, when the agent marks a draft ready (worth it only when review is automated and the agent may act on it), and where the project sits on the autonomy gradient for review threads: reply freely, ask before declining or arguing a finding, or always show the text first. Default rules:

```md
- Open a PR/MR as a draft; mark it ready only after the project's checks and automated review pass and every review thread is worked through.
- When you reply to a review thread after a fix, include the commit hash.
- The title/description must contain the verb in the appropriate form (for example, for a bug issue it could be "Fix", and for its PR "Fixed").
```

With no methodology set, propose an agile one.

For `.worktreeinclude`, first offer to create it at the repository root (`.gitignore` syntax, also read by Claude Code); list the files in the instructions only if the user declines.

## Write

Fit the project's language, documentation style and instruction format;
reconcile overlapping instructions instead of adding another source of truth.
Verify changed files.
