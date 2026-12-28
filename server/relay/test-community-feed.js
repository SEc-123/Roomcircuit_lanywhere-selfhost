'use strict';

// Real control/HTTP listeners, with every upstream replaced by a loopback fixture.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const dgram = require('node:dgram');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ConsolePeer, networkInfo, u64, until } = require('./test-public-e2e');
const { createCommunity } = require('./appointments-http');
const locator = require('./node-locator');

const KEY = randomBytes(32).toString('hex'), AUTH = { Authorization: 'Bearer ' + KEY };
const LOOPBACK = '127.0.0.1', ROUTE = '/api/appointments/community';
const GAME = 0x0100a3d008c5c000n, APP = 0x01008f6008c5e000n, RAW = 0xffffffffffffffffn;
const HEX_GAME = '0100a3d008c5c000', HEX_APP = '01008f6008c5e000';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function launch(t, { key = KEY, origin = '', providers = [], regional, custom, direct = true, lanplayPort } = {}) {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-community-'));
    const listener = net.createServer();
    listener.listen(0, LOOPBACK);
    await once(listener, 'listening');
    const web = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const entry = path.join(state, 'fixture.cjs');
    assert(providers.every(provider => provider.host === LOOPBACK));
    let localRealm = '';
    if (lanplayPort) {
        const childFile = path.join(state, 'realm.cjs');
        const override = `require.cache[${JSON.stringify(require.resolve('./lanplay-providers'))}] =
            { exports: [{ id: 'lanplay-nl', host: '127.0.0.1', port: ${lanplayPort}, allowPrivate: true }] };`;
        await fs.writeFile(childFile, `${override}
            if (process.env.ROOMCIRCUIT_COMMUNITY_KEY) throw Error('unexpected inherited credential');
            require(${JSON.stringify(require.resolve('./server'))});`);
        localRealm = `${override}
            const realms = require(${JSON.stringify(require.resolve('./lanplay-realms'))});
            const create = realms.create;
            realms.create = opts => create({ ...opts, serverFile: ${JSON.stringify(childFile)} });`;
    }
    await fs.writeFile(entry, `
        ${localRealm}
        const gateway = require(${JSON.stringify(require.resolve('./upstream-gateway'))});
        gateway.PUBLIC_PROVIDERS = ${JSON.stringify(providers)};
        require(${JSON.stringify(require.resolve('./server'))});
    `);
    const env = {
        LANYWHERE_STATE_DIR: state, LANYWHERE_PUBLIC_PORT: '0', LANYWHERE_STATS_PORT: '0',
        LANYWHERE_SHUTDOWN_GRACE_MS: '0', LANYWHERE_CONTROL_BIND_ADDRESS: LOOPBACK,
        LANYWHERE_UDP_BIND_ADDRESS: LOOPBACK, LANYWHERE_UPSTREAM_BIND_ADDRESS: LOOPBACK,
        LANYWHERE_ENABLE_PUBLIC_UPSTREAM: providers.length ? '1' : '0',
        LANYWHERE_ENABLE_COMMUNITY_DIRECT: direct ? '1' : '0', LANYWHERE_ENABLE_LANPLAY_UPSTREAM: lanplayPort ? '1' : '0',
        LANYWHERE_LANPLAY_PROVIDERS: 'lanplay-nl',
        ROOMCIRCUIT_WEB_BIND: LOOPBACK, ROOMCIRCUIT_WEB_PORT: String(web),
        ROOMCIRCUIT_WEB_ORIGIN: origin, ROOMCIRCUIT_COMMUNITY_KEY: key,
    };
    if (regional) env.LANYWHERE_EU_RELAY = LOOPBACK + ':' + regional;
    if (custom) {
        env.ROOMCIRCUIT_CUSTOM_NODES = path.join(state, 'nodes.json');
        await fs.writeFile(env.ROOMCIRCUIT_CUSTOM_NODES, JSON.stringify({ version: 1, nodes: custom }));
    }
    const child = spawn(process.execPath, [entry, '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit'), peers = [];
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes; });
    t.after(async () => {
        for (const peer of peers) peer.close();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        await fs.rm(state, { recursive: true, force: true });
        assert(!output.includes(KEY));
    });
    const port = await until(() => {
        if (child.exitCode !== null) throw Error(output);
        return output.includes('/appointments/') && Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'web and control listeners');
    const base = 'http://' + LOOPBACK + ':' + web;
    async function peer(name) {
        const value = new ConsolePeer(name, port);
        peers.push(value);
        await value.open({ udp: false });
        return value;
    }
    async function read() {
        const result = await fetch(base + ROUTE, { headers: AUTH });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('cache-control'), 'no-store');
        assert.equal(result.headers.get('access-control-allow-origin'), null);
        return result.json();
    }
    return { base, peer, read };
}

