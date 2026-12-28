// Run only in test.sh's disposable container with --network none.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const { setTimeout: delay } = require('node:timers/promises');
const tls = require('node:tls');
const { WebSocket, WebSocketServer } = require('/server/community/node_modules/ws');

const caddy = '/usr/local/libexec/roomcircuit-community-edge/caddy';
const cfg = '/etc/roomcircuit-community-edge/Caddyfile';
const acme = 'https://acme-v02.api.letsencrypt.org/directory';
const host = '127.0.0.2';
const env = { ...process.env, RC_COMMUNITY_HOST: host };
const local = readFileSync(cfg, 'utf8').replace('dir ' + acme,
    'dir https://127.0.0.1:14000/dir\n\t\t\ttrusted_roots /deps/cert.pem');
assert(!local.includes('letsencrypt.org'));
const preview = JSON.parse(execFileSync(caddy, ['adapt', '--config', cfg], {env}));
const { srv0 } = preview.apps.http.servers;
assert.deepEqual(srv0.listen, [':443']);
assert.deepEqual(srv0.protocols, ['h1', 'h2']);
assert(srv0.automatic_https.disable_redirects && preview.admin.disabled);
assert.deepEqual(preview.apps.tls.automation.policies, [{subjects: [host], issuers: [
    {module: 'acme', ca: acme, profile: 'shortlived', challenges: {http: {disabled: true}}}
]}]);
execFileSync(caddy, ['validate', '--config', cfg], {env: {...env, RC_COMMUNITY_HOST: 'community.example'}});

async function until(fn, timeout = 12000) {
    const end = Date.now() + timeout;
    let error;
    do {
        try { return await fn(); } catch (err) { error = err; }
        await delay(100);
    } while (Date.now() < end);
    throw error;
}

let log = '';
function start(command, args, env) {
    const child = spawn(command, args, {env});
    for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { log += b; });
    return child;
}
async function stop(proc) {
    const closed = once(proc, 'close');
    assert(proc.kill('SIGTERM'));
    await closed;
}

let ca;
function request(path, method = 'GET', headers = {}, body = '') {
    return new Promise((resolve, reject) => {
        // The client reaches a different local address, as with destination NAT.
        const req = https.request({
            hostname: '127.0.0.1', servername: '', agent: false, ca, maxVersion: 'TLSv1.2',
            checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
            path, method, headers: {Host: host, ...headers}, timeout: 3000,
        }, async res => {
            const cert = res.socket.getPeerCertificate();
            let text = '';
            for await (const chunk of res) text += chunk;
            resolve({cert, status: res.statusCode, headers: res.headers, text});
        });
        req.on('timeout', () => req.destroy(Error('request timeout'))).on('error', reject);
        req.end(body);
    });
}

const seen = [];
const backend = http.createServer(async (req, res) => {
    seen.push(req);
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = req.url.startsWith('/api/switch/') ? 'state=empty\n' : body || req.url;
    res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(data)});
    res.end(data);
});
new WebSocketServer({server: backend, path: '/socket'}).on('connection', (socket, req) => {
    seen.push(req);
    socket.on('message', data => socket.send(data));
});

const spoof = {'X-Real-IP': '192.0.2.10', 'X-Forwarded-For': '192.0.2.11', Forwarded: 'for=192.0.2.12'};
function checkHeaders() {
    const headers = seen.at(-1).headers;
    assert.equal(headers.host, host);
    assert.equal(headers['x-real-ip'], '127.0.0.1');
    assert.equal(headers['x-forwarded-for'], '127.0.0.1');
    assert.equal(headers['x-forwarded-proto'], 'https');
    assert.equal(headers.forwarded, undefined);
}

