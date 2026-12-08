# Kwake

A KWin script that raises and minimises chosen apps by global shortcut, with a settings page: a QML form in a thin C++ plugin. The README covers installing, checks and releases.

- Settings apply on save (`configChanged` in `script/contents/code/main.js`), so a changed setting needs no logout and no script toggle.
- `install.sh` only installs: an embedded or given plugin, or `--online` the latest release. Building stays a separate step.
- Ship from CI: merge to main, wait for its run to pass, then push the tag. The released binaries are the ones CI's clazy build makes.
- Before you change shortcut handling, use the `verify-shortcut-lifecycle` skill in `.claude/skills/`.

The old name (Toggle Windows, `toggle_windows`): [trivia.md](trivia.md).
