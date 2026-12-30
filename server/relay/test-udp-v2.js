'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { spawn } = require('node:child_process'), { once } = require('node:events');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path'), dgram = require('node:dgram');
const { setTimeout: delay } = require('node:timers/promises');
const { ConsolePeer, networkInfo, u64, until } = require('./test-public-e2e');
const { create: reassembler } = require('./udp-fragments');
const stream = require('./tcp-stream-protocol');

class Peer extends ConsolePeer {
    async open() {
        await super.open();
        this.proxy = dgram.createSocket('udp4'); this.dropped = 0; this.wireMax = 0;
        await new Promise(resolve => this.proxy.bind(0, '127.0.0.1', resolve));
        this.proxy.on('message', (bytes, source) => {
            this.wireMax = Math.max(this.wireMax, bytes.length);
            if (bytes.length > 1472) { this.dropped++; return; } // MTU1500 path that drops fragmented IPv4 datagrams.
            this.proxy.send(bytes, source.port === this.port ? this.udp.address().port : this.port, '127.0.0.1');
        });
    }
    async sendUdp(type, body = Buffer.alloc(0)) {
        const head = Buffer.alloc(9); head.writeUInt32LE(0x594e414c); head[4] = type; head.writeUInt32LE(this.token, 5);
        await new Promise((resolve, reject) => this.udp.send(Buffer.concat([head, body]), this.proxy.address().port,
            '127.0.0.1', error => error ? reject(error) : resolve()));
    }
    async registerV2(bits = 12) {
        const features = Buffer.alloc(4); features.writeUInt32LE(bits);
        await this.sendUdp(4, features);
        const packet = await this.receive(this.datagrams, bytes => bytes[4] === 0x84, 'V2 registration');
        assert.equal(packet.length, 9); assert.equal(packet.readUInt32LE(5), bits);
    }
    async fragment(destination, id, total, offset, chunk, sourcePort = 1234, destinationPort = 2345) {
        const header = Buffer.alloc(16); header.writeUInt32LE(destination); header.writeUInt16LE(sourcePort, 4);
        header.writeUInt16LE(destinationPort, 6); header.writeUInt32LE(id, 8); header.writeUInt16LE(total, 12); header.writeUInt16LE(offset, 14);
        await this.sendUdp(5, Buffer.concat([header, chunk]));
    }
    async sendPayload(destination, id, payload, reverse = false) {
        const offsets = Array.from({ length: Math.ceil(payload.length / 1100) }, (_, i) => i * 1100);
        if (reverse) offsets.reverse();
        for (const offset of offsets) await this.fragment(destination, id, payload.length, offset, payload.subarray(offset, offset + 1100));
    }
    async payload(source, expected) {
        const assembler = reassembler(), owner = {};
        const value = await until(() => {
            while (this.datagrams.length) {
                const bytes = this.datagrams.shift();
                if (bytes[4] === 0x82) {
                    assert.equal(bytes.readUInt32LE(5), source.ip);
                    return bytes.subarray(13);
                }
                if (bytes[4] !== 0x85) continue;
                assert.equal(bytes.readUInt32LE(5), source.ip); assert.equal(bytes.readUInt16LE(9), 1234);
                assert.equal(bytes.readUInt16LE(11), 2345); assert(bytes.length <= 1121);
                const complete = assembler.push(owner, bytes.readUInt32LE(13), bytes.subarray(5, 13).toString('hex'),
                    bytes.readUInt16LE(17), bytes.readUInt16LE(19), bytes.subarray(21));
                if (complete) return complete;
            }
            return null;
        }, 'complete game datagram');
        assert.deepEqual(value, expected);
    }
    close() { super.close(); if (this.proxy) { this.proxy.close(); this.proxy = null; } }
}

async function launch(t) {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'switch-udp-v2-'));
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', '0'], {
        env: { ...process.env, LANYWHERE_STATE_DIR: state, LANYWHERE_STATS_PORT: '0', LANYWHERE_PUBLIC_PORT: '0',
            LANYWHERE_OPS_PORT: '0', LANYWHERE_LANPLAY_PORT: '0', LANYWHERE_SHUTDOWN_GRACE_MS: '0' }, stdio: ['ignore','pipe','pipe'] });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => output += data);
    const peers = [];
    t.after(async () => { for (const p of peers) p.close(); if (child.exitCode === null) { const exited = once(child,'exit'); child.kill(); await exited; }
        await fs.rm(state,{recursive:true,force:true}); });
    const port = await until(() => { if (child.exitCode !== null) throw Error(output); return Number(/datos UDP en (\d+)/.exec(output)?.[1]); }, 'V2 relay');
    const open = async name => { const p = new Peer(name, port); peers.push(p); await p.open(); return p; };
    open.output = () => output;
    return open;
}