async function nativeRows(peer, mask) {
    const request = Buffer.alloc(20);
    request.writeUInt32LE(mask, 16);
    const rows = [];
    do {
        peer.send(0x3a, request);
        const page = await peer.frame(0xba);
        assert.equal(page[11], 0);
        assert.equal(page.length, 16 + 424 * page[8]);
        for (let i = 0; i < page[8]; i++) rows.push(page.subarray(16 + i * 424, 16 + (i + 1) * 424));
        request.writeUInt32LE(page.readUInt32LE(4));
        request.writeUInt32LE(page.readUInt32LE(), 4);
    } while (request.readUInt32LE() !== 0xffffffff);
    return rows;
}

function verifyNativeTarget(room, rows) {
    const target = room.target;
    const native = rows.filter(row => row.readUInt32LE(336) === room.nodeId &&
        row.toString('ascii', 0, 6) === target.code && row.readBigUInt64LE(8) === BigInt('0x' + target.game));
    assert.equal(native.length, 1);
    assert.equal(native[0].readUInt32LE(340), target.flags);
    assert.equal(sha256(native[0].subarray(344, 408)), target.locatorHash);
}

test('feed is optional, private, bodyless and independent of public origin trust', async t => {
    assert.throws(() => createCommunity({ bind: '0.0.0.0', key: KEY }), /loopback/);
    assert.throws(() => createCommunity({ bind: LOOPBACK, key: 'short' }), /private key/);
    const off = await launch(t, { key: '' });
    assert.equal((await fetch(off.base + ROUTE, { headers: AUTH })).status, 404);
    const { base, read } = await launch(t, { origin: 'https://public.invalid' });
    for (const headers of [{}, { Authorization: 'Bearer ' + '0'.repeat(64) },
        { ...AUTH, Origin: base }, { ...AUTH, 'Sec-Fetch-Site': 'same-origin' },
        { ...AUTH, 'X-Real-IP': LOOPBACK }, { ...AUTH, 'X-Forwarded-For': LOOPBACK },
        { ...AUTH, Forwarded: 'for=127.0.0.1' }, { ...AUTH, Referer: base }]) {
        const answer = await fetch(base + ROUTE, { headers });
        assert.equal(answer.status, 403);
        assert.equal((await answer.json()).error, 'forbidden');
    }
    const request = http.get(base + ROUTE, { headers: { ...AUTH, Host: 'public.invalid' } });
    const [response] = await once(request, 'response');
    assert.equal(response.statusCode, 403);
    response.resume();
    const withBody = http.request(base + ROUTE, { headers: { ...AUTH, 'Content-Length': 1 } });
    withBody.end('x');
    const [rejected] = await once(withBody, 'response');
    assert.equal(rejected.statusCode, 400);
    rejected.resume();
    for (const method of ['POST', 'HEAD', 'OPTIONS']) {
        const result = await fetch(base + ROUTE, { method, headers: AUTH });
        assert.equal(result.status, 405);
        assert.equal(result.headers.get('allow'), 'GET');
    }
    const first = await read();
    assert.match(first.generation, /^[0-9a-f]{32}$/);
    assert.equal((await read()).generation, first.generation);
    assert.deepEqual(first.rooms, []);
    assert.deepEqual(first.events, []);
    assert.equal(first.refreshing, false);
});

