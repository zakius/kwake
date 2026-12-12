#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# Arch keeps qmllint out of PATH.
qmllint=$(command -v qmllint6 || command -v qmllint || echo /usr/lib/qt6/bin/qmllint)

echo "==> KWin script"
node tests/test_main.mjs

echo "==> Shortcut lifecycle, every event order"
node tests/shortcut_lifecycle.mjs

echo "==> Metadata"
node -e '
const fs = require("fs");
const meta = JSON.parse(fs.readFileSync("script/metadata.json", "utf8"));
JSON.parse(fs.readFileSync("kcm/src/metadata.json", "utf8"));
const id = meta.KPlugin.Id;
const fail = (message) => { console.error(message); process.exit(1); };
if (meta["X-KDE-ConfigModule"] !== "kwin/effects/configs/" + id)
    fail("script/metadata.json: X-KDE-ConfigModule must be kwin/effects/configs/" + id);
const found = fs.readFileSync("install.sh", "utf8").match(/^PLUGIN_ID="([^"]+)"/m);
if (!found || found[1] !== id)
    fail("install.sh: PLUGIN_ID must be " + id);
'

echo "==> One Entries parser"
if grep -rnE --exclude=entries.mjs "split\((\"\||'\||u'\|')|A-Za-z0-9_-|u'a' && ch" script kcm/src kcm/ui; then
    echo "error: the lines above parse kwinrc Entries outside script/contents/code/entries.mjs." >&2
    echo "       Import parseEntries or parseLine from it instead: 'import \"entries.mjs\"' in QML," >&2
    echo "       QJSEngine::importModule in C++. Separate parsers drifted in 98bf9f0, 75ae7ae and d14f6a9." >&2
    exit 1
fi

echo "==> Shell scripts"
shell_scripts=(install.sh uninstall.sh plugin-dirs.sh stage-script.sh check.sh tests/*.sh ci/*.sh)
shellcheck "${shell_scripts[@]}"
if grep -nE -- 'kwriteconfig6 .*--key +[^ ]+ +"\$' "${shell_scripts[@]}"; then
    echo "error: write a kwriteconfig6 value from a variable after --, as in --key Entries -- \"\$value\"." >&2
    echo "       Without it a value starting with - is read as an option (0cd61b0)." >&2
    exit 1
fi
if awk '/^[A-Za-z_][A-Za-z0-9_]*\(\) *\{ *$/ { body = 1 } /^\}/ { body = 0 }
        body && /trap .*EXIT/ { print FILENAME ":" FNR ": " $0; found = 1 }
        END { exit !found }' "${shell_scripts[@]}"; then
    echo "error: set EXIT traps at the top level of the script, not in a function." >&2
    echo "       The trap runs after the function returns, when its locals are gone (3dd694a)." >&2
    exit 1
fi
# Users download with curl and run no Python: gh needs a login, and Python is for tests only.
user_facing=(README.md install.sh uninstall.sh plugin-dirs.sh stage-script.sh ci/postinstall.sh ci/preremove.sh)
if grep -nE '(^|[^[:alnum:]_./-])(gh|python3?)( |$)' "${user_facing[@]}" | grep -v 'tests/'; then
    echo "error: the lines above make users run gh or Python. Download with curl; keep Python in tests/." >&2
    exit 1
fi
bash tests/test_uninstall.sh
bash tests/test_install.sh

echo "==> QML (qmllint)"
# kcm and i18n are provided by the settings host at runtime, so qmllint cannot
# see them.
"$qmllint" --missing-property warning --unqualified info --max-warnings 0 kcm/ui/main.qml

echo "All checks passed."