test('negotiated datagrams survive an MTU1500 proxy in both directions up to 65507 bytes, with nonce ACKs', async t => {
    const open = await launch(t), a = await open('Alpha'), b = await open('Bravo');
    a.send(11); assert.equal((await a.frame(0x89)).readUInt32LE() & 12, 12);
    await a.create(0n); await b.join(a.code, {game:0n}); await a.registerV2(); await b.registerV2();
    for (const [id, size] of [[1,1472],[2,4096],[3,65507]]) {
        const data = Buffer.alloc(size); for (let i=0;i<size;i++) data[i] = (i*37+id)&255;
        await a.sendPayload(b.ip,id,data,true); await b.payload(a,data);
        await b.sendPayload(a.ip,id,data); await a.payload(b,data);
    }
    const nonce = Buffer.from([3,1,4,1]); await a.sendUdp(6,nonce);
    const ack = await a.receive(a.datagrams,b => b[4]===0x86,'heartbeat ack');
    assert.equal(ack.length,9); assert.deepEqual(ack.subarray(5),nonce);
    assert.equal(a.dropped+b.dropped,0); assert(a.wireMax<=1125 && b.wireMax<=1125);
});

test('fragment owners and room destinations isolate data; re-registration, timeout and duplicates never deliver partial data', async t => {
    const open = await launch(t), a=await open('Alpha'), b=await open('Bravo'), outsider=await open('Outside');
    await a.create(0n); await b.join(a.code,{game:0n}); await outsider.create(0n);
    for(const p of [a,b,outsider]) await p.registerV2();
    const data=Buffer.alloc(1200,0x42);
    await a.fragment(b.ip,1,data.length,0,data.subarray(0,1100));
    await outsider.fragment(b.ip,1,data.length,1100,data.subarray(1100));
    await delay(60); assert.equal(b.datagrams.length,0);
    await a.registerV2(); await a.fragment(b.ip,1,data.length,1100,data.subarray(1100));
    await delay(60); assert.equal(b.datagrams.length,0);
    await delay(2050); await a.fragment(b.ip,1,data.length,0,data.subarray(0,1100));
    await delay(60); assert.equal(b.datagrams.length,0);
    await a.fragment(b.ip,1,data.length,1100,data.subarray(1100)); await b.payload(a,data);
    await a.sendPayload(b.ip,1,data); await delay(60); assert.equal(b.datagrams.length,0);
    await outsider.sendPayload(b.ip,2,data); await delay(60); assert.equal(b.datagrams.length,0);
});

test('a public game keeps forwarding complete datagrams after two missing tails', async t => {
    const open = await launch(t), a = await open('Alpha'), b = await open('Bravo');
    await a.create(); await a.publish(networkInfo([a], 4)); await b.join(a.code);
    b.relay(a.index, 3, networkInfo([b], 4).subarray(0x68, 0xa8));
    await a.ldn(b, 3);
    const info = networkInfo([a, b], 4);
    await a.publish(info); a.relay(b.index, 4, info);
    assert.equal((await b.ldn(a, 4))[0x67], 2);
    await a.registerV2(); await b.registerV2();
    for (const id of [1, 2]) await a.fragment(b.ip, id, 1472, 0, Buffer.alloc(1100, id));
    await a.sendGameData(b.ip, 'small'); await b.gameData(a, 'small');
    await delay(200);
    for (const [id, size] of [[3, 1472], [4, 4096]]) {
        const data = Buffer.alloc(size, id);
        await a.sendPayload(b.ip, id, data, id === 3);
        await b.payload(a, data);
    }
    await a.sendPayload(b.ip, 1, Buffer.alloc(1472, 1));
    await a.sendGameData(b.ip, 'barrier'); await b.gameData(a, 'barrier');
    assert.equal(b.datagrams.length, 0, 'retired ID did not arrive');
    assert.equal(a.dropped + b.dropped, 0);
});

