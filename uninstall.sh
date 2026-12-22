#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=plugin-dirs.sh
source "$SOURCE_DIR/plugin-dirs.sh"
SCRIPT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/kwin/scripts/kwake"
have() { command -v "$1" >/dev/null 2>&1; }
REMOVE_SYSTEM_PLUGIN=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --remove-system-plugin) REMOVE_SYSTEM_PLUGIN=1; shift ;;
        -h|--help) echo "Usage: $0 [--remove-system-plugin]"; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

qdbus_cmd=""
for candidate in qdbus6 qdbus-qt6 qdbus; do
    if have "$candidate"; then qdbus_cmd="$candidate"; break; fi
done

if [[ -z "$qdbus_cmd" ]]; then
    echo "error: uninstalling needs qdbus6 to give hidden windows and shortcuts back; nothing was removed." >&2
    echo "       Install the Qt 6 tools package of your distribution and run this again." >&2
    exit 1
fi

kwake_shortcuts() {
    "$qdbus_cmd" org.kde.kglobalaccel /component/kwin \
        org.kde.kglobalaccel.Component.shortcutNames 2>/dev/null | grep '^kwake_' || true
}

kwin_reached=1
"$qdbus_cmd" org.kde.KWin /Scripting >/dev/null 2>&1 || kwin_reached=0

echo "==> Releasing windows and shortcuts"
kwriteconfig6 --file kwinrc --group Script-kwake --key Entries ""
"$qdbus_cmd" org.kde.KWin /KWin org.kde.KWin.reconfigure >/dev/null 2>&1 || true
# The running script drops its shortcuts once it has read the empty list.
for _ in {1..20}; do
    [[ -n $(kwake_shortcuts) ]] || break
    sleep 0.1
done

echo "==> Unloading the script"
"$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript kwake >/dev/null 2>&1 || true

while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    echo "    dropping shortcut $name"
    "$qdbus_cmd" org.kde.kglobalaccel /kglobalaccel org.kde.KGlobalAccel.unregister \
        kwin "$name" >/dev/null 2>&1 || true
done < <(kwake_shortcuts)

echo "==> Removing per-user files"
rm -rf "$SCRIPT_DIR"
if [[ $REMOVE_SYSTEM_PLUGIN -eq 1 ]]; then
    echo "==> Removing the shared settings page"
    for dir in "${PLUGIN_ROOTS[@]}"; do
        plugin="$dir/kwin/effects/configs/kwake.so"
        if [[ -e "$plugin" ]]; then
            sudo rm -f "$plugin"
            echo "    removed $plugin"
        fi
    done
fi

kwriteconfig6 --file kwinrc --group Plugins --key kwakeEnabled --delete
kwriteconfig6 --file kwinrc --group Script-kwake --key Entries --delete

if [[ $REMOVE_SYSTEM_PLUGIN -eq 1 ]]; then
    echo "Done."
else
    echo "Done. The shared settings page remains installed; pass --remove-system-plugin to remove it."
fi
if [[ $kwin_reached -eq 0 ]]; then
    cat <<NOTE

This could not reach KWin. If Plasma is running, log out and back in to get
hidden windows back. Shortcuts named "Toggle ..." can stay under KWin in
System Settings > Shortcuts; remove them there.
NOTE
fi
