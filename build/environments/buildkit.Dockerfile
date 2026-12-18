ARG TARGETARCH
FROM scratch AS reviewed-modules
COPY <<'SUM' /go.sum
github.com/moby/buildkit v0.35.2 h1:eMil03heAXfbIRLCBaQaQmEYhNoZJANvYBFvxp/fMQY=
github.com/moby/buildkit v0.35.2/go.mod h1:BVVFip0TBXmFeO4Ce+VqbktWMCY+Wzj44tprYD34wD0=
github.com/moby/go-archive v0.3.3 h1:OxxR9paxsluYi+zDUEXTTaIxtkK3viymW+Ka7vRhhME=
github.com/moby/go-archive v0.3.3/go.mod h1:Npdv43fFqlhZW7Xo8fbm3ZMYFvAGNviUPqX21VERbcE=
github.com/moby/sys/user v0.5.1 h1:IMM/21OvpU2icUZczWBwLMf8iBEx1bOoiCQqcy1eKu0=
github.com/moby/sys/user v0.5.1/go.mod h1:4mQzP5aTmaLjDLp/dc870oNkik6E9vjRtWYwI05gvow=
github.com/opencontainers/runc v1.6.0 h1:CQFkiWWvAk96DyKYToYdOvdGuM1ZcuT0+ODAawdqX28=
github.com/opencontainers/runc v1.6.0/go.mod h1:nQQmvINrJ+uEtfNhHkMiXSC+l3PVqHQWW+fsFhbBfQ8=
golang.org/x/crypto v0.60.0 h1:ZZMKc4TJTB73XU6H3cfAlI5bOWTnn47DUwAop52Vv/I=
golang.org/x/crypto v0.60.0/go.mod h1:NhOHI5RBk/SM9yMD4GtHS6kNo+dnvAWYDXffMinM6+U=
golang.org/x/net v0.64.0 h1:53ifrhEzp+ONK30skBCpjs0ucZyn/eIpWUhqQQjrFNM=
golang.org/x/net v0.64.0/go.mod h1:gOcQcV4PHo2QhD63hJ2d6hB5KrznRWNqYXmFsfIVSWc=
golang.org/x/sync v0.25.0 h1:dJnifr0nMV8/SBnBvdo4eSGGnrc3O4FFx6IqvtLcmRs=
golang.org/x/sync v0.25.0/go.mod h1:sUUOizhqBxiL6pEWpqNLUiaJn1ShEbZ6BBqskPbjZm0=
golang.org/x/sys v0.50.0 h1:dkKZEFTEKaLr1sjhs0WiKqoi8Jj5nHbS3Njmx1UoMJs=
golang.org/x/sys v0.50.0/go.mod h1:hNLxWAXmnKAxqDtdwIYC4bM9oQPEecfsnNMuSxOs3og=
golang.org/x/term v0.48.0 h1:G6UU1eiSB8nl3DzeUGt7Mg+2SctI8tPS6Z5/mBt6cOk=
golang.org/x/term v0.48.0/go.mod h1:BRDLHCZr2SUjIeBHHpRyQeC9xzSAVbzY2rvKgafnHf4=
golang.org/x/text v0.44.0 h1:YItdp/mQNGnsmrgpcdA5yQ3bnRxCfo/Tj/iByGW9GGo=
golang.org/x/text v0.44.0/go.mod h1:S4FR1waQ9LbjQTls97SyRjDaUUVkaM+cXwwuG/G+MwY=
SUM

FROM golang:1.27.5-alpine@sha256:373193bcdbf03ded14f4fce730caddd5fd877bebf719d7829c50a75589e45c8d AS compiler
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
RUN mkdir -p /out/bin /out/inventory && go version | grep -F 'go1.27.5 '

FROM compiler AS daemon
WORKDIR /src
ADD --checksum=sha256:0827665ca1560fa68978d53f9c2b7ea8b4c952f2c1a22d794bd749cd39af7483 https://codeload.github.com/moby/buildkit/tar.gz/44bd8481ac316b532d5514834d7796cfcd1f4ec6 /tmp/buildkit.tar.gz
RUN tar -xzf /tmp/buildkit.tar.gz --strip-components=1
RUN --mount=type=bind,from=reviewed-modules,source=/go.sum,target=/tmp/reviewed.sum <<'SH'
set -eu
pkg=github.com/moby/buildkit
revision=44bd8481ac316b532d5514834d7796cfcd1f4ec6
# Build versioned commands so future SBOMs retain the main module version.
go mod edit -module=omni.local/build-input -require="${pkg}@v0.35.2" \
  -require=github.com/moby/go-archive@v0.3.3 -require=github.com/moby/sys/user@v0.5.1 \
  -require=golang.org/x/crypto@v0.60.0 -require=golang.org/x/net@v0.64.0 \
  -require=golang.org/x/text@v0.44.0 -require=golang.org/x/term@v0.48.0