test('mixed rooms deliver small legacy datagrams and report unsupported large legacy deliveries without truncation', async t => {
    const open=await launch(t), modern=await open('Modern'), legacy=await open('Legacy');
    await modern.create(0n); await legacy.join(modern.code,{game:0n}); await modern.registerV2(); await legacy.register();
    const small=Buffer.alloc(1000,0x32); await modern.sendPayload(legacy.ip,1,small); await legacy.payload(modern,small);
    await modern.sendPayload(legacy.ip,2,Buffer.alloc(3000,0x44));
    assert.equal((await modern.frame(0x85))[0],10); await delay(60); assert.equal(legacy.datagrams.length,0);
});


for (const count of [2, 4]) test(`room-scoped LDN broadcast aliases with ${count} players and a separate lobby`, async t => {
    const open = await launch(t), game = 0x0100559011740000n;
    const host = await open('Host'), outside = await open('Other');
    const peers = [host], features = Buffer.from([1 | stream.MEMBER_FEATURE]);
    host.send(1, u64(game), host.nickname(), features);
    assert.equal(await host.room(game), 1);
    await host.publish(networkInfo(peers, 4, game));
    await outside.create(game);
    await outside.publish(networkInfo([outside], 4, game));
    await outside.registerV2();
    await host.registerV2();
    for (let i = 1; i < count; i++) {
        const guest = await open('Guest' + i);
        guest.send(2, Buffer.from(host.code), guest.nickname(), u64(game), features);
        assert.equal(await guest.room(game), i + 1);
        await guest.registerV2();
        guest.relay(0, 3, networkInfo([guest], 4, game).subarray(0x68, 0xa8));
        await host.ldn(guest, 3);
        peers.push(guest);
        const info = networkInfo(peers, 4, game);
        await host.publish(info);
        for (const station of peers.slice(1)) {
            host.relay(station.index, 4, info);
            assert.equal((await station.ldn(host, 4))[0x67], peers.length);
        }
    }
    // The host closes the lobby to new joiners while loading a quest.
    const locked = networkInfo(peers, 4, game);
    locked[0x62] = 1;
    await host.publish(locked);
    for (const station of peers.slice(1)) {
        host.relay(station.index, 4, locked);
        assert.equal((await station.ldn(host, 4))[0x62], 1);
    }
    for (const sender of peers) {
        const receivers = peers.filter(p => p !== sender);
        const wrongSubnet = [1,2,3].map(x => 0x0a0d00ff + (x << 8))
            .find(ip => ip !== (sender.ip | 255) && ip !== (host.ip | 255));
        await sender.sendGameData(wrongSubnet, 'unrelated');
        await sender.sendGameData(outside.ip, 'outside');
        await sender.sendGameData(receivers[0].ip, 'unicast');
        await receivers[0].gameData(sender, 'unicast');
        for (const dst of [sender.ip | 255, host.ip | 255, 0x0a0dffff, 0xffffffff]) {
            await sender.sendGameData(dst, 'broadcast');
            await Promise.all(receivers.map(peer => peer.gameData(sender, 'broadcast')));
        }
        const large = Buffer.alloc(1472, 0x31);
        await sender.sendPayload(host.ip | 255, 1, large, true);
        await Promise.all(receivers.map(peer => peer.payload(sender, large)));
    }
    assert.equal(outside.datagrams.length, 0);
    for (const peer of peers) assert.equal(peer.datagrams.length, 0);
    const guest = peers.at(-1);
    // Neither heartbeat nor rejected TCP streams count as delivered game data.
    await host.sendUdp(6, Buffer.alloc(4, 2));
    await host.receive(host.datagrams, packet => packet[4] === 0x86, 'heartbeat');
    const fields = { op: stream.OP.OPEN, owner: 0, id: 1, nonce: 1n, srcPort: 1234, dstPort: 2345, aux: 32768 };
    host.send(stream.COMMAND, stream.encode(outside.ip, fields, locked.subarray(0, 32)));
    assert.equal(stream.parse(await host.frame(stream.RESPONSE)).op, stream.OP.RST);
    host.send(stream.COMMAND, stream.encode(guest.ip, fields, locked.subarray(0, 32)));
    assert.equal(stream.parse(await guest.frame(stream.RESPONSE)).op, stream.OP.OPEN);
    const reply = { op: stream.OP.OPEN_OK, owner: 1, id: 1, nonce: 1n, aux: 32768 };
    guest.send(stream.COMMAND, stream.encode(host.ip, reply));
    assert.equal(stream.parse(await host.frame(stream.RESPONSE)).op, stream.OP.OPEN_OK);
    const data = { op: stream.OP.DATA, owner: 0, id: 1, nonce: 1n };
    host.send(stream.COMMAND, stream.encode(guest.ip, data, Buffer.from('quest-data')));
    assert.equal(stream.parse(await guest.frame(stream.RESPONSE)).payload.toString(), 'quest-data');
    guest.send(3);
    await guest.barrier();
    const line = await until(() => open.output().split('\n').find(l => l.includes('rise.flow ')), 'session summary');
    const summary = JSON.parse(line.split('rise.flow ')[1]);
    assert(!line.includes('quest-data'));
    assert.equal(summary.leaving, guest.index);
    assert.equal(summary.peers.length, count);
    for (const [index, flow] of summary.peers.entries()) {
        assert.equal(flow.seat, index);
        assert.equal(flow.udpIn, 8);
        assert.equal(flow.unmatched, 2);
        assert.equal(flow.directed, 3);
        assert.equal(flow.fragments, 2);
        assert.equal(flow.assembled, 1);
        assert.equal(flow.tcpRejected, index === 0 ? 1 : 0);
        assert.equal(flow.tcpIn, index === 0 ? 1 : 0);
        assert.equal(flow.tcpQueued, index === guest.index ? 1 : 0);
        assert.equal(Number.isFinite(flow.tcpInAgeMs), index === 0);
        assert.equal(Number.isFinite(flow.tcpOutAgeMs), index === guest.index);
        if (index === 0) assert(Number.isFinite(flow.heartbeatAgeMs));
        else assert.equal(flow.heartbeatAgeMs, null);
        assert(flow.udpQueued >= 5 * (count - 1));
        assert(Number.isFinite(flow.inAgeMs) && Number.isFinite(flow.outAgeMs));
    }
    for (const p of [outside, ...peers]) {
        assert(!line.includes(p.name) && !line.includes(p.code) && !line.includes(String(p.ip)));
    }
});