async function access(host, operation, password) {
    const body = Buffer.alloc(48);
    body.write(host.code);
    body[6] = operation;
    body[7] = password.length;
    body.writeUInt32LE(host.token, 8);
    body.writeBigUInt64LE(GAME, 16);
    body.write(password, 24);
    host.send(0x27, body);
    assert.equal((await host.frame(0xa7)).readUInt32LE(), 0);
}

test('fresh self sessions, titles, full seats, protected rooms and appointments over HTTP and TCP', async t => {
    const { base, peer, read } = await launch(t);
    const host = await peer('Local Host'), viewer = await peer('Viewer');
    const privateHost = await peer('Private Player');
    await privateHost.create(0n);
    await host.create(GAME);
    assert.deepEqual((await read()).rooms, [], 'no private or unpublished room');
    const identity = randomBytes(16).toString('hex');
    const starts = Math.floor(Date.now() / 1000) + 60;
    async function post(action, data) {
        const reply = await fetch(base + '/api/appointments', { method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base },
            body: JSON.stringify({ action, identity, ...data }) });
        assert.equal(reply.status, 200);
        return reply.json();
    }
    let event;
    for (let i = 0; i < 8; i++)
        event = (await post('create', { game: HEX_GAME, app: HEX_APP, starts: starts + i })).created;
    await post('ready', { id: event.id });
    const declaration = Buffer.alloc(272);
    declaration.writeBigUInt64LE(APP);
    declaration.writeBigUInt64LE(APP, 8);
    declaration.write('Declared edition', 16);
    declaration.write('房主声明的版本', 144);
    host.send(0x21, declaration);
    const info = networkInfo([host], 4, GAME);
    info.fill(0xab, 16, 32);
    await host.publish(Buffer.concat([info, u64(BigInt(event.id))]));
    const version = Buffer.alloc(16);
    version.write('v1.2.3');
    host.send(0x3b, u64(APP), info.subarray(0, 32), version);
    await host.barrier();
    const first = await read();
    assert.equal(first.events.length, 8, 'all pages');
    assert.deepEqual(first.events[7], { id: event.id, starts: starts + 7, game: HEX_GAME, app: HEX_APP, interested: 1 });
    assert.equal(first.rooms.length, 1);
    const { id, target, ...fields } = first.rooms[0];
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.deepEqual(fields, {
        game: HEX_GAME, app: HEX_APP, program: HEX_APP, zh: '房主声明的版本', en: 'Declared edition',
        host: 'Local Host', players: 1, max: 4, joinable: true, version: 'v1.2.3',
        nodeId: 0, nodeZh: '自有网络', nodeEn: 'My server', country: 'CN', region: 'China',
        crossplay: true, appointmentId: event.id,
    });
    assert.equal(target.provider, 'self');
    assert.equal(target.code, host.code);
    verifyNativeTarget(first.rooms[0], await nativeRows(viewer, 1));
    const serialized = JSON.stringify(first);
    for (const secret of [KEY, identity, privateHost.code, 'Private Player', 'Raw console name', 'ab'.repeat(16)])
        assert(!serialized.includes(secret));
    assert(!JSON.stringify(fields).includes(host.code));
    assert(!/token|credential|password|identity|salt|creationBudget|lease/i.test(serialized));
    const changed = Buffer.from(declaration);
    changed.writeBigUInt64LE(APP + 0x1000n, 8);
    host.send(0x21, changed);
    await host.barrier();
    assert.equal((await read()).rooms[0].appointmentId, event.id, 'metadata cannot undo an explicit appointment binding');
    host.send(0x21, declaration);
    await host.barrier();
    info[0x66] = 1;
    await host.publish(info);
    const full = (await read()).rooms[0];
    assert.equal(full.id, id);
    assert.equal(full.joinable, false);
    assert.equal(full.target, null);
    info[0x66] = 4;
    await host.publish(info);
    assert.equal((await read()).rooms[0].id, id);
    for (const mode of [2, 3]) {
        await access(host, mode, 'private-pass');
        const hidden = await read();
        assert.deepEqual(hidden.rooms, []);
        assert(!JSON.stringify(hidden).includes('private-pass'));
    }
    await access(host, 2, '');
    const reopened = (await read()).rooms[0];
    assert.notEqual(reopened.id, id, 'private interval ends the previous public conversation');
    await access(host, 3, 'short-interval');
    await access(host, 2, '');
    const afterPrivate = (await read()).rooms[0];
    assert.notEqual(afterPrivate.id, reopened.id, 'privacy transitions between reads invalidate the old link');
    info[16]++;
    await host.publish(info);
    const replacement = (await read()).rooms[0];
    assert.notEqual(replacement.id, afterPrivate.id);
    assert.equal(replacement.appointmentId, null);
    assert.equal(replacement.version, '');
    for (const policy of [1, 2, 3]) {
        info[0x62] = policy;
        await host.publish(info);
        assert.deepEqual((await read()).rooms, []);
    }
    await host.publish();
    assert.deepEqual((await read()).rooms, []);
});

