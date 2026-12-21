# すべてのartifactで共有するrelease version。各stageで再宣言してscopeへ取り込む。
ARG VERSION=dev

# ===== Stage 1: フロントエンドのビルド =====
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS frontend-builder

ARG VERSION
ARG TARGETARCH

# Temporary until the pinned Node image ships npm with a fixed tar (Issue #715).
# npm 12.2.3 is the base the tar replacement and the verified offline install
# (scripts/npm-ci-verified.mjs) were reviewed against.
ADD --checksum=sha256:fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897 https://registry.npmjs.org/npm/-/npm-12.2.3.tgz /tmp/omni-npm.tgz
# Update the bundled tar before the first invocation on either architecture.
ADD --checksum=sha256:c6720e7bb10839d1bc01261741b12ec0e5f46d16f15f5e5691ce6bae561d85f6 https://registry.npmjs.org/tar/-/tar-7.5.24.tgz /tmp/omni-tar.tgz
RUN rm -rf /usr/local/lib/node_modules/npm \
 && mkdir /usr/local/lib/node_modules/npm \
 && tar -xzf /tmp/omni-npm.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm \
 && cd /usr/local/lib/node_modules/npm/node_modules \
 && rm -rf tar \
 && mkdir -p tar \
 && tar -xzf /tmp/omni-tar.tgz --strip-components=1 -C tar \
 && rm /tmp/omni-npm.tgz /tmp/omni-tar.tgz \
 && node -e "const assert=require('node:assert/strict'); assert.equal(require('./brace-expansion/package.json').version,'5.0.12'); assert.equal(require('./tar/package.json').version,'7.5.24'); assert.equal(typeof require('./tar').x({cwd:'.'}).on,'function')" \
 && test "$(npm --version)" = 12.2.3

WORKDIR /app/frontend
COPY frontend/package*.json ./
COPY frontend/vendor/picomatch/ ./vendor/picomatch/
# npm's bundled tar 7 has extraction advisories fixed only in tar 8, which npm
# cannot use. Verify every lockfile tarball in full first, then install offline
# from those bytes so tar never parses unverified input.
COPY scripts/npm-ci-verified.mjs /app/scripts/npm-ci-verified.mjs
RUN node /app/scripts/npm-ci-verified.mjs --include=dev --ignore-scripts
COPY frontend/ ./
COPY LICENSE /app/LICENSE
COPY licenses/approved.json /app/licenses/approved.json
COPY licenses/targets.json /app/licenses/targets.json
COPY scripts/oss-notices.mjs /app/scripts/oss-notices.mjs
COPY scripts/verify-picomatch-patch.mjs /app/scripts/verify-picomatch-patch.mjs
COPY scripts/security-patches/picomatch.json /app/scripts/security-patches/picomatch.json
RUN VITE_APP_VERSION="$VERSION" VITE_OSS_TARGET="server-linux-${TARGETARCH}" npm run build
RUN node /app/scripts/oss-notices.mjs package "server-linux-${TARGETARCH}"

# ===== Stage 2: バックエンドのビルド =====
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS go-toolchain
FROM ghcr.io/shiningwank0/omni_money-build-alpine-builder@sha256:1cffde38f153986540c1a20726557d65f22a8a36c8df1c3da441b095d17e8895 AS backend-builder

# Go updates remain independent of the frozen OS/package environment.
RUN rm -rf /usr/local/go
COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV GOTOOLCHAIN=local

ARG VERSION

# The saved environment already contains C/Tcl/OpenSSL and their dependency closure.
RUN test "$(cut -d. -f1,2 /etc/alpine-release)" = 3.24 \
 && apk info -v libcrypto3 > /opt/omni-environment/libcrypto3.version

COPY scripts/build-sqlcipher-linux.sh /tmp/build-sqlcipher-linux.sh
RUN SQLCIPHER_PREFIX=/usr/local SQLCIPHER_BUILD_JOBS=2 sh /tmp/build-sqlcipher-linux.sh

WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download

# サーバーバイナリに必要なGoソースだけをコピーする。
# UIだけの変更でバックエンドビルドキャッシュが無効になることを避ける。
COPY backend/ ./backend/
COPY cmd/omni-money-server/ ./cmd/omni-money-server/
COPY cmd/draft-image-worker/ ./cmd/draft-image-worker/
COPY cmd/verify-public-assets/ ./cmd/verify-public-assets/
COPY cmd/verify-licenses/ ./cmd/verify-licenses/
COPY cmd/verify-sbom-inputs/ ./cmd/verify-sbom-inputs/
RUN CGO_ENABLED=0 go build -trimpath -o /verify-public-assets ./cmd/verify-public-assets
RUN CGO_ENABLED=0 go build -trimpath -o /verify-licenses ./cmd/verify-licenses
RUN CGO_ENABLED=0 go build -trimpath -o /verify-sbom-inputs ./cmd/verify-sbom-inputs
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /draft-image-worker ./cmd/draft-image-worker

