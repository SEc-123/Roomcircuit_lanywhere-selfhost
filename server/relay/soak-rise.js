'use strict';
// The default suite runs four rounds. Run this file separately for longer loopback sessions.
// RISE_ROUNDS=36 runs 216 modeled lobby-lock-return cycles. The version is
// display metadata. Payloads and advertising data are synthetic, and no
// console firmware or retail game runs here. Totals count each recipient.
// In impaired runs one guest omits a single fragment tail every four cycles.
// The first guest outage starts on a different cycle to isolate both cases.
const test = require('node:test'),
    assert = require('node:assert/strict');
const { spawn } = require('node:child_process'),
    { once } = require('node:events');
const fs = require('node:fs/promises'),
    os = require('node:os'),
    path = require('node:path'),
    dgram = require('node:dgram');
const { setTimeout: delay } = require('node:timers/promises');
const { ConsolePeer, networkInfo, until } = require('./test-public-e2e');
class Peer extends ConsolePeer {
    async open() {
        await super.open();
        this.proxy = dgram.createSocket('udp4');
        this.dropped = 0;
        this.wireMax = 0;
        await new Promise((resolve) => this.proxy.bind(0, '127.0.0.1', resolve));
        this.proxy.on('message', (bytes, source) => {
            this.wireMax = Math.max(this.wireMax, bytes.length);
            if (bytes.length > 1472) {
                this.dropped++;
                return;
            } // MTU1500 path that drops fragmented IPv4 datagrams.
            this.proxy.send(bytes, source.port === this.port ? this.udp.address().port : this.port, '127.0.0.1');
        });
    }
    async sendUdp(type, body = Buffer.alloc(0)) {
        const head = Buffer.alloc(9);
        head.writeUInt32LE(0x594e414c);
        head[4] = type;
        head.writeUInt32LE(this.token, 5);
        await new Promise((resolve, reject) =>
            this.udp.send(Buffer.concat([head, body]), this.proxy.address().port, '127.0.0.1', (error) =>
                error ? reject(error) : resolve(),
            ),
        );
    }
    async registerV2(bits = 12) {
        const features = Buffer.alloc(4);
        features.writeUInt32LE(bits);
        await this.sendUdp(4, features);
        const packet = await this.receive(this.datagrams, (bytes) => bytes[4] === 0x84, 'V2 registration');
        assert.equal(packet.length, 9);
        assert.equal(packet.readUInt32LE(5), bits);
    }
    async fragment(destination, id, total, offset, chunk, sourcePort = 1234, destinationPort = 2345) {
        const header = Buffer.alloc(16);
        header.writeUInt32LE(destination);
        header.writeUInt16LE(sourcePort, 4);
        header.writeUInt16LE(destinationPort, 6);
        header.writeUInt32LE(id, 8);
        header.writeUInt16LE(total, 12);
        header.writeUInt16LE(offset, 14);
        await this.sendUdp(5, Buffer.concat([header, chunk]));
    }
    async sendPayload(destination, id, payload, reverse = false) {
        const offsets = Array.from({ length: Math.ceil(payload.length / 1100) }, (_, i) => i * 1100);
        if (reverse) offsets.reverse();
        for (const offset of offsets)
            await this.fragment(destination, id, payload.length, offset, payload.subarray(offset, offset + 1100));
    }
    close() {
        super.close();
        if (this.proxy) {
            this.proxy.close();
            this.proxy = null;
        }
    }
}