function summary(code, name, { game = GAME, mode = 0, full = false } = {}) {
    const data = Buffer.alloc(336);
    data.write(code);
    data.writeBigUInt64LE(game, 8);
    data[32] = full ? 4 : 1;
    data[33] = 4;
    data[35] = mode;
    data.write(name, 40);
    return data;
}

function group(code, name, policy) {
    const info = networkInfo([{ ip: 0x0a0d1234 }], 4, GAME);
    info[16] = 1;
    info[0x62] = policy;
    info.fill(0, 0x74, 0x74 + 33);
    info.write(name, 0x74);
    return Buffer.concat([Buffer.from(code), info]);
}

function directRecord(code, name, id, game) {
    const proof = randomBytes(32), key = Buffer.alloc(8);
    const ip = 0x0a0d1234;
    key.writeUInt32LE(id);
    key.writeUInt32LE(ip, 4);
    const info = networkInfo([{ ip }], 4, game);
    createHash('sha256').update(proof).update(key).digest().copy(info, 16, 0, 16);
    const location = locator.create(info, ip, 1, code);
    const row = Buffer.concat([summary(code, name, { game }), location]);
    async function declare(peer, mode, password = '') {
        const body = Buffer.alloc(400);
        body.writeUInt32LE(1);
        key.copy(body, 4);
        location.copy(body, 12, 0, 38);
        body[50] = mode;
        body[51] = password.length;
        body.write(password, 52);
        proof.copy(body, 76);
        body.writeBigUInt64LE(APP, 112);
        body.writeBigUInt64LE(APP, 120);
        body.write('Declared title', 128);
        body.write('直连游戏', 256);
        body.write('v2.4', 384);
        peer.send(0x36, body);
        assert.equal((await peer.frame(0xb6)).readUInt32LE(), 0);
    }
    return { row, declare };
}

async function fixture(t, kind, rows) {
    let queries = 0;
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => sockets.delete(socket));
        function send(type, body) {
            const head = Buffer.alloc(3);
            head.writeUInt16LE(1 + body.length);
            head[2] = type;
            socket.write(Buffer.concat([head, body]));
        }
        let pending = Buffer.alloc(0);
        socket.on('data', bytes => {
            pending = Buffer.concat([pending, bytes]);
            while (pending.length >= 3 && pending.length >= pending.readUInt16LE() + 2) {
                const end = pending.readUInt16LE() + 2;
                const type = pending[2], body = pending.subarray(3, end);
                pending = pending.subarray(end);
                if (type === 0x0b) {
                    const caps = Buffer.alloc(4);
                    caps.writeUInt32LE(kind === 'direct' ? 65536 : 64);
                    send(0x89, caps);
                    continue;
                }
                queries++;
                if (kind === 'legacy') {
                    assert.equal(type, 8);
                    send(0x87, Buffer.concat([Buffer.from([rows.length]), ...rows]));
                    continue;
                }
                assert.equal(type, kind === 'direct' ? 0x35 : 0x22);
                if (kind === 'regional') assert.equal(body[12], 1);
                const offset = body.readUInt32LE(8), page = rows.slice(offset, offset + 6);
                const head = Buffer.alloc(5);
                head.writeUInt32LE(offset + page.length < rows.length ? offset + page.length : 0xffffffff);
                head[4] = page.length;
                send(kind === 'direct' ? 0xb5 : 0xa2, Buffer.concat([head, ...page]));
            }
        });
    });
    server.listen(0, LOOPBACK);
    await once(server, 'listening');
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    });
    const port = server.address().port;
    return {
        port, queries: () => queries,
        provider: id => ({ id, host: LOOPBACK, port, maxConnections: 2, localTransport: true,
            lanplay: kind === 'direct', adapterMetadata: kind === 'legacy', capabilities: kind === 'metadata' ? 64 : 0 }),
    };
}

