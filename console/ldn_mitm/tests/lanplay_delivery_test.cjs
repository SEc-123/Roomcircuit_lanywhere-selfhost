'use strict';
const assert = require('node:assert/strict');
const {Native, router, membership, delay, until, hash, payload} = require('./lanplay_multi_test.cjs');

function udpCount(receiver, sender, id, size) {
    const events = receiver.events.filter(e => e.event === 'udp' && e.peer === sender.ip && e.id === id);
    if (events.length) {
        assert.equal(events[0].size, size);
        assert.equal(events[0].hash, hash(payload(sender.ip, id, size)));
    }
    return events.length;
}

async function symmetricTails(relay, sender, guest, endpoints) {
    // Reframe one real UDP packet with reversed part order and a 257-byte tail.
    const parts = [];
    const capture = wire => {
        if (wire[0] === 3 && wire.readUInt32BE(1) === sender.ip && wire.readUInt32BE(5) === guest.ip)
            parts[wire[11]] = wire.subarray(17);
    };
    relay.sock.on('message', capture);
    sender.cmd(`UDP ${guest.ip} 976 1250`);
    await until(() => udpCount(guest, sender, 976, 1250) === 1, 'original fork datagram');
    relay.sock.off('message', capture);
    const full = Buffer.concat(parts);
    assert.equal(full.length, 1029 + 257);
    const dest = endpoints.get(guest.ip);
    for (const little of [true, false]) {
        for (const i of [1, 0]) {
            const header = Buffer.alloc(17);
            header[0] = 3;
            full.copy(header, 1, 12, 20);
            const write = little ? 'writeUInt16LE' : 'writeUInt16BE';
            header[write](little ? 850 : 851, 9);
            header[11] = i; header[12] = 2;
            const body = full.subarray(i * 1029, (i + 1) * 1029);
            header[write](body.length, 13); header[write](1029, 15);
            relay.sock.send(Buffer.concat([header, body]), dest.port, dest.address);
        }
        await until(() => udpCount(guest, sender, 976, 1250) === (little ? 2 : 3), 'out-of-order fork packet');
    }
}

async function gracefulClose(host, guest, other, frames) {
    const fixed = async (peer, id, expected) => {
        host.cmd(`OPEN ${peer.ip} ${id} 48300`);
        await until(() => host.last('sentopen')?.id === id, 'fixed source port');
        assert.equal(host.last('sentopen').ok, expected);
        if (expected)
            await until(() => host.events.some(e => e.event === 'stream' && e.op === 2 &&
                e.id === id && e.peer === peer.ip), 'same source port reaches a different guest');
    };
    // Repeat over more than the application's flow table capacity.
    for (let id = 300; id < 318; ++id) {
        const before = guest.events.length;
        const sent = op => host.events.some(e => e.event === 'stream' && e.op === op && e.id === id);
        host.cmd(`OPEN ${guest.ip} ${id}`);
        await until(() => sent(2), 'open stream');
        if (id === 300) await fixed(guest, 601, false); // Active tuple.
        host.cmd(`DATA ${guest.ip} ${id} 512`);
        await until(() => sent(6) && guest.events.slice(before).some(e => e.event === 'stream' && e.op === 3 &&
            e.size === 512 && e.hash === hash(payload(host.ip, id, 512))), 'payload and ack');
        host.cmd(`FIN ${guest.ip} ${id}`);
        await until(() => sent(4), 'return FIN');
        if (id === 300) {
            await delay(60);
            await fixed(guest, 602, false); // Same tuple is in TIME_WAIT.
            await fixed(other, 603, true);
        }
    }
    assert(frames.filter(f => f & 1).length >= 36);
    assert(!frames.some(f => f & 4), 'orderly FIN exchange must not send a reset');
}

