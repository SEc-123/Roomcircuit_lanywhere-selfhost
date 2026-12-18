'use strict';
// Pruebas de la pasarela LAN Play contra un servidor local: un "emulador" que habla LAN Play (ldn_mitm sobre IPv4)
// y una "consola" que habla el protocolo de salas, en los dos sentidos.
//   node test-lanplay.js

const assert = require('assert');
const crypto = require('node:crypto');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const L = require('./lanplay');
const { create: createReassembly } = require('./udp-fragments');

let PORT, LP_PORT;
const MAGIC = 0x594e414c;
const LDN = { SCAN: 1, SCAN_RESP: 2, CONNECT: 3, SYNC: 4, DISCONNECT: 5 };
const NI = 0x480, NODES = 0x68, NS = 0x40;
const GAME = 0x0100000000abc000n;
const NET13 = Buffer.from([1]);  // último byte de CREATE/JOIN: el cliente entiende la red 10.13
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ipStr = (ip) => [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.');
async function until(fn, ms = 4000, what = 'condición') {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); }
    throw new Error(`no se cumplió: ${what}`);
}

function networkInfo(hostIp, name, players = 1) {
    const b = Buffer.alloc(NI);
    b.writeBigUInt64LE(GAME, 0);
    b[0x20] = 2; b.writeUInt32LE(hostIp, 0x22);
    b[0x66] = 8; b[0x67] = players;
    b.writeUInt32LE(hostIp, NODES); b[NODES + 11] = 1; b.write(name, NODES + 12);
    return b;
}
function nodeInfo(ip, name) {
    const n = Buffer.alloc(NS);
    n.writeUInt32LE(ip, 0); n[11] = 1; n.write(name, 12);
    return n;
}

// --- "Consola": protocolo de salas (TCP + UDP) ---
class Console {
    constructor(name) {
        this.name = name; this.frames = []; this.data = []; this.messageId = 0;
        this.fragments = createReassembly(); this.fragmentOwners = new Map();
    }
    async connect() {
        this.tcp = net.connect(PORT, '127.0.0.1');
        await new Promise((ok) => this.tcp.once('connect', ok));
        let p = Buffer.alloc(0);
        this.tcp.on('data', (c) => {
            p = Buffer.concat([p, c]);
            while (p.length >= 3 && p.length >= 2 + p.readUInt16LE(0)) {
                const len = p.readUInt16LE(0);
                this.frames.push({ type: p[2], body: p.subarray(3, 2 + len) });
                p = p.subarray(2 + len);
            }
        });
        this.udp = dgram.createSocket('udp4');
        this.udp.on('message', (m) => {
            if (m.length < 5 || m.readUInt32LE(0) !== MAGIC) return;
            if (m[4] === 0x84 && m.length === 9) { this.udpFeatures = m.readUInt32LE(5); return; }
            if (m[4] === 0x82 || m[4] === 0x87) this.data.push(m);
            else if (m[4] === 0x85 && m.length > 21) {
                const source = m.readUInt32LE(5), meta = `${m.readUInt16LE(9)}:${m.readUInt16LE(11)}`;
                let owner = this.fragmentOwners.get(source);
                if (!owner) this.fragmentOwners.set(source, (owner = {}));
                const payload = this.fragments.push(owner, m.readUInt32LE(13), meta,
                    m.readUInt16LE(17), m.readUInt16LE(19), m.subarray(21));
                if (payload) {
                    const header = Buffer.from(m.subarray(0, 13)); header[4] = 0x82;
                    this.data.push(Buffer.concat([header, payload]));
                }
            }
        });
        await new Promise((ok) => this.udp.bind(0, ok));
    }
    send(type, body = Buffer.alloc(0)) {
        const h = Buffer.alloc(3); h.writeUInt16LE(body.length + 1, 0); h[2] = type;
        this.tcp.write(Buffer.concat([h, body]));
    }
    async frame(type, pred = () => true, ms = 4000) {
        return until(() => { const i = this.frames.findIndex((f) => f.type === type && pred(f.body)); return i >= 0 && this.frames.splice(i, 1)[0].body; }, ms, `${this.name}: trama 0x${type.toString(16)}`);
    }
    onRoom(b) { this.code = b.subarray(0, 6).toString(); this.index = b[6]; this.ip = b.readUInt32LE(7); this.token = b.readUInt32LE(11); }
    async register(bits = 12) {
        const h = Buffer.alloc(13); h.writeUInt32LE(MAGIC, 0); h[4] = 4; h.writeUInt32LE(this.token, 5);
        h.writeUInt32LE(bits, 9);
        this.udp.send(h, PORT, '127.0.0.1');
        await until(() => this.udpFeatures === bits, 2000, `${this.name}: registro UDP v2`);
    }
    sendData(dst, sport, dport, text) {
        const payload = Buffer.from(text);
        if (payload.length > 1100) {
            const id = this.messageId++ >>> 0;
            for (let offset = 0; offset < payload.length; offset += 1100) {
                const h = Buffer.alloc(25); h.writeUInt32LE(MAGIC, 0); h[4] = 5; h.writeUInt32LE(this.token, 5);
                h.writeUInt32LE(dst, 9); h.writeUInt16LE(sport, 13); h.writeUInt16LE(dport, 15);
                h.writeUInt32LE(id, 17); h.writeUInt16LE(payload.length, 21); h.writeUInt16LE(offset, 23);
                this.udp.send(Buffer.concat([h, payload.subarray(offset, offset + 1100)]), PORT, '127.0.0.1');
            }
            return;
        }
        const h = Buffer.alloc(17); h.writeUInt32LE(MAGIC, 0); h[4] = 2; h.writeUInt32LE(this.token, 5);
        h.writeUInt32LE(dst, 9); h.writeUInt16LE(sport, 13); h.writeUInt16LE(dport, 15);
        this.udp.send(Buffer.concat([h, payload]), PORT, '127.0.0.1');
    }
    close() { this.tcp.destroy(); this.udp.close(); }
}