cat /tmp/reviewed.sum >> go.sum
for cmd in buildkitd buildctl; do
  tags=grpcnotrace
  if [ "$cmd" = buildkitd ]; then tags='osusergo netgo static_build seccomp grpcnotrace'; fi
  go build -mod=readonly -trimpath -tags "$tags" \
    -ldflags "-X ${pkg}/version.Version=v0.35.2 -X ${pkg}/version.Revision=${revision} -X ${pkg}/version.Package=${pkg} -extldflags '-static'" \
    -o "/out/bin/$cmd" "${pkg}/cmd/$cmd"
  "/out/bin/$cmd" --version | grep -F "$revision"
  go version -m "/out/bin/$cmd" > "/out/inventory/$cmd.txt"
  awk -v pkg="$pkg" '$1 == "mod" && $2 == pkg && $3 == "v0.35.2" {found=1} END {exit !found}' "/out/inventory/$cmd.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/crypto" && $3 == "v0.60.0" {found=1} END {exit !found}' "/out/inventory/$cmd.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/net" && $3 == "v0.64.0" {found=1} END {exit !found}' "/out/inventory/$cmd.txt"
done
go mod verify
awk '$1 == "dep" && $2 == "github.com/moby/go-archive" && $3 == "v0.3.3" {found=1} END {exit !found}' /out/inventory/buildkitd.txt
cp LICENSE /out/inventory/buildkit.LICENSE
SH

FROM compiler AS plugins
WORKDIR /src
ADD --checksum=sha256:3cf4f23fadffa85746610e51296c361fbd95eea350db6ff4aea74ff4effeeb62 https://codeload.github.com/containernetworking/plugins/tar.gz/4c10b2c33ccb476edab5dcc4bf58c090177d6ca3 /tmp/plugins.tar.gz
RUN tar -xzf /tmp/plugins.tar.gz --strip-components=1
RUN --mount=type=bind,from=reviewed-modules,source=/go.sum,target=/tmp/reviewed.sum <<'SH'
set -eu
# v1.10.0 ships without vendor/: modules are checked against the upstream go.sum,
# fixed by the archive checksum above, plus the reviewed sums for the x/net update.
go mod edit -require=golang.org/x/net@v0.64.0 -require=golang.org/x/sys@v0.50.0 \
  -require=golang.org/x/sync@v0.25.0 -require=golang.org/x/text@v0.44.0 \
  -require=golang.org/x/mod@v0.42.0 -require=golang.org/x/tools@v0.52.0
cat /tmp/reviewed.sum >> go.sum
for plugin in main/bridge meta/firewall ipam/host-local main/loopback; do
  name="buildkit-cni-${plugin##*/}"
  go build -mod=readonly -trimpath \
    -ldflags '-extldflags -static -X github.com/containernetworking/plugins/pkg/utils/buildversion.BuildVersion=v1.10.0' \
    -o "/out/bin/$name" "./plugins/$plugin"
  CNI_COMMAND=VERSION "/out/bin/$name" | grep -F supportedVersions
  go version -m "/out/bin/$name" > "/out/inventory/$name.txt"
  grep -F go1.27.5 "/out/inventory/$name.txt"
  awk '$1 == "mod" && $2 == "github.com/containernetworking/plugins" {found=1} END {exit !found}' "/out/inventory/$name.txt"
  awk '$1 == "dep" && $2 == "golang.org/x/sys" && $3 == "v0.50.0" {found=1} END {exit !found}' "/out/inventory/$name.txt"
  if awk '$1 == "dep" && $2 == "golang.org/x/net" && $3 != "v0.64.0" {found=1} END {exit !found}' "/out/inventory/$name.txt"; then exit 1; fi
done
go mod verify
cp LICENSE /out/inventory/cni.LICENSE
SH

