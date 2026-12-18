'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { create } = require('./operations');

const token = () => randomBytes(32).toString('base64url');

async function listen(t, options) {
    const server = create({ port: 0, ...options });
    t.after(() => new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
    }));
    await once(server, 'listening');
    const { address, port } = server.address();
    assert.equal(address, '127.0.0.1');
    return port;
}

function request(port, pathname, method = 'GET', headers = {}, body = '') {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers, agent: false }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(data) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(2500, () => req.destroy(new Error('operations response timeout')));
        req.end(body);
    });
}

test('readiness is loopback-only and distinguishes lifecycle states', async (t) => {
    let state = 'booting';
    const port = await listen(t, { status: () => state, drain: () => {} });
    for (const [status, code] of [['booting', 503], ['ready', 200], ['paused', 503], ['draining', 503]]) {
        state = status;
        const result = await request(port, '/api/ready');
        assert.equal(result.status, code);
        assert.deepEqual(result.data, { status });
        assert.equal(result.headers['cache-control'], 'no-store');
    }
    assert.equal((await request(port, '/api/ready', 'GET', { host: `evil.test:${port}` })).status, 403);
    assert.equal((await request(port, '/api/ready', 'POST')).status, 405);
    assert.equal((await request(port, '/api/stats')).status, 404);
});

test('drain rejects browser-origin requests, request bodies, and unauthorized callers', async (t) => {
    const secret = token();
    let state = 'ready', calls = 0;
    const port = await listen(t, { status: () => state, drain: () => { state = 'draining'; calls++; }, token: secret });
    const auth = { authorization: `Bearer ${secret}` };
    assert.equal((await request(port, '/api/drain')).status, 405);
    assert.equal((await request(port, '/api/drain', 'POST')).status, 403);
    assert.equal((await request(port, '/api/drain', 'POST', { authorization: `Bearer ${token()}` })).status, 403);
    assert.equal((await request(port, '/api/drain', 'POST', { ...auth, origin: 'https://evil.test' })).status, 403);
    assert.equal((await request(port, '/api/drain', 'POST', { ...auth, 'content-length': '1' }, 'x')).status, 413);
    assert.equal(calls, 0);
    const result = await request(port, '/api/drain', 'POST', auth);
    assert.equal(result.status, 202);
    assert.deepEqual(result.data, { status: 'draining' });
    assert.equal(calls, 1);
    assert.equal((await request(port, '/api/ready')).status, 503);
});

test('drain stays disabled without a credential and rejects bad startup credentials', async (t) => {
    const port = await listen(t, { status: () => 'ready', drain: () => assert.fail('drain should be disabled') });
    assert.equal((await request(port, '/api/drain', 'POST', { authorization: `Bearer ${token()}` })).status, 403);
    assert.throws(() => create({ port: 0, token: 'short' }), /LANYWHERE_OPS_TOKEN/);
});

test('a game listener never advertises TCP without UDP on the same port', { timeout: 25000 }, async (t) => {
    const dgram = require('node:dgram');
    const { spawn } = require('node:child_process');
    const { mkdtemp, rm } = require('node:fs/promises');
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const { setTimeout: wait } = require('node:timers/promises');
    const dir = await mkdtemp(join(tmpdir(), 'rc-bind-'));
    const blocker = dgram.createSocket('udp4');
    t.after(async () => { blocker.close(); await rm(dir, { recursive: true, force: true }); });
    blocker.bind(0, '127.0.0.1');
    await once(blocker, 'listening');
    const port = blocker.address().port;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LANYWHERE_|ROOMCIRCUIT_)/.test(k)));
    Object.assign(env, {
        LANYWHERE_STATE_DIR: dir, LANYWHERE_STATS_PORT: '0', LANYWHERE_PUBLIC_PORT: '0',
        LANYWHERE_OPS_PORT: '0', LANYWHERE_LANPLAY_PORT: '0', LANYWHERE_ENABLE_PUBLIC_UPSTREAM: '0',
        LANYWHERE_ENABLE_LANPLAY_UPSTREAM: '0', LANYWHERE_ENABLE_COMMUNITY_DIRECT: '0',
        LANYWHERE_CONTROL_BIND_ADDRESS: '127.0.0.1', LANYWHERE_UDP_BIND_ADDRESS: '127.0.0.1',
        LANYWHERE_SHUTDOWN_GRACE_MS: '0'
    });
    for (const dynamic of [false, true]) {
        // Direct the first OS port choice to an occupied UDP port. All binds
        // and the retry in the child still use real kernel sockets.
        const prelude = [
            "const net = require('node:net');",
            'const listen = net.Server.prototype.listen;',
            'net.Server.prototype.listen = function(options, ...args) {',
            '  if (options && options.port === 0) {',
            '    net.Server.prototype.listen = listen;',
            '    options = {...options, port: Number(process.env.TEST_FIRST_PORT)};',
            '  }',
            '  return listen.call(this, options, ...args);',
            '};',
            'require(process.argv[1]);'
        ].join('\n');
        const args = [...(dynamic ? ['-e', prelude] : []), require.resolve('./server'), '--port', dynamic ? '0' : String(port)];
        const child = spawn(process.execPath, args, { env: { ...env, TEST_FIRST_PORT: String(port) } });
        const closed = once(child, 'close');
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes; });
        try {
            for (let n = 0; n < 180 && child.exitCode == null && !output.includes('datos UDP en'); n++) await wait(50);
            if (dynamic) {
                const tcp = Number(output.match(/control TCP en (\d+)/)?.[1]);
                const udp = Number(output.match(/datos UDP en (\d+)/)?.[1]);
                assert(tcp && udp === tcp && tcp !== port, output);
                assert.equal((output.match(/control TCP en/g) || []).length, 1);
            } else {
                assert.equal(child.exitCode, 1, output);
                await closed;
                assert.match(output, /UDP bind failed.*EADDRINUSE/);
                assert.doesNotMatch(output, /control TCP en|datos UDP en/);
            }
        } finally {
            if (child.exitCode == null) child.kill('SIGTERM');
            await closed;
        }
    }
});