async function routes() {
    for (const path of ['/', '/index.html', '/app.js?v=2', '/style.css', '/icon.svg', '/icon-192.png',
        '/app.webmanifest', '/favicon.ico', '/licences.txt', '/api/community/bootstrap']) {
        assert.equal((await request(path)).text, path);
    }
    assert.equal((await request('/index.html', 'HEAD')).status, 200);
    const h2 = http2.connect('https://' + host, {ca, servername:'', minVersion:'TLSv1.3'});
    const stream = h2.request({':path':'/app.js'});
    let script = '';
    for await (const chunk of stream) script += chunk;
    assert.equal(script, '/app.js');
    assert.equal(h2.alpnProtocol, 'h2');
    h2.close();
    assert.equal((await request('/api/community', 'POST', spoof, '{"user":"测试"}')).text, '{"user":"测试"}');
    checkHeaders();
    for (const op of ['pair/start', 'pair/poll', 'pair/confirm', 'pair/cancel', 'inbox', 'accept', 'dismiss', 'unlink']) {
        const res = await request('/api/switch/' + op, 'POST',
            {...spoof, Authorization: 'Bearer fixture', 'Accept-Encoding': 'gzip, br'}, '{}');
        checkHeaders();
        assert.equal(seen.at(-1).headers.authorization, 'Bearer fixture');
        assert.equal(seen.at(-1).headers['accept-encoding'], 'identity');
        assert.equal(res.status, 200);
        assert.equal(res.text, 'state=empty\n');
        assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
        assert.equal(res.headers['content-length'], String(Buffer.byteLength(res.text)));
        assert.equal(res.headers['transfer-encoding'], undefined);
        assert.equal(res.headers['content-encoding'], undefined);
    }
    const count = seen.length;
    for (const path of ['/socket', '/healthz', '/.env', '/admin', '/nested/thing.js', '/files/../app.js',
        '/api/community', '/api/switch/inbox', '/api/community%2Fbootstrap']) {
        assert.equal((await request(path)).status, 404, path);
    }
    for (const path of ['/', '/api/switch/reset', '/api/community/bootstrap']) {
        assert.equal((await request(path, 'POST')).status, 404, path);
    }
    assert.equal((await request('/', 'GET', {Host: 'wrong.example'})).status, 421);
    assert.equal((await request('/', 'GET', {Upgrade:'websocket', Connection:'Upgrade'})).status, 404);
    assert.equal(seen.length, count);
    const ws = new WebSocket('wss://' + host + '/socket', {ca, headers: spoof});
    await once(ws, 'open');
    checkHeaders();
    ws.send('hello');
    assert.equal((await once(ws, 'message'))[0].toString(), 'hello');
    ws.close();
    await once(ws, 'close');
    console.log('PASS static assets, browser API, eight Switch actions, 14 denials, WSS, forwarded headers');
}

async function trial(validity) {
    const accelerated = validity !== 576000;
    log = '';
    writeFileSync('/tmp/pebble.json', JSON.stringify({pebble: {
        listenAddress: '127.0.0.1:14000', managementListenAddress: '127.0.0.1:15000',
        certificate: '/deps/cert.pem', privateKey: '/deps/key.pem',
        httpPort: 80, tlsPort: 443, retryAfter: {authz: 1, order: 1},
        profiles: {default: {validityPeriod: 7776000}, shortlived: {validityPeriod: validity}}
    }}));
    const pebble = start('/deps/pebble', ['-config', '/tmp/pebble.json'], {
        PEBBLE_VA_NOSLEEP: '1', PEBBLE_WFE_NONCEREJECT: '0', PEBBLE_AUTHZREUSE: '0'
    });
    ca = await until(() => new Promise((resolve, reject) => {
        https.get('https://127.0.0.1:15000/roots/0', {ca: readFileSync('/deps/cert.pem'), agent:false},
            async res => { let pem = ''; for await (const chunk of res) pem += chunk; resolve(pem); }
        ).on('error', reject);
    }));
    writeFileSync('/tmp/Caddyfile', accelerated ? local.replace('admin off', 'admin off\n\trenew_interval 1s') : local);
    const run = () => start(caddy, ['run', '--config', '/tmp/Caddyfile'], {...env, XDG_DATA_HOME:'/tmp/data-' + validity});
    let proxy = run();
    const cert = (await until(() => request('/'))).cert;
    assert.equal(cert.subjectaltname, 'IP Address:' + host);
    assert.equal(Date.parse(cert.valid_to) - Date.parse(cert.valid_from), (validity - 1) * 1000);
    assert(log.includes('"challenge_type":"tls-alpn-01"') && log.includes('got renewal info'));
    if (accelerated) {
        const next = await until(async () => {
            const next = (await request('/')).cert;
            assert.notEqual(next.serialNumber, cert.serialNumber);
            return next;
        }, (validity + 5) * 1000);
        assert(Date.parse(next.valid_from) < Date.parse(cert.valid_to));
        assert(log.includes('certificate renewed successfully'));
        assert((log.match(/"challenge_type":"tls-alpn-01"/g) || []).length >= 2);
        console.log('PASS accelerated automatic renewal with fresh TLS-ALPN-01 before previous expiry');
    } else {
        await routes();
        await realCommunity();
        proxy.kill('SIGUSR1');
        await until(() => assert(log.includes('successfully reloaded config from file')));
        assert.equal((await request('/')).cert.serialNumber, cert.serialNumber);
        await stop(proxy);
        proxy = run();
        assert.equal((await until(() => request('/'))).cert.serialNumber, cert.serialNumber);
        assert.equal(log.match(/Issued certificate serial/g).length, 1);
        console.log('PASS 160-hour IP certificate, ACME renewal info, TLS 1.2 without SNI, HTTP/2 TLS 1.3, reload + restart reuse');
    }
    await stop(proxy);
    await stop(pebble);
}

