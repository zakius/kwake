#!/usr/bin/env bash
# Usage: stage-script.sh SOURCE DEST
# Copies the KWin script SOURCE (the repository's script/) to the new
# directory DEST, with its JavaScript in contents/code-<hash of that code>.
# KWin keeps every JavaScript file it has loaded until it restarts, by path, so
# only a new path makes a reinstall reach a running session. See
# script/contents/ui/main.qml.
set -euo pipefail

source=$1
dest=$2
stamp=$(cd "$source/contents/code" && find . -type f -print0 | LC_ALL=C sort -z \
    | xargs -0 sha256sum | sha256sum | cut -c 1-12)
mkdir -p "$dest"
cp -R "$source/." "$dest/"
mv "$dest/contents/code" "$dest/contents/code-$stamp"
sed -i "s|\"\.\./code/|\"../code-$stamp/|" "$dest/contents/ui/Kwake.qml"
