---
name: git-rules
description: >-
  Repository rules for Git and GitHub in fozy-labs/rx-toolkit. Use before any Git
  or GitHub operation.
---

# Git and GitHub

## Host

- GitHub, `fozy-labs/rx-toolkit`. Run every write to GitHub through `gh-bot`: it takes `gh` arguments and posts as the `fozy-bot` app, signing the body. `gh-bot macro help` lists its macros (`brief`, `threads`, `schema`, `fail`, `wait`, `set`); prefer them over raw `gh` output. Without `gh-bot` on PATH, stop and ask.
- Run git commands that create commits or touch the remote — `commit`, `merge`, `rebase`, `revert`, `cherry-pick`, `pull`, `tag`, `push` — as `gh-bot git <args>`, so they carry the bot's identity; other git commands stay plain.
- Do not add co-authored-by and any other harness attribution.

## Posting

- Anything posted to GitHub is visible to others and deleting it later does not undo that: post only on a clear command from the user and show the text first unless the user already approved it.
- Name the repository explicitly (`-R fozy-labs/rx-toolkit`) in every write command; do not rely on the current directory.
- Pass any multi-line body through a file (`--body-file`).
- Before opening an issue or a PR, search for an existing one (`gh-bot search issues "<text>" -R fozy-labs/rx-toolkit --include-prs`).
- Issues are written in Russian, PRs in English; titles of both follow the [project commit format](../../../AGENTS.md#workflow).

## Branches and merging

- `main` is the default branch and gets only release merges from `develop`. Work branches start from `develop`, and their PRs target it, unless the task names another base.
- Branch names: `<type>/<kebab-slug>`, `<type>` a Conventional Commits type.
- PRs are squash-merged: the commit takes the PR title and lists the branch's commit messages as its body.

## Checks

Run `pnpm run check:all` before pushing. See the [CI workflow](../../../.github/workflows/ci.yml) for the checks on PRs to `main` and `develop`.

## Issues and PRs

- On every issue you open, set its type with `gh-bot macro set <n> -R fozy-labs/rx-toolkit type=<Type>`. Labels (`gh-bot issue edit --add-label`) and the organization's fields are optional. Take any value from `gh-bot macro schema -R fozy-labs/rx-toolkit`; if none fits, ask rather than create one.
- Open a PR as a draft, with a `## Summary` and a `## Validation` section, and link the issue it resolves with `Closes #<n>`. Mark it ready only after CI passes, Devin Review raises nothing open and every review thread is worked through.
- Review threads (`gh-bot macro threads`): after a fix is pushed, reply with the commit hash; ask the user before declining or arguing a finding.

## Worktrees

Isolation base: `develop`; finish: `PR`.
