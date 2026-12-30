'use strict';

// Simulated console peers and a real relay on loopback. No game or Switch firmware runs here.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ConsolePeer, networkInfo, until } = require('./test-public-e2e');

const LOCAL = '127.0.0.1';
const RISE = 0x0100559011740000n;
const MAGIC = 0x594e414c;
const STANDARD = 4 | 8 | (1 << 21);
const DELIVERY = 1 << 23;
const RETRIES_MS = [90, 210];

async function launch(t) {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'rise-delivery-'));
    const relay = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', '0'], {
        env: {
            LANYWHERE_CONTROL_BIND_ADDRESS: LOCAL, LANYWHERE_UDP_BIND_ADDRESS: LOCAL,
            LANYWHERE_STATE_DIR: state, LANYWHERE_SHUTDOWN_GRACE_MS: '0',
            LANYWHERE_PUBLIC_PORT: '0', LANYWHERE_STATS_PORT: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [relay.stdout, relay.stderr]) stream.on('data', data => output += data);
    t.after(async () => {
        if (relay.exitCode === null && relay.signalCode === null) {
            const exited = once(relay, 'exit');
            relay.kill();
            await exited;
        }
        await fs.rm(state, { recursive: true, force: true });
    });
    return until(() => {
        if (relay.exitCode !== null || relay.signalCode) throw Error(output);
        return Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'Rise relay');
}

test('Main relay advertises Rise UDP delivery', async t => {
    const peer = new ConsolePeer('Guest', await launch(t));
    t.after(() => peer.close());
    await peer.open();
    peer.send(0x0b);
    const supported = (await peer.frame(0x89)).readUInt32LE();
    assert.equal(supported & DELIVERY, DELIVERY, 'missing capability bit 23');
});

function u32(value) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value);
    return b;
}

class Peer extends ConsolePeer {
    constructor(name, port, features) {
        super(name, port);
        this.relayPort = port;
        this.features = features;
        this.reliable = Boolean(features & DELIVERY);
        this.seq = 0;
        this.messageId = 0;
        this.inflight = new Map();
        this.seen = new Map();
        this.expected = new Map();
        this.parts = new Map();
        this.losses = [];
        this.retryExpected = [];
        this.delivered = this.assembled = this.duplicates = this.retries = 0;
    }

    async open() {
        await super.open();
        const relay = this.relayPort;
        const client = this.udp.address().port;
        this.proxy = dgram.createSocket('udp4');
        this.proxy.on('error', e => { this.socketError = e; });
        this.proxy.bind(0, LOCAL);
        await once(this.proxy, 'listening');
        this.port = this.proxy.address().port; // TCP stays directly connected to the relay.
        this.proxy.on('message', (packet, source) => {
            if (source.port !== relay && source.port !== client) return;
            // Match the exact bytes, including the original sequence, even
            // when a second drop targets the first retransmission.
            const retry = this.retryExpected.findIndex(original => original.equals(packet));
            if (retry !== -1) this.retryExpected.splice(retry, 1);
            const i = this.losses.findIndex(match => match(packet));
            if (i !== -1) {
                this.losses.splice(i, 1);
                // The legacy control has no way to replace a missing original.
                if (packet[4] !== 2) this.retryExpected.push(packet);
                return;
            }
            this.proxy.send(packet, source.port === relay ? client : relay, LOCAL);
        });
    }

    close() {
        this.proxy?.close();
        super.close();
    }

    dropOnce(type, match = () => true) {
        this.losses.push(packet => packet[4] === type && match(packet));
    }

    async registerV2() {
        await this.sendUdp(4, u32(this.features));
        const ack = await this.receive(this.datagrams, b => b[4] === 0x84, 'UDP registration');
        assert.deepEqual(ack, Buffer.concat([u32(MAGIC), Buffer.from([0x84]), u32(this.features)]));
    }

    async transmit(type, body) {
        if (!this.reliable) return this.sendUdp(type, body);
        const frame = Buffer.concat([u32(++this.seq), Buffer.from([type]), body]);
        this.inflight.set(this.seq, { frame, start: performance.now(), retries: 0 });
        await this.sendUdp(7, frame);
    }

    async game(destination, recipients, size) {
        const id = ++this.messageId;
        const data = Buffer.alloc(size);
        data.writeUInt32LE(id);
        for (let i = 4; i < size; i++) data[i] = (i * 37 + id + this.index) & 255;
        for (const p of recipients) {
            const broadcast = destination !== p.ip && Boolean(p.features & (1 << 21));
            p.expected.set(this.ip + '/' + id, { data, broadcast });
        }
        const header = Buffer.alloc(size > 1100 ? 16 : 8);
        header.writeUInt32LE(destination);
        header.writeUInt16LE(51000, 4);
        header.writeUInt16LE(51001, 6);
        if (size <= 1100) return this.transmit(2, Buffer.concat([header, data]));
        header.writeUInt32LE(id, 8);
        header.writeUInt16LE(size, 12);
        for (const offset of [0, 1100]) {
            header.writeUInt16LE(offset, 14);
            await this.transmit(5, Buffer.concat([header, data.subarray(offset, offset + 1100)]));
        }
    }

