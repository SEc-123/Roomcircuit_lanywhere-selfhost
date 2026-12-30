'use strict';
const assert = require('node:assert/strict');
const {Native, router, membership, delay, hash, payload} = require('./lanplay_multi_test.cjs');
async function check(driver, flavor) {
    const relay = await router(), nodes = [], group = [], packets = [];
    relay.sock.on('message', b => { packets.push(Buffer.from(b)); });
    const game = '0x0100559011740000';
    async function create() {
        const n = new Native(relay.port, nodes.length, driver);
        nodes.push(n); await n.ready(); return n;
    }
    try {
        for (let i = 0; i < 4; i++) group.push(await create());
        const host = group[0]; host.cmd(`HOST ${game} 4`); await host.wait(()=>host.last('host'),'host');
        for (const guest of group.slice(1)) {
            guest.cmd(`JOIN ${game} ${host.ip} ${flavor === 'fork' ? 2 : 1}`);
            await guest.wait(()=>guest.last('join'),'join'); assert(guest.last('join').ok);
        }
        await membership(group);
        const outside = await create(); outside.cmd('HOST 0x0100000000000001 2'); await outside.wait(()=>outside.last('host'),'outside');
        for (const peer of group) { peer.cmd('LISTENERS'); await peer.wait(()=>peer.last('listeners'),'listeners'); }
        packets.length = 0;
        for (const [kind,size] of [['all',64],['self',64],['host',1472]]) {
            const id = kind==='all'?710:kind==='self'?711:712;
            for (const sender of group) {
                const destination=kind==='all'?0xffffffff:kind==='self'?sender.ip|255:host.ip|255;
                const route = `${flavor} ${kind} from ${sender.ip} to ${destination}`;
                sender.cmd(`UDP ${destination} ${id} ${size}`);
                await sender.wait(()=>sender.last('sentudp')?.id===id,route);
                assert(sender.last('sentudp').ok,route);
                for (const receiver of group.filter(p=>p!==sender)) {
                    await receiver.wait(()=>receiver.events.filter(e=>e.event==='udp'&&e.peer===sender.ip&&e.id===id).length>=2,`both broadcast listeners on ${receiver.ip}, ${route}`);
                    const got=receiver.events.filter(e=>e.event==='udp'&&e.peer===sender.ip&&e.id===id);
                    assert.equal(got.length,2);assert(got.every(e=>e.size===size&&e.hash===hash(payload(sender.ip,id,size))));
                }
            }
        }
        await delay(50);
        assert(!outside.events.some(e=>e.event==='udp'));
        let seen = 0;
        for (const b of packets) {
            const ip = b[0]===1 ? b.subarray(1) : b[0]===3 && b[11]===0 ? b.subarray(17) : null;
            if (!ip || ip.length < 28 || ip[9]!==17 || ip.readUInt16BE(22)!==45000) continue;
            const route=b.readUInt32BE(b[0]===1?17:5);
            assert(group.some(p=>p.ip===route));assert.notEqual(route,outside.ip);
            if (flavor==='standard') { assert.equal(b[0],3);assert.equal(ip.readUInt32BE(16),0x0a0dffff); }
            else { assert.equal(ip.readUInt32BE(32),0xffffffff); }
            seen++;
        }
        assert(seen>=24);
        console.log('PASS '+flavor+' four-peer broadcast to two local sockets, unicast relay envelopes and isolated room');
    } finally {
        await Promise.all(nodes.map(n=>n.stop().catch(()=>n.p.kill())));
        relay.sock.close();
    }
}
(async()=>{for(const flavor of ['standard','fork'])await check(process.argv[2],flavor);})().catch(e=>{console.error(e);process.exitCode=1;});