test('unicast and broadcast delivery kinds are negotiated separately by each recipient', async t => {
    const open = await launch(t);
    const host = await open('Host'), tagged = await open('Tagged');
    const old = await open('Earlier'), outsider = await open('Other');
    const kind = 1 << 21;
    host.send(11);
    assert.equal((await host.frame(0x89)).readUInt32LE() & kind, kind);
    await host.create(0n);
    for (const guest of [tagged, old]) await guest.join(host.code, {game: 0n});
    await outsider.create(0n);
    await host.registerV2();
    await tagged.registerV2(12 | kind);
    await old.registerV2();
    await outsider.registerV2(12 | kind);

    const small = 'same message';
    async function receiveSmall(peer, type) {
        const data = await peer.receive(peer.datagrams, b => b[4] === type, 'small UDP type ' + type);
        assert.equal(data.readUInt32LE(5), host.ip);
        assert.equal(data.subarray(13).toString(), small);
    }
    for (const destination of [tagged.ip, host.ip | 255, 0x0a0dffff, 0xffffffff]) {
        await host.sendGameData(destination, small);
        if (destination === tagged.ip) await receiveSmall(tagged, 0x82);
        else await Promise.all([receiveSmall(tagged, 0x87), receiveSmall(old, 0x82)]);
    }
    const data = Buffer.alloc(1472);
    for (let i = 0; i < data.length; i++) data[i] = i % 239;
    async function receiveFragments(peer, type) {
        const chunks = [];
        for (let i = 0; i < 2; i++) {
            const packet = await peer.receive(peer.datagrams, b => b[4] === type, 'fragment UDP type ' + type);
            assert.equal(packet.readUInt32LE(5), host.ip);
            assert.equal(packet.readUInt16LE(17), data.length);
            chunks.push(packet);
        }
        chunks.sort((a,b) => a.readUInt16LE(19) - b.readUInt16LE(19));
        assert.equal(chunks[0].readUInt32LE(13), chunks[1].readUInt32LE(13));
        assert.deepEqual(chunks.map(c => c.readUInt16LE(19)), [0,1100]);
        assert.deepEqual(Buffer.concat(chunks.map(c => c.subarray(21))), data);
    }
    await host.sendPayload(tagged.ip, 101, data, true);
    await receiveFragments(tagged, 0x85);
    await host.sendPayload(host.ip | 255, 102, data, true);
    await Promise.all([receiveFragments(tagged, 0x88), receiveFragments(old, 0x85)]);
    await tagged.registerV2(12);
    await host.sendGameData(0xffffffff, small);
    await Promise.all([receiveSmall(tagged, 0x82), receiveSmall(old, 0x82)]);
    for (const peer of [host, tagged, old, outsider]) assert.equal(peer.datagrams.length, 0);
});

