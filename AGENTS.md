# Kwake

A KWin script that raises and minimises chosen apps by global shortcut, with a settings page: a QML form in a thin C++ plugin. The README covers installing, checks and releases.

- Settings apply on save (`configChanged` in `script/contents/code/main.js`), so a changed setting needs no logout and no script toggle.
- KWin's QML engine keeps every JavaScript file it has loaded, and usually the QML files, by URL until KWin restarts. So `script/contents/ui/main.qml` only loads `Kwake.qml` under a new URL each time, and `stage-script.sh` (used by `install.sh` and the packages) puts the JavaScript in a directory named after its content. Never change what `main.qml` does or rename `Kwake.qml`: running sessions keep their old `main.qml`. To try a change in a running KWin, install it with `install.sh`; JavaScript copied over an install keeps the old code running.
- `install.sh` only installs: an embedded or given plugin, or `--online` the latest release. Building stays a separate step.
- Ship from CI: merge to main, wait for its run to pass, then push the tag. The released binaries are the ones CI's clazy build makes.
- Before you change shortcut handling, use the `verify-shortcut-lifecycle` skill in `.claude/skills/`.

The old name (Toggle Windows, `toggle_windows`): [trivia.md](trivia.md).
