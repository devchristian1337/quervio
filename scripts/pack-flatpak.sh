#!/usr/bin/env bash
# A self-contained GNOME runtime also covers hosts with older system libraries.
# Requires a Linux DEB built by pack-linux.sh, flatpak, flatpak-builder, dpkg,
# desktop-file-edit and appstreamcli with its compose command (the packages
# desktop-file-utils and appstream-compose on Ubuntu).
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
target="$(cargo metadata --no-deps --format-version 1 | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).target_directory)')"
version="$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')"
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) printf '%s\n' 'Supported architectures: x86_64 and aarch64.' >&2; exit 1 ;;
esac
package="$target/release/bundle/deb/Quervio_${version}_${arch}.deb"
test -f "$package"
work="$(mktemp -d "$target/quervio-flatpak-XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
dpkg-deb --extract "$package" "$work/payload"
cp packaging/linux/com.quervio.app.json "$work/"

# The app as /app will hold it, its files named after the application id.
id=com.quervio.app
app="$work/app"
mkdir -p "$app/lib" "$app/share"
install -Dm755 "$work/payload/usr/bin/quervio" "$app/bin/quervio"
cp -a "$work/payload/usr/lib/Quervio" "$app/lib/"
cp -a "$work/payload/usr/share/icons" "$app/share/"
find "$app/share/icons" -name quervio.png -execdir mv {} "$id.png" ';'
install -Dm644 "$work/payload/usr/share/applications/Quervio.desktop" "$app/share/applications/$id.desktop"
desktop-file-edit --set-icon="$id" "$app/share/applications/$id.desktop"
install -Dm644 "packaging/linux/$id.metainfo.xml" "$app/share/metainfo/$id.metainfo.xml"
# What software managers show of the package. Made here, not by flatpak-builder:
# before 1.3.4, as in Ubuntu 22.04, it looks for a tool the GNOME SDK lacks.
appstreamcli compose --no-net --no-color --print-report=full --prefix=/ --origin="$id" --components="$id" \
  --result-root="$app" --data-dir="$app/share/app-info/xmls" --icons-dir="$app/share/app-info/icons/flatpak" "$app"
mkdir -p "$target/flatpak"
flatpak-builder --user --force-clean --state-dir="$target/flatpak/state" --repo="$target/flatpak/repo" \
  "$work/build" "$work/com.quervio.app.json"
flatpak build-bundle --runtime-repo=https://flathub.org/repo/flathub.flatpakrepo "$target/flatpak/repo" \
  "$target/flatpak/Quervio_${version}_$(uname -m).flatpak" com.quervio.app