async function launch(t) {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'switch-udp-v2-'));
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', '0'], {
        env: {
            ...Object.fromEntries(
                Object.entries(process.env).filter(([name]) => !/^(LANYWHERE_|ROOMCIRCUIT_)/i.test(name)),
            ),
            LANYWHERE_CONTROL_BIND_ADDRESS: '127.0.0.1',
            LANYWHERE_UDP_BIND_ADDRESS: '127.0.0.1',
            LANYWHERE_STATE_DIR: state,
            LANYWHERE_STATS_PORT: '0',
            LANYWHERE_PUBLIC_PORT: '0',
            LANYWHERE_OPS_PORT: '0',
            LANYWHERE_LANPLAY_PORT: '0',
            LANYWHERE_SHUTDOWN_GRACE_MS: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
    const peers = [];
    t.after(async () => {
        for (const p of peers) p.close();
        if (child.exitCode === null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
        await fs.rm(state, { recursive: true, force: true });
    });
    const port = await until(() => {
        if (child.exitCode !== null) throw Error(output);
        return Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'V2 relay');
    const open = async (name) => {
        const p = new Peer(name, port);
        peers.push(p);
        await p.open();
        return p;
    };
    open.output = () => output;
    return open;
}

const GAME = 0x0100559011740000n,
    FLAGS = 12 | (1 << 21),
    v = require('./room-game-version');
const rounds = +(process.env.RISE_ROUNDS || 12);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 48, 'RISE_ROUNDS must be between 1 and 48');
const rows = [];
for (const count of [2, 3, 4])
    for (const impaired of [false, true]) {
        rows.push({ count, impaired });
    }
test('Rise LCID guest transition matrix', { concurrency: 6, timeout: 180000 }, async (t) => {
    await Promise.all(
        rows.map(({ count, impaired }) =>
            t.test(count + ' ' + (impaired ? 'impaired' : 'steady'), async (t) => {
                const result = {
                    count,
                    impaired,
                    rounds,
                    adChanges: 0,
                    disconnects: 0,
                    missedSyncReplay: 0,
                    version: '16.0.2',
                    wireMax: 0,
                    planned: 0,
                    received: 0,
                    lostInjected: 0,
                    unexpected: 0,
                    unrelatedDuringGap: 0,
                    large: 0,
                    reversed: 0,
                    byDirection: {},
                    byStage: {},
                };
                const start = performance.now(),
                    open = await launch(t),
                    peers = [],
                    all = [],
                    retired = [];
                const make = async (name) => {
                    const p = await open(name);
                    all.push(p);
                    return p;
                };
                const h = await make('Host'),
                    viewer = await make('Other');
                peers.push(h);
                await h.create(GAME);
                await h.registerV2(FLAGS);
                const checkInfo = (info, got) => {
                    for (const [a, b] of [
                        [0, 38],
                        [0x62, 0x68],
                        [0x26a, 0x26c + 132],
                    ])
                        assert.deepEqual(got.subarray(a, b), info.subarray(a, b));
                    for (let i = 0; i < info[0x67]; i++)
                        assert.equal(got.readUInt32LE(0x68 + i * 64), info.readUInt32LE(0x68 + i * 64));
                };
                async function publish(policy, roster = peers, offline = null) {
                    const info = networkInfo(roster, 4, GAME);
                    info.fill(0x15, 16, 32);
                    info[0x62] = policy;
                    info.writeUInt16LE(132, 0x26a);
                    info.fill(++result.adChanges & 255, 0x26c, 0x26c + 132);
                    await h.publish(info);
                    assert(!h.frames.some((f) => f.type === 0x85));
                    for (const p of roster.slice(1)) h.relay(p.index, 4, info);
                    await Promise.all(
                        roster
                            .slice(1)
                            .filter((p) => p !== offline)
                            .map(async (p) => checkInfo(info, await p.ldn(h, 4))),
                    );
                    if (offline) await h.barrier();
                    return info;
                }
                const initial = await publish(0);
                const meta = Buffer.alloc(272);
                meta.writeBigUInt64LE(GAME);
                meta.writeBigUInt64LE(GAME, 8);
                meta.write('Monster Hunter Rise', 16);
                h.send(0x21, meta);
                const version = Buffer.alloc(56);
                version.writeBigUInt64LE(GAME);
                initial.copy(version, 8, 0, 32);
                version.write(result.version, 40);
                h.send(v.SET_REQUEST, version);
                await h.barrier();
                const query = Buffer.alloc(20);
                query.writeUInt32LE(1, 16);
                viewer.send(v.LIST_REQUEST, query);
                const list = await viewer.frame(v.LIST_RESPONSE);
                assert.equal(v.parse(list.subarray(16 + 408), true), result.version);
                await viewer.create(GAME);
                await viewer.registerV2(FLAGS);
                await viewer.publish(networkInfo([viewer], 4, GAME));
                for (let i = 1; i < count; i++) {
                    const p = await make('Guest' + i);
                    assert.equal(await p.join(h.code, { game: GAME }), i + 1);
                    await p.registerV2(FLAGS);
                    p.relay(0, 3, networkInfo([p], 4, GAME).subarray(0x68, 0xa8));
                    await h.ldn(p, 3);
                    peers.push(p);
                    await publish(0);
                }
                let seq = 0,
                    nonce = 0;
                const hb = async (p) => {
                    const n = ++nonce,
                        data = Buffer.alloc(4);
                    data.writeUInt32LE(n);
                    await p.sendUdp(6, data);
                    await p.receive(p.datagrams, (b) => b[4] === 0x86 && b.readUInt32LE(5) === n, 'hb');
                };
                const sumBy = (obj, k) => (obj[k] = (obj[k] || 0) + 1);
                // Independent reassembly. No UDP acknowledgment qualifies as receipt of game data.
                async function traffic(group, stage, step, iterations = 4) {
                    if (group.length < 2) return;
                    const expected = new Map(),
                        parts = new Map();
                    async function send(p, recips, dst, size, rev, drop = false) {
                        const id = ++seq,
                            bytes = Buffer.alloc(size, id % 251);
                        bytes.writeUInt32LE(id);
                        for (const q of recips) {
                            result.planned++;
                            if (drop) result.lostInjected++;
                            else expected.set(id + '-' + q.index, { p, q, bytes, bc: dst !== q.ip });
                        }
                        if (drop) {
                            await p.fragment(dst, id, size, 0, bytes.subarray(0, 1100));
                        } else if (size > 1100) {
                            if (rev) result.reversed++;
                            await p.sendPayload(dst, id, bytes, rev);
                        } else {
                            const header = Buffer.alloc(8);
                            header.writeUInt32LE(dst);
                            header.writeUInt16LE(1234, 4);
                            header.writeUInt16LE(2345, 6);
                            await p.sendUdp(2, Buffer.concat([header, bytes]));
                        }
                    }
                    if (impaired && stage === 'lock' && step % 4 === 1) {
                        const p = peers[1 + (step % (count - 1))];
                        await send(p, [h], h.ip, 1472, false, true);
                    }
                    for (let j = 0; j < iterations; j++) {
                        await Promise.all(
                            group.map(async (p) => {
                                const dest = group.filter((q) => p !== q);
                                for (const q of dest)
                                    await send(
                                        p,
                                        [q],
                                        q.ip,
                                        [64, 1472, 4096, 2205][(step + j) % 4],
                                        !!((j + p.index + step) % 2),
                                    );
                                await send(
                                    p,
                                    dest,
                                    [0xffffffff, 0x0a0dffff, h.ip | 255, p.ip | 255][(step + j) % 4],
                                    j % 2 ? 1472 : 128,
                                    !!(step % 2),
                                );
                            }),
                        );
                        await delay(25);
                    }
                    const collect = () => {
                        for (const q of group)
                            while (q.datagrams.length) {
                                const b = q.datagrams.shift(),
                                    type = b[4];
                                assert.equal(b.readUInt32LE(), 0x594e414c);
                                assert([0x82, 0x85, 0x87, 0x88].includes(type));
                                assert.equal(b.readUInt16LE(9), 1234);
                                assert.equal(b.readUInt16LE(11), 2345);
                                let body = b.subarray(13);
                                if (type === 0x85 || type === 0x88) {
                                    const key = q.index + '-' + b.readUInt32LE(13),
                                        size = b.readUInt16LE(17),
                                        off = b.readUInt16LE(19);
                                    if (!parts.has(key))
                                        parts.set(key, { src: b.readUInt32LE(5), type, size, pieces: new Map(), n: 0 });
                                    const f = parts.get(key);
                                    assert.equal(f.type, type);
                                    assert.equal(f.src, b.readUInt32LE(5));
                                    assert.equal(f.size, size);
                                    assert(!f.pieces.has(off));
                                    assert.equal(off % 1100, 0);
                                    assert.equal(b.length - 21, Math.min(size - off, 1100));
                                    f.pieces.set(off, b.subarray(21));
                                    f.n += b.length - 21;
                                    if (f.n < size) continue;
                                    assert.equal(f.n, size);
                                    body = Buffer.concat([...f.pieces].sort((a, b) => a[0] - b[0]).map((x) => x[1]));
                                    parts.delete(key);
                                    result.large++;
                                }
                                const key = body.readUInt32LE() + '-' + q.index,
                                    e = expected.get(key);
                                assert(e, 'duplicate, unexpected or misrouted ' + key);
                                assert.equal(e.bc, type === 0x87 || type === 0x88);
                                assert.equal(e.p.ip, b.readUInt32LE(5));
                                assert.deepEqual(body, e.bytes);
                                result.received++;
                                sumBy(result.byDirection, e.p.index + '>' + q.index);
                                sumBy(result.byStage, stage);
                                if (stage === 'gap' || stage === 'roster') result.unrelatedDuringGap++;
                                expected.delete(key);
                            }
                        return !expected.size;
                    };
                    try {
                        await until(collect, stage + ' delivery', 750);
                    } catch (err) {
                        result.unexpected += expected.size;
                        throw Error(err.message + ' pending=' + [...expected.keys()].join(','), { cause: err });
                    }
                    assert.equal(parts.size, 0);
                    assert.equal(viewer.datagrams.length, 0);
                    for (const p of retired) assert.equal(p.datagrams.length, 0);
                }
                for (let i = 0; i < rounds; i++) {
                    await Promise.all([viewer, ...peers.slice(1)].map((p) => p.barrier()));
                    await publish(1);
                    await traffic(peers, 'lock', i);
                    await publish(1);
                    await traffic(peers, 'adRefresh', i);
                    if (impaired && i % 2 === 0) {
                        const seat = 1 + (Math.floor(i / 2) % (count - 1)),
                            old = peers[seat];
                        const re = new RegExp('se cortó seat ' + (seat + 1), 'g'),
                            before = (open.output().match(re) || []).length;
                        old.tcp.destroy();
                        retired.push(old);
                        result.disconnects++;
                        await until(() => (open.output().match(re) || []).length > before, 'guest detached');
                        const latest = await publish(1, peers, old);
                        await traffic(
                            peers.filter((p) => p !== old),
                            'gap',
                            i,
                        );
                        const fresh = await make('Resume' + i),
                            token = Buffer.alloc(4);
                        token.writeUInt32LE(old.token);
                        fresh.send(6, token, Buffer.from(h.code));
                        assert.equal(await fresh.room(GAME), count);
                        for (const k of ['index', 'ip', 'token', 'code']) assert.equal(fresh[k], old[k]);
                        await fresh.registerV2(FLAGS);
                        checkInfo(latest, await fresh.ldn(h, 4));
                        result.missedSyncReplay++;
                        peers[seat] = fresh;
                        await hb(old);
                        await traffic(peers, 'resume', i);
                    }
                    await publish(0);
                    await traffic(peers, 'return', i);
                    if (i % 3 === 0) {
                        const rest = peers.slice(0, -1);
                        await publish(0, rest);
                        await traffic(rest, 'roster', i);
                        assert.equal(peers.at(-1).datagrams.length, 0);
                        await publish(0);
                        await traffic(peers, 'readmit', i);
                    }
                    await Promise.all(peers.map(hb));
                }
                for (const p of all) {
                    assert.equal(p.dropped, 0);
                    assert.equal(p.datagrams.length, 0);
                    result.wireMax = Math.max(result.wireMax, p.wireMax);
                }
                assert(result.wireMax <= 1125);
                const guest = peers.at(-1);
                guest.send(3);
                await guest.barrier();
                const line = await until(
                    () =>
                        open
                            .output()
                            .split('\n')
                            .find((l) => l.includes('rise.flow ')),
                    'flow',
                );
                const flow = JSON.parse(line.split('rise.flow ')[1]);
                assert.equal(flow.peers.length, count);
                result.relayQueued = flow.peers.reduce((n, p) => n + p.udpQueued, 0);
                for (const p of flow.peers)
                    for (const k of ['limited', 'blocked', 'unsupported', 'queueDrops', 'sendErrors', 'sourceMismatch'])
                        assert.equal(p[k], 0);
                result.ms = Math.round(performance.now() - start);
                assert.equal(result.relayQueued, result.received);
                assert.equal(result.planned, result.received + result.lostInjected);
                assert.equal(Object.keys(result.byDirection).length, count * (count - 1));

                console.log(JSON.stringify(result));
            }),
        ),
    );
});