async function warm(read) {
    return until(async () => {
        const data = await read();
        return !data.refreshing && data;
    }, 'community source refresh');
}

test('shared, LAN Play, gateway, custom and regional sources match exact native wire routes', async t => {
    const shared = await fixture(t, 'legacy', [group('ABC234', 'Public Legacy', 0), group('ABC235', 'Guest Only', 2)]);
    const direct = directRecord('ABC234', 'Standard Host', 2, RAW);
    const standard = await fixture(t, 'direct', [direct.row]);
    const gateway = await fixture(t, 'metadata', [
        summary('ABC234', 'Via Gateway'), summary('ABC235', 'Locked Remote', { mode: 2 }),
        summary('ABC236', 'Shared Remote', { mode: 1 }), summary('ABC237', 'Full Remote', { full: true }),
    ]);
    const dynamic = await fixture(t, 'direct', [directRecord('ABC234', 'Custom Host', 13, GAME).row]);
    const regional = await fixture(t, 'regional', [
        summary('ABC234', 'Europe Host'), summary('ABC235', 'Hidden EU', { mode: 2 }),
        summary('ABC236', 'Shared EU', { mode: 1 }), summary('ABC237', 'Full EU', { full: true }),
    ]);
    const fixtures = [shared, standard, gateway, dynamic, regional];
    const { base, peer, read } = await launch(t, {
        providers: [shared.provider('lanywhere-public'), standard.provider('lanplay-nl'), gateway.provider('lanplay-br'),
            // A synthetic direct pin, never used to open a socket. Every transport above binds to loopback.
            { ...dynamic.provider('custom-13'), upstreamAddress: '11.22.33.44' }],
        regional: regional.port,
        custom: [
            { id: 13, name: 'Fixture', host: 'custom.invalid', port: 11451, region: 0, regionLabel: 'China', enabled: true },
            { id: 14, name: 'Disabled', host: 'inactive.invalid', port: 11451, region: 1, enabled: false },
        ],
    });
    await fetch(base + '/api/appointments/options');
    assert.equal((await fetch(base + ROUTE)).status, 403);
    assert(fixtures.every(source => !source.queries()), 'no unauthenticated refresh');
    const cold = await read();
    assert.equal(cold.refreshing, true);
    assert.equal(cold.available, 1);
    assert.equal(cold.total, 6);
    const warmFeed = await warm(read);
    assert.equal(warmFeed.available, 6);
    assert.equal(warmFeed.total, 6);
    assert.equal(warmFeed.rooms.length, 7);
    assert.equal(new Set(warmFeed.rooms.map(room => room.id)).size, 7, 'same code across networks must not collide');
    const publicRooms = warmFeed.rooms.map(({ target, ...room }) => room);
    assert(!/ABC23|Locked|Guest Only|Shared|Hidden|11\.22\.33\.44|127\.0\.0\.1|custom\.invalid|locator|endpoint|latency/i.test(JSON.stringify(publicRooms)));
    for (const room of warmFeed.rooms.filter(room => !room.joinable)) {
        assert.equal(room.players, room.max);
        assert.equal(room.target, null);
    }
    const targets = warmFeed.rooms.filter(room => room.joinable);
    assert.deepEqual(targets.map(room => [room.nodeId, room.target.provider, room.target.flags]), [
        [1, 'relay-community', 1], [2, 'lanplay-nl', 1], [3, 'lanplay-br', 2], [13, 'custom-13', 1], [24, 'relay-eu', 1],
    ]);
    assert.deepEqual(targets.map(room => room.region), ['unknown', 'europe', 'americas', 'China', 'europe']);
    assert.equal(targets.at(-1).target.locatorHash, '');
    const viewer = await peer('Fixture');
    const native = await nativeRows(viewer, (1 << 1) | (1 << 2) | (1 << 3) | (1 << 13));
    for (const room of targets.filter(room => room.nodeId !== 24)) verifyNativeTarget(room, native);
    assert(native.find(row => row.toString('ascii', 40, 53) === 'Locked Remote')?.[35] === 0,
        'native compatibility flags unchanged while restricted sources stay off the sidecar');
    const inFeed = async () => (await read()).rooms.find(room => room.nodeId === 2);
    const first = await inFeed();
    assert.equal(first.game, 'ffffffffffffffff');
    await direct.declare(viewer, 0);
    const annotated = await inFeed();
    assert.equal(annotated.id, first.id);
    assert.equal(annotated.version, 'v2.4');
    assert.equal(annotated.app, HEX_APP);
    assert.equal(annotated.zh, '直连游戏');
    assert.equal(annotated.target.game, 'ffffffffffffffff');
    await direct.declare(viewer, 1, 'fixture-secret');
    assert.equal(await inFeed(), undefined);
    assert(!JSON.stringify(await read()).includes('fixture-secret'));
    await direct.declare(viewer, 2);
    assert.equal(await inFeed(), undefined);
    await direct.declare(viewer, 0);
    assert.notEqual((await inFeed()).id, first.id);
    assert(fixtures.every(source => source.queries() === 1), 'all readers share the same bounded refresh');
});

