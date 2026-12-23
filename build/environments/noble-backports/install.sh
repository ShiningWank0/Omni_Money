#!/bin/bash
# Install every binary already used from these sources, including dev and GIR packages.
set -euo pipefail
inputs=/usr/local/share/omni-backports
inventory=/opt/omni-environment
target_debs=()
arch=$(dpkg --print-architecture)
dpkg-query -W -f='${db:Status-Status}\t${source:Package}\t${Package}\t${Version}\t${source:Version}\n' > /tmp/noble-installed.tsv
while read -r source baseline version pool digest patch; do
    [[ -n "$source" && "$source" != \#* ]] || continue
    found=false
    while read -r name current source_version; do
        [[ "$source_version" == "$baseline" && "$current" == *"$baseline" ]] || { echo "Review updated Noble package $name $current" >&2; exit 1; }
        # bsdutils adds its own epoch to the util-linux source version.
        binary_prefix=${current%"$baseline"}
        [[ -z "$binary_prefix" || "$binary_prefix" =~ ^[0-9]+:$ ]]
        matches=(/backports/"${name}"_*.deb)
        [[ ${#matches[@]} == 1 && -f "${matches[0]}" ]]
        deb=${matches[0]}
        [[ "$(dpkg-deb -f "$deb" Package)" == "$name" ]]
        [[ "$(dpkg-deb -f "$deb" Version)" == "${binary_prefix}${version}+omni1" ]]
        deb_arch=$(dpkg-deb -f "$deb" Architecture)
        [[ "$deb_arch" == "$arch" || "$deb_arch" == all ]]
        rm -f "$inventory/debs/${name}_"*.deb
        cp "$deb" "$inventory/debs/"
        target_debs+=("$deb")
        found=true
    done < <(awk -v src="$source" '$1 == "installed" && $2 == src {print $3, $4, $5}' /tmp/noble-installed.tsv)
    "$found" || { echo "No installed packages from $source" >&2; exit 1; }
done < "$inputs/sources.tsv"
# The source list may be empty when every rebuild has an official Noble fix.
if ((${#target_debs[@]})); then dpkg -i "${target_debs[@]}"; fi
apt-get check
audit=$(dpkg --audit)
[[ -z "$audit" ]] || { echo "$audit" >&2; exit 1; }
for deb in "${target_debs[@]}"; do
    name=$(dpkg-deb -f "$deb" Package)
    [[ "$(dpkg-query -W -f='${Status} ${Version}' "$name")" == "install ok installed $(dpkg-deb -f "$deb" Version)" ]]
done
cp -r /backports/sources "$inventory/backport-sources"
cp "$inputs/sources.tsv" "$inventory/backport-sources/"
for patch in "$inputs"/*.patch; do
    if [[ -e "$patch" ]]; then cp "$patch" "$inventory/backport-sources/"; fi
done
# Use the official Noble security updates for every installed binary package from these sources.
while read -r source min_version; do
    [[ -n "$source" ]] || continue
    packages=$(awk -v src="$source" '$1 == "installed" && $2 == src {print $3, $4, $5}' /tmp/noble-installed.tsv)
    [[ -n "$packages" ]] || { echo "No installed Noble $source packages" >&2; exit 1; }
    while read -r package version source_version; do
        dpkg --compare-versions "$source_version" ge "$min_version" || {
            echo "Official Noble $source fix is missing from $package ($version, source $source_version)" >&2
            exit 1
        }
    done <<< "$packages"
done <<'EOF'
binutils 2.42-4ubuntu2.12
git 1:2.43.0-1ubuntu7.5
util-linux 2.39.3-9ubuntu6.7
sqlite3 3.45.1-1ubuntu2.12
harfbuzz 8.3.0-2ubuntu0.1
cyrus-sasl2 2.1.28+dfsg1-5ubuntu3.2
icu 74.2-1ubuntu3.3
openssl 3.0.13-0ubuntu3.18
python3.12 3.12.3-1ubuntu0.19
expat 2.6.1-2ubuntu0.9
tiff 4.5.1+git230720-4ubuntu2.7
jq 1.7.1-3ubuntu0.24.04.4
alsa-lib 1.2.11-1ubuntu0.6
gst-plugins-good1.0 1.24.2-1ubuntu1.10
zip 3.0-13ubuntu0.3
dbus 1.14.10-4ubuntu4.2
glibc 2.39-0ubuntu8.13
gst-plugins-base1.0 1.24.2-1ubuntu0.8
libsndfile 1.2.2-1ubuntu5.24.04.3
gcc-13 13.3.0-6ubuntu2~24.04.2
gcc-14 14.2.0-4ubuntu2~24.04.2
libxi 2:1.8.1-1ubuntu0.2
cups 2.4.7-1.2ubuntu7.17
libheif 1.17.6-1ubuntu4.11
tar 1.35+dfsg-3ubuntu0.5
patch 2.7.6-7ubuntu0.24.04.1
pango1.0 1.52.1+ds-1ubuntu0.24.04.1
sudo 1.9.15p5-3ubuntu5.24.04.5
libxtst 2:1.2.3-1.1ubuntu0.1
avahi 0.8-13ubuntu6.3
curl 8.5.0-2ubuntu10.17
gdk-pixbuf 2.42.10+dfsg-3ubuntu3.4
gstreamer1.0 1.24.2-1ubuntu0.3
krb5 1.20.1-6ubuntu2.13
liberror-perl 0.17029-2ubuntu0.1
perl 5.38.2-3.2ubuntu0.9
shadow 1:4.13+dfsg1-4ubuntu3.4
EOF
rm /tmp/noble-installed.tsv

# Verify the key official Noble binary packages directly as well.
while read -r package min_version; do
    [[ -n "$package" ]] || continue
    version=$(dpkg-query -W -f='${Version}' "$package")
    dpkg --compare-versions "$version" ge "$min_version" || {
        echo "Official Noble fix is missing from $package ($version < $min_version)" >&2
        exit 1
    }
done <<'EOF'
git 1:2.43.0-1ubuntu7.5
util-linux 2.39.3-9ubuntu6.7
libsqlite3-0 3.45.1-1ubuntu2.12
libharfbuzz0b 8.3.0-2ubuntu0.1
libsasl2-2 2.1.28+dfsg1-5ubuntu3.2
libicu74 74.2-1ubuntu3.3
libssl3t64 3.0.13-0ubuntu3.18
python3.12 3.12.3-1ubuntu0.19
libexpat1 2.6.1-2ubuntu0.9
libtiff6 4.5.1+git230720-4ubuntu2.7
libtiff-dev 4.5.1+git230720-4ubuntu2.7
jq 1.7.1-3ubuntu0.24.04.4
libasound2t64 1.2.11-1ubuntu0.6
gstreamer1.0-plugins-good 1.24.2-1ubuntu1.10
zip 3.0-13ubuntu0.3
dbus-daemon 1.14.10-4ubuntu4.2
libdbus-1-3 1.14.10-4ubuntu4.2
libc6 2.39-0ubuntu8.13
libc-bin 2.39-0ubuntu8.13
libgstreamer-plugins-base1.0-0 1.24.2-1ubuntu0.8
libsndfile1 1.2.2-1ubuntu5.24.04.3
gcc-13 13.3.0-6ubuntu2~24.04.2
g++-13 13.3.0-6ubuntu2~24.04.2
cpp-13 13.3.0-6ubuntu2~24.04.2
libgcc-13-dev 13.3.0-6ubuntu2~24.04.2
libstdc++-13-dev 13.3.0-6ubuntu2~24.04.2
libgcc-s1 14.2.0-4ubuntu2~24.04.2
libstdc++6 14.2.0-4ubuntu2~24.04.2
libxi6 2:1.8.1-1ubuntu0.2
libxi-dev 2:1.8.1-1ubuntu0.2
libcups2t64 2.4.7-1.2ubuntu7.17
libheif1 1.17.6-1ubuntu4.11
tar 1.35+dfsg-3ubuntu0.5
patch 2.7.6-7ubuntu0.24.04.1
libpango-1.0-0 1.52.1+ds-1ubuntu0.24.04.1
libpangocairo-1.0-0 1.52.1+ds-1ubuntu0.24.04.1
libpangoft2-1.0-0 1.52.1+ds-1ubuntu0.24.04.1
libpangoxft-1.0-0 1.52.1+ds-1ubuntu0.24.04.1
libpango1.0-dev 1.52.1+ds-1ubuntu0.24.04.1
gir1.2-pango-1.0 1.52.1+ds-1ubuntu0.24.04.1
pango1.0-tools 1.52.1+ds-1ubuntu0.24.04.1
binutils 2.42-4ubuntu2.12
libbinutils 2.42-4ubuntu2.12
libgprofng0 2.42-4ubuntu2.12
sudo 1.9.15p5-3ubuntu5.24.04.5
libxtst6 2:1.2.3-1.1ubuntu0.1
libxtst-dev 2:1.2.3-1.1ubuntu0.1
curl 8.5.0-2ubuntu10.17
liberror-perl 0.17029-2ubuntu0.1
perl 5.38.2-3.2ubuntu0.9
passwd 1:4.13+dfsg1-4ubuntu3.4
login 1:4.13+dfsg1-4ubuntu3.4
EOF

pkg-config --modversion xi xtst harfbuzz sqlite3 > "$inventory/backport-sources/pkg-config-versions.txt"
python3 - <<'PY'
import ctypes
import sqlite3

for library, function in (
    ("libXi.so.6", "XIQueryVersion"),
    ("libXtst.so.6", "XRecordQueryVersion"),
    ("libharfbuzz.so.0", "hb_buffer_create"),
):
    getattr(ctypes.CDLL(library), function)
with sqlite3.connect(":memory:") as db:
    db.execute("CREATE VIRTUAL TABLE items USING fts5(title)")
    db.executemany("INSERT INTO items VALUES (?)", [("rent",), ("book",)])
    assert db.execute("SELECT count(*) FROM items WHERE items MATCH 'rent'").fetchone() == (1,)
PY
dbus-run-session -- dbus-send --session --print-reply --dest=org.freedesktop.DBus \
    /org/freedesktop/DBus org.freedesktop.DBus.ListNames > "$inventory/backport-sources/dbus-session.txt"
findmnt --list --noheadings --target / > "$inventory/backport-sources/root-mount.txt"

# Check both DWARF section layouts with ordinary compiler-generated debug info.
probe_dir=$(mktemp -d)
printf '%s\n' 'struct item { long value; };' 'long value(struct item v) { return v.value; }' > "$probe_dir/item.c"
for dwarf in 4 5; do
    cc -O2 "-gdwarf-$dwarf" -fdebug-types-section -c "$probe_dir/item.c" -o "$probe_dir/item.o"
    readelf --debug-dump=info "$probe_dir/item.o" > "$inventory/backport-sources/dwarf$dwarf.txt"
    grep -q 'DW_TAG_structure_type' "$inventory/backport-sources/dwarf$dwarf.txt"
    objdump --dwarf=info "$probe_dir/item.o" > /dev/null
done
rm -rf "$probe_dir"
# A normal local push should retain the server hook's readable progress text.
git_probe=$(mktemp -d)
git init --bare -q "$git_probe/server"
git init -q -b main "$git_probe/client"
printf '%s\n' '#!/bin/sh' 'echo "reference accepted"' > "$git_probe/server/hooks/post-receive"
chmod +x "$git_probe/server/hooks/post-receive"
git -C "$git_probe/client" -c user.name=probe -c user.email=probe@example.invalid commit -qm initial --allow-empty
git -C "$git_probe/client" push "$git_probe/server" HEAD:refs/heads/main 2>"$git_probe/stderr"
grep -F 'remote: reference accepted' "$git_probe/stderr" > "$inventory/backport-sources/git-sideband.txt"
rm -rf "$git_probe"