async function threePlayers(t) {
    const open = await launch(t), game = 0x0100559011740000n;
    const host = await open('Host'), one = await open('One'), two = await open('Two');
    const peers = [host];
    await host.create(game);
    await host.registerV2();
    const publish = async (roster = peers, session = 1, policy = 0) => {
        const info = networkInfo(roster, 4, game);
        info[16] = session;
        info[0x62] = policy;
        await host.publish(info);
        assert(!host.frames.some(frame => frame.type === 0x85));
    };
    await publish();
    for (const guest of [one, two]) {
        await guest.join(host.code, { game });
        await guest.registerV2();
        guest.relay(0, 3, networkInfo([guest], 4, game).subarray(0x68, 0xa8));
        await host.ldn(guest, 3);
        peers.push(guest);
        await publish();
    }
    return { open, game, host, one, two, publish };
}

async function heartbeat(peer) {
    await peer.sendUdp(6, Buffer.alloc(4));
    await peer.receive(peer.datagrams, b => b[4] === 0x86, 'heartbeat response');
}

test('a delayed heartbeat or data from the detached socket cannot take back a resumed UDP route', async t => {
    const { open, game, host, one, two } = await threePlayers(t);
    one.tcp.destroy();
    await until(() => open.output().includes('se cortó seat 2'), 'first guest detached');
    const fresh = await open('Resumed');
    const token = Buffer.alloc(4);
    token.writeUInt32LE(one.token);
    fresh.send(6, token, Buffer.from(host.code));
    assert.equal(await fresh.room(game), 3);
    assert.equal(fresh.index, one.index);
    assert.equal(fresh.ip, one.ip);
    await fresh.registerV2();
    await one.sendGameData(two.ip, 'stale');
    await heartbeat(one);
    await host.sendGameData(0xffffffff, 'broadcast');
    await two.gameData(host, 'broadcast');
    await fresh.gameData(host, 'broadcast');
    await host.sendGameData(one.ip, 'unicast');
    await fresh.gameData(host, 'unicast');
    one.assertNoGameData();

    // A previously unseen NAT port may take over immediately. Even the old
    // port may be explicitly registered again without waiting for a timeout.
    const rebound = await open('NAT');
    rebound.token = fresh.token;
    await heartbeat(rebound);
    await host.sendGameData(one.ip, 'rebound');
    await rebound.gameData(host, 'rebound');
    await one.registerV2();
    await host.sendGameData(one.ip, 'registered again');
    await one.gameData(host, 'registered again');
});

test('UDP fragments cross a lock or unrelated departure, never a new session or admission boundary', async t => {
    const { host, one, two, publish } = await threePlayers(t);
    let id = 0;
    async function split(recipient, change, allowed = false) {
        const data = Buffer.alloc(1472, ++id);
        await one.fragment(recipient.ip, id, data.length, 0, data.subarray(0, 1100));
        await heartbeat(one); // the first fragment reached the relay before PUBLISH
        await change();
        await one.fragment(recipient.ip, id, data.length, 1100, data.subarray(1100));
        if (allowed) await recipient.payload(one, data);
        await one.sendGameData(recipient.ip, 'barrier');
        await recipient.gameData(one, 'barrier');
        assert.equal(recipient.datagrams.length, 0);
    }
    await split(two, () => publish(undefined, 1, 1), true);
    await split(host, () => publish([host, one]), true);
    await publish();
    await split(two, async () => { await publish([host, two]); await publish(); });
    await split(two, async () => { await publish([host, one]); await publish(); });
    await publish([host, two]);
    await split(two, () => publish());
    await split(two, async () => { await host.publish(); await publish(); });
    await split(two, () => publish(undefined, 2));
});

