#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( EUID != 0 )) || [[ ! -d /run/systemd/system ]]; then
    echo 'Run as root on a Linux host with systemd running.' >&2
    exit 1
fi
node_bin=${SWITCH_ONLINE_NODE:-/usr/bin/node}
if [[ ! $node_bin =~ ^/[A-Za-z0-9_./-]+$ || ! -x $node_bin ]]; then
    echo 'Set SWITCH_ONLINE_NODE to the absolute path of Node.js 24.' >&2
    exit 1
fi
# Use a directory lock, avoiding a writable lock file or link target.
app=/opt/roomcircuit-community
if [[ -L $app || -L /opt ]]; then
    echo 'Unsafe community installation directory.' >&2
    exit 1
fi
mkdir -p -- "$app"
exec 9<"$app"
flock -n 9 || { echo 'A community installation is already running.' >&2; exit 1; }
exec "$node_bin" "$(dirname -- "${BASH_SOURCE[0]}")/install.cjs"