// --- "Emulador": LAN Play, ldn_mitm sobre IPv4 con el TCP de lanplay.js ---
class Emu {
    constructor(ip, name) { this.ip = ip; this.name = name; this.udpIn = []; this.tcps = new Map(); this.scanResults = []; this.hosting = null; }
    async start() {
        this.sock = dgram.createSocket('udp4');
        this.sock.on('message', (m) => this.onMsg(m));
        await new Promise((ok) => this.sock.bind(0, ok));
        this.raw(L.P.KEEPALIVE, Buffer.alloc(0));
    }
    raw(type, payload) { this.sock.send(Buffer.concat([Buffer.from([type]), payload]), LP_PORT, '127.0.0.1'); }
    sendIp(pkt) { this.raw(L.P.IPV4, pkt); }
    udp(dst, sport, dport, data) { this.sendIp(L.udpPacket(this.ip, sport, dst, dport, data)); }
    onMsg(m) {
        if (m[0] === L.P.IPV4_FRAG) {
            const p=m.subarray(1), id=p.readUInt16BE(8), part=p[10], total=p[11];
            const len=p.readUInt16BE(12), key=p.subarray(0,10).toString('hex');
            const store=(this.relayParts ||= new Map());
            let pending=store.get(key);
            if (!pending) store.set(key,pending=Array(total));
            pending[part]=Buffer.from(p.subarray(16,16+len));
            if (pending.filter(Boolean).length < total) return;
            store.delete(key);m=Buffer.concat([Buffer.from([L.P.IPV4]),...pending]);
        }
        if (m[0] !== L.P.IPV4) return;
        this.maxMsg = Math.max(this.maxMsg || 0, m.length);
        let p = L.parseIpv4(m.subarray(1));
        if (!p) return;
        if (p.mf || p.off) {  // fragmento IP: como Ryujinx, se reensambla
            const key = `${p.src}-${p.id}`;
            const r = (this.frags ||= new Map()).get(key) || { parts: [], total: -1 };
            this.frags.set(key, r);
            r.parts.push(p);
            if (!p.mf) r.total = p.off + p.body.length;
            if (r.total < 0 || r.parts.reduce((n, x) => n + x.body.length, 0) < r.total) return;
            this.frags.delete(key);
            const body = Buffer.alloc(r.total);
            for (const x of r.parts) x.body.copy(body, x.off);
            p = { ...p, body, mf: false, off: 0 };
        }
        if (p.proto === 17) {
            const sport = p.body.readUInt16BE(0), dport = p.body.readUInt16BE(2), data = p.body.subarray(8);
            if (dport === 11452) {
                for (const f of L.ldnRead({}, data)) {
                    if (f.type === L.LT.SCAN_RESP) this.scanResults.push({ from: p.src, info: f.data });
                    if (f.type === L.LT.SCAN && this.hosting) this.udp(p.src, 11452, sport, L.ldnFrame(L.LT.SCAN_RESP, this.hosting));
                }
            } else {
                this.udpIn.push({ src: p.src, dst: p.dst, sport, dport, text: data.toString() });
            }
        } else if (p.proto === 6) {
            const t = p.body, sport = t.readUInt16BE(0), dport = t.readUInt16BE(2);
            const key = L.Tcp.key(this.ip, dport, p.src, sport);
            let c = this.tcps.get(key);
            if (!c && this.hosting && dport === 11452 && (t[13] & 2)) {
                c = new L.Tcp(this.ip, 11452, p.src, sport, (pkt) => this.sendIp(pkt));
                this.tcps.set(key, c);
                this.onStation(c);
                c.accept(t.readUInt32BE(4));
                return;
            }
            if (c) c.input(t);
        }
    }
    // Estación: unirse al grupo de host por TCP.
    join(hostIp, sport = 50001) {
        const c = new L.Tcp(this.ip, sport, hostIp, 11452, (pkt) => this.sendIp(pkt));
        this.tcps.set(c.key(), c);
        const st = {};
        this.syncs = [];
        c.onOpen = () => c.write(L.ldnFrame(L.LT.CONNECT, nodeInfo(this.ip, this.name)));
        c.onData = (d) => { for (const f of L.ldnRead(st, d)) if (f.type === L.LT.SYNC) this.syncs.push(f.data); };
        c.onClose = () => { this.closed = true; };
        c.connect();
        return c;
    }
    // Anfitrión: grupo con este emulador como nodo 0.
    host() {
        this.hosting = networkInfo(this.ip, this.name);
        this.stations = [];
    }
    onStation(c) {
        const st = {};
        c.onData = (d) => {
            for (const f of L.ldnRead(st, d)) {
                if (f.type !== L.LT.CONNECT) continue;
                const n = f.data;
                this.stations.push(n.readUInt32LE(0));
                this.hosting[0x67]++;
                const slot = NODES + this.hosting[0x67 - 0] * 0;
                n.copy(this.hosting, NODES + (this.hosting[0x67] - 1) * NS);
                this.hosting[NODES + (this.hosting[0x67] - 1) * NS + 10] = this.hosting[0x67] - 1;
                c.write(L.ldnFrame(L.LT.SYNC, this.hosting));
                void slot;
            }
        };
    }
    close() { this.sock.close(); }
}