test('community provider can also use its real gateway route without a direct endpoint', async t => {
    const shared = await fixture(t, 'legacy', [group('ABC234', 'Gateway', 0)]);
    const { peer, read } = await launch(t, { providers: [shared.provider('lanywhere-public')], direct: false });
    const { rooms } = await warm(read);
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].target.provider, 'lanywhere-public');
    assert.equal(rooms[0].target.flags, 2);
    verifyNativeTarget(rooms[0], await nativeRows(await peer('Observer'), 2));
});

test('a real LAN Play child exposes full public hosts only to the feed and hides guest lists', { timeout: 15000 }, async t => {
    const { Emu } = require('./lanplay-probe-peer');
    const listener = dgram.createSocket('udp4'), clients = new Set();
    listener.on('message', (data, remote) => {
        assert.equal(remote.address, LOOPBACK);
        clients.add(remote.port);
        if (data[0] === 2) return listener.send(data.subarray(0, 4), remote.port, LOOPBACK);
        if (data[0] !== 1) return;
        for (const port of clients) if (port !== remote.port) listener.send(data, port, LOOPBACK);
    });
    listener.bind(0, LOOPBACK);
    await once(listener, 'listening');
    t.after(() => listener.close());
    const port = listener.address().port;
    for (const [index, name] of ['Available', 'At Capacity', 'Guest List'].entries()) {
        const host = new Emu(0x0a0d1122 + index, name, { host: LOOPBACK, port }, GAME);
        await host.start();
        t.after(() => host.close());
        host.host();
        host.hosting[16] = 1 + index;
        host.hosting[0x66] = index === 1 ? 1 : 4;
        host.hosting[0x62] = index === 2 ? 2 : 0;
    }
    const { peer, read } = await launch(t, { lanplayPort: port });
    const data = await warm(read);
    assert.equal(data.available, 2);
    assert.deepEqual(data.rooms.map(room => room.host).sort(), ['At Capacity', 'Available']);
    const full = data.rooms.find(room => room.host === 'At Capacity');
    assert.equal(full.joinable, false);
    assert.equal(full.target, null);
    const viewer = await peer('Native');
    const rows = await nativeRows(viewer, 1 << 2);
    assert.equal(rows.length, 2);
    assert(rows.every(row => row[32] < row[33] && !row[35]));
    verifyNativeTarget(data.rooms.find(room => room.host === 'Available'), rows);
    viewer.send(0x28, Buffer.alloc(8));
    const legacy = await viewer.frame(0xa8);
    assert.equal(legacy[8], 2);
    assert(!legacy.includes(Buffer.from('At Capacity')));
});

