'use strict';
const assert = require('node:assert/strict');
const { create } = require('./udp-fragments');
let time = 10000;
const clock = () => time;
const owner = {}, other = {}, meta = '167772161:1234:5678';
const payload = Buffer.alloc(2205); for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
{
    const r = create({ now: clock });
    assert.equal(r.push(owner, 1, meta, payload.length, 1100, payload.subarray(1100,2200)), null);
    assert.equal(r.bytes, payload.length);
    assert.equal(r.push(owner, 1, meta, payload.length, 1100, payload.subarray(1100,2200)), null);
    assert.equal(r.push(owner, 1, meta, payload.length, 2200, payload.subarray(2200)), null);
    assert.deepEqual(r.push(owner, 1, meta, payload.length, 0, payload.subarray(0,1100)), payload);
    assert.equal(r.bytes, 0);
    assert.equal(r.push(owner, 1, meta, 1, 0, Buffer.from([9])), null, 'completed ID cannot be replayed with changed total');
    assert.deepEqual(r.push(other, 1, meta, 1, 0, Buffer.from([9])), Buffer.from([9]), 'different member objects do not collide');
    r.clear(owner);
    assert.deepEqual(r.push(owner, 1, meta, 1, 0, Buffer.from([8])), Buffer.from([8]), 'new session clears replay state');
}
{
    const r = create({ now: clock });
    r.push(owner, 2, meta, 32, 0, Buffer.alloc(16,1));
    assert.equal(r.push(owner, 2, meta, 32, 8, Buffer.alloc(16,2)), null);
    assert.equal(r.bytes, 0, 'overlap invalidates and frees allocation');
    assert.equal(r.push(owner, 2, meta, 32, 16, Buffer.alloc(16,1)), null, 'invalidated ID cannot restart');
    r.push(owner, 3, meta, 32, 0, Buffer.alloc(16,1));
    assert.equal(r.push(owner, 3, 'changed destination/ports', 32, 16, Buffer.alloc(16,1)), null);
    assert.equal(r.bytes, 0);
    r.push(owner, 4, meta, 32, 0, Buffer.alloc(16,1));
    assert.equal(r.push(owner, 4, meta, 33, 16, Buffer.alloc(16,1)), null);
    assert.equal(r.bytes, 0);
    r.push(owner, 5, meta, 32, 0, Buffer.alloc(16,1));
    assert.equal(r.push(owner, 5, meta, 32, 0, Buffer.alloc(16,2)), null);
    assert.equal(r.bytes, 0, 'conflicting duplicate invalidates');
}
{
    const r = create({ maxTotal: 64, perMember: 2, ttlMs: 2000, now: clock });
    r.push(owner, 1, meta, 32, 0, Buffer.from([1])); r.push(owner, 2, meta, 32, 0, Buffer.from([1]));
    assert.equal(r.bytes,64);
    assert.equal(r.push(owner,3,meta,1,0,Buffer.from([1])),null,'per-member cap applies before allocation');
    assert.equal(r.push(other,1,meta,32,0,Buffer.from([1])),null,'global bytes cannot exceed limit');
    time+=1900; r.push(owner,1,meta,32,1,Buffer.from([1])); time+=101; r.sweep();
    assert.equal(r.bytes,0,'receiving more fragments does not extend the first-fragment deadline');
    r.push(owner,1,meta,32,0,Buffer.from([1])); r.clear(owner); assert.equal(r.bytes,0);
}
{
    const r=create({now:clock});
    for(const [id,total,offset,chunk] of [[-1,1,0,Buffer.from([1])],[2**32,1,0,Buffer.from([1])],[1,0,0,Buffer.from([1])],[1,65508,0,Buffer.from([1])],[1,4,-1,Buffer.from([1])],[1,4,3,Buffer.from([1,2])],[1,4,0,Buffer.alloc(0)],[1,2000,0,Buffer.alloc(1101)],[1,1,0,'x']])
        assert.equal(r.push(owner,id,meta,total,offset,chunk),null);
    assert.equal(r.bytes,0,'invalid frames allocate nothing');
    const max=Buffer.alloc(65507,0x5a);let result;
    for(let off=0;off<max.length;off+=1100)result=r.push(owner,0xffffffff,meta,max.length,off,max.subarray(off,off+1100));
    assert.deepEqual(result,max);assert.equal(r.bytes,0);
}
{
    const r=create({now:clock});
    for(let id=0;id<2048;id++)assert.deepEqual(r.push(owner,id,meta,1,0,Buffer.from([id])),Buffer.from([id]));
    assert.equal(r.push(owner,2048,meta,1,0,Buffer.from([0])),null,'bounded replay table does not evict a live marker');
    assert.equal(r.push(owner,0,meta,1,0,Buffer.from([0])),null);
    time+=2000;r.sweep();assert.deepEqual(r.push(owner,2048,meta,1,0,Buffer.from([7])),Buffer.from([7]));
}

