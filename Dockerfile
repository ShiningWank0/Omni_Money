# すべてのartifactで共有するrelease version。各stageで再宣言してscopeへ取り込む。
ARG VERSION=dev

# ===== Stage 1: フロントエンドのビルド =====
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS frontend-builder

ARG VERSION
ARG TARGETARCH

# Temporary until the pinned Node image ships npm with fixed minimatch, glob and tar (Issues #460, #484, #654).
ADD --checksum=sha256:fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897 https://registry.npmjs.org/npm/-/npm-12.2.3.tgz /tmp/omni-npm.tgz
# Update the npm matchers and tar before the first invocation on either architecture.
ADD --checksum=sha256:eb4f4df01fdcdd75a824108c696098c2820dcfa3bbfbbab23ba50274debee209 https://registry.npmjs.org/minimatch/-/minimatch-11.0.11.tgz /tmp/omni-minimatch.tgz
ADD --checksum=sha256:d8eab172188bcaa83b950160fcd7c0b9dc68f44f7c470660e5d7f4c8a437d658 https://registry.npmjs.org/@isaacs/nonrecursive-glob-match/-/nonrecursive-glob-match-1.1.0.tgz /tmp/omni-nonrecursive-glob-match.tgz
ADD --checksum=sha256:454afc0c4525db26828d975fc58b88617627899e534ab1ccc1f016ebd2e79e3f https://registry.npmjs.org/glob/-/glob-14.0.8.tgz /tmp/omni-glob.tgz
ADD --checksum=sha256:04c716229f6826ef24c96592d30a2433f0956bb8df9575ea06b3c8a3c5404157 https://registry.npmjs.org/path-scurry/-/path-scurry-3.0.3.tgz /tmp/omni-path-scurry.tgz
ADD --checksum=sha256:c6720e7bb10839d1bc01261741b12ec0e5f46d16f15f5e5691ce6bae561d85f6 https://registry.npmjs.org/tar/-/tar-7.5.24.tgz /tmp/omni-tar.tgz
RUN rm -rf /usr/local/lib/node_modules/npm \
 && mkdir /usr/local/lib/node_modules/npm \
 && tar -xzf /tmp/omni-npm.tgz --strip-components=1 -C /usr/local/lib/node_modules/npm \
 && cd /usr/local/lib/node_modules/npm/node_modules \
 && rm -rf minimatch glob path-scurry tar \
 && mkdir -p minimatch glob path-scurry tar @isaacs/nonrecursive-glob-match \
 && tar -xzf /tmp/omni-minimatch.tgz --strip-components=1 -C minimatch \
 && tar -xzf /tmp/omni-nonrecursive-glob-match.tgz --strip-components=1 -C @isaacs/nonrecursive-glob-match \
 && tar -xzf /tmp/omni-glob.tgz --strip-components=1 -C glob \
 && tar -xzf /tmp/omni-path-scurry.tgz --strip-components=1 -C path-scurry \
 && tar -xzf /tmp/omni-tar.tgz --strip-components=1 -C tar \
 && rm /tmp/omni-glob.tgz /tmp/omni-path-scurry.tgz /tmp/omni-npm.tgz /tmp/omni-minimatch.tgz /tmp/omni-nonrecursive-glob-match.tgz /tmp/omni-tar.tgz \
 && node -e "const a=require('node:assert/strict'); a.equal(require('./brace-expansion/package.json').version,'5.0.12'); a.equal(require('./minimatch/package.json').version,'11.0.11'); a.ok(require('./minimatch').minimatch('src/app.js','src/*.js'))" \
 && node -e "const assert=require('node:assert/strict'); assert.equal(require('./glob/package.json').version,'14.0.8'); assert.equal(require('./path-scurry/package.json').version,'3.0.3'); assert.deepEqual(require('./glob').globSync('glob/package.json'),['glob/package.json'])" \
 && node -e "const assert=require('node:assert/strict'); assert.equal(require('./tar/package.json').version,'7.5.24'); assert.equal(typeof require('./tar').x({cwd:'.'}).on,'function')" \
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
FROM golang:1.27.5-alpine@sha256:373193bcdbf03ded14f4fce730caddd5fd877bebf719d7829c50a75589e45c8d AS go-toolchain
FROM ghcr.io/shiningwank0/omni_money-build-alpine-builder@sha256:88b5cdfed1855c078707b464dd2069454acf8b84a684f3afee972a8ded3510c6 AS backend-builder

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
FROM ghcr.io/shiningwank0/omni_money-build-alpine-runtime@sha256:857fcc2e131f4e8f76b8397cc5af0bae08bbce2051d9a5db7c12651036a0405e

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