# Pin the official security updates for each native worker.
FROM scratch AS apks-amd64
ADD --checksum=sha256:a3b1ce37f7196f6996a01815b530cbabbef2240880d453302b5a6e5bc9f24dc2 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/busybox-1.37.0-r35.apk /busybox.apk
ADD --checksum=sha256:be137b9cc3e728ce2535d1f32eaeb7700865e7595562c61a2962913e21bf7b6e https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/busybox-binsh-1.37.0-r35.apk /busybox-binsh.apk
ADD --checksum=sha256:80d68aab6e9dbab419e3c0b1db4ad09ba3bd383fcb70661508fc2f1a2625bbcf https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/ssl_client-1.37.0-r35.apk /ssl_client.apk
ADD --checksum=sha256:4d83ddbbfb98473a7a203abcef0388a1ded210d9e08d9605cc3efb1f5904c817 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libcrypto3-3.5.10-r0.apk /libcrypto3-3.5.10-r0.apk
ADD --checksum=sha256:f854b75592662f5cf4057386deda2af70b88cf24c688ab516c45bb08039534a4 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libssl3-3.5.10-r0.apk /libssl3-3.5.10-r0.apk
ADD --checksum=sha256:c6e17c4f37efd8d7393ee1b674a05dc529acedc1c10c20e3ee81eff682d491a6 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/openssl-3.5.10-r0.apk /openssl-3.5.10-r0.apk
ADD --checksum=sha256:3779d8b0dfac33f82fd4ca0749318066e6beabe77cd788aa2d9f502e74a87b07 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libexpat-2.11.0-r0.apk /libexpat-2.11.0-r0.apk
ADD --checksum=sha256:7b05bc778b8b25cd880835b40114182bd4d1581717504d0129c810c0a14291cb https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/zlib-1.4-r0.apk /zlib-1.4-r0.apk
ADD --checksum=sha256:b88b940963e93a47efbb5c2fde0f9f00892f9e00707e68143738784b9f027476 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libseccomp-2.6.2-r0.apk /seccomp/libseccomp-2.6.2-r0.apk
ADD --checksum=sha256:970d724ea5fcb3ba2ddcd2708ad81fdfdaa6110dc05c819fe1563813c1b57dd9 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libseccomp-dev-2.6.2-r0.apk /seccomp/libseccomp-dev-2.6.2-r0.apk
ADD --checksum=sha256:478c8123e91fb65616984414ce04d527c609d1a4fd3138747da596881a5be531 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/libseccomp-static-2.6.2-r0.apk /seccomp/libseccomp-static-2.6.2-r0.apk

FROM scratch AS apks-arm64
ADD --checksum=sha256:eaeb4010d202044699cf0d58dcf4359bc05091d30cc32f1697daa984a7ec1d00 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/busybox-1.37.0-r32.apk /busybox.apk
ADD --checksum=sha256:532756e34e7416f67a49a95823a37930657edb122b59c43f4c30488558ad52c5 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/busybox-binsh-1.37.0-r32.apk /busybox-binsh.apk
ADD --checksum=sha256:35ae2327d35ec12592ee3e46718dbcb42cac665ec16a1b0b430c331cd4628a97 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/ssl_client-1.37.0-r32.apk /ssl_client.apk
ADD --checksum=sha256:98038bb712e8e3e9c89e892760c509c4ae2f48a8052d5a5d10973b69c0379ee2 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libcrypto3-3.5.10-r0.apk /libcrypto3-3.5.10-r0.apk
ADD --checksum=sha256:48f49e5943321632c10d331fe6b27e4e5340df1573f5ee3a42fbe37b63311dc4 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libssl3-3.5.10-r0.apk /libssl3-3.5.10-r0.apk
ADD --checksum=sha256:dc49880d64a0871bee7ec78e316796a714d43b581e34c84d25bce06c086d1c3d https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/openssl-3.5.10-r0.apk /openssl-3.5.10-r0.apk
ADD --checksum=sha256:cf19455af9c5c9dcd3915294d299f743553855519431bba38577b8c4a23c4373 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libexpat-2.11.0-r0.apk /libexpat-2.11.0-r0.apk
ADD --checksum=sha256:d3e30d012a3445222b0b4a28f1d4d97ce67387f8b48561921111696da174f0de https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/zlib-1.4-r0.apk /zlib-1.4-r0.apk
ADD --checksum=sha256:767decea988a5946595473934c5568145a41741008205bf1b4952860dfc7a9c3 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libseccomp-2.6.2-r0.apk /seccomp/libseccomp-2.6.2-r0.apk
ADD --checksum=sha256:06741c8dee2722ab7d4df5f670746bd79a79f9cc6ae7b0c7fcf25fc327de63f5 https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libseccomp-dev-2.6.2-r0.apk /seccomp/libseccomp-dev-2.6.2-r0.apk
ADD --checksum=sha256:0fcfa5551d21c4b94d3a0092993f35c6fdc89ca96204153a81c27767b762443a https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/libseccomp-static-2.6.2-r0.apk /seccomp/libseccomp-static-2.6.2-r0.apk

FROM apks-${TARGETARCH} AS worker-apks

