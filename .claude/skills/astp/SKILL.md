---
name: astp
description: >-
  Install, update, check, delete and recommend agent skills, agents and rules with
  the astp CLI (@fozy-labs/astp). Use when the user asks to add, update, list, remove or choose
  astp bundles, skills, agents or rules, or when `astp.lock` is involved.
argument-hint: "ask [question] | install <bundle> | update | check | list [bundle] | delete <bundle> | <free text>"
license: MIT
---

# astp

Request: $ARGUMENTS

Written for astp 0.4. Run `astp --help` and `astp <command> --help` for what each command and flag does.

Run `astp` if it is on PATH, otherwise `npx -y @fozy-labs/astp`. Below 0.4 (`astp --version`) the commands here do not exist: tell the user to update astp.

## Route

When the first word is `ask`, or the request is a question or asks what to install in the project, go to [Ask](#ask); otherwise, to [Commands](#commands).

## Commands

Without a terminal the CLI cannot prompt, so always pass `--platform claude-code` and `--target <target>`, and give `install` a bundle name. Ask the user which target when it is not clear. The project root is `./.claude/`; the user root is `$CLAUDE_CONFIG_DIR`, else `~/.claude/`.

| Goal | Command |
|------|---------|
| See bundles (`description`, `use-when`, installed state) | `astp list --platform claude-code --target <target> --json` |
| See units of a bundle (status, descriptions, tags) | `astp list <bundle> --platform claude-code --target <target> --json` |
| Install a whole bundle | `astp install <bundle> --platform claude-code --target <target>` |
| Add units | `astp install <bundle> --skill <name> --platform claude-code --target <target>` |
| Check, then update | `astp check --platform claude-code --target <target>`, then `astp update --platform claude-code --target <target>` |
| Restore the locked state without changing `astp.lock` | `astp sync --platform claude-code --target <target>` |
| Remove | `astp delete <bundle> [--skill <name>] --platform claude-code --target <target>` |

- To add to an installed bundle, pass `--skill`: a plain `install <bundle>` also brings back declined non-optional units.
- Commit `astp.lock` with the installed files; never edit it by hand. Use `sync` to restore it and `update` to advance it.

## Ask before `--force`

astp skips files the user changed and files it does not own. When the output reports skipped or kept files, tell the user which ones and run `--force` only with their OK, including the `--force` commands astp prints: it overwrites or deletes them.

## Ask

Read-only unless the user asks what to install for the project and approves the selection:

- **Question about bundles, units or the CLI:** run `astp list --platform claude-code --target <target> --json` and `astp list <bundle> --platform claude-code --target <target> --json` for the relevant bundles (plus `astp check --platform claude-code --target <target>` or `<target-root>/astp.lock` when installed state matters), then answer without changing files.
- **What to install for this project** (`/astp ask` with no question, or a request to recommend): inspect the project (`package.json`, directory layout, `CLAUDE.md`, existing `.claude/`), match it against bundle descriptions and `use-when` guidance and unit descriptions from `astp list --json`. Propose matching bundles and units with a one-line reason per item, and install only what the user approves.