test('a delayed UDP heartbeat across two consecutive RESUMEs must not redirect current guest traffic', async t => {
    const { open, game, host, one, two, publish } = await threePlayers(t);
    await publish(undefined, 1, 1);
    const token = Buffer.alloc(4);
    token.writeUInt32LE(one.token);
    async function resume(old, n) {
        old.tcp.destroy();
        await until(() => (open.output().match(/se cortó seat 2/g) || []).length === n, 'guest detached');
        const next = await open('Rejoined' + n);
        next.send(6, token, Buffer.from(host.code));
        assert.equal(await next.room(game), 3);
        for (const key of ['index', 'ip', 'token']) assert.equal(next[key], one[key]);
        await next.registerV2();
        await host.sendGameData(one.ip, 'before');
        await next.gameData(host, 'before');
        return next;
    }
    // Hold an actual heartbeat in the guest's UDP proxy until two RESUMEs complete.
    const forward = one.proxy.listeners('message')[0];
    one.proxy.off('message', forward);
    const captured = once(one.proxy, 'message');
    await one.sendUdp(6, Buffer.alloc(4, 17));
    const [delayed, source] = await captured;
    one.proxy.on('message', forward);
    const start = performance.now();
    const previous = await resume(one, 1);
    const current = await resume(previous, 2);
    await heartbeat(previous);
    forward(delayed, source);
    await one.receive(one.datagrams, b => b[4] === 0x86 && b[5] === 17, 'delayed heartbeat ACK');
    const elapsed = Math.round(performance.now() - start);
    assert(elapsed < 2000, 'outside the reorder window');
    await host.sendGameData(0xffffffff, 'quest');
    await two.gameData(host, 'quest');
    await two.sendGameData(one.ip, 'reply');
    await two.sendGameData(host.ip, 'other');
    await host.gameData(two, 'other');
    const traffic = p => p.datagrams.filter(b => b[4] === 0x82).map(b => b.toString('ascii', 13)).sort();
    await until(() => [one, previous, current].flatMap(traffic).length >= 2, 'guest packets');
    const got = [one, previous, current].map(traffic);
    console.log(JSON.stringify({ elapsed, first: got[0], second: got[1], current: got[2] }));
    await heartbeat(current);
    await host.sendGameData(one.ip, 'restored');
    await current.receive(current.datagrams, b => b.toString('ascii', 13) === 'restored', 'recovery');
    assert.deepEqual(got, [[], [], ['quest', 'reply']]);
});

test('live NAT changes keep reordered data, permit rapid re-registration, and allow the route to revert', async t => {
    const { open, host, one } = await threePlayers(t);
    const next = await open('NAT');
    next.token = one.token;
    const verify = async (receiver, body) => {
        await host.sendGameData(one.ip, body);
        await receiver.gameData(host, body);
    };
    await next.sendGameData(host.ip, 'after remap');
    await host.gameData(one, 'after remap');
    await heartbeat(one);
    await verify(next, 'after delayed heartbeat');
    await heartbeat(next);
    await one.sendGameData(host.ip, 'reordered');
    await host.gameData(one, 'reordered');
    await verify(next, 'after delayed data');
    await delay(300);
    await heartbeat(one);
    await verify(one, 'NAT returned');
    await next.registerV2();
    await next.registerV2();
    await verify(next, 'registered twice');
    await one.registerV2();
    await verify(one, 'explicit return');
    next.assertNoGameData();
});

test('a retired guest UDP mapping can be rediscovered when the reorder window expires', async t => {
    const { open, host, one, game } = await threePlayers(t);
    one.tcp.destroy();
    await until(() => open.output().includes('se cortó seat 2'), 'guest detached');
    const fresh = await open('Fresh');
    const token = Buffer.alloc(4);
    token.writeUInt32LE(one.token);
    fresh.send(6, token, Buffer.from(host.code));
    assert.equal(await fresh.room(game), 3);
    await fresh.registerV2();
    await delay(2050);
    await heartbeat(one);
    await host.sendGameData(one.ip, 'rediscovered');
    await one.gameData(host, 'rediscovered');
    fresh.assertNoGameData();
});

const RECOVERY = 1 << 23, TRACKED_FEATURES = RECOVERY | (1 << 21) | 12;
function u32(n) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    return bytes;
}
function tracked(seq, destination, data) {
    return Buffer.concat([u32(seq), Buffer.from([2]), u32(destination), u32(51000 + 51001 * 65536), Buffer.from(data)]);
}
async function receipt(peer, sequence) {
    const ack = await peer.receive(peer.datagrams, b => b[4] === 0x8a, 'tracked receipt');
    assert.deepEqual(ack, Buffer.concat([u32(0x594e414c), Buffer.from([0x8a]), u32(sequence)]));
}
async function trackedPacket(peer, source, data) {
    const packet = await peer.receive(peer.datagrams, b => b[4] === 0x89, 'tracked downlink');
    assert.equal(packet.readUInt32LE(), 0x594e414c);
    assert.notEqual(packet.readUInt32LE(5), 0);
    assert.equal(packet[9], 0x82);
    assert.equal(packet.readUInt32LE(10), source.ip);
    assert.equal(packet.toString('utf8', 18), data);
    return packet;
}