FROM ghcr.io/shiningwank0/omni_money-build-alpine-builder@sha256:88b5cdfed1855c078707b464dd2069454acf8b84a684f3afee972a8ded3510c6 AS runc
WORKDIR /src
ENV CGO_ENABLED=1 GOTOOLCHAIN=local
RUN go version | grep -F 'go1.27.5 '
ADD --checksum=sha256:b13f1b2c123afd826e9e9f22da531d2288a2a832516fc69e3ac664122f6a64bb https://codeload.github.com/opencontainers/runc/tar.gz/8445dfbfd07c1253fbe1264277655037e62bb1d6 /tmp/runc.tar.gz
RUN --network=none --mount=type=bind,from=worker-apks,source=/seccomp,target=/run/seccomp <<'SH'
set -eu
apk verify /run/seccomp/*.apk
apk add --no-network --no-cache --repositories-file /dev/null /run/seccomp/*.apk
SH
RUN --mount=type=bind,from=reviewed-modules,source=/go.sum,target=/tmp/reviewed.sum <<'SH'
set -eu
tar -xzf /tmp/runc.tar.gz --strip-components=1
mkdir -p /out/bin /out/inventory
pkg=github.com/opencontainers/runc
revision=8445dfbfd07c1253fbe1264277655037e62bb1d6
go mod edit -module=omni.local/build-input -require="${pkg}@v1.6.0" -require=golang.org/x/net@v0.64.0
cat /tmp/reviewed.sum >> go.sum
go build -mod=readonly -trimpath -tags 'apparmor seccomp netgo cgo static_build osusergo' \
  -ldflags "-X main.gitCommit=${revision} -extldflags '-static'" -o /out/bin/buildkit-runc "$pkg"
go mod verify
readelf -lW /out/bin/buildkit-runc > /out/inventory/buildkit-runc-elf.txt
if grep -q INTERP /out/inventory/buildkit-runc-elf.txt; then exit 1; fi
/out/bin/buildkit-runc --version | grep -Fx 'runc version 1.6.0'
/out/bin/buildkit-runc --version | grep -Fx 'libseccomp: 2.6.2'
/out/bin/buildkit-runc features > /out/inventory/buildkit-runc-features.json
for feature in seccomp apparmor; do
  grep -F -A1 "\"$feature\": {" /out/inventory/buildkit-runc-features.json | grep -F '"enabled": true'
done
go version -m /out/bin/buildkit-runc > /out/inventory/buildkit-runc.txt
awk -v pkg="$pkg" '$1 == "mod" && $2 == pkg && $3 == "v1.6.0" {found=1} END {exit !found}' /out/inventory/buildkit-runc.txt
awk '$1 == "dep" && $2 == "golang.org/x/net" && $3 == "v0.64.0" {found=1} END {exit !found}' /out/inventory/buildkit-runc.txt
if grep -Fq 'github.com/cilium/ebpf' /out/inventory/buildkit-runc.txt; then exit 1; fi
cp LICENSE /out/inventory/runc.LICENSE
SH

FROM moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
COPY --from=daemon /out/bin/ /usr/bin/
COPY --from=runc /out/bin/ /usr/bin/
COPY --from=runc /out/inventory/ /opt/omni-environment/
COPY --from=plugins /out/bin/ /usr/bin/
COPY --from=daemon /out/inventory/ /opt/omni-environment/
COPY --from=plugins /out/inventory/ /opt/omni-environment/

# busybox 1.37.0-r35 is published for x86_64 only; aarch64 stays on r32 until
# Alpine's aarch64 build catches up.
ARG TARGETARCH
RUN --network=none --mount=type=bind,from=worker-apks,target=/run/omni-apks,ro <<'SH'
set -eu
busybox_version=1.37.0-r32
if [ "$TARGETARCH" = amd64 ]; then busybox_version=1.37.0-r35; fi
for cmd in buildkitd buildctl buildkit-runc; do
  info="/opt/omni-environment/$cmd.txt"
  grep -F go1.27.5 "$info"
  awk '$1 == "dep" && $2 == "github.com/moby/sys/user" && $3 == "v0.5.1" {found=1} END {exit !found}' "$info"
done
test "$(cut -d. -f1,2 /etc/alpine-release)" = 3.24
set -- \
  /run/omni-apks/busybox.apk \
  /run/omni-apks/busybox-binsh.apk \
  /run/omni-apks/ssl_client.apk \
  /run/omni-apks/libcrypto3-3.5.10-r0.apk \
  /run/omni-apks/libssl3-3.5.10-r0.apk \
  /run/omni-apks/openssl-3.5.10-r0.apk \
  /run/omni-apks/libexpat-2.11.0-r0.apk \
  /run/omni-apks/zlib-1.4-r0.apk
apk verify "$@"
apk add --no-network --no-cache --repositories-file /dev/null "$@"
apk info --no-network --repositories-file /dev/null -v > /opt/omni-environment/apk-packages.txt
for pkg in \
  busybox-$busybox_version \
  busybox-binsh-$busybox_version \
  ssl_client-$busybox_version \
  libcrypto3-3.5.10-r0 \
  libssl3-3.5.10-r0 \
  openssl-3.5.10-r0 \
  libexpat-2.11.0-r0 \
  zlib-1.4-r0; do
  grep -Fx "$pkg" /opt/omni-environment/apk-packages.txt
done
sha256sum "$@" > /opt/omni-environment/security-apks.sha256
SH
