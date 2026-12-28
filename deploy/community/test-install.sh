#!/usr/bin/env bash
# Test a real extracted package, account, SQLite store and HTTP listener inside
# a disposable Linux container. Stub only the systemd manager and unit analyser.
set -euo pipefail
archive=$(cd -- "$(dirname -- "${1:?Pass the community .tar.gz}")" && pwd)/$(basename -- "$1")
docker run --rm -i --network none --pull=never --mount "type=bind,src=$archive,dst=/fixture.tar.gz,readonly" \
    node:24-bookworm-slim bash -euo pipefail <<'CONTAINER'
mkdir -p /test /run/systemd/system /etc/systemd/system /etc/switch-online /var/lib/switch-online
cd /test
tar xzf /fixture.tar.gz
sha256sum -c --quiet SHA256SUMS
for script in server/community/web/*.js; do node --input-type=module --check <"$script"; done
echo sentinel >/etc/switch-online/relay.env
echo sentinel >/var/lib/switch-online/appointments.json

cat >/usr/local/bin/systemd-analyze <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ $1 == verify ]]
grep -qx 'User=roomcircuit-community' "$2"
grep -qx 'ExecStart=/usr/local/bin/node /opt/roomcircuit-community/current/server/community/server.js' "$2"
MOCK

cat >/usr/local/bin/systemctl <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ $1 == daemon-reload || ${!#} == roomcircuit-community.service ]] || { touch /run/unexpected-unit; exit 1; }
stop() {
    if [[ -f /run/pid ]]; then
        pid=$(cat /run/pid)
        kill "$pid" || true
        for _ in {1..100}; do
            [[ ! -f /proc/$pid/status ]] && break
            grep -q '^State:.*Z' /proc/"$pid"/status && break
            sleep 0.03
        done
        unlink /run/pid
    fi
}
case $1 in
    is-active) [[ -f /run/pid ]] && kill -0 "$(cat /run/pid)" || exit 3 ;;
    is-enabled) [[ -f /run/enabled ]] || exit 1 ;;
    enable) touch /run/enabled ;;
    disable) if [[ -f /run/enabled ]]; then unlink /run/enabled; fi ;;
    daemon-reload) ;;
    show) cat /run/pid ;;
    stop) stop ;;
    restart|start)
        stop
        if [[ $1 == restart && -f /run/fail ]]; then exit 1; fi
        cd /opt/roomcircuit-community/current/server/community
        set -a
        source /etc/roomcircuit-community/community.env
        set +a
        setpriv --reuid=roomcircuit-community --regid=roomcircuit-community --init-groups \
            /usr/local/bin/node server.js </dev/null >>/run/app.log 2>&1 &
        echo $! >/run/pid ;;
    *) exit 1 ;;
esac
MOCK
chmod 0755 /usr/local/bin/systemctl /usr/local/bin/systemd-analyze
export SWITCH_ONLINE_NODE=/usr/local/bin/node ROOMCIRCUIT_ORIGIN=https://example.org
export ROOMCIRCUIT_COMMUNITY_KEY=$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')
export ROOMCIRCUIT_TRANSLATE_URL=http://127.0.0.1:5108/translate WEB_PUSH_SUBJECT=mailto:ops@example.org
installer=deploy/community/install-systemd.sh
app=/opt/roomcircuit-community
config=/etc/roomcircuit-community/community.env
unit=/etc/systemd/system/roomcircuit-community.service
db=/var/lib/roomcircuit-community/community.sqlite
expect_failure() {
    if bash "$installer" >/run/output 2>&1; then echo 'Unexpected successful install'; exit 1; fi
    grep -q "$1" /run/output || { cat /run/output; exit 1; }
    if grep -qF "$ROOMCIRCUIT_COMMUNITY_KEY" /run/output; then echo 'Key in diagnostics'; exit 1; fi
}
trap 'if [[ -f /run/app.log ]]; then cat /run/app.log; fi' ERR

mkdir -m 0700 /etc/roomcircuit-community
ln -s /etc/switch-online "$app"
expect_failure 'Unsafe community installation directory'
unlink "$app"
mkdir "$app"
(
    exec 8<"$app"
    flock -n 8
    expect_failure 'already running'
)
ln -s /etc/switch-online/relay.env "$config"
expect_failure 'Unsafe file'
unlink "$config"
ln -s /etc/switch-online/relay.env "$unit"
expect_failure 'Unsafe file'
unlink "$unit"
touch /run/fail
expect_failure 'Restoring previous release'
[[ ! -e $unit && ! -L $app/current && ! -e /run/enabled ]]
unlink /run/fail
bash "$installer"
before=$(readlink "$app/current")
[[ -f /run/enabled && -f $db && -f $before/server/community/server.js ]]
[[ $(stat -c %a:%U "$config") == 600:root ]]
[[ $(stat -c %a:%U "$db") == 600:roomcircuit-community ]]
[[ $(stat -c %a:%U "$before") == 755:root ]]
sha256sum "$unit" "$config" >/run/original
# Verify every published static resource as served through the configured Host.
node - "$before/server/community/web" <<'JS'
const fs = require('node:fs');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = process.argv[2];
for (const file of ['', ...fs.readdirSync(root)]) {
    http.get('http://127.0.0.1:11465/' + file, { headers: { Host: 'example.org' } }, res => {
        assert.equal(res.statusCode, 200, 'Missing HTTP asset: ' + file);
        const chunks = [];
        res.on('data', b => chunks.push(b));
        res.on('end', () => assert.deepEqual(Buffer.concat(chunks), fs.readFileSync(root + '/' + (file || 'index.html'))));
    });
}
JS
sqlite() {
    setpriv --reuid=roomcircuit-community --regid=roomcircuit-community --init-groups \
        node -e 'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1]);db.exec(process.argv[2]);db.close()' "$db" "$1"
}
sqlite 'CREATE TABLE fixture (id INTEGER PRIMARY KEY); INSERT INTO fixture VALUES (1)'
# Re-running from a retained release must preserve the config and the release ID.
ROOMCIRCUIT_COMMUNITY_KEY=ignore bash "$before/$installer"
[[ $(readlink "$app/current") == "$before" ]]
sha256sum -c --quiet /run/original

echo '/* upgrade */' >>server/community/web/index.html
expect_failure 'Checksum mismatch'
sha256sum server/community/web/index.html >/run/replacement
sed -i '/  server\/community\/web\/index.html$/d' SHA256SUMS
cat /run/replacement >>SHA256SUMS
touch /run/fail
expect_failure 'Restoring previous release'
unlink /run/fail
[[ $(readlink "$app/current") == "$before" ]]
sha256sum -c --quiet /run/original
node -e 'fetch("http://127.0.0.1:11465/healthz").then(r=>r.json()).then(j=>{if (!j.ok) process.exit(1)})'
bash "$installer"
upgraded=$(readlink "$app/current")
[[ $upgraded != "$before" && -d $before ]]
# A process with a good health response and a second listener must still fail.
echo "require('node:net').createServer().listen(11467,'0.0.0.0')" >>server/community/server.js
sed -i '/  server\/community\/server.js$/d' SHA256SUMS
sha256sum server/community/server.js >>SHA256SUMS
expect_failure 'must listen only'
[[ $(readlink "$app/current") == "$upgraded" ]]
bash "$before/$installer"
[[ $(readlink "$app/current") == "$before" ]]
sqlite 'CREATE TABLE fixture_assert (id INTEGER CHECK(id=1)); INSERT INTO fixture_assert SELECT COUNT(*) FROM fixture'
[[ ! -e /run/unexpected-unit ]]
grep -qx sentinel /etc/switch-online/relay.env
grep -qx sentinel /var/lib/switch-online/appointments.json
systemctl stop roomcircuit-community.service
echo 'Offline installation, independent account and listener, upgrade and rollback passed.'
CONTAINER
