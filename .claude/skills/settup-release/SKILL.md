---
name: settup-release
description: Set up a project's release process as its own release skills — an exact procedure or a checklist covering versions, changelogs, tags, host releases and package artifacts.
disable-model-invocation: true
argument-hint: "[release targets] [procedure | checklist]"
---

# Set up release

Request: $ARGUMENTS

Record how this project releases as its own release skills, so the user runs them as commands and their content loads only then. Explore, propose, confirm, then write.

## Explore

Inspect the environment before asking questions:

- **Release tooling:** CI workflows, release scripts and configs, package manifests and registries, tags and Git-host releases, `CHANGELOG.md` and other files whose versions change.
- **Instructions:** any harness context and docs (e.g. `<AGENT>.md` files, rules, `CONTRIBUTING.md`) that describe releases, and agent-oriented tooling that already defines a release cycle.
- **Skills home:** where the harness keeps project skills (e.g. `.claude/skills/` in Claude Code).
- **Earlier setup:** `skills/release/SKILL.md` from agreement 2.x. A filled one already holds the process — read it as findings; one still holding `<FILL_INSTRUCTION>` carries nothing.

## Propose

Summarize the findings. If agent-oriented tooling already defines a release cycle, ask the user what role this skill should play. Respect an existing repository or company pipeline; do not confuse its presence with a user who needs help designing one.

Offer the choice between a **procedure** and a **checklist**; a checklist is a good default when no established process exists. Change nothing until the user approves the draft.

### Procedure

An exact step-by-step procedure. Ask about every decision and command the project does not record. If the user cannot answer or their answer conflicts with project or accepted standards, offer to switch to a checklist or derive a procedure from one. Consider:

- release targets and their versioning, including independently published artifacts;
- preparation: branches and PRs/MRs, checks, build, changelog and files whose versions change;
- publication order: merges, commits, tags, Git-host releases and package registries;
- required approvals, protected-branch rules and the boundary between preparation and publication;
- verification of each published artifact and recovery from a partial publication without repeating completed steps.

### Checklist

What the agent must consider during a release. For each item, ask the user, or explicitly accept or reject it when the answer is obvious. Cover:

- the version bump: major, minor, patch, release candidate or another project scheme;
- creating a `release/<version>` branch;
- creating a tag;
- updating `CHANGELOG.md` or other project files;
- publishing a release on the Git host, such as a GitHub Release;
- creating release PRs/MRs;
- external actions such as tracker comments, setting fields or moving a task on a Kanban board;
- how changes reach the `main` branch;
- manual and semi-automated checks, including review;
- who performs each step — the user, an automated system or one or more agents — with the necessary commands for user-performed steps;
- the sequence of all selected steps.

### Home

- Recommend project skills in the harness's skills home: `release` for a single release target. With several independently released products or packages, offer one skill per target (`release`, `release-<product>`, `release-<package>`) when their processes differ, or one `release` taking the target as an argument when they share it.
- Without project skills, propose a document (e.g. ~`RELEASING.md`) with a pointer from the always-loaded instructions.
- Keep one home per fact: point to release facts the project already records, such as branches and checks, instead of copying them.

## Write

Write each skill in the harness's skill format:

- the approved name, a description naming its release targets;
- user-invoked only where the harness supports it (e.g. `disable-model-invocation: true` in Claude Code);
- the user's request passed in through the harness's arguments placeholder;
- the approved procedure or checklist.

Fit the project's language and style. An agreement 2.x `skills/release/` may remain after `astp update`, no longer tracked; update, rename or split it as approved.

## Verify

Read the changed files. Check that every command, path and pointer in each skill exists in the project. Report the skills, their chosen form and every file changed.
