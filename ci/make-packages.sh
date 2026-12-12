#!/usr/bin/env bash
set -euo pipefail

id=kwake
version=$(jq -r .KPlugin.Version script/metadata.json)
metainfo=io.github.zakius.kwake.metainfo.xml
script=$(mktemp -d)
trap 'rm -rf "$script"' EXIT
./stage-script.sh script "$script/$id"

# Packages are built when a release is tagged, so today is the release date.
release="  <releases>\n    <release version=\"$version\" date=\"$(date -u +%F)\"/>\n  </releases>"
sed "s|</component>|$release\n</component>|" "$metainfo" > "dist/$metainfo"

yaml_list() { sed 's/^/      - "/; s/$/"/'; }

# RPM shared library and ELF symbol version requirements (matches elfdeps output,
# preserving floors like libQt6Core.so.6(Qt_6.8)(64bit)).
rpm_depends() {
    {
        readelf -dW "$1" | sed -n 's/.*Shared library: \[\(.*\)\]/\1()(64bit)/p'
        readelf -VW "$1" | awk '
            /Version needs section/ { in_need = 1; next }
            in_need && /^$/ { in_need = 0 }
            in_need {
                for (i = 1; i < NF; i++) {
                    if ($i == "File:") file = $(i + 1)
                    if ($i == "Name:" && file != "") print file "(" $(i + 1) ")(64bit)"
                }
            }
        '
    } | LC_ALL=C sort -u
}

for plugin in dist/"$id"-*.so; do
    cpu=$(basename "$plugin" .so)
    cpu=${cpu#"$id"-}
    case "$cpu" in
        x86_64) arch=amd64 ;;
        aarch64) arch=arm64 ;;
        *) echo "error: no package architecture for $cpu" >&2; exit 1 ;;
    esac
    config=$(mktemp)
    cat > "$config" <<YAML
name: $id
arch: $arch
platform: linux
version: $version
maintainer: zakius <2071503+zakius@users.noreply.github.com>
homepage: https://github.com/zakius/kwake
license: GPL-3.0-or-later
description: |-
  KWin script that raises or minimises chosen applications by global shortcut.
  Includes its settings page for System Settings.
contents:
  - src: $script/$id/
    dst: /usr/share/kwin/scripts/$id
  - src: dist/$metainfo
    dst: /usr/share/metainfo/$metainfo
  - src: $plugin
    dst: /usr/lib/$cpu-linux-gnu/qt6/plugins/kwin/effects/configs/$id.so
    packager: deb
  - src: $plugin
    dst: /usr/lib64/qt6/plugins/kwin/effects/configs/$id.so
    packager: rpm
  - src: LICENSE
    dst: /usr/share/doc/$id/copyright
    packager: deb
  - src: LICENSE
    dst: /usr/share/licenses/$id/LICENSE
    type: license
    packager: rpm
scripts:
  postinstall: ci/postinstall.sh
  preremove: ci/preremove.sh
overrides:
  deb:
    depends:
$(tr ',' '\n' < "${plugin%.so}.deb-depends" | sed 's/^ *//' | yaml_list)
  rpm:
    depends:
$(rpm_depends "$plugin" | yaml_list)
YAML
    # No version in the names, so the README's releases/latest/download links keep working.
    nfpm package --config "$config" --packager deb --target "dist/$id-$arch.deb"
    nfpm package --config "$config" --packager rpm --target "dist/$id-$cpu.rpm"
    rm -f "$config"
done
ls -l dist/*.deb dist/*.rpm
