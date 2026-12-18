FROM golang:1.27.5-alpine3.24@sha256:b06f2e2c1335c73a9a528db388690cf5190e2d93d1352bfe962ddd2cfc21b968
# Alpine 3.24 ships busybox 1.37.0-r35 for x86_64; its aarch64 build has not
# caught up yet, so arm64 keeps the previous floor until it does.
ARG TARGETARCH
RUN busybox_min=1.37.0-r32; if [ "$TARGETARCH" = amd64 ]; then busybox_min=1.37.0-r35; fi \
 && mkdir -p /opt/omni-environment/apks \
 && apk --cache-dir /opt/omni-environment/apks add build-base linux-headers curl tcl openssl-dev \
    'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'zlib>=1.4-r0' \
    "busybox>=$busybox_min" "busybox-binsh>=$busybox_min" "ssl_client>=$busybox_min" \
 && cp /lib/apk/db/installed /opt/omni-environment/apk-installed \
 && cp /etc/apk/repositories /opt/omni-environment/repositories \
 && apk info -v > /opt/omni-environment/packages.txt \
 && find /opt/omni-environment/apks -type f -exec sha256sum {} + > /opt/omni-environment/apks.sha256
