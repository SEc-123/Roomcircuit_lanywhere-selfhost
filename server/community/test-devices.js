'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createDevices } = require('./devices');
const { nodes } = require('../relay/node-catalog');

const roomId = '12ab'.repeat(8), game = '0100a3d008c5c000', code = 'ABC234', hash = 'ab'.repeat(32);
const regular = { game, code, nodeId: 0, flags: 1, provider: 'self', locatorHash: hash };
const startTime = 1_798_430_000_000;
const rejects = (fn, status, code) => assert.throws(fn, { status, code });

function fixture(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT, guest INTEGER);
        INSERT INTO users VALUES ('a', '访客·AB12345678', 1), ('b', '马里奥', 0);
    `);
    let time = startTime;
    const getUser = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const room = { id: roomId, joinable: true, game, app: '01008f6008c5e000', program: '01008f6008c5e000',
        nodeId: 0, target: { ...regular } };
    const options = { db, getUser, getRoom: id => id === roomId ? room : null, now: () => time };
    const service = createDevices(options);
    const phone = (action, payload, id = 'a') => service.execute(id, 'device.' + action, payload);
    const call = (op, bearer, body) => {
        const reply = service.console(op, bearer, body);
        const lines = Object.entries(reply).map(([key, value]) => key + '=' + value);
        for (const line of lines) assert.match(line, /^[a-z]+=[^\p{C}\p{Zl}\p{Zp}]*$/u);
        assert.ok(Buffer.byteLength(lines.join('\n') + '\n') <= 1023);
        return reply;
    };
    function begin(owner = 'a') {
        const { nonce, secret } = call('pair/start');
        const { claim } = phone('claim', { nonce }, owner);
        return { nonce, secret, claim };
    }
    function link(owner = 'a') {
        const { secret, claim } = begin(owner);
        const { token } = call('pair/confirm', secret, { claim });
        const { device } = phone('status', { claim }, owner);
        return { token, deviceId: device.id, claim };
    }
    return { db, room, options, service, phone, call, begin, link, advance: ms => { time += ms; } };
}

test('separate QR claim, Switch comparison and one-time credential exchange survive service restart', t => {
    const { db, call, phone, advance, options } = fixture(t);
    const { nonce, secret, ...initial } = call('pair/start', null, {});
    assert.deepEqual(initial, { state: 'waiting', ttl: 300 });
    assert.match(nonce, /^[\w-]{32}$/);
    assert.match(secret, /^[\w-]{43}$/);
    const stored = JSON.stringify(db.prepare('SELECT * FROM switch_pairs').all());
    assert.ok(!stored.includes(nonce) && !stored.includes(secret));
    advance(1_000);
    assert.deepEqual(call('pair/poll', secret), { state: 'waiting', ttl: 299 });
    rejects(() => call('pair/confirm', secret, { claim: nonce }), 409, 'PAIR_CHANGED');
    rejects(() => call('pair/poll', nonce), 401, 'PAIR_INVALID');
    rejects(() => call('inbox', secret), 401, 'DEVICE_NOT_FOUND');
    const { claim, check, ...info } = phone('claim', { nonce });
    assert.match(claim, /^[\w-]{22,64}$/);
    assert.match(check, /^\d{6}$/);
    const name = '访客·AB12345678';
    assert.deepEqual(info, { state: 'claimed', name, ttl: 299, expiresAt: startTime + 300_000 });
    advance(9_500);
    const retry = { state: 'claimed', claim, check, name, ttl: 290 };
    assert.deepEqual(phone('claim', { nonce }), { ...retry, expiresAt: info.expiresAt });
    assert.deepEqual(phone('status', { claim }), { ...retry, expiresAt: info.expiresAt });
    assert.deepEqual(call('pair/poll', secret), retry);
    assert.deepEqual(phone('list'), { devices: [] });
    rejects(() => phone('claim', { nonce }, 'b'), 409, 'PAIR_CLAIMED');
    rejects(() => phone('status', { claim }, 'b'), 410, 'PAIR_EXPIRED');
    rejects(() => phone('cancel', { claim }, 'b'), 410, 'PAIR_EXPIRED');
    rejects(() => call('pair/confirm', secret, { claim: check }), 409, 'PAIR_CHANGED');
    const { token, ...result } = createDevices(options).console('pair/confirm', secret, { claim });
    assert.deepEqual(result, { state: 'linked', name });
    assert.match(token, /^[\w-]{43}$/);
    assert.notEqual(token, secret);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM switch_devices').all()).includes(token));
    rejects(() => call('pair/confirm', secret, { claim }), 401, 'PAIR_INVALID');
    rejects(() => call('pair/poll', token), 401, 'PAIR_INVALID');
    rejects(() => phone('claim', { nonce }), 410, 'PAIR_EXPIRED');
    assert.deepEqual(createDevices(options).console('inbox', token), { state: 'empty', name });
    const { id, ...meta } = phone('status', { claim }).device;
    assert.match(id, /^[\w-]{22}$/);
    assert.deepEqual(meta, { name: 'Switch 1', createdAt: startTime + 10_500, lastSeenAt: startTime + 10_500 });
    assert.deepEqual(phone('list'), { devices: [{ id, ...meta }] });
    rejects(() => phone('status', { claim }, 'b'), 410, 'PAIR_EXPIRED');
    rejects(() => phone('cancel', { claim }), 410, 'PAIR_EXPIRED');
    advance(10_000);
    call('inbox', token);
    assert.equal(phone('list').devices[0].lastSeenAt, startTime + 20_500);
});

test('expiration is exact, each secret is bound to a single claim, and cancellation works from either side', t => {
    const { call, phone, begin, advance, db } = fixture(t);
    const x = begin(), y = begin('b');
    rejects(() => call('pair/confirm', x.secret, { claim: y.claim }), 409, 'PAIR_CHANGED');
    assert.deepEqual(phone('cancel', { claim: x.claim }), { state: 'cancelled' });
    rejects(() => call('pair/confirm', x.secret, { claim: x.claim }), 401, 'PAIR_INVALID');
    rejects(() => phone('claim', { nonce: x.nonce }), 410, 'PAIR_EXPIRED');
    assert.deepEqual(call('pair/cancel', y.secret), { state: 'cancelled' });
    rejects(() => phone('status', { claim: y.claim }, 'b'), 410, 'PAIR_EXPIRED');
    rejects(() => call('pair/cancel', y.secret), 401, 'PAIR_INVALID');
    const { nonce, secret, claim } = begin();
    advance(299_999);
    assert.equal(call('pair/poll', secret).ttl, 1);
    advance(1);
    rejects(() => call('pair/poll', secret), 410, 'PAIR_EXPIRED');
    rejects(() => call('pair/confirm', secret, { claim }), 410, 'PAIR_EXPIRED');
    rejects(() => phone('status', { claim }), 410, 'PAIR_EXPIRED');
    rejects(() => phone('claim', { nonce }), 410, 'PAIR_EXPIRED');
    call('pair/start');
    assert.equal(db.prepare('SELECT count(*) AS n FROM switch_pairs').get().n, 1);
    assert.deepEqual(phone('list'), { devices: [] });
});

test('changed identity requires a new pair, while existing devices follow a guest upgrade', t => {
    const { db, begin, call, phone, link } = fixture(t);
    const linked = link();
    const { nonce, secret, claim } = begin();
    db.exec("UPDATE users SET name = 'Alice', guest = 0 WHERE id = 'a'");
    rejects(() => call('pair/confirm', secret, { claim }), 409, 'PAIR_CHANGED');
    rejects(() => call('pair/poll', secret), 409, 'PAIR_CHANGED');
    rejects(() => phone('claim', { nonce }), 409, 'PAIR_CHANGED');
    assert.deepEqual(call('inbox', linked.token), { state: 'empty', name: 'Alice' });
    assert.deepEqual(phone('cancel', { claim }), { state: 'cancelled' });
    for (const invalid of ['\nrole=admin', 'A\u202eB', 'x\u2028y', ' ', ' a', 'x ', '中'.repeat(22)]) {
        db.prepare("UPDATE users SET name = ? WHERE id = 'a'").run(invalid);
        rejects(() => begin(), 409, 'PAIR_CHANGED');
        rejects(() => call('inbox', linked.token), 409, 'PAIR_CHANGED');
    }
});

test('global pairing capacity rejects new starts without evicting live claims and recovers on expiry', t => {
    const { db, begin, advance, call } = fixture(t);
    const { secret, claim } = begin();
    db.prepare(`WITH RECURSIVE pending(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM pending WHERE n < 4095
    ) INSERT INTO switch_pairs(nonce_hash, secret_hash, expires_at)
        SELECT 'nonce-' || n, 'secret-' || n, ? FROM pending`).run(startTime + 1000);
    rejects(() => call('pair/start'), 429, 'DEVICE_LIMIT');
    advance(1000);
    assert.equal(call('pair/start').state, 'waiting');
    assert.equal(call('pair/confirm', secret, { claim }).state, 'linked');
    assert.equal(db.prepare('SELECT count(*) AS n FROM switch_pairs').get().n, 1);
});

test('device limit counts pending pairs, with stable per-owner names and no cross-owner access', t => {
    const { phone, call, link, begin } = fixture(t);
    const devices = Array.from({ length: 7 }, () => link());
    const pending = begin();
    rejects(() => begin(), 409, 'DEVICE_LIMIT');
    call('pair/confirm', pending.secret, { claim: pending.claim });
    assert.deepEqual(phone('list').devices.map(d => d.name), Array.from({ length: 8 }, (_, i) => 'Switch ' + (i + 1)));
    assert.deepEqual(phone('list', {}, 'b'), { devices: [] });
    const { deviceId, token } = devices[2];
    rejects(() => phone('unlink', { deviceId }, 'b'), 404, 'DEVICE_NOT_FOUND');
    rejects(() => phone('send', { deviceId, roomId }, 'b'), 404, 'DEVICE_NOT_FOUND');
    rejects(() => phone('list', {}, 'missing'), 401, 'AUTH_REQUIRED');
    assert.deepEqual(phone('unlink', { deviceId }), { state: 'unlinked' });
    rejects(() => call('inbox', token), 401, 'DEVICE_NOT_FOUND');
    const next = link();
    assert.notEqual(next.deviceId, deviceId);
    assert.equal(phone('list').devices[2].id, next.deviceId);
    assert.deepEqual(call('unlink', next.token), { state: 'unlinked' });
    rejects(() => call('unlink', next.token), 401, 'DEVICE_NOT_FOUND');
});

test('only the linked Switch can read, dismiss or accept the latest single-use invitation', t => {
    const { phone, link, call, advance, db } = fixture(t);
    const { deviceId, token } = link('b'), other = link('b');
    const send = () => phone('send', { deviceId, roomId }, 'b');
    const empty = { state: 'empty', name: '马里奥' };
    assert.deepEqual(send(), { state: 'sent', deviceId, roomId, ttl: 300, expiresAt: startTime + 300_000 });
    const first = call('inbox', token);
    assert.match(first.id, /^[\w-]{16,64}$/);
    assert.deepEqual(first, { state: 'invite', name: '马里奥', id: first.id, ttl: 300, game, code,
        node: 0, flags: 1, provider: 'self', hash });
    const stored = JSON.stringify(db.prepare('SELECT * FROM switch_invites').all());
    assert.ok(!stored.includes(code) && !stored.includes(hash));
    assert.deepEqual(call('inbox', other.token), empty);
    for (const op of ['accept', 'dismiss']) {
        rejects(() => call(op, other.token, { id: first.id }), 410, 'INVITE_EXPIRED');
    }
    send();
    const second = call('inbox', token);
    assert.notEqual(first.id, second.id);
    for (const op of ['accept', 'dismiss']) {
        rejects(() => call(op, token, { id: first.id }), 410, 'INVITE_EXPIRED');
    }
    advance(10_001);
    assert.deepEqual(call('accept', token, { id: second.id }), { ...second, state: 'accepted', ttl: 290 });
    rejects(() => call('accept', token, { id: second.id }), 410, 'INVITE_EXPIRED');
    assert.deepEqual(call('inbox', token), empty);
    send();
    const { id } = call('inbox', token);
    assert.deepEqual(call('dismiss', token, { id }), { state: 'dismissed' });
    rejects(() => call('accept', token, { id }), 410, 'INVITE_EXPIRED');
    assert.deepEqual(call('inbox', token), empty);
    send();
    advance(299_999);
    const last = call('inbox', token);
    assert.equal(last.ttl, 1);
    advance(1);
    rejects(() => call('accept', token, { id: last.id }), 410, 'INVITE_EXPIRED');
    assert.deepEqual(call('inbox', token), empty);
});

test('a withdrawn, full, different or relocated room invalidates the invitation permanently', t => {
    const { room, link, call, phone } = fixture(t);
    const { token, deviceId } = link();
    const original = structuredClone(room);
    for (const mutate of [
        () => { room.id = '123'; },
        () => { room.joinable = false; },
        () => { delete room.target; },
        () => { room.game = room.target.game = '0100000000000001'; },
        () => { room.app = '0100000000000001'; },
        () => { room.program = '0100000000000001'; },
        () => { room.target.code = 'RCK234'; },
        () => { room.target.locatorHash = 'c'.repeat(64); },
        () => {
            room.nodeId = 1;
            Object.assign(room.target, { nodeId: 1, flags: 2, provider: 'lanywhere-public' });
        },
    ]) {
        for (const op of ['inbox', 'accept']) {
            phone('send', { roomId, deviceId });
            const { id } = call('inbox', token);
            mutate();
            if (op === 'inbox') assert.equal(call('inbox', token).state, 'empty');
            else rejects(() => call('accept', token, { id }), 410, 'INVITE_EXPIRED');
            Object.assign(room, structuredClone(original));
            assert.equal(call('inbox', token).state, 'empty');
            rejects(() => call('accept', token, { id }), 410, 'INVITE_EXPIRED');
        }
    }
    room.joinable = false;
    rejects(() => phone('send', { deviceId, roomId }), 409, 'ROOM_UNAVAILABLE');
    rejects(() => phone('send', { deviceId, roomId: 'missing' }), 409, 'ROOM_UNAVAILABLE');
});

test('feed failure leaves the previous invitation intact until an exact live check can run', t => {
    const { options, phone, link, call } = fixture(t);
    const { deviceId, token } = link();
    phone('send', { deviceId, roomId });
    const invite = call('inbox', token);
    const broken = createDevices({ ...options, getRoom() { throw new Error('offline'); } });
    assert.throws(() => broken.console('accept', token, { id: invite.id }), /offline/);
    assert.throws(() => broken.execute('a', 'device.send', { deviceId, roomId }), /offline/);
    assert.deepEqual(call('inbox', token), invite);
    assert.deepEqual(call('accept', token, { id: invite.id }), { ...invite, state: 'accepted' });
});

test('wire fields preserve all supported provider routes and direct LAN Play sentinel exactly', t => {
    const { room, link, call, phone } = fixture(t);
    const { token, deviceId } = link(), unknown = 'ffffffffffffffff';
    for (let node = 0; node <= 24; node++) {
        for (const flags of node >= 1 && node <= 12 ? [1, 2] : [1]) {
            const provider = node === 24 ? 'relay-eu' : node >= 13 ? 'custom-' + node :
                node === 1 && flags === 1 ? 'relay-community' : nodes[node].provider;
            const locatorHash = node === 24 ? '' : hash;
            for (const advertised of node >= 2 && node <= 23 && flags === 1 ? [game, unknown] : [game]) {
                room.game = advertised;
                room.nodeId = node;
                room.target = { ...regular, game: advertised, provider, flags, nodeId: node, locatorHash };
                phone('send', { deviceId, roomId });
                const { id, ...inbox } = call('inbox', token);
                assert.deepEqual(inbox, { state: 'invite', name: '访客·AB12345678', ttl: 300,
                    code, node, game: advertised, flags, provider, hash: locatorHash });
                assert.deepEqual(call('accept', token, { id }), { ...inbox, id, state: 'accepted' });
            }
        }
    }
});

test('malformed feed data and browser-supplied routing fields cannot enter the Switch inbox', t => {
    const { room, phone, link, call } = fixture(t);
    const { token, deviceId } = link();
    for (const bad of [
        { code: 'ABC23I' }, { code: 'A\nB234' }, { code: 'TOOLONG' }, { game: '0000000000000000' },
        { game: 'ffffffffffffffff' }, { game: game.toUpperCase() }, { game: 1 }, { provider: 'relay-eu' },
        { nodeId: -1 }, { nodeId: 25 }, { flags: 0 }, { flags: 2 }, { flags: '1' },
        { nodeId: 1, flags: 2, provider: 'relay-community' }, { nodeId: 1, provider: 'lanywhere-public' },
        { nodeId: 13, flags: 2, provider: 'custom-13' }, { nodeId: 24, provider: 'relay-eu' },
        { locatorHash: '' }, { locatorHash: 'a'.repeat(63) }, { locatorHash: 'A'.repeat(64) },
        { game: 'ffffffffffffffff', nodeId: 2, flags: 2, provider: nodes[2].provider },
    ]) {
        room.target = { ...regular, ...bad };
        room.nodeId = room.target.nodeId;
        room.game = room.target.game;
        rejects(() => phone('send', { roomId, deviceId }), 409, 'ROOM_UNAVAILABLE');
    }
    for (const payload of [null, [], {}, { roomId, deviceId, target: regular }, { roomId, deviceId, userId: 'a' },
        { roomId, deviceId: 1 }, { roomId, deviceId: "' OR 1=1" }, { roomId, deviceId: 'a'.repeat(65) }]) {
        rejects(() => phone('send', payload), 400, 'INVALID_INPUT');
    }
    assert.equal(call('inbox', token).state, 'empty');
    rejects(() => call('inbox', token, { id: 'no' }), 400, 'INVALID_INPUT');
    rejects(() => call('pair/start', token), 400, 'INVALID_INPUT');
    rejects(() => call('pair/approve', token), 404, 'UNKNOWN_ACTION');
    rejects(() => phone('accept', { token }), 404, 'UNKNOWN_ACTION');
});

test('revokeAll participates in account transactions and removes only the owner’s credentials and inbox', t => {
    const { db, phone, call, begin, link, service } = fixture(t);
    const a = link(), b = link('b'), pending = begin();
    phone('send', { deviceId: a.deviceId, roomId });
    phone('send', { deviceId: b.deviceId, roomId }, 'b');
    db.exec('BEGIN IMMEDIATE');
    service.revokeAll('a');
    db.exec('ROLLBACK');
    assert.equal(call('inbox', a.token).state, 'invite');
    assert.equal(call('pair/poll', pending.secret).state, 'claimed');
    db.exec('BEGIN IMMEDIATE');
    service.revokeAll('a');
    db.exec('COMMIT');
    assert.deepEqual(phone('list'), { devices: [] });
    rejects(() => call('inbox', a.token), 401, 'DEVICE_NOT_FOUND');
    rejects(() => call('pair/confirm', pending.secret, { claim: pending.claim }), 401, 'PAIR_INVALID');
    assert.equal(call('inbox', b.token).state, 'invite');
    assert.equal(db.prepare('SELECT count(*) AS n FROM switch_invites').get().n, 1);
    db.exec("DELETE FROM users WHERE id = 'b'");
    assert.equal(db.prepare('SELECT count(*) AS n FROM switch_invites').get().n, 0);
    rejects(() => call('inbox', b.token), 401, 'DEVICE_NOT_FOUND');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