async function main() {
    const port80 = http.createServer().listen(80);
    await once(port80, 'listening');
    await once(backend.listen(11465, '127.0.0.1'), 'listening');
    await trial(576000);
    await trial(30);
    backend.close();
    port80.close();
}

// Keep both the community database and the loopback relay inside this container.
async function realCommunity() {
    const { createCommunity } = require('/server/community/server.js');
    const origin = 'https://' + host;
    const key = 't'.repeat(40);
    let relay;
    const service = createCommunity({background:false, env: {
        ROOMCIRCUIT_COMMUNITY_KEY:key, ROOMCIRCUIT_DB:':memory:', ROOMCIRCUIT_ORIGIN:origin,
        ROOMCIRCUIT_WEB_ORIGIN:origin,
    }});
    await new Promise(done => backend.close(done));
    await service.listen();
    try {
        const browser = {Origin:origin, 'X-RoomCircuit':'1', 'Content-Type':'application/json'};
        const session = await request('/api/community/bootstrap', 'GET', browser);
        assert.equal(session.status, 200);
        const cookies = session.headers['set-cookie'];
        assert(cookies.every(line => line.includes('; Secure') && line.includes('; HttpOnly')));
        browser.Cookie = cookies.map(line => line.split(';')[0]).join('; ');
        browser['X-RC-User'] = JSON.parse(session.text).me.id;
        const ws = new WebSocket('wss://' + host + '/socket', {ca, origin, headers:{Cookie:browser.Cookie}});
        const [welcome] = await once(ws, 'message');
        assert.equal(JSON.parse(welcome).type, 'connected');
        ws.close();
        await once(ws, 'close');

        async function device(op, token, input = {}, status = 200) {
            const headers = {'Content-Type':'application/json', 'Accept-Encoding':'identity'};
            if (token) headers.Authorization = 'Bearer ' + token;
            const res = await request('/api/switch/' + op, 'POST', headers, JSON.stringify(input));
            assert.equal(res.status, status);
            assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8');
            assert.equal(res.headers['content-length'], String(Buffer.byteLength(res.text)));
            assert(!res.headers['content-encoding'] && !res.headers['transfer-encoding']);
            return Object.fromEntries(res.text.trim().split('\n').map(line => line.split('=')));
        }
        const {nonce, secret} = await device('pair/start');
        const claimed = await request('/api/community', 'POST', browser,
            JSON.stringify({action:'device.claim', payload:{nonce}}));
        assert.equal(claimed.status, 200);
        const poll = await device('pair/poll', secret);
        assert.equal(poll.check, JSON.parse(claimed.text).check);
        const linked = await device('pair/confirm', secret, {claim:poll.claim});
        assert.equal(linked.state, 'linked');
        await device('inbox', linked.token, {}, 503);
        relay = start(process.execPath, ['/server/relay/server.js', '--port', '0'], {
            LANYWHERE_STATE_DIR:'/tmp/edge-relay', LANYWHERE_PUBLIC_PORT:'0', LANYWHERE_STATS_PORT:'0',
            LANYWHERE_SHUTDOWN_GRACE_MS:'0', LANYWHERE_CONTROL_BIND_ADDRESS:'127.0.0.1',
            LANYWHERE_UDP_BIND_ADDRESS:'127.0.0.1', LANYWHERE_UPSTREAM_BIND_ADDRESS:'127.0.0.1',
            ROOMCIRCUIT_WEB_PORT:'11464', ROOMCIRCUIT_WEB_BIND:'127.0.0.1',
            ROOMCIRCUIT_WEB_ORIGIN:origin, ROOMCIRCUIT_COMMUNITY_KEY:key
        });
        await until(async () => assert(await service.plans.refresh(true)));
        assert.equal((await device('inbox', linked.token)).state, 'empty');
        assert.equal((await device('unlink', linked.token)).state, 'unlinked');
        await device('inbox', linked.token, {}, 401);
        console.log('PASS community guest cookie, authenticated WSS, pair → claim → confirm → relay outage 503 → inbox → unlink → 401');
    } finally {
        if (relay && relay.exitCode === null) await stop(relay);
        await service.close();
        await once(backend.listen(11465, '127.0.0.1'), 'listening');
    }
}

setTimeout(() => { console.error(log); process.exit(1); }, 90000).unref();
main().catch(err => { console.error(log, err); process.exit(1); });