    // Reassemble independently of the relay. Only complete, exact payloads count as reads.
    readGame(type, body) {
        assert([0x82, 0x85, 0x87, 0x88].includes(type));
        const src = body.readUInt32LE();
        assert.equal(body.readUInt16LE(4), 51000);
        assert.equal(body.readUInt16LE(6), 51001);
        let data = body.subarray(8);
        if (type === 0x85 || type === 0x88) {
            const key = src + '/' + body.readUInt32LE(8);
            const offset = body.readUInt16LE(14);
            assert.equal(body.readUInt16LE(12), 1472);
            assert(offset === 0 || offset === 1100);
            assert.equal(body.length - 16, offset ? 372 : 1100);
            const parts = this.parts.get(key) || { type };
            assert.equal(type, parts.type);
            assert(!parts[offset], 'duplicate fragment after sequence filtering');
            parts[offset] = body.subarray(16);
            this.parts.set(key, parts);
            if (!parts[0] || !parts[1100]) return;
            this.parts.delete(key);
            data = Buffer.concat([parts[0], parts[1100]]);
            this.assembled++;
        }
        const key = src + '/' + data.readUInt32LE();
        const expected = this.expected.get(key);
        assert(expected, this.name + ' unexpected, duplicate or misrouted datagram ' + key);
        assert.equal(type === 0x87 || type === 0x88, expected.broadcast);
        assert.deepEqual(data, expected.data);
        this.expected.delete(key);
        this.delivered++;
    }

    async poll() {
        if (this.socketError) throw this.socketError;
        assert(!this.frames.some(f => f.type === 0x85), this.name + ' TCP error');
        for (const packet of this.datagrams.splice(0)) {
            assert.equal(packet.readUInt32LE(), MAGIC);
            const type = packet[4];
            if (!this.reliable) {
                this.readGame(type, packet.subarray(5));
                continue;
            }
            const seq = packet.readUInt32LE(5);
            assert(seq > 0);
            if (type === 0x8a) {
                assert.equal(packet.length, 9);
                assert(seq <= this.seq);
                this.inflight.delete(seq);
                continue;
            }
            assert.equal(type, 0x89, 'expected protected downlink at low rate');
            assert(packet.length <= 1126);
            await this.sendUdp(8, u32(seq));
            if (this.seen.has(seq)) {
                assert.deepEqual(packet, this.seen.get(seq));
                await this.sendUdp(8, u32(seq)); // Duplicate a receipt during recovery.
                this.duplicates++;
                continue;
            }
            this.seen.set(seq, packet);
            this.readGame(packet[9], packet.subarray(10));
        }
        for (const pending of this.inflight.values()) {
            if (pending.retries < RETRIES_MS.length && performance.now() - pending.start >= RETRIES_MS[pending.retries]) {
                pending.retries++;
                this.retries++;
                await this.sendUdp(7, pending.frame);
            }
        }
    }
}

async function flush(peers) {
    try {
        await until(async () => {
            for (const p of peers) await p.poll();
            return peers.every(p => !p.expected.size && !p.inflight.size && !p.parts.size &&
                !p.losses.length && !p.retryExpected.length);
        }, 'all payloads and receipts', 1500);
    } catch (error) {
        error.message += ' ' + JSON.stringify(peers.map(p => ({
            name: p.name, missing: p.expected.size, unacked: p.inflight.size,
            partial: p.parts.size, unusedDrops: p.losses.length, missingRetries: p.retryExpected.length,
        })));
        throw error;
    }
}

async function publish(peers, locked) {
    const [host, ...guests] = peers;
    const info = networkInfo(peers, 4, RISE);
    info[0x62] = Number(locked);
    await host.publish(info);
    for (const p of guests) host.relay(p.index, 4, info);
    await Promise.all(guests.map(async p => {
        const sync = await p.ldn(host, 4);
        assert.equal(sync[0x62], Number(locked));
        assert.equal(sync[0x67], peers.length);
    }));
}

async function room(t, features) {
    const port = await launch(t);
    const peers = [];
    for (const [i, bits] of features.entries()) {
        const peer = new Peer(i ? 'Guest' + i : 'Host', port, bits);
        t.after(() => peer.close());
        await peer.open();
        if (i === 0) await peer.create(RISE);
        else {
            assert.equal(await peer.join(peers[0].code, { game: RISE }), i + 1);
            peer.relay(0, 3, networkInfo([peer], 4, RISE).subarray(0x68, 0xa8));
            await peers[0].ldn(peer, 3);
        }
        await peer.registerV2();
        peers.push(peer);
        await publish(peers, false);
    }
    return peers;
}

