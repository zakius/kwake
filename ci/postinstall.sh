#!/bin/sh
# Package postinstall: takes over from a per-user install.sh copy, which would
# otherwise shadow this one.
set -e
id=kwake

kwin() {
    session_user=$1
    shift
    busctl --user -M "$session_user@.host" call org.kde.KWin /Scripting org.kde.kwin.Scripting "$@" 2>/dev/null
}

getent passwd | while IFS=: read -r user _ uid _ _ home _; do
    [ "$uid" -ge 1000 ] 2>/dev/null || continue
    # install.sh used ${XDG_DATA_HOME:-~/.local/share}. Root cannot see the
    # user's environment, but KWin inherits it from their systemd manager. With
    # no manager running, only the default is known; asking would start one.
    data_home=""
    if [ -S "/run/user/$uid/bus" ]; then
        data_home=$(systemctl --user -M "$user@.host" show-environment 2>/dev/null \
            | sed -n 's/^XDG_DATA_HOME=//p' || true)
    fi
    case "$data_home" in /*) ;; *) data_home="" ;; esac
    old_version=""
    # The custom data home first: KWin loads from there, not ~/.local/share.
    for data_dir in "$data_home" "$home/.local/share"; do
        [ -n "$data_dir" ] || continue
        user_script="$data_dir/kwin/scripts/$id"
        if [ -z "$old_version" ] && [ -f "$user_script/metadata.json" ]; then
            old_version=$(sed -n 's/.*"Version": *"\([^"]*\)".*/\1/p' "$user_script/metadata.json" 2>/dev/null || true)
        fi
        # As the owner, so a symlink in their home cannot point root's rm elsewhere.
        if [ -e "$user_script" ] || [ -L "$user_script" ]; then
            runuser -u "$user" -- rm -rf "$user_script" || true
        fi
    done
    [ -S "/run/user/$uid/bus" ] || continue
    kwin "$user" isScriptLoaded s "$id" | grep -q true || continue
    if [ -n "$old_version" ] \
        && [ "$(printf '%s\n' "$old_version" 3.2.0 | sort -V | head -n 1)" != "3.2.0" ] \
        && command -v kreadconfig6 >/dev/null 2>&1 \
        && command -v kwriteconfig6 >/dev/null 2>&1; then
        saved_entries=$(runuser -u "$user" -- kreadconfig6 --file kwinrc --group Script-kwake --key Entries 2>/dev/null || true)
        runuser -u "$user" -- kwriteconfig6 --file kwinrc --group Script-kwake --key Entries "" 2>/dev/null || true
        busctl --user -M "$user@.host" call org.kde.KWin /KWin org.kde.KWin reconfigure >/dev/null 2>&1 || true
        sleep 2
        runuser -u "$user" -- kwriteconfig6 --file kwinrc --group Script-kwake --key Entries -- "$saved_entries" 2>/dev/null || true
    fi
    kwin "$user" unloadScript s "$id" >/dev/null || true
    # Unloading is deferred, and start skips a name that is still loaded.
    i=0
    while kwin "$user" isScriptLoaded s "$id" | grep -q true && [ "$i" -lt 50 ]; do
        sleep 0.1
        i=$((i + 1))
    done
    kwin "$user" start >/dev/null || true
    if kwin "$user" isScriptLoaded s "$id" | grep -q true; then
        # KWin's QML engine keeps the code it has loaded until KWin restarts,
        # and 3.2.0 to 3.3.2 load theirs from paths that this package reuses.
        echo "Kwake: reloaded for $user. If that session ran Kwake 3.2.0 to 3.3.2, log out and back in to switch it to this version."
    else
        echo "Kwake: could not reload for $user. This version starts the next time $user logs in."
    fi
done
