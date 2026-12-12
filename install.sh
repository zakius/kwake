#!/usr/bin/env bash
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=plugin-dirs.sh
source "$SOURCE_DIR/plugin-dirs.sh"
SCRIPT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/kwin/scripts/kwake"
REPO="zakius/kwake"
PLUGIN_ID="kwake"
BUNDLE="kwake.run"
PLUGIN_FILE=""
ONLINE=0
UNINSTALL=0
REMOVE_SYSTEM_PLUGIN=0

usage() {
    cat <<USAGE
Usage: $0 [options]

Without options, installs the settings page plugin for this CPU that ships next
to this script in a release's .run file. Nothing is downloaded.

  --plugin FILE   Install this settings page plugin instead, e.g. one built as
                  described in the README.
  --online        Download the latest release's installer, verify it and run
                  it, installing or updating everything to that release.
  --uninstall     Remove the per-user installation.
  --remove-system-plugin  With --uninstall, also remove the shared settings page.
  -h, --help      Show this message.
USAGE
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --plugin)
            [[ $# -ge 2 ]] || { echo "error: --plugin needs a file" >&2; usage >&2; exit 1; }
            PLUGIN_FILE="$2"; shift 2 ;;
        --online) ONLINE=1; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        --remove-system-plugin) REMOVE_SYSTEM_PLUGIN=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    esac
done
if [[ $REMOVE_SYSTEM_PLUGIN -eq 1 && $UNINSTALL -eq 0 ]]; then
    echo "error: --remove-system-plugin requires --uninstall" >&2
    usage >&2
    exit 1
fi
if [[ $UNINSTALL -eq 1 ]]; then
    [[ $ONLINE -eq 0 && -z "$PLUGIN_FILE" ]] || {
        echo "error: --uninstall cannot be combined with --online or --plugin" >&2
        usage >&2
        exit 1
    }
    if [[ $REMOVE_SYSTEM_PLUGIN -eq 1 ]]; then
        exec "$SOURCE_DIR/uninstall.sh" --remove-system-plugin
    fi
    exec "$SOURCE_DIR/uninstall.sh"
fi
if [[ $ONLINE -eq 1 && -n "$PLUGIN_FILE" ]]; then
    echo "error: --online installs the release's own settings page; it cannot be combined with --plugin" >&2
    usage >&2
    exit 1
fi
have() { command -v "$1" >/dev/null 2>&1; }

# KWin's config plugin directory exists wherever KWin is installed, unlike
# qtpaths, which Ubuntu only ships with its dev tools.
kwin_plugin_dir() {
    local dir
    for dir in "${PLUGIN_ROOTS[@]}"; do
        if [[ -d "$dir/kwin/effects/configs" ]]; then
            echo "$dir/kwin/effects/configs"
            return
        fi
    done
    echo "error: cannot find KWin's plugin directory; is Plasma 6 installed?" >&2
    exit 1
}

download_failed() {
    echo "error: could not download the latest release from $REPO." >&2
    exit 1
}

if [[ $ONLINE -eq 1 ]]; then
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT

    echo "==> Downloading the latest release of $REPO"
    curl -fsSL -o "$tmp/$BUNDLE" "https://github.com/$REPO/releases/latest/download/$BUNDLE" || download_failed
    curl -fsSL -o "$tmp/SHA256SUMS" "https://github.com/$REPO/releases/latest/download/SHA256SUMS" || download_failed
    (cd "$tmp" && sha256sum --check --ignore-missing --quiet SHA256SUMS) || {
        echo "error: the downloaded installer does not match its checksum" >&2
        exit 1
    }
    sh "$tmp/$BUNDLE"
    exit
fi

bundled="$SOURCE_DIR/$PLUGIN_ID-$(uname -m).so"
[[ -z "$PLUGIN_FILE" && -f "$bundled" ]] && PLUGIN_FILE="$bundled"
if [[ -z "$PLUGIN_FILE" ]]; then
    echo "error: no settings page for $(uname -m) next to this script." >&2
    echo "       Pass --plugin FILE, or --online to install the latest release." >&2
    exit 1