// Match the observed counts, using synthetic bytes, ports and pacing. The 543
// game datagrams include two 1472-byte payloads split across four fragments.
for (const upgrade of [false, true]) {
    test('543 guest uplinks, 571 downlinks, one missing original: ' + (upgrade ? 'guest upgraded' : 'legacy control'),
        { timeout: 12000 }, async t => {
            const peers = await room(t, [STANDARD, upgrade ? STANDARD | DELIVERY : STANDARD]);
            const [host, guest] = peers;
            await publish(peers, true);
            for (let n = 1; n <= 571; n++) {
                if (n === 269) guest.dropOnce(upgrade ? 7 : 2, b => b.readUInt32LE(upgrade ? 22 : 17) === n);
                if (n <= 543) {
                    const recipients = !upgrade && n === 269 ? [] : [host];
                    await guest.game(host.ip, recipients, n === 120 || n === 500 ? 1472 : 128);
                }
                await host.game(guest.ip, [guest], 96);
                if (n % 8 === 0) await flush(peers);
            }
            await flush(peers);
            await publish(peers, false);
            await delay(380);
            await flush(peers);
            assert.equal(host.delivered, upgrade ? 543 : 542);
            assert.equal(host.assembled, 2);
            assert.equal(guest.delivered, 571);
            if (upgrade) assert(guest.retries > 0);
            t.diagnostic(`guest->host ${host.delivered}/543, host->guest ${guest.delivered}/571, guest retries ${guest.retries}`);
        });
}

for (const count of [2, 3, 4]) {
    for (const all of [false, true]) {
        test(`Rise lock/return loss with ${count} peers, ${all ? 'all upgraded' : 'only guest 1 upgraded'}`,
            { timeout: 10000 }, async t => {
                const flags = Array.from({ length: count }, (_, i) =>
                    all || i === 1 ? STANDARD | DELIVERY : i === 2 ? 12 : STANDARD);
                const peers = await room(t, flags);
                const outsider = new Peer('Outside', peers[0].relayPort, STANDARD | DELIVERY);
                t.after(() => outsider.close());
                await outsider.open();
                await outsider.create(RISE);
                await outsider.registerV2();
                await publish([outsider], false);
                const clients = [...peers, outsider];
                await peers[1].game(outsider.ip, [], 64);
                await outsider.game(peers[1].ip, [], 64);
                await flush(clients);
                for (const [step, label] of ['lock', 'return', 'lock', 'return'].entries()) {
                    await publish(peers, label === 'lock');
                    for (const p of peers.filter(p => p.reliable)) {
                        if (step === 0) {
                            p.dropOnce(7, b => b[13] === 2);
                            p.dropOnce(0x89, b => b[9] === 0x82);
                        } else if (step === 1) {
                            p.dropOnce(7, b => b[13] === 5 && b.readUInt16LE(28) === 1100);
                            p.dropOnce(0x89, b => b[9] === 0x85 && b.readUInt16LE(24) === 1100);
                        } else if (step === 2) {
                            p.dropOnce(0x8a); // replayed uplink must be ACKed without forwarding twice
                            p.dropOnce(8);    // replayed downlink must be ACKed without a second read
                        } else {
                            // Exercise the second retry on both legs. Lose a
                            // broadcast uplink and a different broadcast's head.
                            const src = peers[p === peers[0] ? 1 : 0].ip;
                            for (let attempt = 0; attempt < 2; attempt++) {
                                p.dropOnce(7, b => b[13] === 2 && b.readUInt32LE(14) === 0xffffffff);
                                p.dropOnce(0x89, b => b[9] === 0x88 && b.readUInt32LE(10) === src &&
                                    b.readUInt16LE(24) === 0);
                            }
                        }
                    }
                    for (const p of peers) {
                        const others = peers.filter(q => q !== p);
                        for (const q of others) {
                            await p.game(q.ip, [q], 64);
                            await p.game(q.ip, [q], 1472);
                        }
                        await p.game(0xffffffff, others, 128);
                        await p.game(peers[0].ip | 255, others, 1472);
                    }
                    await flush(clients);
                }
                await delay(400);
                await flush(clients);
                assert.equal(outsider.delivered, 0);
                for (const p of peers) {
                    assert.equal(p.delivered, 4 * 4 * (count - 1));
                    assert.equal(p.assembled, 4 * 2 * (count - 1));
                    if (p.reliable) {
                        assert(p.retries >= 5);
                        assert(p.duplicates >= 1);
                    }
                }
            });
    }
}
