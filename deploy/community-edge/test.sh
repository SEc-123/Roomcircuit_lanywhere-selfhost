#!/usr/bin/env bash
# Usage: bash test.sh /path/to/caddy_2.11.9_linux_amd64.tar.gz
# Requires Go 1.25+, OpenSSL, Docker and npm ci in server/community.
# Dependencies are prepared outside the repository. No ports are published.
# Test CA: Let's Encrypt Pebble (MPL-2.0), https://github.com/letsencrypt/pebble
set -euo pipefail
edge=$(cd -- "$(dirname -- "$0")" && pwd -P)
server=$(cd -- "$edge/../../server" && pwd -P)
ws=$server/community/node_modules/ws
[[ -f $ws/index.js ]] || { echo 'Run npm ci in server/community first' >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cp -- "${1:?Pass the Caddy 2.11.9 Linux amd64 release archive}" "$tmp/caddy.tar.gz"
version=v2.10.3
export GOPROXY=https://proxy.golang.org
go mod download -json "github.com/letsencrypt/pebble/v2@$version" > "$tmp/pebble.json"
grep -Fq '"Sum": "h1:Zg/Rq9T8FvNMvfLvi3k+dXmrwgDnG9neRpeaJY2hwVM="' "$tmp/pebble.json"
(
    cd "$(go env GOMODCACHE)/github.com/letsencrypt/pebble/v2@$version"
    GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o "$tmp/pebble" ./cmd/pebble
)
openssl req -new -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -addext 'subjectAltName=IP:127.0.0.1' -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>"$tmp/openssl.log" \
    || { cat "$tmp/openssl.log" >&2; exit 1; }
node=node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
oc9=opencloudos/opencloudos9-init@sha256:5bf1d26de122fc2a98a779f3cd2201f19c197d230caf48108aa15618fa1f592e
for image in "$node" "$oc9"; do
    docker image inspect "$image" >/dev/null 2>&1 || docker pull --platform linux/amd64 "$image"
done
docker run --rm --platform linux/amd64 --network none --pull never \
    --entrypoint /bin/cat "$node" /usr/local/bin/node > "$tmp/node"
chmod 0755 "$tmp/node"
docker run --rm --platform linux/amd64 --network none --pull never \
    -v "$edge:/edge:ro" -v "$server:/server:ro" -v "$server/../common:/common:ro" -v "$tmp:/deps:ro" \
    --entrypoint /bin/bash "$oc9" -euc '
        for bad in "256.1.2.3" "one.example:443" "a.example d.example" "https://bad.example"; do
            if bash /edge/install.sh "$bad" /deps/caddy.tar.gz 2>/dev/null; then exit 1; fi
        done
        if bash /edge/install.sh community.example /deps/cert.pem >/dev/null 2>&1; then exit 1; fi
        bash /edge/install.sh 127.0.0.2 /deps/caddy.tar.gz
        systemd-analyze verify /etc/systemd/system/roomcircuit-community-edge.service
        /deps/node /edge/test-edge.cjs
    '