async function forkAdmission(driver) {
    const relay = await router(), game = '0x0100A3D008C5C000';
    const nodes = [0, 1, 2].map(i => new Native(relay.port, i, driver));
    const [host, guest, late] = nodes, endpoints = new Map();
    let earlyRoster, pendingConnect, cancelled;
    relay.sock.on('message', (wire, from) => {
        if (wire[0] !== 1 || wire.length < 21) return;
        endpoints.set(wire.readUInt32BE(13), from);
        if (wire.length >= 41 && wire.readUInt32BE(13) === late.ip && wire.readUInt16BE(5) === 0x4243) {
            if (wire[33] === 2) pendingConnect ||= Buffer.from(wire);
            if (wire[33] === 5) cancelled ||= Buffer.from(wire);
        }
        if (wire.length >= 41+0x480 && wire.readUInt32BE(13) === host.ip &&
            wire.readUInt16BE(5) === 0x4243 && wire[33] === 3 && wire[41+0x67] === 2)
            earlyRoster ||= Buffer.from(wire);
    });
    const join = async peer => {
        const start = peer.events.length;
        peer.cmd(`JOIN ${game} ${host.ip} 2`);
        await until(() => peer.events.slice(start).some(e => e.event === 'join' && e.ok), 'join handshake');
    };
    const remove = async (peer, remaining) => {
        const start = host.events.length, before = peer.events.length;
        host.cmd(`KICK ${peer.ip}`);
        await until(() => peer.events.slice(before).some(e => e.event === 'disconnected' && !e.active),
            'rejected guest disconnects');
        await membership(remaining);
        await delay(650);
        assert(!host.events.slice(start).some(e => e.event === 'control' && e.kind === 3));
        assert.equal(host.last('members').count, remaining.length);
        peer.cmd(`UDP ${host.ip} 501 64`);
        await until(() => peer.last('sentudp')?.id === 501, 'rejected guest cannot send');
        assert(!peer.last('sentudp').ok);
    };
    try {
        await Promise.all(nodes.map(n => n.ready()));
        host.cmd(`HOST ${game} 2`);
        await until(() => host.last('host'), 'host ready');
        await join(guest);
        await membership([host, guest]);
        await join(late);
        await until(() => host.last('rejected') && earlyRoster && endpoints.has(late.ip), 'full room');
        const replay = () => {
            const ep = endpoints.get(late.ip);
            relay.sock.send(earlyRoster, ep.port, ep.address);
        };
        replay();
        await delay(80);
        assert(!late.events.some(e => e.event === 'control' && e.kind === 4));
        late.cmd('LEAVE');
        await until(() => late.last('left') && pendingConnect && cancelled, 'release failed attempt');
        await remove(guest, [host]);
        const toHost = wire => {
            const ep = endpoints.get(host.ip);
            relay.sock.send(wire, ep.port, ep.address);
        };
        // A retransmission held by the network must not take a now-free seat.
        toHost(pendingConnect);
        await delay(120);
        assert.equal(host.last('members').count, 1);
        await join(late);
        await membership([host, late]);
        toHost(cancelled); // Earlier cancellation cannot remove the new join.
        const before = late.events.length;
        replay(); await delay(800); replay(); await delay(80);
        assert(!late.events.slice(before).some(e => e.event === 'disconnected' ||
            (e.event === 'members' && !e.ips.includes(late.ip))));
        late.cmd(`UDP ${host.ip} 502 512`);
        await until(() => udpCount(host, late, 502, 512) === 1, 'replacement still admitted');
        // The BSSID and virtual addresses can be reused by a standard room.
        late.cmd('LEAVE'); host.cmd('LEAVE');
        await until(() => host.last('left'), 'close fork room');
        const epoch = host.last('host').epoch, begin = late.events.length;
        host.cmd(`HOST ${game} 2`);
        await until(() => host.last('host').epoch !== epoch, 'open standard room');
        late.cmd(`JOIN ${game} ${host.ip} 1`);
        await until(() => late.events.slice(begin).some(e => e.event === 'members' && e.count === 2),
            'same station in standard room');
        toHost(cancelled);
        await delay(150);
        assert.equal(host.last('members').count, 2);
        late.cmd(`UDP ${host.ip} 503 512`);
        await until(() => udpCount(host, late, 503, 512) === 1, 'standard traffic survives old fork BYE');
        console.log('PASS fork rejection, final guest removal, replacement, delayed roster, CONNECT and BYE');
    } finally {
        await Promise.all(nodes.map(n => n.stop().catch(() => n.p.kill())));
        relay.sock.close();
    }
}