fi
[[ -f "$PLUGIN_FILE" ]] || { echo "error: $PLUGIN_FILE does not exist" >&2; exit 1; }


install_plugin() {
    local dest
    dest=$(kwin_plugin_dir)
    echo "==> Installing settings page to $dest (needs root)"
    sudo install -m 644 "$PLUGIN_FILE" "$dest/$PLUGIN_ID.so"
}

install_plugin

qdbus_cmd=""
for candidate in qdbus6 qdbus-qt6 qdbus; do
    if have "$candidate"; then qdbus_cmd="$candidate"; break; fi
done

installed_version=""
if [[ -f "$SCRIPT_DIR/metadata.json" ]]; then
    installed_version=$(sed -n 's/.*"Version": *"\([^"]*\)".*/\1/p' "$SCRIPT_DIR/metadata.json")
fi
unload_leaves_windows_hidden() {
    [[ -n "$installed_version" && $(printf '%s\n' "$installed_version" 3.2.0 | sort -V | head -n 1) != 3.2.0 ]]
}

# KWin's QML engine keeps the code it has loaded until KWin restarts. A copy
# with main.qml but no Kwake.qml (3.2.0 to 3.3.2) loads its code from paths
# that this install reuses. Older copies run in their own engine.
stays_loaded=0
if [[ -f "$SCRIPT_DIR/contents/ui/main.qml" && ! -f "$SCRIPT_DIR/contents/ui/Kwake.qml" ]]; then
    stays_loaded=1
fi

echo "==> Installing KWin script to $SCRIPT_DIR"
rm -rf "$SCRIPT_DIR"
"$SOURCE_DIR/stage-script.sh" "$SOURCE_DIR/script" "$SCRIPT_DIR"

echo "==> Enabling the script"
kwriteconfig6 --file kwinrc --group Plugins --key "${PLUGIN_ID}Enabled" true

running=false
if [[ -n "$qdbus_cmd" ]]; then
    if unload_leaves_windows_hidden && [[ $("$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.isScriptLoaded "$PLUGIN_ID" 2>/dev/null || true) == true ]]; then
        saved_entries=$(kreadconfig6 --file kwinrc --group Script-kwake --key Entries)
        restore_entries() { kwriteconfig6 --file kwinrc --group Script-kwake --key Entries -- "$saved_entries"; }
        trap restore_entries EXIT
        kwriteconfig6 --file kwinrc --group Script-kwake --key Entries ""
        "$qdbus_cmd" org.kde.KWin /KWin org.kde.KWin.reconfigure >/dev/null 2>&1 || true
        sleep 2
        restore_entries
        trap - EXIT
    fi
    echo "==> Loading the script"
    "$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript "$PLUGIN_ID" >/dev/null 2>&1 || true
    # Unloading is deferred, and start skips a name that is still loaded.
    for _ in {1..50}; do
        [[ $("$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.isScriptLoaded "$PLUGIN_ID" 2>/dev/null) == true ]] || break
        sleep 0.1
    done
    # start re-reads kwinrc and loads every enabled script that is not loaded.
    "$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.start >/dev/null 2>&1 || true
    running=$("$qdbus_cmd" org.kde.KWin /Scripting org.kde.kwin.Scripting.isScriptLoaded "$PLUGIN_ID" 2>/dev/null || true)
fi

cat <<DONE

Done. Add your applications in
System Settings > Window Management > KWin Scripts > the settings icon
next to Kwake. Restart System Settings first if it is open.

Nothing is configured out of the box, so no shortcuts are registered yet.
DONE
if [[ $running != true ]]; then
    cat <<NOTE

This install could not reach KWin, so the new version starts the next time you
log in to Plasma.
NOTE
elif [[ $stays_loaded -eq 1 ]]; then
    cat <<NOTE

Log out and back in to switch this session to the new version: KWin can keep
running Kwake $installed_version until it restarts. Later updates apply at once.
NOTE
fi
