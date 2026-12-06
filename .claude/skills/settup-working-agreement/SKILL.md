---
name: settup-working-agreement
description: Set up how the agent works with the user in a project — simple and root-cause solutions, the quality bar, decision levels, reading the user's messages, writing for the user, TDD and user-maintained agent instruction files.
disable-model-invocation: true
argument-hint: "[sections to set up]"
---

# Set up the working agreement

Request: $ARGUMENTS

Record the working agreement in the project's always-loaded instructions, so every agent reads it from there. Explore, propose, confirm, then write.

## Sections

Each section is a draft to adapt to the project. Take the sections from the request; otherwise propose Principles and every other section whose "Use when" fits.

### Principles

[Recommended] Use when: always.

```md
## Working agreement

- This is a long game.
- Look for both a simple solution and a core (root-cause) solution. If the choice between them is the user's, present both; otherwise pick the best yourself.
- Never lower the quality bar on your own: "next version", "demo", "pilot" or "MVP" framing is the user's call, not an inference.
- If you find yourself in an unexpected situation, stop and report before continuing.
```

### Decisions

[Recommended] Use when: multi-step or architectural work where agent choices must not override user decisions.

```md
## Decisions

They are generally divided into three levels:
- Highest: entered by the user, specifications, and project rules;
- Medium: chosen from your own proposed options, your inferences from other Highest decisions;
- Lowest: you made during the process of solving the task.

Don't mix decisions. Otherwise, the user's decisions get silently overridden by agent-made ones.
Only the user can elevate decisions.
```

### Reading the user's messages

[Recommended] Use when: user prompts include examples or bracketed background context alongside instructions.

```md
## Reading the user's messages

Part of a message is context for you:
- An example ("e.g.", "such as") illustrates a rule. Apply the rule to every case it covers, and do not copy the example's specifics where they do not fit. If the rule can be read several ways, ask which one is meant.
- Background facts, reasons, hints on how to approach the task. Use it to understand the task; do not write it into artifacts, turn it into rules, or dwell on it in your reply. Often this is the part of the message that is enclosed in brackets.
```

### Writing for the user

[Recommended] Use when: the agent writes Markdown replies, docs, issues or PRs/MRs and must verify time-sensitive facts.

```md
## Writing for the user

- Reference documents and their sections with Markdown links, never with "§N" — a section number is not something the user can follow. This holds wherever you write Markdown: chat, files, issues, PRs, comments.
- State as fact only what you verified. For versions, APIs and other time-sensitive facts, memory is not verification: check the live source or docs, through a subagent when available, unless the project's rules or skills already state them. Anything else unchecked is labeled unverified.
- Use diagrams where they clarify structure or flow; prefer Mermaid, or Excalidraw if connected.
```

### TDD

[Recommended] Use when: the project has tests or will have them.

```md
## TDD

Use the TDD cycle (in order):
1) Red: write a failing test.
2) Green: write the minimal implementation that passes it.
3) Refactor: improve the code while the tests stay green.
4) Repeat or Done: repeat from Red until the task is done correctly and tests pass.
```

### Agent instruction files

[Recommended] Use when: the repository keeps agent instruction files that only the user edits unless asked.

```md
## <AGENT>.md files

They live in the repo root and in subdirectories where local context is needed. The user maintains them: do not edit one without an explicit command. When the <AGENT>.md of the directory you work in is out of sync with the code, tell the user.
```

Name the project's actual files (e.g. `CLAUDE.md`, `AGENTS.md`).

## Explore

- **Instruction homes:** any harness context (e.g. `<AGENT>.md` files, `.claude/rules/`, other always-loaded instructions), their scopes (user, project, sub-dirs, local gitignored variants) and which ones the agent loads.
- **Coverage:** what they already say on each section's topic, overlaps and contradictions.
- **Earlier setup:** `rules/working-agreement.md` from agreement 2.x in the project or user agent root. It may remain after `astp update`, no longer tracked; read any user edits as findings.

## Propose

Summarize per section: missing, covered or conflicting. Offer options with a recommendation; change nothing until the user approves the drafts.

- Ask whether the agreement belongs to this project or to the user scope, for all of the user's projects.
- Recommend a separate always-loaded instruction file in the harness's own mechanism (e.g. rules in Claude Code, instructions in GitHub Copilot); without such a mechanism, a section in the main instruction file. Do not create a parallel `CLAUDE.md` / `AGENTS.md` or a competing rule system.
- Keep one home per rule: reconcile overlaps instead of adding another source of truth.

## Write

Fit the project's language, instruction format and heading levels; keep each section's meaning when adapting its wording. An old `rules/working-agreement.md` is already that separate file: update it in place unless the user picks another home, then offer to delete it.

## Verify

Read the changed files. Check that pointers resolve and the instructions do not contradict one another. Report the sections written and every file changed.