test('tracked UDP requires an actual Rise room, full V2 features, valid data and host admission', async t => {
    const { open, host, one, two, publish } = await threePlayers(t);
    for (const game of [0n, 0x0100000000abc000n]) {
        const other = await open('Other');
        await other.create(game);
        await other.registerV2();
        await other.sendUdp(4, u32(TRACKED_FEATURES));
        await heartbeat(other);
        assert.deepEqual(other.datagrams, []);
    }
    for (const bit of [4, 8, 1 << 21]) await one.sendUdp(4, u32(TRACKED_FEATURES ^ bit));
    await one.sendUdp(7, tracked(1, two.ip, 'unnegotiated'));
    await heartbeat(one);
    assert.deepEqual(one.datagrams, []);
    await one.registerV2(TRACKED_FEATURES);
    await publish([host, two]);
    await one.sendUdp(7, tracked(1, two.ip, 'not admitted'));
    await heartbeat(one);
    await publish();
    const badType = tracked(1, two.ip, 'invalid'); badType[4] = 6;
    const badRange = tracked(1, two.ip, Buffer.alloc(9)); badRange[4] = 5;
    for (const bytes of [u32(1), badType, badRange, tracked(0, two.ip, 'zero'),
        tracked(1, two.ip, '').subarray(0, 12), tracked(1, two.ip, Buffer.alloc(1101))])
        await one.sendUdp(7, bytes);
    await heartbeat(one);
    assert.deepEqual(one.datagrams, []);
    await one.sendUdp(7, tracked(1, two.ip, 'first'));
    await receipt(one, 1);
    await two.gameData(one, 'first');
    await one.sendGameData(two.ip, 'ordinary');
    await two.gameData(one, 'ordinary');
    await one.registerV2(TRACKED_FEATURES);
    await one.sendUdp(7, tracked(1, two.ip, 'delayed copy'));
    await receipt(one, 1);
    await one.sendUdp(7, tracked(2, two.ip, 'next'));
    await receipt(one, 2);
    await two.gameData(one, 'next');
    assert.deepEqual(two.datagrams, []);
});

test('a new tracked packet can rebind but a duplicate, late packet or stale ACK cannot steal a live route', async t => {
    const { open, host, one } = await threePlayers(t);
    await one.registerV2(TRACKED_FEATURES);
    const nat = await open('NAT');
    nat.token = one.token;
    await nat.sendUdp(7, tracked(5, host.ip, 'rebound'));
    await receipt(nat, 5);
    await host.gameData(one, 'rebound');
    await delay(270); // Beyond the live mapping protection for ordinary UDP.
    await one.sendUdp(7, tracked(5, host.ip, 'duplicate'));
    await receipt(one, 5);
    await one.sendUdp(7, tracked(4, host.ip, 'late'));
    await receipt(one, 4);
    await host.gameData(one, 'late');
    assert.deepEqual(host.datagrams, []);
    await host.sendGameData(one.ip, 'retry');
    const first = await trackedPacket(nat, host, 'retry');
    await one.sendUdp(8, first.subarray(5, 9));
    await nat.sendUdp(8, first.subarray(5, 10)); // Wrong size.
    assert.deepEqual(await trackedPacket(nat, host, 'retry'), first);
    await nat.sendUdp(8, first.subarray(5, 9));
    await delay(300);
    assert.deepEqual(nat.datagrams, []);
    assert.deepEqual(one.datagrams, []);
    one.send(3);
    await one.barrier();
    const line = await until(() => open.output().split('\n').find(l => l.includes('rise.flow ')), 'recovery totals');
    const flows = JSON.parse(line.split('rise.flow ')[1]).peers;
    assert.equal(flows[0].udpQueued, 2);
    assert.equal(flows[1].udpIn, 2);
    assert.equal(flows[1].trackedIn, 2);
    assert.equal(flows[1].duplicateIn, 1);
    assert.equal(flows[1].trackedOut, 1);
    assert.equal(flows[1].ackedOut, 1);
    assert.equal(flows[1].retriedOut, 1);
    assert.equal(flows[1].expiredOut, 0);
    assert.equal(flows[1].udpQueued, 1);
    assert(!line.includes('rebound'));
});

