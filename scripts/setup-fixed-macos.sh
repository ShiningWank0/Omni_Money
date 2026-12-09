#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "$(uname -s)" == Darwin ]] || {
  echo 'This setup requires a GitHub Actions macOS runner' >&2; exit 1;
}
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
eval "$(node --input-type=module - "$root/build/locks/macos.json" "$(uname -m)" "${BUILD_PLATFORM:-}" <<'JS'
import { readFileSync } from 'node:fs';
const lock=JSON.parse(readFileSync(process.argv[2], 'utf8'));
if(lock.schema!==3) throw Error('Unsupported lock schema');
const host = { x86_64: 'amd64', arm64: 'arm64' }[process.argv[3]];
if (!host) throw Error('Unsupported host CPU');
// The lock is keyed by the artifact CPU. Its toolchain may run on another
// host CPU, for example x86_64 artifacts built by the Apple silicon Xcode.
const platform = process.argv[4];
const target = platform ? /^darwin\/(amd64|arm64)$/.exec(platform)?.[1] : host;
if (!target) throw Error('Unsupported BUILD_PLATFORM');
const xcode = lock.xcode[target];
if (!xcode) throw Error('No Xcode lock for this target CPU');
if (xcode.host !== host) throw Error('This target must be built on its locked host CPU');
const machine = { amd64: 'x86_64', arm64: 'arm64' };
const values={DEVELOPER_DIR:xcode.developerDirectory, XCODE_VERSION:xcode.version,
  XCODE_BUILD:xcode.build, SDK_VERSION:xcode.macosSDK,
  TARGET_ARCH:machine[target], HOST_ARCH:machine[host],
  TCL_VERSION:lock.tcl.version, TCL_URL:lock.tcl.url, TCL_SHA256:lock.tcl.sha256,
  TCL_ARCHIVE_ROOT:lock.tcl.archiveRoot, TCL_SHELL:lock.tcl.shell};
for(const [key,value] of Object.entries(values)) {
  if(typeof value!=='string' || !/^[a-zA-Z0-9_./:-]+$/.test(value)) throw Error('Invalid '+key);
  console.log(`${key}='${value}'`);
}
JS
)"
export DEVELOPER_DIR
test -d "$DEVELOPER_DIR"
xcodebuild_binary="$DEVELOPER_DIR/usr/bin/xcodebuild"
clang_binary="$(xcrun --find clang)"
for tool in "$xcodebuild_binary" "$clang_binary"; do
  codesign --verify -R='anchor apple' "$tool"
  shasum -a 256 "$tool"
done
test "$("$xcodebuild_binary" -version)" = "$(printf 'Xcode %s\nBuild version %s' "$XCODE_VERSION" "$XCODE_BUILD")"
test "$(xcrun --sdk macosx --show-sdk-version)" = "$SDK_VERSION"
if [[ "$TARGET_ARCH" != "$HOST_ARCH" ]]; then
  # Cross-built artifacts are still executed by the packaged-app checks.
  # Refuse to continue unless the host can actually run the target CPU.
  arch "-$TARGET_ARCH" /usr/bin/true || {
    echo "The host cannot execute $TARGET_ARCH binaries (Rosetta 2 is required)" >&2; exit 1;
  }
fi
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
export CC="$clang_binary" CXX="$(xcrun --find clang++)"
printf 'DEVELOPER_DIR=%s\nSDKROOT=%s\nCC=%s\nCXX=%s\nOMNI_TARGET_ARCH=%s\nOMNI_HOST_ARCH=%s\nOMNI_MACOS_SDK=%s\n' \
  "$DEVELOPER_DIR" "$SDKROOT" "$CC" "$CXX" "$TARGET_ARCH" "$HOST_ARCH" "$SDK_VERSION" >> "$GITHUB_ENV"

prefix="$RUNNER_TEMP/omni-tcl-$TCL_VERSION"
test ! -e "$prefix" && test ! -L "$prefix"
work="$(mktemp -d "$RUNNER_TEMP/omni-tcl-build.XXXXXX")"
success=false
cleanup() {
  rm -rf "$work"
  if [[ "$success" != true ]]; then rm -rf "$prefix"; fi
}
trap cleanup EXIT
curl --fail --location --retry 5 --retry-all-errors --retry-delay 2 --retry-max-time 300 \
  --connect-timeout 20 --max-time 180 --proto '=https' --tlsv1.2 "$TCL_URL" -o "$work/tcl.tar.gz"
test "$(shasum -a 256 "$work/tcl.tar.gz" | awk '{print $1}')" = "$TCL_SHA256"
while IFS= read -r path; do
  case "$path" in "$TCL_ARCHIVE_ROOT"|"$TCL_ARCHIVE_ROOT/"*) ;; *) exit 1 ;; esac
  case "/$path/" in *'/../'*) exit 1 ;; esac
done < <(tar -tzf "$work/tcl.tar.gz")
tar -xzf "$work/tcl.tar.gz" -C "$work"
(
  cd "$work/$TCL_ARCHIVE_ROOT/unix"
  CC="$CC" CXX="$CXX" ./configure --prefix="$prefix" --disable-shared --disable-zipfs
  # SQLCipher needs the Tcl interpreter, not Tk or Tcl extension packages.
  make -j2 binaries
  make install-binaries install-libraries
)
ln -s "$TCL_SHELL" "$prefix/bin/tclsh"
test "$(printf 'puts [info patchlevel]\n' | "$prefix/bin/tclsh")" = "$TCL_VERSION"
if otool -L "$prefix/bin/$TCL_SHELL" | grep -Eiq 'homebrew|cellar|libtcl.*dylib'; then
  echo 'Tcl unexpectedly links an external installation' >&2; exit 1
fi
printf '%s\n' "$prefix/bin" >> "$GITHUB_PATH"
printf 'TCLSH_CMD=%s\n' "$prefix/bin/tclsh" >> "$GITHUB_ENV"
success=true
xcodebuild -version
printf 'SDK: %s\nTcl: %s\nHost CPU: %s\nTarget CPU: %s\n' "$SDK_VERSION" "$TCL_VERSION" "$HOST_ARCH" "$TARGET_ARCH"
