'use strict';

// Bounded reassembly for the negotiated relay UDP extension. The caller authenticates
// the member/session and charges the wire rate budget before calling push().
const MAX_PAYLOAD = 65507;
const MAX_CHUNK = 1100;
const MAX_FRAGMENTS = 128;
// Under slot pressure only, let a fresh datagram make progress after loss.
// Ordinary reordering still has the full assembly deadline.
const STALLED_MS = 150;
const small = total => total > MAX_CHUNK && total <= 2048;
function create({ maxTotal = 8 * 1024 * 1024, perMember, ttlMs = 2000,
                  maxRecentPerMember = 2048, maxRecentTotal = 65536, now = Date.now } = {}) {
    const allowBurst = perMember === undefined;
    if (allowBurst) perMember = 2;
    for (const [name, value] of Object.entries({ maxTotal, perMember, ttlMs, maxRecentPerMember, maxRecentTotal })) {
        if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
    }
    if (typeof now !== 'function') throw new TypeError('now must be a clock function');
    const owners = new Map();
    let allocated = 0, pendingMessages = 0, recentIds = 0;

    function drop(state, id) {
        const message = state.pending.get(id);
        if (message) { allocated -= message.total; pendingMessages--; }
        state.pending.delete(id);
    }
    function expire(owner, state, time) {
        for (const [id, message] of state.pending) if (message.expires <= time) drop(state, id);
        for (const [id, expires] of state.recent) if (expires <= time) { state.recent.delete(id); recentIds--; }
        if (!state.pending.size && !state.recent.size) owners.delete(owner);
    }
    function sweep(time = now()) {
        for (const [owner, state] of owners) expire(owner, state, time);
    }
    function clear(owner) {
        const state = owners.get(owner);
        if (!state) return;
        for (const id of state.pending.keys()) drop(state, id);
        recentIds -= state.recent.size;
        owners.delete(owner);
    }
    function invalidate(state, id, time) {
        if (!state.pending.has(id)) return null;
        drop(state, id);
        // Invalidated IDs are also quarantined so later pieces cannot start a
        // different message under the same ID during the assembly window.
        state.recent.set(id, time + ttlMs);
        recentIds++;
        return null;
    }
    function discardPending(owner, shouldDiscard) {
        const state = owners.get(owner);
        if (!state || !state.pending.size) return;
        const time = now();
        for (const [id, message] of state.pending)
            if (shouldDiscard(message.meta)) invalidate(state, id, time);
    }
    function push(owner, id, meta, total, offset, chunk) {
        if (!owner || (typeof owner !== 'object' && typeof owner !== 'function') ||
            !Number.isInteger(id) || id < 0 || id > 0xffffffff) return null;
        const time = now();
        let state = owners.get(owner);
        if (state) { expire(owner, state, time); state = owners.get(owner); }
        if (state?.recent.has(id)) return null;
        const valid = typeof meta === 'string' && meta.length <= 256 &&
            Number.isInteger(total) && total >= 1 && total <= MAX_PAYLOAD &&
            Number.isInteger(offset) && offset >= 0 && Buffer.isBuffer(chunk) &&
            chunk.length >= 1 && chunk.length <= MAX_CHUNK && offset + chunk.length <= total;
        if (!valid) return state ? invalidate(state, id, time) : null;
        let message = state?.pending.get(id);
        if (message && (message.meta !== meta || message.total !== total)) return invalidate(state, id, time);
        if (!message) {
            // Reserve one recent-ID slot for each pending message. Do not evict a
            // still-live replay marker to admit another message.
            if (state && state.recent.size + state.pending.size >= maxRecentPerMember) return null;
            let victim;
            // Match native admission for ordinary two-piece game datagrams.
            // An explicit perMember always keeps its configured limit.
            const count = state?.pending.size ?? 0;
            let regular = small(total) ? 0 : 1, ownBytes = total;
            if (allowBurst && count >= perMember) {
                for (const old of state.pending.values()) {
                    ownBytes += old.total;
                    if (!small(old.total)) regular++;
                }
            }
            const limit = allowBurst && !regular ? 4 : perMember;
            // If the byte cap prevents borrowing, preserve stalled recovery.
            if (count >= perMember && count < limit && allocated + total > maxTotal) sweep(time);
            if (count >= limit || (count >= perMember && allocated + total > maxTotal)) {
                for (const [oldId, old] of state.pending) {
                    if (time - old.progress < STALLED_MS) {
                        // A reordered tail may start a new message only when
                        // every slot has stopped making progress.
                        if (offset !== 0) return null;
                        continue;
                    }
                    // Restore both ordinary slots after a small burst without
                    // increasing the member's previous maximum allocation.
                    if (count > perMember && (regular - Number(!small(old.total)) > perMember ||
                        ownBytes - old.total > perMember * MAX_PAYLOAD)) continue;
                    if (!victim || old.progress < victim.progress)
                        victim = { id: oldId, progress: old.progress, total: old.total };
                }
                if (!victim) return null;
            }
            const needed = total - (victim?.total ?? 0);
            if (allocated + needed > maxTotal || pendingMessages + recentIds >= maxRecentTotal) sweep(time);
            if (allocated + needed > maxTotal || pendingMessages + recentIds >= maxRecentTotal) return null;
            if (victim) invalidate(state, victim.id, time);
            // sweep may have removed this owner's now-empty state.
            state = owners.get(owner);
            if (!state) { state = { pending: new Map(), recent: new Map() }; owners.set(owner, state); }
            message = { meta, total, buffer: Buffer.alloc(total), ranges: new Map(), covered: 0, expires: time + ttlMs, progress: time };
            state.pending.set(id, message);
            allocated += total;
            pendingMessages++;
        }
        const end = offset + chunk.length;
        for (const [start, length] of message.ranges) {
            if (start === offset && length === chunk.length && message.buffer.subarray(start, start + length).equals(chunk)) return null;
            if (offset < start + length && end > start) return invalidate(state, id, time);
        }
        if (message.ranges.size >= MAX_FRAGMENTS) return invalidate(state, id, time);
        chunk.copy(message.buffer, offset);
        message.ranges.set(offset, chunk.length);
        message.progress = time;
        message.covered += chunk.length;
        if (message.covered !== total) return null;
        // All ranges are in bounds and disjoint; equality therefore proves full
        // coverage, including offset 0 and the last byte, without filling holes.
        drop(state, id);
        state.recent.set(id, time + ttlMs);
        recentIds++;
        return message.buffer;
    }
    return { push, clear, discardPending, sweep, get bytes() { return allocated; } };
}

// Negotiated on the room protocol. Original LAN Play IPv4 frames keep their own destination.
const DELIVERY_KIND = 1 << 21;
module.exports = { create, DELIVERY_KIND };
