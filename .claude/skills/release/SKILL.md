---
name: release
description: Релиз npm-пакета @fozy-labs/rx-toolkit — stable или RC; чеклист от выбора версии до GitHub Release.
disable-model-invocation: true
argument-hint: "[<версия> | patch | minor | rc] [заметки]"
---

# Релиз

Запрос: $ARGUMENTS

Цель одна: npm-пакет `@fozy-labs/rx-toolkit` (`apps/demos` не публикуется). Это чеклист: пройди каждый пункт по порядку, отметь в чате, что сделано или почему пропущено. Ветки, PR, проверки и работа с GitHub — по [git.md](../../rules/git.md); этот скилл их не повторяет.

Каждый внешний шаг — PR, push тега, GitHub Release — только после явного OK пользователя в этом чате. Слияния PR и `pnpm publish` делает пользователь.

## Чеклист

1. **Версия.** Предложи версию по `[Unreleased]` в [CHANGELOG](../../../docs/CHANGELOG.md) и дождись подтверждения. Пока версия 0.x: breaking — minor (`0.13.1` → `0.14.0`), остальное — patch. RC — `x.y.z-rc.N`.
2. **Ветка** `chore/release-v<версия>` от свежего `origin/develop`.
3. **Файлы:**
   - `docs/CHANGELOG.md`: `[Unreleased]` → `## [<версия>] - <YYYY-MM-DD>`, над ним пустой `## [Unreleased]`; в конце файла `[Unreleased]: …/compare/v<версия>...develop` и новая строка `[<версия>]: …/compare/v<предыдущая>...v<версия>`.
   - `package.json`: `pnpm version <версия> --no-git-tag-version` — тег ставится позже, на `main`.
   - Документация в `docs/` соответствует изменениям релиза.
   - Breaking-релиз: гайд `docs/migrations/<версия>.md` и ссылка на него в секции версии CHANGELOG.
4. **Проверки:** `pnpm run check:all`, `pnpm run build`, `pnpm pack --dry-run` — в тарболе только `dist`, `docs`, `README.md`, `LICENSE`, `package.json`.
5. **PR в `develop`** с заголовком `chore(release): v<версия>`. Сливает пользователь (squash); жди слияния через `gh-bot macro wait`.
6. **Релизный PR `develop` → `main`**, заголовок `chore(release): v<версия>`, в описании — секция версии из CHANGELOG. Сливает пользователь **merge commit** (не squash: иначе тег уходит с веток, как у `v0.13.1`).
7. **Тег** на merge-коммите в `main`: `gh-bot git tag -a v<версия> -m "v<версия>" <sha>`, затем `gh-bot git push origin v<версия>`. Дождись зелёного CI на теге (`gh-bot macro fail` при падении).
8. **npm — пользователь.** Дай команды целиком:
   ```bash
   git switch main && git pull --ff-only
   pnpm install --frozen-lockfile && pnpm run build
   pnpm whoami || pnpm login
   pnpm publish            # RC: pnpm publish --tag rc
   ```
   Проверь: `npm view @fozy-labs/rx-toolkit@<версия> version` и `npm view @fozy-labs/rx-toolkit dist-tags` (stable — `latest`, RC — `rc`).
9. **GitHub Release** — после npm: `gh-bot release create v<версия> -R fozy-labs/rx-toolkit --title v<версия> --notes-file <файл с секцией версии из CHANGELOG>`; RC — с `--prerelease`.
10. **Синхронизация `develop`:** fast-forward до `main` — `gh-bot git push origin origin/main:refs/heads/develop` после `git fetch origin`. Если `develop` ушёл вперёд и fast-forward невозможен — не форсируй, сообщи пользователю.

## Сбой посередине

Не повторяй выполненные шаги: определи, где остановились, по `npm view`, тегам на `origin` и `gh-bot release list -R fozy-labs/rx-toolkit`. Уже опубликованную в npm версию не перепубликовать — только новая версия.
