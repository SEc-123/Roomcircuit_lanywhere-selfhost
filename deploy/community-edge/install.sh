#!/usr/bin/env bash
# Staging only. No service or listener is started, stopped or enabled here.
set -euo pipefail
export LC_ALL=C
if (( $# < 1 || $# > 2 )); then
    echo 'Usage: bash install.sh PUBLIC_IPV4_OR_DNS_NAME [CADDY_LINUX_AMD64_ARCHIVE]' >&2
    exit 2
fi
host=$1
if [[ $host =~ ^[0-9.]+$ ]]; then
    [[ $host =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo 'Invalid IPv4 address' >&2; exit 2; }
    IFS=. read -ra parts <<< "$host"
    for part in "${parts[@]}"; do
        [[ $part == 0 || $part != 0* ]] && (( 10#$part <= 255 )) || { echo 'Invalid IPv4 address' >&2; exit 2; }
    done
elif (( ${#host} > 253 )) || [[ ! $host =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
    echo 'Expected one IPv4 address or lowercase DNS name, with no scheme, port or path' >&2
    exit 2
fi
[[ $(uname -s) == Linux && $(uname -m) == x86_64 && $EUID == 0 ]] || {
    echo 'Run as root on x86_64 Linux' >&2
    exit 1
}
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
version=2.11.9
name=caddy_${version}_linux_amd64.tar.gz
# https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_checksums.txt
sha512=0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75
if (( $# == 2 )); then
    cp -- "$2" "$tmp/$name"
else
    curl --fail --silent --show-error --location --retry 2 --proto '=https' --proto-redir '=https' \
        "https://github.com/caddyserver/caddy/releases/download/v$version/$name" --output "$tmp/$name"
fi
(cd "$tmp" && printf '%s  %s\n' "$sha512" "$name" | sha512sum --check -)
tar --extract --gzip --no-same-owner --file "$tmp/$name" --directory "$tmp" caddy LICENSE
RC_COMMUNITY_HOST=$host HOME=$tmp "$tmp/caddy" validate --config "$src/Caddyfile"
printf 'RC_COMMUNITY_HOST=%s\n' "$host" > "$tmp/edge.env"

service=roomcircuit-community-edge
exe=/usr/local/libexec/$service
conf=/etc/$service
install -d -m 0755 "$exe" "$conf" /etc/systemd/system
install -m 0755 "$tmp/caddy" "$exe/caddy.new"
mv -f -- "$exe/caddy.new" "$exe/caddy"
install -m 0644 "$tmp/LICENSE" "$exe/LICENSE"
install -m 0644 "$tmp/edge.env" "$conf/edge.env"
install -m 0644 "$src/Caddyfile" "$conf/Caddyfile"
install -m 0644 "$src/$service.service" "/etc/systemd/system/$service.service"
echo "Staged Caddy $version for $host. No systemd or listener changes applied."
