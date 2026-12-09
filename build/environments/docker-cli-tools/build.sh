#!/usr/bin/env bash
# Rebuild Linux Docker CLI plugins (buildx and compose) with reviewed Go
# dependency security updates and verify static builds and embedded versions.
set -euo pipefail
recipe="$(cd "$(dirname "$0")" && pwd)"
source_lock="$recipe/sources.json"
output="$(realpath "$1")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
arch="$(uname -m)"
case "$arch" in
  x86_64) goarch=amd64 ;;
  aarch64) goarch=arm64 ;;
  *) exit 1 ;;
esac
mkdir -p "$output" "$work/pkg-buildx" "$work/pkg-compose"

export CGO_ENABLED=0 GOTOOLCHAIN=local
test "$(go env GOARCH)" = "$goarch"
go_version="$(go env GOVERSION)"
test "$go_version" = "go$(cat "$recipe/../../../.go-version")"

unpack() {
  local selector="$1" directory="$2" url checksum
  url="$(jq -er "$selector.url" "$source_lock")"
  checksum="$(jq -er "$selector.sha256" "$source_lock")"
  [[ "$checksum" =~ ^[a-f0-9]{64}$ ]]
  curl --connect-timeout 20 --fail --silent --show-error --location --retry 3 --proto '=https' --proto-redir '=https' "$url" -o source.tgz
  printf '%s  source.tgz\n' "$checksum" | sha256sum --check --strict
  mkdir -p "$directory"
  tar -xzf source.tgz --strip-components=1 -C "$directory"
}

unpack .buildx buildx
unpack .compose compose

(
  cd buildx
  patch --fuzz=0 -p1 < "$recipe/buildx.patch"
  rm -rf vendor
  pkg=github.com/docker/buildx
  raw_version="$(jq -er .buildx.version "$source_lock")"
  version="v$raw_version"
  revision="$(jq -er .buildx.revision "$source_lock")"
  [[ "$raw_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$revision" =~ ^[a-f0-9]{40}$ ]]
  go build -p 2 -buildvcs=false -mod=readonly -trimpath \
    -ldflags "-s -w -X $pkg/version.Version=$version -X $pkg/version.Revision=$revision -X $pkg/version.Package=$pkg -extldflags '-static'" \
    -o "$work/pkg-buildx/docker-buildx" ./cmd/buildx
  go mod verify
  readelf -l "$work/pkg-buildx/docker-buildx" > "$work/elf.txt"
  if grep -q 'INTERP' "$work/elf.txt"; then exit 1; fi
  go version -m "$work/pkg-buildx/docker-buildx" > "$output/buildx.txt"
  grep -Fq "$go_version" "$output/buildx.txt"
  awk '$1 == "dep" && $2 == "github.com/moby/go-archive" && $3 == "v0.3.3" {found=1} END {exit !found}' "$output/buildx.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/crypto" && $3 == "v0.59.0" {found=1} END {exit !found}' "$output/buildx.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/net" && $3 == "v0.62.0" {found=1} END {exit !found}' "$output/buildx.txt"
  awk '$1 == "dep" && $2 == "go.opentelemetry.io/otel/trace" && $3 == "v1.47.0" {found=1} END {exit !found}' "$output/buildx.txt"
  if grep -Fq 'golang.org/x/crypto/openpgp' "$output/buildx.txt"; then exit 1; fi
  test "$("$work/pkg-buildx/docker-buildx" version | awk '{print $2}')" = "$version"
  cp LICENSE "$work/pkg-buildx/LICENSE"
)

(
  cd compose
  patch --fuzz=0 -p1 < "$recipe/compose.patch"
  pkg=github.com/docker/compose/v5
  raw_version="$(jq -er .compose.version "$source_lock")"
  version="v$raw_version"
  revision="$(jq -er .compose.revision "$source_lock")"
  [[ "$raw_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$revision" =~ ^[a-f0-9]{40}$ ]]
  go build -p 2 -buildvcs=false -mod=readonly -trimpath \
    -ldflags "-s -w -X $pkg/internal.Version=$version -extldflags '-static'" \
    -o "$work/pkg-compose/docker-compose" ./cmd
  go mod verify
  readelf -l "$work/pkg-compose/docker-compose" > "$work/elf.txt"
  if grep -q 'INTERP' "$work/elf.txt"; then exit 1; fi
  go version -m "$work/pkg-compose/docker-compose" > "$output/compose.txt"
  grep -Fq "$go_version" "$output/compose.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/net" && $3 == "v0.62.0" {found=1} END {exit !found}' "$output/compose.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/crypto" && $3 == "v0.59.0" {found=1} END {exit !found}' "$output/compose.txt"
  awk '$1 == "dep" && $2 == "github.com/moby/sys/user" && $3 == "v0.5.1" {found=1} END {exit !found}' "$output/compose.txt"
  awk '$1 == "dep" && $2 == "go.opentelemetry.io/otel" && $3 == "v1.47.0" {found=1} END {exit !found}' "$output/compose.txt"
  awk '$1 == "dep" && $2 == "go.opentelemetry.io/otel/sdk" && $3 == "v1.47.0" {found=1} END {exit !found}' "$output/compose.txt"
  awk '$1 == "dep" && $2 == "go.opentelemetry.io/otel/trace" && $3 == "v1.47.0" {found=1} END {exit !found}' "$output/compose.txt"
  test "$("$work/pkg-compose/docker-compose" version --short | sed 's/^v//')" = "$raw_version"
  cp LICENSE NOTICE "$work/pkg-compose/"
)

cp "$source_lock" "$output/source.json"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$output/buildx.tar.gz" -C "$work/pkg-buildx" docker-buildx LICENSE
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$output/compose.tar.gz" -C "$work/pkg-compose" docker-compose LICENSE NOTICE
(cd "$output" && sha256sum buildx.tar.gz compose.tar.gz > SHA256SUMS)
