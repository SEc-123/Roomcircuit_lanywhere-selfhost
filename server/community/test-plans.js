'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { ConsolePeer, networkInfo, u64, until } = require('../relay/test-public-e2e');
const { createPlans } = require('./plans');

const LOOPBACK = '127.0.0.1';
const KEY = randomBytes(32).toString('hex');
const GAME = '0100a3d008c5c000', APP = '01008f6008c5e000', LCID = BigInt('0x' + GAME);
const publicOrigin = 'https://room-test.invalid';

function database(file = ':memory:') {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT);
        INSERT OR IGNORE INTO users VALUES ('a', 'Alice'), ('b', 'Bob');`);
    const user = db.prepare('SELECT * FROM users WHERE id = ?');
    return { db, getUser: id => user.get(id) };
}

async function freePort() {
    const server = net.createServer();
    server.listen(0, LOOPBACK);
    await once(server, 'listening');
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function relay(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-plans-'));
    const web = await freePort();
    const child = spawn(process.execPath, [require.resolve('../relay/server'), '--port', '0'], {
        env: { LANYWHERE_STATE_DIR: dir, LANYWHERE_PUBLIC_PORT: '0', LANYWHERE_STATS_PORT: '0',
            LANYWHERE_SHUTDOWN_GRACE_MS: '0', LANYWHERE_CONTROL_BIND_ADDRESS: LOOPBACK,
            LANYWHERE_UDP_BIND_ADDRESS: LOOPBACK, LANYWHERE_UPSTREAM_BIND_ADDRESS: LOOPBACK,
            ROOMCIRCUIT_WEB_PORT: String(web), ROOMCIRCUIT_WEB_BIND: LOOPBACK,
            ROOMCIRCUIT_WEB_ORIGIN: publicOrigin, ROOMCIRCUIT_COMMUNITY_KEY: KEY },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exit = once(child, 'exit');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    t.after(async () => {
        if (child.exitCode === null) child.kill();
        await exit;
        await fs.rm(dir, { force: true, recursive: true });
    });
    const port = await until(() => {
        if (child.exitCode !== null) throw new Error(output);
        return output.includes('/appointments/') && Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'isolated relay');
    return { port, file: path.join(dir, 'community.sqlite'),
        config: { relayUrl: 'http://' + LOOPBACK + ':' + web, relayOrigin: publicOrigin, relayKey: KEY } };
}

async function wire(peer, action, id, starts) {
    const packet = Buffer.alloc(56);
    packet[0] = action;
    packet.fill(0x71, 8, 24);
    if (id) packet.writeBigUInt64LE(BigInt(id), 24);
    if (starts) {
        packet.writeBigUInt64LE(BigInt(starts), 32);
        packet.writeBigUInt64LE(LCID, 40);
        packet.writeBigUInt64LE(LCID, 48);
    }
    peer.send(0x26, packet);
    const reply = await peer.frame(0xa6);
    assert.equal(reply.readUInt32LE(), 0);
    return Array.from({ length: reply.readUInt32LE(4) }, (_, i) => {
        const p = 24 + i * 40;
        return { id: reply.readBigUInt64LE(p).toString(), app: reply.readBigUInt64LE(p + 24),
            interested: reply.readUInt32LE(p + 32), ready: Boolean(reply[p + 36]) };
    });
}

test('durable attendance, per-user readiness and live Switch room selection use one local relay', async t => {
    const { config, file, port } = await relay(t);
    let store = database(file);
    const peer = new ConsolePeer('Local Host', port);
    t.after(() => { peer.close(); store.db.close(); });
    await peer.open({ udp: false });
    let plans = createPlans({ ...config, ...store });
    const event = (id, user = 'a') => plans.snapshot(user).events.find(row => row.id === id);
    assert.equal(plans.snapshot('a').online, false);
    assert.equal(await plans.refresh(), true);
    const { games, now } = plans.snapshot('a');
    const { observations } = require('../../compatibility/title-catalog/lcid-observations.json');
    assert.equal(games.filter(game => game.source === 'verified').length, observations.length);
    assert.deepEqual(games.filter(game => game.source === 'documented').map(({ game, app }) => [game, app]), [
        ['0100152000022000', '0100152000022000'], ['01006f8002326000', '01006f8002326000'],
    ]);
    for (const { appid, lcids } of observations) {
        const choice = games.find(game => game.app === appid.toLowerCase());
        assert.equal(choice.game, lcids[0].toLowerCase());
        assert.match(choice.zh, /\p{Script=Han}/u);
        assert.match(choice.en, /[a-z]/i);
    }
    const payload = { game: GAME, app: APP, starts: now + 600 };
    const { id } = await plans.execute('a', 'plan.create', payload);
    assert.equal((await plans.execute('a', 'plan.create', payload)).id, id);
    assert.deepEqual(event(id), { id, ...payload, zh: '宝可梦 紫', en: 'Pokémon Violet', interested: 0,
        going: true, remind: true, goingCount: 1, ready: false, roomIds: [], myVersion: '', versions: [] });
    assert.equal(event(id, 'b').going, false);
    assert.deepEqual(await wire(peer, 1), [{ id, app: BigInt('0x' + APP), interested: 0, ready: false }]);
    const second = (await wire(peer, 2, null, now + 660)).find(row => row.id !== id).id;
    await wire(peer, 3, id);
    await plans.refresh(true);
    assert.equal(event(second).en, 'Pokémon Scarlet');
    assert.equal(event(id).interested, 1);
    assert.equal(event(id).ready, false);
    await plans.execute('a', 'plan.remind', { id, remind: false });
    await plans.execute('a', 'plan.ready', { id, ready: true });
    assert.equal((await wire(peer, 1))[0].interested, 2);
    assert.equal(event(id).remind, false);
    assert.equal(event(id, 'b').ready, false);
    const identity = () => store.db.prepare('SELECT identity FROM community_plan_identities WHERE user_id = ?').get('a').identity;
    const saved = identity();
    assert.match(saved, /^[a-f0-9]{32}$/);
    store.db.close();
    store = database(file);
    plans = createPlans({ ...config, ...store });
    await plans.refresh();
    assert.equal(identity(), saved);
    assert.equal(event(id).ready, true);
    assert.equal(event(id).remind, false);
    await plans.execute('b', 'plan.ready', { id, ready: true });
    assert.equal(event(id, 'b').going, true);
    assert.equal(event(id, 'b').remind, true);
    assert.equal(event(id).goingCount, 2);
    assert.equal(event(id).interested, 3);
    await Promise.all([false, true].map(ready => plans.execute('a', 'plan.ready', { id: second, ready })));
    assert.equal(event(second).ready, true);
    assert.equal(event(id).ready, false);
    assert.equal(event(id).interested, 2);
    await plans.execute('b', 'plan.going', { id, going: false });
    assert.equal(event(id, 'b').remind, false);
    assert.equal(event(id).goingCount, 1);
    assert.equal((await wire(peer, 1))[0].interested, 1);

    await peer.create(LCID);
    const metadata = Buffer.alloc(272);
    metadata.writeBigUInt64LE(LCID);
    metadata.writeBigUInt64LE(LCID, 8);
    peer.send(0x21, metadata);
    const info = networkInfo([peer], 2, LCID);
    await peer.publish(Buffer.concat([info, u64(BigInt(id))]));
    await plans.refresh(true);
    const room = plans.snapshot('a').rooms[0];
    assert.equal(room.host, peer.name);
    assert.equal(room.en, 'Pokémon Scarlet');
    assert.equal(room.joinable, true);
    assert.equal(Object.hasOwn(room, 'program'), false);
    assert.equal(plans.getRoom(room.id).program, GAME);
    assert.equal(plans.getRoom(room.id).target.code, peer.code);
    assert.deepEqual(event(id).roomIds, [room.id], 'paired title, same exact LCID');
    assert.deepEqual(event(second).roomIds, [], 'binding wins over same-edition match');
    const visible = JSON.stringify(plans.snapshot('a'));
    for (const secret of [KEY, saved, peer.code, 'locatorHash', '"target"', '"provider"', '"generation"'])
        assert(!visible.includes(secret));
    const devices = require('./devices').createDevices({ ...store, getRoom: plans.getRoom });
    const { nonce, secret } = devices.console('pair/start');
    const { claim } = devices.execute('a', 'device.claim', { nonce });
    const { token } = devices.console('pair/confirm', secret, { claim });
    const { device } = devices.execute('a', 'device.status', { claim });
    const send = () => devices.execute('a', 'device.send', { roomId: room.id, deviceId: device.id });
    send();
    const notice = devices.console('inbox', token);
    assert.equal(notice.code, peer.code);
    metadata.writeBigUInt64LE(BigInt('0x' + APP));
    peer.send(0x21, metadata);
    await peer.barrier();
    await plans.refresh(true);
    assert.equal(plans.getRoom(room.id).program, APP);
    assert.throws(() => devices.console('accept', token, { id: notice.id }), { code: 'INVITE_EXPIRED' });
    info[0x66] = 1;
    await peer.publish(info);
    await plans.refresh(true);
    assert.equal(plans.getRoom(room.id).joinable, false);
    assert.throws(send, { code: 'ROOM_UNAVAILABLE' });
    assert.equal(plans.getRoom(room.id).target, null);
    assert.deepEqual(event(id).roomIds, []);
    // A full room and the departure of every web attendee do not own the event.
    await plans.execute('a', 'plan.going', { id, going: false });
    assert.equal(plans.getEvent(id).goingCount, 0);
    for (let i = 0; i < 30; i++) {
        store.db.prepare('INSERT INTO users VALUES (?, ?)').run('u' + i, 'guest ' + i);
        await plans.execute('u' + i, 'plan.going', { id, going: true });
    }
    assert.equal(plans.getEvent(id).goingCount, 30);
    info[0x62] = 1;
    await peer.publish(info);
    await plans.refresh(true);
    assert.equal(plans.getRoom(room.id), null);
    assert.deepEqual(plans.snapshot('a').rooms, []);
    for (let i = 1; i <= 8; i++) {
        const later = await plans.execute('b', 'plan.create', { ...payload, starts: now + 700 + i });
        assert.equal(event(later.id).starts, now + 700 + i);
    }
    assert.equal(plans.snapshot('b').events.length, 10, 'feed covers all Switch wire pages');
    store.db.prepare('DELETE FROM users WHERE id = ?').run('a');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM community_plan_identities WHERE user_id = ?').get('a').n, 0);
    assert.equal(plans.getEvent(id).goingCount, 30);
});

test('real appointment clock boundaries, false ready after restart and stale feed handling', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-plans-clock-'));
    const port = await freePort();
    let time = 1_800_000_000, generation = 'd'.repeat(32), online = true, storage = true;
    const store = require('../relay/appointments').create({
        filename: path.join(dir, 'events.json'), now: () => time, maxPerSource: 2,
    });
    const db = database();
    const room = { id: 'a'.repeat(32), host: 'Guest', game: GAME, app: '0000000000000000', players: 1, max: 8,
        joinable: true, nodeId: 0, target: { game: GAME, code: 'ABC234', nodeId: 0, flags: 1, provider: 'self',
            locatorHash: '0'.repeat(64) }, secret: 'private-flag', code: 'ABC234' };
    const web = require('../relay/appointments-web').create({
        bind: LOOPBACK, port, origin: publicOrigin, store, available: () => online, rateAllowed: () => true, log() {},
        community: { key: KEY, rateAllowed: () => true, snapshot: () => ({
            now: time, rooms: [room, { ...room, id: 'b'.repeat(32), restricted: true },
                { ...room, id: 'c'.repeat(32), passcode: 'secret' }], generation,
            events: storage ? store.communityEvents(time) : null, total: 3, available: 1, refreshing: true,
        }) },
    });
    t.after(async () => { db.db.close(); web.close(); await fs.rm(dir, { force: true, recursive: true }); });
    await web.ready;
    const options = { ...db, relayUrl: 'http://' + LOOPBACK + ':' + port, relayKey: KEY, relayOrigin: publicOrigin,
        now: () => time * 1000 };
    const unauthenticated = createPlans({ ...options, relayKey: 'x'.repeat(64) });
    assert.equal(await unauthenticated.refresh(), false);
    assert.throws(() => createPlans({ ...options, relayUrl: 'http://remote.invalid' }), /loopback/);
    let changes = 0;
    const plans = createPlans({ ...options, onChange: () => changes++ });
    assert(await plans.refresh());
    const details = plans.snapshot(null);
    assert.equal(details.rooms.length, 1);
    assert.equal(details.available, 1);
    assert.equal(details.total, 3);
    assert.equal(details.refreshing, true);
    assert.match(details.rooms[0].en, /Violet.*Scarlet/);
    assert(!/ABC234|private-flag|secret/.test(JSON.stringify(details)));
    time++;
    await plans.refresh(true);
    assert.equal(changes, 1, 'a clock tick does not cause an invalidation');
    const newEvent = (starts, source = '192.0.2.37') =>
        plans.execute('a', 'plan.create', { game: GAME, app: APP, starts }, source);
    const event = id => plans.snapshot('a').events.find(row => row.id === id);
    await assert.rejects(newEvent(time - 1), { code: 'INVALID_START' });
    await assert.rejects(newEvent(time + 604801), { code: 'INVALID_START' });
    assert.ok((await newEvent(time + 604800)).id);
    const starts = time + 1801;
    const { id } = await newEvent(starts);
    await assert.rejects(newEvent(time + 600), { status: 429, code: 'RATE_LIMITED' });
    const otherAddress = await newEvent(time + 600, '2001:db8::14');
    assert.ok(otherAddress.id);
    assert(!/192\.0\.2|2001:db8/.test(JSON.stringify(plans.snapshot('a'))));
    const ready = () => plans.execute('a', 'plan.ready', { id, ready: true });
    assert.deepEqual(event(id).roomIds, []);
    await assert.rejects(ready(), { code: 'READY_TOO_EARLY' });
    time++;
    await ready();
    assert.equal(event(id).ready, true);
    assert.deepEqual(event(id).roomIds, [room.id]);
    time += 299;
    await plans.refresh(true);
    assert.equal(event(id).ready, true);
    time++;
    await plans.refresh(true);
    assert.equal(event(id).ready, false);
    assert.equal(event(id).interested, 0);
    await ready();
    generation = 'e'.repeat(32);
    await plans.refresh(true);
    assert.equal(event(id).interested, 1);
    assert.equal(event(id).ready, false, 'even a matching aggregate count does not prove ownership');
    storage = false;
    await plans.refresh(true);
    assert.equal(plans.snapshot('a').plansAvailable, false);
    assert.equal(plans.getRoom(room.id).joinable, true);
    assert.equal(plans.getEvent(id), null);
    await assert.rejects(ready(), { code: 'RELAY_UNAVAILABLE' });
    storage = true;
    await plans.refresh(true);
    assert.equal(event(id).going, true);
    time += 15;
    assert.equal(plans.snapshot('a').online, false);
    assert.equal(plans.getEvent(id), null);
    assert.equal(plans.getRoom(room.id), null);
    online = false;
    assert.equal(await plans.refresh(true), false);
    assert.deepEqual(plans.snapshot('a').rooms, []);
    online = true;
    time = starts + 7199;
    await plans.refresh(true);
    assert.equal(event(id).remind, true);
    assert.deepEqual(event(id).roomIds, [room.id]);
    time++;
    assert.equal(plans.getEvent(id), null);
    assert.equal(event(id), undefined);
    await assert.rejects(ready(), { code: 'EVENT_NOT_FOUND' });
    await plans.refresh(true);
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM community_plans WHERE event_id = ?').get(id).n, 0);
});

test('validation cannot select an unobserved title, provide relay identity or coerce a plan ID', async t => {
    const store = database();
    t.after(() => store.db.close());
    const plans = createPlans({ ...store, relayKey: '' });
    const payload = { starts: 1_800_000_000, game: GAME, app: APP };
    const submit = data => plans.execute('a', 'plan.create', data);
    for (const data of [null, [], {}, { ...payload, identity: '0'.repeat(32) }, { ...payload, source: '192.0.2.9' },
        { ...payload, game: APP },
        { ...payload, app: '0100000000010000' }, { ...payload, starts: '1800000000' }, { ...payload, starts: NaN }])
        await assert.rejects(submit(data), { status: 400, code: 'INVALID_INPUT' });
    for (const id of ['0', 42, '01', '18446744073709551616', null, {}, ['123']])
        await assert.rejects(plans.execute('a', 'plan.ready', { id, ready: true }), { code: 'INVALID_INPUT' });
    for (const going of [0, null, 'false', undefined])
        await assert.rejects(plans.execute('a', 'plan.going', { id: '1', going }), { code: 'INVALID_INPUT' });
    await assert.rejects(plans.execute('a', 'plan.delete', { id: '1' }), { code: 'UNKNOWN_ACTION' });
    await assert.rejects(plans.execute('unknown', 'plan.create', payload), { code: 'AUTH_REQUIRED' });
    await assert.rejects(submit(payload), { code: 'RELAY_UNAVAILABLE' });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM community_plans').get().n, 0);
});

test('overlapping forced refreshes never return a pre-change invitation', async t => {
    let calls = 0, release;
    const fixture = http.createServer((req, res) => {
        assert.equal(req.url, '/api/appointments/community');
        assert.equal(req.headers.authorization, 'Bearer ' + KEY);
        const id = '18446744073709551615';
        const data = { now: 1_800_000_000, generation: '1'.repeat(32), available: 1, total: 1, rooms: [],
            events: [{ id, starts: 1_800_000_001, game: GAME, app: APP, interested: 0 }] };
        if (++calls === 1) release = () => res.end(JSON.stringify(data));
        else res.end(JSON.stringify({ ...data, events: [] }));
    });
    const store = database();
    t.after(() => { store.db.close(); fixture.close(); fixture.closeAllConnections(); });
    fixture.listen(0, LOOPBACK);
    await once(fixture, 'listening');
    const plans = createPlans({ ...store, relayUrl: 'http://' + LOOPBACK + ':' + fixture.address().port, relayKey: KEY });
    const first = plans.refresh();
    await until(() => release, 'in-flight stale read');
    const forced = Promise.all([plans.refresh(true), plans.refresh(true)]);
    release();
    await first;
    assert.equal(plans.snapshot('a').events[0].id, '18446744073709551615');
    await forced;
    assert.equal(plans.getEvent('18446744073709551615'), null);
    assert.equal(calls, 2);
});

test('documented games and observed pairs remain distinct after a room closes and the database reopens', async t => {
    const { config, file, port } = await relay(t);
    let store = database(file);
    let plans = createPlans({ ...config, ...store });
    const peer = new ConsolePeer('Public reporter', port);
    t.after(() => { peer.close(); store.db.close(); });
    await peer.open({ udp: false });
    // Deliberately synthetic wire pair. There must be no inferred link from
    // a title catalog record alone, even if the two IDs happen to be equal.
    const app = '01006a800016e000', game = '0100000000abc000';
    const starts = Math.floor(Date.now() / 1000) + 180;
    const create = (game, app) => plans.execute('a', 'plan.create', { game, app, starts });
    const observed = () => plans.snapshot(null).games.filter(row => row.source === 'room');
    await plans.refresh();
    for (const id of ['0100152000022000', '01006f8002326000']) {
        const created = await create(id, id);
        assert.equal(plans.getEvent(created.id).game, id);
        assert.equal(plans.getEvent(created.id).app, id);
    }
    await assert.rejects(create(app, app), { code: 'INVALID_INPUT' });
    await assert.rejects(create(game, app), { code: 'INVALID_INPUT' });
    await peer.create(BigInt('0x' + game));
    const info = networkInfo([peer], 4, BigInt('0x' + game));
    async function declare(title, program) {
        const metadata = Buffer.alloc(272);
        metadata.writeBigUInt64LE(BigInt('0x' + program));
        metadata.writeBigUInt64LE(BigInt('0x' + title), 8);
        metadata.write('Untrusted title', 16);
        peer.send(0x21, metadata);
        await peer.publish(info);
        await plans.refresh(true);
    }
    await declare(app, GAME);
    assert.deepEqual(observed(), [], 'program and declared app must agree');
    await declare(APP, APP);
    assert.deepEqual(observed(), [], 'a room cannot remap an existing edition');
    await declare('0100000abcfff000', '0100000abcfff000');
    assert.deepEqual(observed(), [], 'unknown AppIDs cannot add a host-authored title');
    await declare(app, app);
    assert.equal(observed().length, 1);
    assert.match(observed()[0].en, /Super Smash Bros/);
    assert.equal(observed()[0].game, game);
    assert.equal(observed()[0].app, app);
    await peer.publish();
    await plans.refresh(true);
    assert.deepEqual(plans.snapshot(null).rooms, []);
    const recorded = store.db.prepare('SELECT * FROM community_room_games').all();
    assert.deepEqual(Object.keys(recorded[0]).sort(), ['app', 'game', 'seen_day']);
    assert.equal(recorded.length, 1);
    store.db.close();
    store = database(file);
    plans = createPlans({ ...config, ...store });
    assert.equal(observed()[0].game, game);
    const { id } = await create(game, app);
    assert.equal(plans.getEvent(id).app, app);
    assert.equal(plans.getEvent(id).game, game);
    await assert.rejects(create(app, app), { code: 'INVALID_INPUT' });
});