{
    const r=create({now:clock,maxRecentTotal:3});
    const a={},b={};
    r.push(a,1,meta,1,0,Buffer.from([1]));
    r.push(a,2,meta,32,0,Buffer.from([1]));
    r.push(b,1,meta,32,0,Buffer.from([1]));
    assert.equal(r.push(b,2,meta,1,0,Buffer.from([1])),null,'pending messages reserve bounded global replay slots');
    r.clear(a);
    assert.deepEqual(r.push(b,2,meta,1,0,Buffer.from([2])),Buffer.from([2]),'clearing owner releases completed and pending global slots');
    r.clear(b);assert.equal(r.bytes,0);
}

{
    const r = create({ now: clock });
    for (let offset = 0; offset < 128; offset++)
        assert.equal(r.push(owner, 99, meta, 129, offset, Buffer.from([1])), null);
    assert.equal(r.bytes, 129);
    assert.equal(r.push(owner, 99, meta, 129, 0, Buffer.from([1])), null, 'exact duplicates do not consume extra range slots');
    assert.equal(r.bytes, 129);
    assert.equal(r.push(owner, 99, meta, 129, 128, Buffer.from([1])), null, '129th unique fragment invalidates');
    assert.equal(r.bytes, 0, 'range-budget invalidation frees its payload allocation');
}
{
    // Progress protects the older message; a duplicate cannot keep the other
    // slot alive. Late noninitial fragments must not cause eviction.
    const r = create({ now: clock });
    const send = (id, offset) => r.push(owner, id, meta, payload.length, offset, payload.subarray(offset, offset + 1100));
    send(1, 1100); send(2, 0);
    time += 149;
    send(1, 2200); send(2, 0);
    assert.equal(r.push(owner, 3, meta, 1, 0, Buffer.from([3])), null);
    time += 1;
    send(4, 1100);
    assert.deepEqual(r.push(owner, 3, meta, 1, 0, Buffer.from([3])), Buffer.from([3]));
    assert.deepEqual(send(1, 0), payload);
    for (const off of [1100, 2200, 0]) assert.equal(send(2, off), null);
    assert.equal(r.bytes, 0, 'the retired ID cannot allocate or deliver again');
}
{
    // When every slot is stalled, the next complete datagram may arrive tail first.
    const r = create({ now: clock });
    const send = (id, offset) => r.push(owner, id, meta, payload.length, offset, payload.subarray(offset, offset + 1100));
    send(1, 0); send(2, 0);
    time += 150;
    assert.equal(send(3, 2200), null);
    assert.equal(send(3, 1100), null);
    assert.deepEqual(send(3, 0), payload);
    assert.equal(r.bytes, payload.length);
    for (const off of [0, 1100, 2200]) assert.equal(send(1, off), null);
    send(2, 1100);
    assert.deepEqual(send(2, 2200), payload);
    assert.equal(r.bytes, 0);
}
{
    // Check the new memory and replay reservation before sacrificing a slot.
    for (const limits of [{ maxRecentPerMember: 2 }, { maxRecentTotal: 2 }, { maxTotal: 64 }]) {
        const r = create({ now: clock, ...limits });
        for (const id of [1, 2]) r.push(owner, id, meta, 32, 0, Buffer.alloc(16, id));
        time += 160;
        assert.equal(r.push(owner, 3, meta, 33, 0, Buffer.alloc(33)), null);
        for (const id of [1, 2])
            assert.deepEqual(r.push(owner, id, meta, 32, 16, Buffer.alloc(16, id)), Buffer.alloc(32, id));
        assert.equal(r.bytes, 0);
    }
}
{
    // Three sources can each have four reordered messages in flight. IDs
    // deliberately coincide across members, and each payload is distinct.
    for (const bytes of [1101, 1472, 2048]) {
        const r = create({ now: clock });
        const peers = [{}, {}, {}];
        for (const phase of [0, 1]) {
            for (let id = 1; id <= 4; ++id) for (const [i, peer] of peers.entries()) {
                const data = Buffer.alloc(bytes, i * 10 + id);
                const off = ((id + i + phase) % 2) * 1100;
                const push = () => r.push(peer, id, meta, bytes, off, data.subarray(off, off + 1100));
                assert.deepEqual(push(), phase ? data : null);
                assert.equal(push(), null); // duplicate or completed ID
            }
            assert.equal(r.bytes, phase ? 0 : 12 * bytes);
            time += 50;
        }
    }
}
{
    const r = create({ now: clock });
    const send = (id, off = 0, bytes = 1472) => r.push(owner, id, meta, bytes, off, Buffer.alloc(Math.min(1100, bytes - off), id));
    send(1); send(2); // missing tails
    for (let id = 3; id <= 6; ++id) {
        time += 10;
        assert.equal(send(id, 1100), null);
        assert.deepEqual(send(id), Buffer.alloc(1472, id));
    }
    send(7, 0, 2049);
    assert.equal(r.bytes, 2 * 1472);
    send(8); send(9);
    time += 109;
    send(10);
    assert.equal(r.bytes, 4 * 1472);
    time += 1;
    send(11, 1100); // live transfers protect against an unrelated tail
    assert.equal(send(10), null);
    assert.deepEqual(send(10, 1100), Buffer.alloc(1472, 10));
    assert.equal(send(1, 1100), null);
    for (const id of [2, 8, 9]) assert.deepEqual(send(id, 1100), Buffer.alloc(1472, id));
    assert.equal(r.bytes, 0);

    r.clear(owner);
    for (let id = 1; id <= 4; ++id) send(id);
    time += 150;
    send(5, 0, 65507); send(6, 0, 65507);
    assert.equal(r.bytes, 3 * 1472 + 65507);
    for (const id of [2, 3, 4]) assert.deepEqual(send(id, 1100), Buffer.alloc(1472, id));
    send(6, 0, 65507); send(7);
    assert.equal(r.bytes, 2 * 65507);
    time += 2000; r.sweep();
    assert.equal(r.bytes, 0);
}
{
    for (const limits of [{ perMember: 2 }, { maxTotal: 2944 }, { maxRecentPerMember: 2 }, { maxRecentTotal: 2 }]) {
        const r = create({ now: clock, ...limits });
        for (const id of [1, 2, 3]) r.push(owner, id, meta, 1472, 0, Buffer.alloc(1100, id));
        assert.equal(r.bytes, 2944);
        for (const id of [1, 2])
            assert.deepEqual(r.push(owner, id, meta, 1472, 1100, Buffer.alloc(372, id)), Buffer.alloc(1472, id));
        assert.equal(r.bytes, 0);
    }
}
{
    const r = create({ now: clock, maxTotal: 2944 });
    for (const id of [1, 2]) r.push(owner, id, meta, 1472, 0, Buffer.alloc(1100, id));
    time += 150;
    r.push(owner, 3, meta, 1472, 0, Buffer.alloc(1100, 3));
    assert.equal(r.bytes, 2944);
    assert.deepEqual(r.push(owner, 3, meta, 1472, 1100, Buffer.alloc(372, 3)), Buffer.alloc(1472, 3));
    assert.equal(r.push(owner, 1, meta, 1472, 1100, Buffer.alloc(372, 1)), null);
    assert.equal(r.bytes, 1472);
}
{
    const r = create({ now: clock });
    const part = (id, offset, total) => r.push(owner, id, meta, total, offset,
        Buffer.alloc(Math.min(total - offset, 1100), id));
    for (let id = 1; id <= 4; ++id) part(id, 0, 1472);
    time += 160;
    for (const offset of [0, 1100, 2200, 3300]) for (const id of [5, 6]) {
        const result = part(id, offset, 4096);
        if (offset === 3300) assert.deepEqual(result, Buffer.alloc(4096, id));
        else assert.equal(result, null);
    }
    r.clear(owner);
    assert.equal(r.bytes, 0);
}
console.log('UDP fragments: reordered/duplicate coverage, stalled-slot recovery, strict invalidation, owner isolation, deadlines, byte/message limits, replay and max datagram passed');
