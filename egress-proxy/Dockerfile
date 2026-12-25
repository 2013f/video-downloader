FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends squid \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/spool/squid /var/log/squid \
    && chown -R proxy:proxy /var/spool/squid /var/log/squid

COPY squid.conf /etc/squid/squid.conf
EXPOSE 3128
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD squidclient -h 127.0.0.1 -p 3128 mgr:info >/dev/null 2>&1 || exit 1
CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