# サーバーモードでビルド（-tags server）
RUN CGO_ENABLED=1 \
    CGO_CFLAGS="-I/usr/local/include" \
    CGO_LDFLAGS="-L/usr/local/lib" \
    go build \
    -tags "server libsqlite3 sqlite_omit_load_extension" \
    -ldflags "-X main.version=${VERSION} -s -w" \
    -o /omni_money_server \
    ./cmd/omni-money-server && \
    LD_LIBRARY_PATH=/usr/local/lib /omni_money_server 2>&1 | grep -q "CONTROL_DB_PATH is required"

# ===== Stage 3: 軽量ランタイム =====
FROM ghcr.io/shiningwank0/omni_money-build-alpine-runtime@sha256:e45406038d7d8a44ff2a25d1840dbb2251eea605cbf5b0a2b935d83a41b8bb95

# バージョン情報を実行時環境変数として参照可能にする（§8.3準拠）
ARG VERSION
ARG TARGETARCH
ENV VERSION=${VERSION} \
    LD_LIBRARY_PATH=/usr/local/lib

# No package resolution during an application build. Require matching libcrypto
# and Alpine series rather than accepting a different runtime provider silently.
RUN --mount=type=bind,from=backend-builder,source=/opt/omni-environment/libcrypto3.version,target=/tmp/builder-libcrypto.version,ro \
    test "$(cut -d. -f1,2 /etc/alpine-release)" = 3.24 \
 && apk info -v libcrypto3 > /tmp/runtime-libcrypto.version \
 && cmp /tmp/builder-libcrypto.version /tmp/runtime-libcrypto.version \
 && rm /tmp/runtime-libcrypto.version

# セキュリティ: 非rootユーザーで実行。UID/GIDを固定し、bind mountの
# ACLを事前に安全に設定できるようにする。
RUN addgroup -S -g 10001 omni && \
    adduser -S -D -H -u 10001 -G omni omni

WORKDIR /app

# バイナリとフロントエンド成果物をコピー
COPY --from=backend-builder /omni_money_server ./omni_money_server
COPY --from=backend-builder --chown=0:0 --chmod=0555 /draft-image-worker /usr/local/libexec/omni-money/draft-image-worker
COPY --from=backend-builder /usr/local/lib/libsqlite3.so /usr/local/lib/libsqlite3.so
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist
COPY --from=frontend-builder /app/frontend/public-assets-manifest.json ./frontend/public-assets-manifest.json
COPY --from=frontend-builder /app/licenses/build/server-linux-${TARGETARCH}/ ./licenses/
COPY --from=backend-builder /usr/local/share/licenses/sqlcipher/LICENSE.md ./licenses/native/SQLCipher-LICENSE.txt
COPY scripts/record-image-licenses.sh /app/record-image-licenses.sh

# DB、WAL、復元用backup、snapshotはすべてこの永続directory配下へ保存する。
# 最後に、SBOM 生成器（buildkit-syft-scanner）が読む最終 image の中身に ar
# アーカイブ（.deb / .ipk ほか）が無いことを確かめる。修正版の無い
# blakesmith/ar（#611）へ入力を届かせないため、見つかればビルドを失敗させる。
RUN --mount=type=bind,from=backend-builder,source=/verify-public-assets,target=/tmp/verify-public-assets,ro \
    --mount=type=bind,from=backend-builder,source=/verify-sbom-inputs,target=/tmp/verify-sbom-inputs,ro \
    --mount=type=bind,from=backend-builder,source=/verify-licenses,target=/tmp/verify-licenses,ro \
    --mount=type=bind,from=frontend-builder,source=/app/licenses/build/server-linux-${TARGETARCH}/manifest.json,target=/tmp/license-manifest.json,ro \
    /tmp/verify-licenses "server-linux-${TARGETARCH}" && \
    sh /app/record-image-licenses.sh /app/licenses && \
    rm /app/record-image-licenses.sh && \
    /tmp/verify-public-assets /app/frontend/dist /app/frontend/public-assets-manifest.json && \
    mkdir -p /app/data /run/secrets && chown -R omni:omni /app && \
    /tmp/verify-sbom-inputs /

USER omni

# 環境変数のデフォルト値
ENV CONTROL_DB_PATH=/app/data/control/omni_control.db \
    VAULT_ROOT=/app/data/vaults \
    HOST_IP=0.0.0.0 \
    PORT=4000

EXPOSE 4000

# ヘルスチェック
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD if [ -n "$TLS_CERT_FILE" ]; then \
          wget --no-check-certificate -qO- "https://127.0.0.1:${PORT}/healthz"; \
        else \
          wget -qO- "http://127.0.0.1:${PORT}/healthz"; \
        fi || exit 1

ENTRYPOINT ["./omni_money_server"]