// The relay chooses a shared TCP/UDP port. Reserve the separate LAN Play
// port with a UDP socket, not a PID-derived port or an unrelated TCP probe.
async function startLocalRelay(dir) {
    const probe = dgram.createSocket('udp4');
    probe.bind(0, '127.0.0.1');
    await once(probe, 'listening');
    LP_PORT = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LANYWHERE_|ROOMCIRCUIT_)/.test(k)));
    const server = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--port', '0'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, LANYWHERE_STATE_DIR: dir, LANYWHERE_STATS_PORT: '0', LANYWHERE_PUBLIC_PORT: '0',
            LANYWHERE_CONTROL_BIND_ADDRESS: '127.0.0.1', LANYWHERE_UDP_BIND_ADDRESS: '127.0.0.1',
            LANYWHERE_LANPLAY_BIND_ADDRESS: '127.0.0.1', LANYWHERE_LANPLAY_PORT: String(LP_PORT),
            LANYWHERE_SHUTDOWN_GRACE_MS: '0' },
    });
    let output = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', b => { output += b; });
    try {
        PORT = await until(() => {
            if (server.exitCode !== null) throw new Error(output || 'Relay exited before startup');
            const match = output.match(/datos UDP en (\d+)\b/);
            return match && output.includes('control TCP en ' + match[1]) &&
                output.includes('lan play en UDP ' + LP_PORT) && Number(match[1]);
        }, 5000, 'LAN Play and game listeners');
    } catch (error) {
        if (server.exitCode === null) {
            const done = once(server, 'exit');
            server.kill();
            await done;
        }
        fs.rmSync(dir, { recursive: true, force: true });
        throw new Error(error.message + '\n' + output);
    }
    return server;
}

