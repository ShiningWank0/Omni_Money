FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
# Alpine 3.24 ships busybox 1.37.0-r35 for x86_64; its aarch64 build has not
# caught up yet, so arm64 keeps the previous floor until it does.
ARG TARGETARCH
RUN busybox_min=1.37.0-r32; if [ "$TARGETARCH" = amd64 ]; then busybox_min=1.37.0-r35; fi \
 && mkdir -p /opt/omni-environment/apks \
 && apk --cache-dir /opt/omni-environment/apks upgrade \
 && apk --cache-dir /opt/omni-environment/apks add ca-certificates tzdata \
    'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'zlib>=1.4-r0' \
    "busybox>=$busybox_min" "busybox-binsh>=$busybox_min" "ssl_client>=$busybox_min" \
 && cp /lib/apk/db/installed /opt/omni-environment/apk-installed \
 && cp /etc/apk/repositories /opt/omni-environment/repositories \
 && apk info -v > /opt/omni-environment/packages.txt \
 && find /opt/omni-environment/apks -type f -exec sha256sum {} + > /opt/omni-environment/apks.sha256
