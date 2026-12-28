FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    netopeer2 sysrepo-tools libyang2-tools openssh-server ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /run/sshd /var/run/sshd && \
    useradd -m -s /bin/bash admin && \
    echo "admin:admin" | chpasswd && \
    sysrepoctl -i /usr/share/sysrepo/yang/ietf-interfaces@2018-02-20.yang || true && \
    sysrepoctl -i /usr/share/sysrepo/yang/iana-if-type@2017-01-19.yang || true

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 830
ENTRYPOINT ["/entrypoint.sh"]
