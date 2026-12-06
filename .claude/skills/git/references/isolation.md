# Isolation

```mermaid
flowchart TD
    C[Set up] --> E[Enter and do the task, commit]
    E --> F[Exit, update the target, rebase]
    F --> H{Finish}
    H -- PR --> I[Push the branch, open or update the PR, keep the worktree]
    H -- push --> P[Push the branch, keep the worktree]
    H -- merge --> J[Fast-forward the target branch, remove the worktree and branch]
    I --> K[Clean up]
    P --> K
    J --> K
```

## Limitation

This instruction does **not cover**:

- what "do task" means
- when "Finish" occurs

## Names

| Item          | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
|---------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `<task>`      | a short kebab-case slug of the task                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| worktree path | `../.tmp/<repo>/<task>` from the main checkout root; `<repo>` is the main checkout's folder name                                                                                                                                                                                                                                                                                                                                                                                                              |
| `<branch>`    | the project's branch naming applied to `<task>`, else `<task>`                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `<target>`    | `--current`: the branch current in the main checkout; `--from <base>` or a base branch named in the request (strip `origin/`): `origin/<base>` after `git fetch origin`, else local `<base>`; else from the project's instructions, or `origin/<default>` when the main checkout is on `<default>` — on any doubt (e.g. the main checkout is on another branch and no base was named), ask the user before starting. Recorded as `<branch>`'s upstream so it survives across sessions; pushes never pass `-u` |

## Set up

1. Run `git fetch origin` when `<target>` is on `origin`. Then `git worktree add --track -b <branch> <path> <target>` —
   `--track` makes `<target>` the branch's upstream. `<path>`, `<branch>` or `origin/<branch>` already
   exists: [clean up](#clean-up) the local worktree and branch first when its PR is merged (if `origin/<branch>` still
   exists, ask for another task name), otherwise ask for another task name.
2. Copy gitignored files from the main checkout: those matching `.worktreeinclude` patterns when the repo has one, else
   `.env*` files outside dependency folders.
3. Install dependencies with the project's install command; else, by the lockfile, in frozen mode: `npm ci`,
   `pnpm install --frozen-lockfile`, `yarn install --immutable` (Yarn 1: `--frozen-lockfile`),
   `bun install --frozen-lockfile`. A failed install: report and ask.
4. IDE named: open the worktree with the IDE's command-line launcher — for JetBrains IDEs, the Toolbox shell script such
   as `webstorm`. No launcher found: give the user the path.

Handle the task itself in the normal flow inside the worktree; commit with the [Commit](../SKILL.md#commit) rules.

## Native

Use built-in tools if they allow you to accomplish the task.
The user can explicitly tell you to use built-in isolation tooling by passing `--native`.

## Finish

1. Commit everything in the worktree.
2. Leave the worktree.
3. Update `<target>` (with fetch origin). Diverged: stop and report.
4. `git -C <path> rebase <target>`. When `origin/<branch>` already has commits that the rebase would rewrite, ask first
   per [Safety](../SKILL.md#safety).
5. Then open MR/PR, push or merge.

## Clean up

Clean up happens at the end of every `isolation` run, and for `isolation cleanup [task]`.

- Uncommitted changes need approval to discard, per Safety.
- Remove the worktree and its branch when [Safety](../SKILL.md#safety) allows.  