async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lany-lp-'));
    const server = await startLocalRelay(dir);
    const ok = (m) => console.log('  ok', m);
    try {
        // ---------- A: grupo de una consola, un emulador se une ----------
        const host = new Console('Zorro Audaz 12');
        await host.connect();
        const g = Buffer.alloc(8); g.writeBigUInt64LE(GAME);
        const nick = Buffer.alloc(32); nick.write('Zorro Audaz 12');
        host.send(0x01, Buffer.concat([g, nick, NET13]));  // CREATE de un sysmodule que entiende la red 10.13
        host.onRoom(await host.frame(0x81));
        await host.register();
        host.send(0x07, networkInfo(host.ip, 'Zorro Audaz 12'));  // PUBLISH
        await sleep(100);

        const emu = new Emu(0x0a0d0505, 'ryu-uno');
        await emu.start();
        emu.udp(L.BCAST, 11452, 11452, L.ldnFrame(L.LT.SCAN));
        const res = await until(() => emu.scanResults[0], 3000, 'respuesta a la búsqueda');
        const host13 = res.from;
        assert.strictEqual(res.info.readUInt32LE(NODES), host13, 'el nodo 0 lleva la IP 10.13 del anfitrión');
        assert.strictEqual(res.info.subarray(NODES + 12, NODES + 26).toString(), 'Zorro Audaz 12');
        ok(`el emulador ve el grupo de la consola (anfitrión en ${ipStr(host13)})`);

        emu.join(host13);
        const relayIn = await host.frame(0x84, (b) => b[1] === LDN.CONNECT);
        const stationIndex = relayIn[0];
        const node = relayIn.subarray(2);
        assert.strictEqual(host13, host.ip, 'la consola tiene la misma IP 10.13 en la sala y en LAN Play');
        assert.strictEqual(node.readUInt32LE(0), emu.ip, 'el emulador entra en la sala con su propia IP');
        ok(`la unión llega a la consola como un miembro más (miembro ${stationIndex})`);

        // La consola sincroniza el grupo: el emulador lo recibe con sus IPs 10.13.
        const sync = networkInfo(host.ip, 'Zorro Audaz 12', 2);
        node.copy(sync, NODES + NS); sync[NODES + NS + 10] = 1;
        host.send(0x07, sync);
        host.send(0x04, Buffer.concat([Buffer.from([stationIndex, LDN.SYNC]), sync]));
        const got = await until(() => emu.syncs && emu.syncs[0], 3000, 'SyncNetwork en el emulador');
        assert(!host.frames.some(f => f.type === 0x84 && f.body[1] === LDN.CONNECT),
            'a single LAN accept must deliver exactly one connect to the host');
        assert.strictEqual(got.readUInt32LE(NODES), host13);
        assert.strictEqual(got.readUInt32LE(NODES + NS), emu.ip, 'la estación aparece con su propia IP 10.13');
        ok('el emulador recibe la sincronización con las mismas IPs');

        // Juego: emulador → consola y consola → emulador.
        emu.udp(host13, 12345, 12345, Buffer.from('hola consola'));
        const d1 = await until(() => host.data.shift(), 3000, 'datos en la consola');
        assert.strictEqual(d1.subarray(13).toString(), 'hola consola');
        assert.strictEqual(d1.readUInt32LE(5), emu.ip, 'origen = IP del emulador');
        host.sendData(node.readUInt32LE(0), 12345, 12345, 'hola emulador');
        const d2 = await until(() => emu.udpIn.shift(), 3000, 'datos en el emulador');
        assert.ok(d2.text === 'hola emulador' && d2.src === host13 && d2.dst === emu.ip);
        host.sendData((0x0a0d0000 | 0xffff) >>> 0, 12345, 12345, 'broadcast de consola');
        const d2b = await until(() => emu.udpIn.find((x) => x.text === 'broadcast de consola'), 3000, 'broadcast en el emulador');
        assert.ok(d2b.src === host13 && d2b.dst === L.BCAST);
        host.sendData(host13 | 255, 12345, 12345, 'directed to emulator');
        const routed = await until(() => emu.udpIn.find(x => x.text === 'directed to emulator'), 3000, 'directed broadcast');
        assert.equal(routed.dst, L.BCAST);
        emu.udp(emu.ip | 255, 12345, 12345, Buffer.from('directed to console'));
        const fromEmu = await until(() => host.data.shift(), 3000, 'directed reply');
        assert.equal(fromEmu.subarray(13).toString(), 'directed to console');
        ok('los paquetes del juego van y vuelven (también el broadcast de la consola)');

        // Paquetes grandes: Ryujinx parte en fragmentos IP los de más de 1480 bytes; la consola recibe el entero.
        const big = Buffer.alloc(1472, 7); big.write('grande');
        const whole = L.udpPacket(emu.ip, 12345, host13, 12345, big);
        const payload = whole.subarray(20);
        for (const [off, end, more] of [[0, 1400, true], [1400, payload.length, false]]) {
            const h = Buffer.from(whole.subarray(0, 20));
            h.writeUInt16BE(20 + end - off, 2); h.writeUInt16BE(0x4242, 4);
            h.writeUInt16BE((more ? 0x2000 : 0) | (off / 8), 6); h.writeUInt16BE(0, 10);
            emu.sendIp(Buffer.concat([h, payload.subarray(off, end)]));
        }
        const d5 = await until(() => host.data.find((m) => m.subarray(13, 19).toString() === 'grande'), 3000, 'paquete fragmentado en la consola');
        assert.strictEqual(d5.length - 13, 1472);
        host.sendData(emu.ip, 12345, 12345, 'enorme'.padEnd(1472, '.'));
        const d6 = await until(() => emu.udpIn.find((x) => x.text.startsWith('enorme')), 3000, 'paquete de 1472 en el emulador');
        assert.strictEqual(d6.text.length, 1472);
        assert.ok(emu.maxMsg <= 1401, `ningún datagrama de LAN Play pasa de 1401 bytes (${emu.maxMsg})`);
        ok('paquetes de 1472 bytes en los dos sentidos (fragmentos IP del emulador reensamblados)');

        // Fragmentos de LAN Play (el cliente parte el paquete IPv4 entero, con cabecera de 16 bytes).
        const fragmentedGame = crypto.randomBytes(65507);
        const whole2 = L.udpPacket(emu.ip, 12345, host13, 12345, fragmentedGame);
        const fragmentMtu = 1200, parts = Math.ceil(whole2.length / fragmentMtu);
        for (let part = parts - 1; part >= 0; part--) {
            const chunk = whole2.subarray(part * fragmentMtu, (part + 1) * fragmentMtu);
            const fh = Buffer.alloc(16);
            fh.writeUInt32BE(emu.ip, 0); fh.writeUInt32BE(host13, 4); fh.writeUInt16LE(77, 8);
            fh[10] = part; fh[11] = parts; fh.writeUInt16LE(chunk.length, 12); fh.writeUInt16LE(fragmentMtu, 14);
            emu.sock.send(Buffer.concat([Buffer.from([L.P.IPV4_FRAG]), fh, chunk]), LP_PORT, '127.0.0.1');
        }
        const d7 = await until(() => host.data.find(m => m.length === 13 + fragmentedGame.length), 3000, 'fragmentos de LAN Play en la consola');
        assert.deepEqual(d7.subarray(13), fragmentedGame);
        ok('fragmentos de LAN Play hacia una consola, reensamblados');

        await host.register(12 | (1 << 21));
        const routedPayload = Buffer.from('selected endpoint broadcast');
        const broadcastIp = L.udpPacket(emu.ip, 12345, L.BCAST, 12345, routedPayload);
        const route = Buffer.alloc(16);
        route.writeUInt32BE(emu.ip,0);route.writeUInt32BE(host13,4);route.writeUInt16LE(78,8);
        route[11]=1;route.writeUInt16LE(broadcastIp.length,12);route.writeUInt16LE(broadcastIp.length,14);
        emu.sock.send(Buffer.concat([Buffer.from([L.P.IPV4_FRAG]),route,broadcastIp]),LP_PORT,'127.0.0.1');
        const routedBroadcast = await until(()=>host.data.find(m=>m.subarray(13).equals(routedPayload)),3000,'inner broadcast preserves a unicast relay recipient');
        assert.equal(routedBroadcast[4],0x87);
        await host.register();
        ok('unicast fragment envelope preserves broadcast kind for its selected native recipient');

        // ---------- B: grupo de un emulador, una consola se une ----------
        const emu2 = new Emu(0x0a0d0909, 'ryu-dos');
        await emu2.start();
        const prior = new Emu(0x0a0d09ff, 'ryu-previo');
        await prior.start();
        prior.udp(L.BCAST, 8000, 8000, Buffer.from('anuncio del emulador'));
        await until(() => emu2.udpIn.find((p) => p.src === prior.ip), 2000, 'IP de la estación conocida');
        emu2.host();
        emu2.hosting[0x67] = 2;
        nodeInfo(prior.ip, prior.name).copy(emu2.hosting, NODES + NS);
        emu2.hosting[NODES + NS + 10] = 1;
        const finder = new Console('Lobo Feliz 33');
        await finder.connect();
        const lc = Buffer.alloc(8); lc.writeBigUInt64LE(GAME);
        const groups = await until(async () => null, 10, 'x').catch(() => null);
        void groups;
        let found = null;
        for (let i = 0; i < 40 && !found; i++) {
            finder.send(0x08, lc);
            const gr = await finder.frame(0x87);
            for (let k = 0; k < gr[0]; k++) {
                const rec = gr.subarray(1 + k * (6 + NI), 1 + (k + 1) * (6 + NI));
                if (rec.subarray(6 + NODES + 12, 6 + NODES + 19).toString() === 'ryu-dos') found = rec;
            }
            if (!found) await sleep(250);
        }
        assert.ok(found, 'el grupo del emulador aparece en FIND');
        const code = found.subarray(0, 6).toString();
        ok(`el grupo del emulador se publica como grupo abierto (sala ${code})`);

        const nick2 = Buffer.alloc(32); nick2.write('Lobo Feliz 33');
        // Un sysmodule antiguo (sin el byte de la red 10.13) no entra: se le pide actualizar.
        const old = new Console('Viejo');
        await old.connect();
        old.send(0x02, Buffer.concat([Buffer.from(code), nick2, lc]));
        assert.strictEqual((await old.frame(0x85))[0], 8);
        old.close();
        finder.send(0x02, Buffer.concat([Buffer.from(code), nick2, lc, NET13]));
        finder.onRoom(await finder.frame(0x81));
        await finder.register();
        finder.send(0x04, Buffer.concat([Buffer.from([0, LDN.CONNECT]), nodeInfo(finder.ip, 'Lobo Feliz 33')]));
        const s2 = await finder.frame(0x84, (b) => b[1] === LDN.SYNC, 5000);
        const info2 = s2.subarray(2);
        assert.strictEqual(info2[0x67], 3);
        assert.strictEqual(info2.readUInt32LE(NODES + NS), prior.ip, 'el primer anuncio conserva la estación ya presente');
        assert.strictEqual(info2.readUInt32LE(NODES + 2 * NS), finder.ip, 'la consola aparece con su IP de sala');
        const hostRoomIp = info2.readUInt32LE(NODES);
        assert.strictEqual(hostRoomIp, emu2.ip, 'el anfitrión emulador con su propia IP');
        assert.strictEqual(finder.ip & 0xffff0000, 0x0a0d0000, 'la consola, con una IP 10.13');
        assert.strictEqual(emu2.stations.length, 1);
        ok('la consola se une al grupo del emulador (TCP abierto por la pasarela)');

        // An assigned .255 endpoint is a unicast even on the host's /24.
        finder.sendData(prior.ip, 12345, 12345, 'only prior');
        const exact = await until(() => prior.udpIn.find(x => x.text === 'only prior'), 3000, 'assigned .255 endpoint');
        assert.equal(exact.dst, prior.ip);
        finder.sendData(hostRoomIp, 12345, 12345, 'ping desde consola');
        const d3 = await until(() => emu2.udpIn.find((x) => x.text === 'ping desde consola'), 3000, 'datos en el emulador anfitrión');
        assert.strictEqual(d3.src, emu2.stations[0]);
        emu2.udp(d3.src, 12345, 12345, Buffer.from('pong desde emulador'));
        const d4 = await until(() => finder.data.find((m) => m.subarray(13).toString() === 'pong desde emulador'), 3000, 'datos en la consola');
        assert.strictEqual(d4.readUInt32LE(5), hostRoomIp);
        assert(!emu2.udpIn.some(x => x.text === 'only prior'));
        assert(!emu.udpIn.some(x => x.text === 'only prior'));
        ok('paquetes del juego entre la consola y el emulador anfitrión');

        // ---------- C: entre emuladores, reenvío normal de LAN Play ----------
        emu.udp(emu2.ip, 7000, 7000, Buffer.from('entre emuladores'));
        await until(() => emu2.udpIn.find((x) => x.text === 'entre emuladores'), 3000, 'reenvío entre emuladores');
        ok('reenvío normal entre emuladores');

        // ---------- D: ping a una IP de la pasarela ----------
        const icmp = Buffer.alloc(16); icmp[0] = 8; icmp.writeUInt16BE(0x5279, 4);
        let sum = 0; for (let i = 0; i < 16; i += 2) sum += icmp.readUInt16BE(i);
        while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
        icmp.writeUInt16BE((~sum) & 0xffff, 2);
        let echoed = false;
        emu.sock.on('message', (m) => { const p = L.parseIpv4(m.subarray(1)); if (p && p.proto === 1 && p.body[0] === 0) echoed = true; });
        emu.sendIp(L.ipv4(emu.ip, host13, 1, icmp));
        await until(() => echoed, 2000, 'eco ICMP');
        ok('responde al ping en sus IPs (Ryujinx no las reutiliza)');

        const oldInfo = Buffer.from(emu2.hosting);
        emu2.host();
        emu2.hosting[0x10] = 3;
        emu2.hosting.writeBigUInt64LE(GAME + 1n);
        const announce = info => emu2.udp(L.GATEWAY_IP, 11452, 11452, L.ldnFrame(L.LT.SCAN_RESP, info));
        announce(emu2.hosting);
        announce(oldInfo); // An earlier poll reply can arrive after the host changed games.
        const replacement = new Console('Next game');
        await replacement.connect();
        const nextGame = Buffer.alloc(8);
        nextGame.writeBigUInt64LE(GAME + 1n);
        replacement.send(8, nextGame);
        const nextRooms = await replacement.frame(0x87);
        assert.equal(nextRooms[0], 1, 'new game at the same address must be published immediately');
        assert.notEqual(nextRooms.subarray(1, 7).toString(), code);
        replacement.close();

        // ---------- E: una sala de un sysmodule antiguo sigue en 10.114.0.x y no se cruza con LAN Play ----------
        const legacy = new Console('Antiguo');
        await legacy.connect();
        legacy.send(0x01, Buffer.concat([g, nick]));
        legacy.onRoom(await legacy.frame(0x81));
        assert.strictEqual(legacy.ip, ((10 << 24) | (114 << 16) | 1) >>> 0);
        legacy.send(0x07, networkInfo(legacy.ip, 'Antiguo'));
        await sleep(100);
        emu.scanResults.length = 0;
        emu.udp(L.BCAST, 11452, 11452, L.ldnFrame(L.LT.SCAN));
        await sleep(500);
        assert.ok(!emu.scanResults.some((r) => r.from === legacy.ip));
        legacy.close();
        ok('las salas de sysmodules antiguos siguen en 10.114.0.x, sin LAN Play');

        for (const x of [host, finder]) x.close();
        emu.close(); emu2.close(); prior.close();
        console.log('TODAS LAS PRUEBAS DE LAN PLAY OK');
    } finally {
        if (server.exitCode === null && server.signalCode === null) {
            const exited = once(server, 'exit');
            server.kill();
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

module.exports = { startLocalRelay, lanPort: () => LP_PORT, Console, networkInfo, nodeInfo,
    until, sleep, GAME, NI, NODES, NS, LDN, NET13 };
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error('FALLO:', e.message); process.exit(1); });