test('unacknowledged packets expire after two retries and do not cross roster, session or RESUME boundaries', async t => {
    const { open, game, host, one, two, publish } = await threePlayers(t);
    await one.registerV2(TRACKED_FEATURES);
    const start = performance.now();
    await two.sendGameData(one.ip, 'lost');
    const lost = await trackedPacket(one, two, 'lost');
    assert.deepEqual(await trackedPacket(one, two, 'lost'), lost);
    assert(performance.now() - start >= 85);
    assert.deepEqual(await trackedPacket(one, two, 'lost'), lost);
    assert(performance.now() - start >= 200);
    await delay(220);
    for (const change of [
        async () => { await publish([host, one]); await publish(); },
        async () => { await publish([host, two]); await publish(); },
        async () => { await publish(undefined, 2); },
    ]) {
        await two.sendGameData(one.ip, 'previous');
        await trackedPacket(one, two, 'previous');
        await change();
        await delay(250);
        assert.deepEqual(one.datagrams, []);
    }
    await two.sendGameData(one.ip, 'before resume');
    const previous = await trackedPacket(one, two, 'before resume');
    one.tcp.destroy();
    await until(() => open.output().includes('se cortó seat 2'), 'tracked guest detached');
    const fresh = await open('Resumed');
    fresh.send(6, u32(one.token), Buffer.from(host.code));
    assert.equal(await fresh.room(game), 3);
    await fresh.registerV2(TRACKED_FEATURES);
    await one.sendUdp(7, tracked(1, two.ip, 'detached'));
    await heartbeat(one);
    await two.sendGameData(fresh.ip, 'now');
    const current = await trackedPacket(fresh, two, 'now');
    assert.equal(current.readUInt32LE(5), ((previous.readUInt32LE(5) + 1) >>> 0) || 1);
    await fresh.sendUdp(8, current.subarray(5, 9));
    await delay(300);
    for (const peer of [one, two, fresh]) assert.deepEqual(peer.datagrams, []);
});

test('replay window handles wrap and downlink limits retain best-effort service', () => {
    const recovery = require('./udp-recovery'), owner = {};
    assert.deepEqual([0xfffffffe, 1, 0xffffffff, 1, 0xfffffffe, 1024, 0xffffffff].map(seq => recovery.receive(owner, seq)),
        ['new', 'new', 'reordered', 'duplicate', 'duplicate', 'new', 'duplicate']);
    const out = [], wire = recovery.create({
        send: packet => { out.push(packet); return true; }, eligible: () => false, downlinkType: 0x89,
    });
    const data = Buffer.from([0x4c, 0x41, 0x4e, 0x59, 0x82]);
    const room = { members: Array.from({length: 172}, () => ({ udp: {}, udpSequence: 0xffffffff })) };
    for (const member of room.members) {
        member.room = room;
        for (let i = 0; i < 25; i++) wire.deliver(owner, member, data);
    }
    assert.equal(out[0].readUInt32LE(5), 1);
    assert.equal(out[23].readUInt32LE(5), 24);
    assert.equal(out[24], data);
    assert.equal(out.filter(b => b[4] === 0x89).length, 4096);
    assert.equal(out.at(-1), data);
    wire.ack(room.members[0], 1);
    wire.deliver(owner, room.members.at(-1), data);
    assert.equal(out.at(-1)[4], 0x89);
    wire.discard(room.members[0], true);
});

test('Rise refresh on the same socket retains both acknowledged pieces and pending retries', async t => {
    const { one, two, publish } = await threePlayers(t);
    await publish();
    await one.registerV2(TRACKED_FEATURES);
    const bytes = Buffer.alloc(1472, 0x35);
    const part = async (seq, off) => {
        const metadata = Buffer.alloc(16);
        metadata.writeUInt32LE(two.ip);
        metadata.writeUInt16LE(1234, 4);
        metadata.writeUInt16LE(2345, 6);
        metadata.writeUInt32LE(17, 8);
        metadata.writeUInt16LE(bytes.length, 12);
        metadata.writeUInt16LE(off, 14);
        await one.sendUdp(7, Buffer.concat([u32(seq), Buffer.from([5]), metadata, bytes.subarray(off, off + 1100)]));
        await receipt(one, seq);
    };
    await part(11,0);
    await two.sendGameData(one.ip,'awaiting ACK');
    const pending = await trackedPacket(one,two,'awaiting ACK');
    await one.registerV2(TRACKED_FEATURES);
    await part(12,1100);
    await two.payload(one,bytes);
    assert.deepEqual(await trackedPacket(one,two,'awaiting ACK'),pending);
    await one.sendUdp(8,pending.subarray(5,9));
    await heartbeat(one);
    await delay(365);
    assert.equal(one.datagrams.length,0);
    assert.equal(two.datagrams.length,0);
});