test('direct access survives a title lease and refresh, and stale or ambiguous locators fail closed', async t => {
    const { nodes } = require('./node-catalog');
    const providerIds = [nodes[2].provider];
    const direct = directRecord('ABC234', 'Host', 2, GAME);
    const item = direct.row.subarray(0, 336);
    item.nodeLocator = direct.row.subarray(336);
    let supplied = [item], time = 0;
    const now = () => time;
    const lobby = require('./unified-lobby').create({ providerIds, selfRows: () => [], now,
        queryProvider: async () => supplied });
    const directory = require('./node-directory').create({ source: lobby.nodeSources, providerIds, now });
    t.after(() => { directory.shutdown(); lobby.shutdown(); });
    const customLobby = { communitySources: () => ({ sources: new Map(), refreshing: false }) };
    const snapshot = require('./community-feed').create({
        nodes, providerIds, lobby, customLobby, directory, selfRows: () => [], events: () => [],
    });
    const read = () => snapshot(Math.floor(now() / 1000));
    const peer = {
        send(type, data) {
            assert.equal(type, 0x36);
            this.reply = directory.exchangeMetadata(data, LOOPBACK);
        },
        frame() { return this.reply; },
    };
    const first = (await warm(read)).rooms[0];
    await direct.declare(peer, 2);
    time = 46_000;
    assert.equal(read().rooms.length, 0, 'expired title must not undo a privacy decision');
    assert.equal((await warm(read)).rooms.length, 0, 'same live locator after a provider refresh');
    await direct.declare(peer, 0);
    const visible = read().rooms[0];
    assert.notEqual(visible.id, first.id);
    await direct.declare(peer, 2);
    await direct.declare(peer, 0);
    const original = read().rooms[0];
    assert.notEqual(original.id, visible.id, 'private interval between reads');
    const duplicate = Buffer.from(item);
    duplicate.write('ABC235');
    duplicate.nodeLocator = Buffer.from(item.nodeLocator);
    duplicate.nodeLocator.write('ABC235', 44);
    supplied = [duplicate];
    time += 26_000;
    const recycled = (await warm(read)).rooms[0];
    assert.equal(recycled.id, original.id, 'same remote session on a recycled discovery child');
    assert.equal(recycled.target.code, 'ABC235');
    assert.notEqual(recycled.target.locatorHash, original.target.locatorHash);
    supplied = [item, duplicate];
    time += 26_000;
    assert.deepEqual((await warm(read)).rooms, []);
    supplied = [item];
    time += 26_000;
    assert.equal((await warm(read)).rooms.length, 1);
    supplied = null;
    time += 76_000;
    const expired = read();
    assert.equal(expired.available, 1);
    assert.deepEqual(expired.rooms, []);
    const failed = await warm(read);
    assert.equal(failed.available, 1);
    assert.deepEqual(failed.rooms, []);
});

test('bulk event projection covers 2048 appointments and filters expired events and leases', async t => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-community-events-'));
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    const filename = path.join(folder, 'appointments.json');
    const events = Array.from({ length: 2048 }, (_, i) => ({
        id: String(2048 - i), game: String(i + 1), app: '0', starts: '1000001',
    }));
    await fs.writeFile(filename, JSON.stringify({ version: 2, events }));
    let now = 1000000;
    const store = require('./appointments').create({ filename, now: () => now });
    assert.equal(store.communityEvents(now).length, 2048);
    const ready = Buffer.alloc(56);
    ready[0] = 3;
    ready.fill(17, 8, 24);
    ready.writeBigUInt64LE(1n, 24);
    assert.equal((await store.handle(ready)).readUInt32LE(), 0);
    assert.deepEqual(store.communityEvents(now)[0], {
        id: '1', starts: 1000001, game: '0000000000000800', app: '0000000000000000', interested: 1,
    });
    now += 300;
    assert.equal(store.communityEvents(now)[0].interested, 0);
    now = 1000001 + 7200;
    assert.deepEqual(store.communityEvents(now), []);
    await fs.writeFile(filename, 'invalid');
    assert.equal(require('./appointments').create({ filename }).communityEvents(now), null);
});
