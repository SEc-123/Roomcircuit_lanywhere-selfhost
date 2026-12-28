'use strict';
// SPDX-License-Identifier: GPL-2.0-only

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { WebSocket } = require('ws');
const { ConsolePeer, networkInfo, until } = require('../relay/test-public-e2e');
const { createCommunity } = require('./server');
const { createTranslator } = require('./translate');

const HOST = '127.0.0.1';
const GAME = '0100a3d008c5c000';
const LCID = BigInt('0x' + GAME);

async function freePort() {
    const probe = net.createServer().listen(0, HOST);
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    return port;
}

// Use the actual relay's private feed. Do not inherit upstream, push or translator settings.
async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-community-http-'));
    const web = await freePort();
    const relayUrl = 'http://' + HOST + ':' + web;
    const key = randomBytes(32).toString('hex');
    const relay = spawn(process.execPath, [require.resolve('../relay/server'), '--port', '0'], {
        env: {
            LANYWHERE_STATE_DIR: dir, LANYWHERE_PUBLIC_PORT: '0', LANYWHERE_STATS_PORT: '0',
            LANYWHERE_SHUTDOWN_GRACE_MS: '0', LANYWHERE_CONTROL_BIND_ADDRESS: HOST,
            LANYWHERE_UDP_BIND_ADDRESS: HOST, LANYWHERE_UPSTREAM_BIND_ADDRESS: HOST,
            ROOMCIRCUIT_WEB_BIND: HOST, ROOMCIRCUIT_WEB_PORT: String(web),
            ROOMCIRCUIT_WEB_ORIGIN: relayUrl, ROOMCIRCUIT_COMMUNITY_KEY: key,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(relay, 'exit');
    const stopRelay = async () => {
        if (relay.exitCode === null && !relay.killed) relay.kill();
        await exited;
    };
    let output = '', service, time = Date.now();
    for (const stream of [relay.stdout, relay.stderr]) stream.on('data', chunk => { output += chunk; });
    t.after(async () => {
        await service?.close();
        await stopRelay();
        await fs.rm(dir, { recursive: true, force: true });
    });
    const port = await until(() => {
        if (relay.exitCode !== null) throw Error(output);
        return output.includes('/appointments/') && Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'local relay');
    const env = {
        PORT: String(await freePort()), ROOMCIRCUIT_DB: path.join(dir, 'community.sqlite'),
        ROOMCIRCUIT_RELAY_URL: relayUrl, ROOMCIRCUIT_WEB_ORIGIN: relayUrl,
        ROOMCIRCUIT_COMMUNITY_KEY: key,
    };
    const origin = 'http://' + HOST + ':' + env.PORT;
    async function restart() {
        await service?.close();
        service = createCommunity({ env, now: () => time, background: false,
            translator: createTranslator({ endpoint: '', apiKey: '' }) });
        await service.listen();
    }
    await restart();
    async function publish() {
        const peer = new ConsolePeer('Local Host', port);
        t.after(() => peer.close());
        await peer.open({ udp: false });
        await peer.create(LCID);
        await peer.publish(networkInfo([peer], 4, LCID));
        return peer;
    }
    async function privateRoom() {
        const res = await fetch(relayUrl + '/api/appointments/community', {
            headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(5000),
        });
        assert.equal(res.status, 200);
        return (await res.json()).rooms[0];
    }
    return { restart, stopRelay, publish, privateRoom, advance(ms) { time += ms; },
        phone: () => phone(origin), device: (...args) => device(origin, ...args) };
}

// One cookie jar per browser. Keep the displayed account separate from its active cookie.
async function phone(origin) {
    const jar = new Map();
    const cookie = () => Array.from(jar, ([k, v]) => k + '=' + v).join('; ');
    const client = { bootstrap, call, cookie, connect };
    async function request(route, body, status, headers) {
        const res = await fetch(origin + route, {
            method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), redirect: 'error',
            headers: { Origin: origin, Cookie: cookie(), Connection: 'close', 'Content-Type': 'application/json',
                'X-RoomCircuit': '1', 'X-RC-User': client.me?.id || '', ...headers },
            signal: AbortSignal.timeout(5000),
        });
        assert.equal(res.headers.get('cache-control'), 'no-store');
        for (const line of res.headers.getSetCookie()) {
            assert.match(line, /; HttpOnly/i);
            assert.match(line, /; SameSite=Lax/i);
            const [name, value] = line.split(';')[0].split('=');
            if (value) jar.set(name, value);
            else jar.delete(name);
        }
        const data = await res.json();
        assert.equal(res.status, status, (body?.action || route) + ' returned ' + (data.error || res.status));
        return data;
    }
    async function bootstrap() {
        const state = await request('/api/community/bootstrap', null, 200);
        client.me = state.me;
        return state;
    }
    async function call(action, payload = {}, status = 200, headers = {}) {
        const data = await request('/api/community', { action, payload }, status, headers);
        if (status === 200 && action.startsWith('auth.')) client.me = data.user;
        return data;
    }
    async function connect() {
        const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket',
            { origin, headers: { Cookie: cookie() }, handshakeTimeout: 5000 });
        const packets = [];
        socket.on('message', data => packets.push(JSON.parse(data)));
        let closed;
        socket.on('close', code => { closed = code; });
        await once(socket, 'open');
        // A pong follows all frames queued before the HTTP response. This also
        // lets a bystander assert an empty queue without a timing-based sleep.
        async function drain() {
            const pong = once(socket, 'pong', { signal: AbortSignal.timeout(5000) });
            socket.ping();
            await pong;
            return packets.splice(0);
        }
        assert.deepEqual(await drain(), [{ type: 'connected' }]);
        return { drain, packets, closed: () => until(() => closed, 'WebSocket closure') };
    }
    client.initial = await bootstrap();
    return client;
}

async function device(origin, op, bearer, body = {}, status = 200) {
    const headers = { 'Content-Type': 'application/json', Accept: 'text/plain', Connection: 'close' };
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    const res = await fetch(origin + '/api/switch/' + op, {
        method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-type'), /^text\/plain; charset=utf-8$/i);
    assert.equal(res.headers.get('content-encoding'), null);
    assert.equal(res.headers.get('set-cookie'), null);
    const text = await res.text();
    assert.equal(Number(res.headers.get('content-length')), Buffer.byteLength(text));
    assert.ok(Buffer.byteLength(text) <= 1023);
    const fields = {};
    for (const line of text.replace(/\n$/, '').split('\n')) {
        assert.match(line, /^[a-z]+=[^\x00-\x1f\x7f]*$/);
        const i = line.indexOf('='), key = line.slice(0, i);
        assert.equal(Object.hasOwn(fields, key), false);
        fields[key] = line.slice(i + 1);
    }
    assert.equal(res.status, status, op + ' returned ' + (fields.error || res.status));
    return fields;
}

async function link({ device }, browser) {
    const { nonce, secret } = await device('pair/start');
    const { claim } = await browser.call('device.claim', { nonce });
    const { token } = await device('pair/confirm', secret, { claim });
    const { device: linked } = await browser.call('device.status', { claim });
    return { deviceId: linked.id, token };
}

test('guest hall updates, identity and history survive restarting the HTTP service', async t => {
    const site = await fixture(t);
    const author = await site.phone(), reader = await site.phone();
    const guest = author.me;
    assert.equal(guest.guest, true);
    assert.notEqual(guest.id, reader.me.id);
    assert.match(author.cookie(), /^rc_session=[\w-]{43}$/);
    const updates = await reader.connect();
    const payload = { clientId: 'guest-post', channel: 'hall', text: '一起玩吗？' };
    const { message } = await author.call('chat.send', payload);
    assert.deepEqual(message.author, guest);
    assert.deepEqual(await updates.drain(), [{ type: 'chat', channel: 'hall' }]);
    const hall = await reader.call('chat.list', { channel: 'hall' });
    assert.deepEqual(hall.messages, [message]);
    assert.equal(hall.unread, 1);
    await reader.call('chat.read', { channel: 'hall', messageId: message.id });
    await site.restart();
    assert.deepEqual((await author.bootstrap()).me, guest);
    assert.equal((await author.call('chat.send', payload)).duplicate, true);
    assert.equal((await reader.bootstrap()).social.conversations[0].unread, 0);
    assert.deepEqual((await reader.call('chat.list')).messages, [message]);
});

test('account changes close old sockets, reject stale tabs and restore the right guest', async t => {
    const site = await fixture(t);
    const owner = await site.phone(), second = await site.phone(), visitor = await site.phone();
    const guest = visitor.me, oldCookie = visitor.cookie();
    const credentials = { username: 'AccountOne', password: 'for-local-test-only' };
    const alternate = { username: 'AccountTwo', password: 'another-local-test' };
    await owner.call('auth.register', credentials);
    await second.call('auth.register', alternate);
    const ownerSocket = await owner.connect();
    const guestSocket = await visitor.connect();
    await visitor.call('auth.login', credentials);
    assert.deepEqual(visitor.me, owner.me);
    assert.equal(await guestSocket.closed(), 4001);
    assert.equal((await visitor.call('social.list', {}, 401, { 'X-RC-User': guest.id })).error, 'expired');
    assert.equal((await visitor.call('social.list', {}, 401,
        { Cookie: oldCookie, 'X-RC-User': guest.id })).error, 'expired');
    assert.equal((await visitor.call('auth.logout', {}, 403, { Origin: 'http://127.0.0.1' })).error, 'origin');
    const { token, deviceId } = await link(site, visitor);
    const first = await visitor.connect();
    await visitor.call('auth.login', alternate);
    assert.equal(await first.closed(), 4001);
    assert.deepEqual(visitor.me, second.me);
    assert.equal((await visitor.call('device.list', {}, 401, { 'X-RC-User': owner.me.id })).error, 'expired');
    assert.deepEqual((await visitor.bootstrap()).devices, []);
    assert.equal((await visitor.call('device.unlink', { deviceId }, 404)).error, 'DEVICE_NOT_FOUND');
    const active = await visitor.connect();
    await visitor.call('auth.logout');
    assert.equal(await active.closed(), 4001);
    assert.deepEqual((await visitor.bootstrap()).me, guest);
    assert.equal((await owner.bootstrap()).me.guest, false);

    await visitor.call('auth.login', credentials);
    assert.equal((await visitor.bootstrap()).devices[0].id, deviceId);
    const shared = await visitor.connect();
    await owner.call('auth.logoutAll');
    assert.equal(await ownerSocket.closed(), 4001);
    assert.equal(await shared.closed(), 4001);
    assert.equal((await visitor.call('social.list', {}, 401)).error, 'expired');
    assert.deepEqual((await visitor.bootstrap()).me, guest);
    assert.deepEqual(await site.device('inbox', token, {}, 401), { error: 'DEVICE_NOT_FOUND' });
});

test('a session expiring between heartbeats receives no private channel or push invalidation', async t => {
    const site = await fixture(t);
    const receiver = await site.phone();
    // The guest cookie lasts one year. Connect just before its deadline so
    // the other browser still has a valid session when it sends the DM.
    site.advance(365 * 86_400_000 - 1000);
    const sender = await site.phone();
    await sender.call('friend.request', { userId: receiver.me.id });
    await receiver.call('friend.accept', { userId: sender.me.id });
    const socket = await receiver.connect();
    site.advance(1000);
    assert.equal((await receiver.call('social.list', {}, 401)).error, 'expired');
    await sender.call('chat.send', { channel: 'dm:' + receiver.me.id, text: 'Ready?', clientId: 'late' });
    assert.equal(await socket.closed(), 4001);
    assert.deepEqual(socket.packets, []);
});

function assertPublic(data, room) {
    const text = JSON.stringify(data);
    assert.doesNotMatch(text, /"(?:target|code|flags|locator|locatorHash|hash|provider|program|generation)":/);
    assert.doesNotMatch(text, /"(?:session|passcode|password|secret|token)":/);
    assert.ok(!text.includes(JSON.stringify(room.target.code)));
    assert.ok(!text.includes(room.target.locatorHash));
}

test('friend invitations, translated replies and blocks keep DM contents and channel IDs private', async t => {
    const site = await fixture(t);
    await site.publish();
    const room = await site.privateRoom();
    const alice = await site.phone(), bob = await site.phone(), other = await site.phone();
    const spectator = await other.connect();
    const toBob = 'dm:' + bob.me.id, toAlice = 'dm:' + alice.me.id;
    assert.equal((await alice.call('chat.list', { channel: toBob }, 403)).error, 'channel_forbidden');
    assert.deepEqual((await alice.call('social.find', { name: bob.me.name })).user, bob.me);
    await alice.call('friend.request', { userId: bob.me.id });
    assert.deepEqual((await bob.call('social.list')).incoming, [alice.me]);
    await bob.call('friend.accept', { userId: alice.me.id });
    assert.deepEqual((await alice.call('social.list')).friends, [bob.me]);

    const sender = await alice.connect(), recipient = await bob.connect();
    const card = { kind: 'room', id: room.id };
    const payload = { channel: toBob, text: '准备好了吗？', clientId: 'invite', card };
    const { message } = await alice.call('chat.send', payload);
    assert.equal((await alice.call('chat.send', payload)).duplicate, true);
    assert.deepEqual(await sender.drain(), [{ type: 'chat', channel: toBob }]);
    assert.deepEqual(await recipient.drain(), [{ type: 'chat', channel: toAlice }, { type: 'push' }]);
    assert.deepEqual(await spectator.drain(), []);
    const inbox = await bob.call('push.inbox');
    assert.equal(inbox.items[0].type, 'invite');
    assert.equal(inbox.items[0].gameId, GAME);
    assert.equal(decodeURIComponent(inbox.items[0].url), '/#chat/' + toAlice);
    assert.ok(!JSON.stringify(inbox).includes(payload.text));
    assertPublic(inbox, room);
    const thread = await bob.call('chat.list', { channel: toAlice });
    assert.deepEqual(thread.messages, [{ ...message, channel: toAlice }]);
    assert.deepEqual(thread.messages[0].card, card);
    assertPublic(thread, room);
    const translate = { channel: toAlice, messageId: message.id, target: 'en' };
    assert.equal((await other.call('chat.translate', translate, 403)).error, 'channel_forbidden');
    assert.equal((await bob.call('chat.translate', translate)).text, 'Are you ready?');
    const { message: reply } = await bob.call('chat.send',
        { channel: toAlice, text: "I'm ready!", replyTo: message.id, clientId: 'reply' });
    const fromBob = (await alice.call('chat.list', { channel: toBob })).messages.at(-1);
    assert.equal(fromBob.id, reply.id);
    assert.equal(fromBob.replyTo, message.id);
    assert.equal(fromBob.author.id, bob.me.id);
    assert.deepEqual(await sender.drain(), [{ type: 'chat', channel: toBob }, { type: 'push' }]);
    assert.deepEqual(await recipient.drain(), [{ type: 'chat', channel: toAlice }]);
    assert.deepEqual(await spectator.drain(), []);
    assert.deepEqual((await other.call('push.inbox')).items, []);

    await bob.call('user.block', { userId: alice.me.id });
    assert.equal((await bob.call('chat.translate', translate, 403)).error, 'channel_forbidden');
    assert.equal((await alice.call('chat.list', { channel: toBob }, 403)).error, 'channel_forbidden');
    assert.deepEqual((await bob.call('social.list')).blocked, [alice.me]);
    assert.deepEqual((await alice.call('social.list')).friends, []);
    await alice.call('chat.send', { channel: 'hall', text: 'Hello!', clientId: 'blocked-post' });
    assert.deepEqual(await recipient.drain(), [{ type: 'social' }, { type: 'sync' }]);
    assert.deepEqual((await bob.call('chat.list')).messages, []);
    assert.deepEqual(await spectator.drain(), [{ type: 'chat', channel: 'hall' }]);
});

test('scheduled game rooms resolve live and group alerts respect participation and mute', async t => {
    const site = await fixture(t);
    await site.publish();
    const host = await site.phone(), player = await site.phone(), other = await site.phone();
    const { now, rooms } = host.initial;
    const { id } = await host.call('plan.create', { game: GAME, app: GAME, starts: now + 600 });
    const event = (await player.bootstrap()).events.find(row => row.id === id);
    assert.deepEqual(event.roomIds, [rooms[0].id]);
    assert.equal(event.going, false);
    await player.call('plan.going', { id, going: true });
    await player.call('plan.ready', { id, ready: true });
    const joined = (await player.bootstrap()).events.find(row => row.id === id);
    assert.equal(joined.goingCount, 2);
    assert.equal(joined.ready, true);
    assert.equal((await host.bootstrap()).events.find(row => row.id === id).ready, false);
    const channel = 'event:' + id;
    await player.call('chat.list', { channel });
    const updates = await player.connect();
    const onlineBystander = await other.connect();
    await host.call('chat.send', { channel, text: 'Ready?', clientId: 'event-post' });
    assert.deepEqual(await updates.drain(), [{ type: 'chat', channel }, { type: 'push' }]);
    assert.equal((await player.call('push.inbox')).unread, 1);
    assert.deepEqual((await other.call('push.inbox')).items, []);
    assert.ok((await onlineBystander.drain()).every(packet => packet.type !== 'push'));
    await player.call('chat.mute', { channel, muted: true });
    await host.call('chat.send', { channel, text: 'Hello!', clientId: 'muted-post' });
    assert.deepEqual(await updates.drain(), [{ type: 'social' }, { type: 'chat', channel }]);
    assert.equal((await player.call('chat.list', { channel })).unread, 2);
    assert.equal((await player.call('push.inbox')).unread, 1);
});

test('pairing binds the displayed guest and check digits to one claim and one Switch', async t => {
    const { phone, device } = await fixture(t);
    const owner = await phone(), other = await phone();
    const updates = await owner.connect();
    const start = await device('pair/start');
    const { nonce, secret, ttl } = start;
    assert.deepEqual(start, { state: 'waiting', nonce, secret, ttl: '300' });
    assert.match(nonce, /^[\w-]{32}$/);
    assert.match(secret, /^[\w-]{43}$/);
    assert.deepEqual(await device('pair/poll', secret), { state: 'waiting', ttl });
    assert.equal((await owner.call('device.claim', { nonce }, 403, { 'X-RoomCircuit': '' })).error, 'origin');
    const pending = await owner.call('device.claim', { nonce });
    const { claim, check, name } = pending;
    assert.equal(pending.state, 'claimed');
    assert.equal(name, owner.me.name);
    assert.match(claim, /^[\w-]{22,64}$/);
    assert.match(check, /^\d{6}$/);
    assert.ok(!JSON.stringify(pending).includes(secret));
    assert.deepEqual(await owner.call('device.claim', { nonce }), pending);
    assert.equal((await other.call('device.claim', { nonce }, 409)).error, 'PAIR_CLAIMED');
    assert.deepEqual(await device('pair/poll', secret), { state: 'claimed', name, claim, check, ttl });
    assert.deepEqual(await device('pair/confirm', secret, { claim: 'wrong' }, 409), { error: 'PAIR_CHANGED' });
    assert.deepEqual(await owner.call('device.status', { claim }), pending);
    assert.deepEqual((await owner.call('device.list')).devices, []);
    const result = await device('pair/confirm', secret, { claim });
    const { token } = result;
    assert.deepEqual(result, { state: 'linked', name, token });
    assert.match(token, /^[\w-]{43}$/);
    assert.notEqual(token, secret);
    assert.deepEqual(await device('pair/confirm', secret, { claim }, 401), { error: 'PAIR_INVALID' });
    assert.equal((await owner.call('device.claim', { nonce }, 410)).error, 'PAIR_EXPIRED');
    assert.deepEqual(await updates.drain(), [{ type: 'devices' }]);
    const linked = await owner.call('device.status', { claim });
    assert.equal(linked.state, 'linked');
    assert.deepEqual(Object.keys(linked.device).sort(), ['createdAt', 'id', 'lastSeenAt', 'name']);
    assert.deepEqual((await owner.bootstrap()).devices, [linked.device]);
    assert.deepEqual((await other.bootstrap()).devices, []);
    const deviceId = linked.device.id;
    assert.equal((await other.call('device.unlink', { deviceId }, 404)).error, 'DEVICE_NOT_FOUND');
    assert.deepEqual(await device('unlink', token), { state: 'unlinked' });
    assert.deepEqual((await owner.call('device.list')).devices, []);
    assert.deepEqual(await device('inbox', token, {}, 401), { error: 'DEVICE_NOT_FOUND' });
});

test('the phone sees public fields only and the Switch accepts the exact latest room once', async t => {
    const site = await fixture(t);
    const host = await site.publish();
    const room = await site.privateRoom();
    const owner = await site.phone(), other = await site.phone();
    const { token, deviceId } = await link(site, owner);
    const state = await owner.bootstrap();
    assertPublic(state, room);
    assert.ok(!JSON.stringify(state).includes(token));
    assert.equal(state.rooms.length, 1);
    assert.equal(state.rooms[0].id, room.id);
    assert.equal(state.rooms[0].host, host.name);
    assert.equal(state.rooms[0].joinable, true);
    const destination = { deviceId, roomId: room.id };
    assert.equal((await other.call('device.send', destination, 404)).error, 'DEVICE_NOT_FOUND');
    const sent = await owner.call('device.send', destination);
    assertPublic(sent, room);
    assert.deepEqual(sent, { state: 'sent', ...destination, ttl: 300, expiresAt: state.devices[0].createdAt + 300_000 });
    const first = await site.device('inbox', token);
    assert.match(first.id, /^[\w-]{16,64}$/);
    assert.deepEqual(first, { state: 'invite', name: owner.me.name, id: first.id, ttl: '300',
        game: GAME, code: host.code, node: '0', flags: '1', provider: 'self', hash: room.target.locatorHash });
    await owner.call('device.send', destination);
    const latest = await site.device('inbox', token);
    assert.notEqual(latest.id, first.id);
    assert.deepEqual(latest, { ...first, id: latest.id });
    assert.deepEqual(await site.device('dismiss', token, { id: first.id }, 410), { error: 'INVITE_EXPIRED' });
    assert.deepEqual(await site.device('accept', token, { id: latest.id }), { ...latest, state: 'accepted' });
    assert.deepEqual(await site.device('accept', token, { id: latest.id }, 410), { error: 'INVITE_EXPIRED' });
    assert.deepEqual(await site.device('inbox', token), { state: 'empty', name: owner.me.name });
    await owner.call('device.send', destination);
    assert.deepEqual(await owner.call('device.unlink', { deviceId }), { state: 'unlinked' });
    assert.deepEqual(await site.device('inbox', token, {}, 401), { error: 'DEVICE_NOT_FOUND' });
});

test('pair and invitation expiry follow their own deadlines and do not revoke the linked device', async t => {
    const site = await fixture(t);
    await site.publish();
    const browser = await site.phone();
    const { nonce, secret } = await site.device('pair/start');
    const pending = await browser.call('device.claim', { nonce });
    site.advance(pending.ttl * 1000);
    assert.deepEqual(await site.device('pair/confirm', secret, { claim: pending.claim }, 410),
        { error: 'PAIR_EXPIRED' });
    assert.equal((await browser.call('device.status', { claim: pending.claim }, 410)).error, 'PAIR_EXPIRED');
    const { token, deviceId } = await link(site, browser);
    const sent = await browser.call('device.send', { deviceId, roomId: browser.initial.rooms[0].id });
    site.advance(sent.ttl * 1000 - 1);
    const { id, ttl } = await site.device('inbox', token);
    assert.equal(ttl, '1');
    site.advance(1);
    assert.deepEqual(await site.device('accept', token, { id }, 410), { error: 'INVITE_EXPIRED' });
    assert.deepEqual(await site.device('inbox', token), { state: 'empty', name: browser.me.name });
});

test('relay downtime never delivers cached routing fields or reports a credential failure', async t => {
    const site = await fixture(t);
    await site.publish();
    const browser = await site.phone();
    const { token, deviceId } = await link(site, browser);
    const destination = { deviceId, roomId: browser.initial.rooms[0].id };
    await browser.call('device.send', destination);
    const { id } = await site.device('inbox', token);
    await site.stopRelay();
    assert.deepEqual(await site.device('inbox', token, {}, 503), { error: 'offline' });
    assert.deepEqual(await site.device('accept', token, { id }, 503), { error: 'offline' });
    assert.equal((await browser.call('device.send', destination, 503)).error, 'offline');
    const state = await browser.bootstrap();
    assert.equal(state.online, false);
    assert.deepEqual(state.rooms, []);
    assert.equal(state.devices[0].id, deviceId);
});

test('a withdrawn host cannot leave a usable invite in the Switch inbox', async t => {
    const site = await fixture(t);
    const host = await site.publish();
    const browser = await site.phone();
    const roomId = browser.initial.rooms[0].id;
    const channel = 'room:' + roomId;
    await browser.call('chat.send', { channel, clientId: 'room-post', text: 'Hello!' });
    assert.equal((await browser.call('chat.list', { channel })).messages.length, 1);
    const { token, deviceId } = await link(site, browser);
    await browser.call('device.send', { deviceId, roomId });
    const { id } = await site.device('inbox', token);
    assert.ok(id);
    host.close();
    await until(async () => !await site.privateRoom(), 'room host disconnected');
    assert.deepEqual(await site.device('inbox', token), { state: 'empty', name: browser.me.name });
    assert.deepEqual(await site.device('accept', token, { id }, 410), { error: 'INVITE_EXPIRED' });
    assert.equal((await browser.call('device.send', { deviceId, roomId }, 409)).error, 'ROOM_UNAVAILABLE');
    assert.equal((await browser.call('chat.list', { channel }, 403)).error, 'channel_forbidden');
    assert.equal((await browser.call('chat.send',
        { clientId: 'ended', card: { kind: 'room', id: roomId } }, 409)).error, 'card_unavailable');
});

test('accept rechecks the program even when the room ID, application and routing are unchanged', async t => {
    const site = await fixture(t);
    const peer = await site.publish();
    async function declare(program) {
        const metadata = Buffer.alloc(272);
        metadata.writeBigUInt64LE(program);
        metadata.writeBigUInt64LE(LCID, 8);
        peer.send(0x21, metadata);
        await peer.barrier();
        return site.privateRoom();
    }
    const room = await declare(LCID);
    const browser = await site.phone();
    const { token, deviceId } = await link(site, browser);
    await browser.call('device.send', { deviceId, roomId: room.id });
    const { id } = await site.device('inbox', token);
    const changed = await declare(LCID + 1n);
    assert.equal(changed.id, room.id);
    assert.equal(changed.app, room.app);
    assert.deepEqual(changed.target, room.target);
    assert.notEqual(changed.program, room.program);
    assert.deepEqual(await site.device('accept', token, { id }, 410), { error: 'INVITE_EXPIRED' });
});
