#!/bin/sh
set -e
sysrepoctl -l >/dev/null 2>&1 || true
if [ ! -f /etc/ssh/ssh_host_ed25519_key ]; then
  ssh-keygen -A
fi
mkdir -p /run/sshd
/usr/sbin/sshd
exec /usr/bin/netopeer2-server -d -v 2
