#!/bin/sh
set -e
id=kwake

case "$1" in remove | 0) ;; *) exit 0 ;; esac
getent passwd | while IFS=: read -r user _ uid _ _ _ _; do
    [ "$uid" -ge 1000 ] 2>/dev/null && [ -S "/run/user/$uid/bus" ] || continue
    busctl --user -M "$user@.host" call org.kde.KWin /Scripting org.kde.kwin.Scripting \
        unloadScript s "$id" >/dev/null 2>&1 || true
    # kglobalaccel keeps the keys of a shortcut that nothing serves, and up to
    # Plasma 6.6 no other action can have them. The ids need no quoting: they
    # are ASCII letters, digits, _ and -.
    for name in $(busctl --user -M "$user@.host" --json=short call org.kde.kglobalaccel /component/kwin \
        org.kde.kglobalaccel.Component shortcutNames 2>/dev/null | grep -o '"kwake_[A-Za-z0-9_-]*"' | tr -d '"'); do
        busctl --user -M "$user@.host" call org.kde.kglobalaccel /kglobalaccel org.kde.KGlobalAccel \
            unregister ss kwin "$name" >/dev/null 2>&1 || true
    done
done
