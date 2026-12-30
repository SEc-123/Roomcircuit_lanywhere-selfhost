'use strict';

const { randomBytes } = require('node:crypto');
const CAPABILITY = 1 << 23;
const WINDOW = 1024;
const MAX_PENDING = 4096, PER_MEMBER = 24;
const RETRY_MS = 90, SECOND_DELAY_MS = 120, EXPIRE_MS = 350;

// A token keeps its counters across REGISTER and RESUME. Accept reordered
// pieces once, but never let an older sequence redirect a live NAT route.
function receive(member, sequence) {
    const state = member.udpReplay ??= { newest: 0, seen: new Uint32Array(WINDOW) };
    const slot = sequence % WINDOW;
    const older = state.newest && ((sequence - state.newest) >>> 0) >= 0x80000000;
    if (state.seen[slot] === sequence || (older && ((state.newest - sequence) >>> 0) >= WINDOW))
        return 'duplicate';
    state.seen[slot] = sequence;
    if (older) return 'reordered';
    state.newest = sequence;
    return 'new';
}

// One lazy timer for all recipients. Store only packets actually queued,
// never hold a game datagram while waiting for an earlier ACK.
function create({ send, eligible, downlinkType }) {
    const pending = new Map();
    let count = 0, timer = null;

    function remove(to, sequence) {
        const queue = pending.get(to);
        if (!queue?.delete(sequence)) return;
        count--;
        if (!queue.size) pending.delete(to);
        return true;
    }

    function ack(to, sequence) {
        if (remove(to, sequence) && to.flow) to.flow.ackedOut++;
    }

    function discard(member, wholeRoom = false) {
        if (!count) return;
        for (const to of member.room.members) {
            const queue = pending.get(to);
            if (!queue) continue;
            for (const [sequence, item] of queue)
                if (wholeRoom || to === member || item.from === member) remove(to, sequence);
        }
    }

    function sweep() {
        const now = performance.now();
        for (const [to, queue] of pending) {
            for (const [sequence, item] of queue) {
                if (now < item.next && now < item.expires) continue;
                if (now >= item.expires || !eligible(item.from, to)) {
                    if (now >= item.expires && to.flow) to.flow.expiredOut++;
                    remove(to, sequence);
                } else {
                    item.next = item.retried ? Infinity : now + SECOND_DELAY_MS;
                    item.retried = true;
                    if (send(item.packet, to.udp.port, to.udp.address, to.flow) && to.flow)
                        to.flow.retriedOut++;
                }
            }
        }
        if (!count) { clearInterval(timer); timer = null; }
    }

    function deliver(from, to, original) {
        let queue = pending.get(to);
        if (count >= MAX_PENDING || queue?.size >= PER_MEMBER) {
            if (to.flow) to.flow.fallbackOut++;
            return send(original, to.udp.port, to.udp.address, to.flow);
        }
        // Sequence numbers are local to a recipient. Other rooms and
        // broadcast fan-out must not advance this peer's replay window.
        const previous = to.udpSequence ?? randomBytes(4).readUInt32LE();
        const sequence = to.udpSequence = ((previous + 1) >>> 0) || 1;
        const packet = Buffer.alloc(original.length + 5);
        original.copy(packet, 0, 0, 4);
        packet[4] = downlinkType;
        packet.writeUInt32LE(sequence, 5);
        original.copy(packet, 9, 4);
        if (!send(packet, to.udp.port, to.udp.address, to.flow)) return false;
        if (!queue) pending.set(to, queue = new Map());
        const now = performance.now();
        queue.set(sequence, { from, packet, next: now + RETRY_MS, retried: false, expires: now + EXPIRE_MS });
        count++;
        if (to.flow) to.flow.trackedOut++;
        if (!timer) timer = setInterval(sweep, 15).unref();
        return true;
    }
    return { deliver, ack, discard };
}

module.exports = { CAPABILITY, receive, create };
