# Tandesk desktop: one durable Linux PC for Claude.
#
# Debian + TigerVNC (Xvnc) + Xfce + Chromium, run by supervisord. Nothing listens
# on a non-loopback port: the control plane reaches VNC (5900) and Chromium's
# DevTools (9222) by bridging `docker exec socat` streams, so a desktop needs no
# network path to the control plane and can't reach it either.
#
# Two users keep what you type away from Claude:
#   desk     (uid 1001) owns the screen, Xfce and Chromium (profile in /home/desk, mode 700).
#   tandesk  (uid 1000) is Claude's shell: no sudo, no access to the desk's files (the desk may
#            read Claude's, so file pickers and uploads work), blocked
#            from the VNC and DevTools ports by iptables, and only an *untrusted* X cookie,
#            so its GUI apps show on screen but can't read keystrokes or other windows.
FROM debian:trixie-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG GOST_VERSION=3.3.0
# sha256 of gost_${GOST_VERSION}_linux_<arch>.tar.gz from the release's checksums.txt; change them with the version.
ARG GOST_SHA256_AMD64=676fb7f78d267b6ae73df719c0c7f2b565dde7147da935cfafbc1e1da558b6d5
ARG GOST_SHA256_ARM64=d03699e3f385d4ff5dad68046712adfcc7515325a064d2ab046e0bece30f8f8f
ARG TARGETARCH

RUN apt-get update && apt-get install -y --no-install-recommends \
      tigervnc-standalone-server tigervnc-tools xauth \
      xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar \
      dbus-x11 at-spi2-core x11-utils x11-xserver-utils \
      chromium fonts-liberation2 fonts-dejavu-core fonts-noto-color-emoji \
      xdotool xclip scrot socat supervisor tini iptables e2fsprogs \
      ca-certificates curl wget git jq unzip xz-utils procps less nano python3 locales \
 && sed -i 's/# en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
 && rm -rf /var/lib/apt/lists/*

# gost (MIT): the local forward proxy every app goes through, so an upstream
# (residential) proxy with credentials can be switched without restarting Chromium.
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && case "$arch" in amd64) sum="$GOST_SHA256_AMD64" ;; arm64) sum="$GOST_SHA256_ARM64" ;; *) echo "no gost checksum for $arch" >&2; exit 1 ;; esac \
 && curl -fsSL -o /tmp/gost.tar.gz "https://github.com/go-gost/gost/releases/download/v${GOST_VERSION}/gost_${GOST_VERSION}_linux_${arch}.tar.gz" \
 && echo "$sum  /tmp/gost.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/gost.tar.gz -C /usr/local/bin gost && rm /tmp/gost.tar.gz \
 && chmod 755 /usr/local/bin/gost

RUN groupadd -g 1100 shared \
 && useradd -m -u 1000 -s /bin/bash -G shared tandesk \
 && useradd -m -u 1001 -s /bin/bash -G shared desk \
 && passwd -l tandesk && passwd -l desk \
 && mkdir -p /etc/tandesk /home/tandesk/Shared/Downloads /home/desk/Desktop \
 && chmod 700 /etc/tandesk

COPY rootfs/ /
RUN chmod 755 /usr/local/bin/* \
 && chown -R desk:desk /home/desk && chmod 700 /home/desk \
 && chown -R tandesk:tandesk /home/tandesk && chmod 755 /home/tandesk \
 && chown -R tandesk:shared /home/tandesk/Shared && chmod -R 2775 /home/tandesk/Shared \
 && ln -s /home/tandesk/Shared /home/desk/Desktop/Shared

ENV LANG=en_US.UTF-8 DISPLAY=:1 SCREEN=1280x800
LABEL org.opencontainers.image.source="https://github.com/jindraregal/tandesk" \
      org.opencontainers.image.licenses="Apache-2.0"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/bin/supervisord", "-n", "-c", "/etc/supervisor/supervisord.conf"]
