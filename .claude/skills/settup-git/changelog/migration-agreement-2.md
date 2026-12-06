# Migration from agreement 2.x

agreement 3.0.0 removed the `tracker` skill, `/git guard` and the `Project overrides` block of `/git`. `/git` now takes project facts from the project's own instructions, and `/settup-git` writes them there.

## What astp leaves behind

- `skills/tracker/`, `skills/release/` and `rules/working-agreement.md`: after `astp update` old copies may remain, no longer tracked; `astp update --force` deletes tracked ones.
- `skills/git/SKILL.md`: `astp update` may keep the old `/git` as locally changed; `astp update --force` replaces it.
- A guard installed by `/git guard` keeps working; a hook script from it only names `/git guard` in its prompt.

## Move

1. Read the filled sections as findings for [Propose](../SKILL.md#propose): tracker's posting rules, project settings, methodology, labels and PR/MR rules; git's project overrides. A section still holding `<FILL_INSTRUCTION>` was never filled and carries nothing.
2. Drop what the defaults or the project already cover; propose the rest like any other finding.
3. Once the approved content is written and verified, offer to clean up, each step with the user's OK:
   - delete `skills/tracker/`;
   - restore the current `/git`, discarding the old project overrides: `astp install agreement --skill skills/git --force --platform claude-code --target <target>`.