async function run(driver, fork) {
    const relay = await router(), nodes = [], frames = [], endpoints = new Map();
    relay.sock.on('message', (wire, from) => {
        if (wire[0] === 3 && wire.length > 17) {
            // Older receivers choose the byte order using only the length.
            const len = wire.length - 17;
            const read16 = wire.readUInt16LE(13) === len ? 'readUInt16LE' : 'readUInt16BE';
            assert.equal(wire[read16](13), len);
            assert.equal(wire[read16](15), wire.readUInt16BE(15));
        }
        if (wire[0] !== 1 || wire.length < 21) return;
        endpoints.set(wire.readUInt32BE(13), from);
        if (wire[10] === 6 && wire.length >= 41 &&
            [wire.readUInt16BE(21), wire.readUInt16BE(23)].includes(6500)) frames.push(wire[34]);
    });
    try {
        for (let i = 0; i < 9; i++) nodes.push(new Native(relay.port, i, driver));
        await Promise.all(nodes.map(n => n.ready()));
        const game = '0x0100ABF008968000', host = nodes[0], outside = nodes[8];
        const players = nodes.slice(0, 8), guests = players.slice(1);
        host.cmd(`HOST ${game} 8`);
        outside.cmd(`HOST ${game} 2`);
        await until(() => host.last('host') && outside.last('host'), 'two hosts');
        for (const guest of guests) guest.cmd(`JOIN ${game} ${host.ip} ${fork ? 2 : 1}`);
        await membership(players);

        if (fork) {
            await symmetricTails(relay, host, guests[0], endpoints);
            for (const size of [1244, 1245, 1246]) {
                host.cmd(`UDP ${guests[1].ip} ${size} ${size}`);
                await until(() => udpCount(guests[1], host, size, size) === 1, 'fork unicast');
            }
        } else {
            for (const size of [229, 486, 743]) {
                host.cmd(`UDP 4294967295 ${size} ${size}`);
                await until(() => guests.every(n => udpCount(n, host, size, size) === 1), 'single-part broadcast');
            }
            host.cmd('UDP 4294967295 974 65507\nUDP 4294967295 975 65507');
            await until(() => host.last('sentudp')?.id === 975, 'queue admission');
            assert(!host.last('sentudp').ok, 'reject before admitting a partial datagram');
            await until(() => guests.every(n => udpCount(n, host, 974, 65507) === 1), 'full-size broadcast');
            assert(!guests.some(n => udpCount(n, host, 975, 65507)));
            await gracefulClose(host, guests[0], guests[1], frames);
        }
        const size = fork ? 1245 : 1472;
        for (const sender of players) sender.cmd(`UDP 4294967295 977 ${size}`);
        await until(() => players.every(receiver => players.every(sender => receiver === sender ||
            udpCount(receiver, sender, 977, size) === 1)), 'concurrent eight-peer broadcast');
        await delay(100);
        for (const peer of players) for (const sender of players) {
            assert.equal(udpCount(peer, sender, 977, size), peer === sender ? 0 : 1);
        }
        assert(!outside.events.some(e => e.event === 'udp' || e.event === 'stream'));
        console.log(`PASS ${fork ? 'fork' : 'standard'} eight-peer delivery, boundaries, concurrent broadcasts, other room isolated`);
    } finally {
        await Promise.all(nodes.map(n => n.stop().catch(() => n.p.kill())));
        relay.sock.close();
    }
}
(async () => {
    for (const fork of [false, true]) await run(process.argv[2], fork);
    await forkAdmission(process.argv[2]);
})()
    .catch(e => {console.error(e); process.exitCode = 1;});
