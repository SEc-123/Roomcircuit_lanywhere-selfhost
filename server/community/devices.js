'use strict';

const { createHash, randomBytes, randomInt } = require('node:crypto');
const { nodes } = require('../relay/node-catalog');

const PAIR_MS = 300_000, INVITE_MS = 300_000;
const MAX_PENDING = 4096, MAX_DEVICES = 8;
const random = bytes => randomBytes(bytes).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const ttl = (expires, time) => Math.ceil((expires - time) / 1000);

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

function fields(body, ...keys) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== keys.length ||
        !keys.every(key => Object.hasOwn(body, key) && typeof body[key] === 'string' &&
            /^[A-Za-z0-9_-]{1,64}$/.test(body[key]))) {
        fail(400, 'INVALID_INPUT', '请求参数不正确。');
    }
}

function validName(name) {
    return typeof name === 'string' && name.length > 0 && name === name.trim() &&
        Buffer.byteLength(name) <= 64 && !/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name);
}

// Select only the Switch wire fields. A device never receives arbitrary text,
// endpoints or other data from the feed. Reconstruct these fields on every read.
function destination(room, id) {
    if (room?.id !== id || room.joinable !== true || !room.target) return null;
    const { game, code, nodeId: node, flags, provider, locatorHash: hash } = room.target;
    if (typeof game !== 'string' || !/^[0-9a-f]{16}$/.test(game) || game === '0000000000000000' ||
        (game === 'ffffffffffffffff' && (node < 2 || node > 23 || flags !== 1)) ||
        typeof code !== 'string' || !/^[A-HJ-NP-Z2-9]{6}$/.test(code) ||
        !Number.isInteger(node) || node < 0 || node > 24 || ![1, 2].includes(flags) ||
        (room.game !== undefined && room.game !== game) ||
        (room.nodeId !== undefined && room.nodeId !== node) ||
        (flags === 2 && (node === 0 || node >= nodes.length))) return null;
    const expected = node === 24 ? 'relay-eu' : node >= nodes.length ? 'custom-' + node :
        node === 1 && flags === 1 ? 'relay-community' : nodes[node].provider;
    if (provider !== expected || typeof hash !== 'string' ||
        (node === 24 ? hash !== '' : !/^[0-9a-f]{64}$/.test(hash))) return null;
    return { game, code, node, flags, provider, hash };
}

// Some editions advertise the same LCID. Keep edition identity in the
// comparison even though it does not belong in the Switch wire response.
function fingerprint(room, target) {
    return digest(JSON.stringify([room.id, room.app, room.program, target]));
}

function createDevices({ db, getUser, getRoom, now = Date.now }) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS switch_pairs (
            nonce_hash TEXT PRIMARY KEY NOT NULL,
            secret_hash TEXT NOT NULL UNIQUE,
            expires_at INTEGER NOT NULL,
            user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
            owner_name TEXT,
            claim_id TEXT UNIQUE,
            digits TEXT
        );
        CREATE INDEX IF NOT EXISTS switch_pairs_expiry ON switch_pairs(expires_at);
        CREATE INDEX IF NOT EXISTS switch_pairs_owner ON switch_pairs(user_id, expires_at);
        CREATE TABLE IF NOT EXISTS switch_devices (
            id TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            claim_id TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            UNIQUE(user_id, name)
        );
        CREATE TABLE IF NOT EXISTS switch_invites (
            device_id TEXT PRIMARY KEY NOT NULL REFERENCES switch_devices(id) ON DELETE CASCADE,
            id TEXT NOT NULL UNIQUE,
            room_id TEXT NOT NULL,
            target_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS switch_invites_expiry ON switch_invites(expires_at);
    `);

    const bySecret = db.prepare('SELECT * FROM switch_pairs WHERE secret_hash = ?');
    const byToken = db.prepare('SELECT * FROM switch_devices WHERE token_hash = ?');
    const byOwner = db.prepare('SELECT * FROM switch_devices WHERE user_id = ? ORDER BY name');
    const invitation = db.prepare('SELECT * FROM switch_invites WHERE device_id = ?');
    const removeInvite = db.prepare('DELETE FROM switch_invites WHERE device_id = ?');
    const removePair = db.prepare('DELETE FROM switch_pairs WHERE secret_hash = ?');
    const touch = db.prepare('UPDATE switch_devices SET last_seen_at = ? WHERE id = ?');

    // Claims, credential exchanges and invitation consumption are indivisible.
    // getUser and getRoom are synchronous lookups. No network IO under the lock.
    function transaction(fn) {
        db.exec('SAVEPOINT switch_operation');
        try {
            const result = fn(now());
            db.exec('RELEASE switch_operation');
            return result;
        } catch (error) {
            db.exec('ROLLBACK TO switch_operation; RELEASE switch_operation');
            throw error;
        }
    }

    function start(time) {
        db.prepare('DELETE FROM switch_pairs WHERE expires_at <= ?').run(time);
        if (db.prepare('SELECT count(*) AS n FROM switch_pairs').get().n >= MAX_PENDING) {
            fail(429, 'DEVICE_LIMIT', '同时配对的主机较多，请稍后再试。');
        }
        const nonce = random(24), secret = random(32);
        db.prepare('INSERT INTO switch_pairs(nonce_hash, secret_hash, expires_at) VALUES (?, ?, ?)')
            .run(digest(nonce), digest(secret), time + PAIR_MS);
        return { state: 'waiting', nonce, secret, ttl: PAIR_MS / 1000 };
    }

    function pending(pair, time) {
        if (!pair || pair.expires_at <= time) fail(410, 'PAIR_EXPIRED', '配对已失效，请在主机上重新生成二维码。');
        if (pair.user_id && getUser(pair.user_id)?.name !== pair.owner_name) {
            fail(409, 'PAIR_CHANGED', '配对身份已变更，请重新配对。');
        }
        const remaining = ttl(pair.expires_at, time);
        if (!pair.user_id) return { state: 'waiting', ttl: remaining };
        return { state: 'claimed', ttl: remaining, name: pair.owner_name, claim: pair.claim_id, check: pair.digits };
    }

    function claim(user, nonce, time) {
        const pair = db.prepare('SELECT * FROM switch_pairs WHERE nonce_hash = ?').get(digest(nonce));
        if (!pair || pair.expires_at <= time) fail(410, 'PAIR_EXPIRED', '二维码已失效，请在主机上刷新。');
        // Recover a dropped phone response without rotating the displayed digits or extending the lease.
        if (pair.user_id === user.id) return { ...pending(pair, time), expiresAt: pair.expires_at };
        if (pair.user_id) fail(409, 'PAIR_CLAIMED', '二维码已被使用，请在主机上刷新。');
        const open = db.prepare('SELECT count(*) AS n FROM switch_pairs WHERE user_id = ? AND expires_at > ?')
            .get(user.id, time).n;
        if (open + byOwner.all(user.id).length >= MAX_DEVICES) {
            fail(409, 'DEVICE_LIMIT', '最多绑定 8 台主机，请先解绑一台或取消正在进行的配对。');
        }
        if (!validName(user.name)) fail(409, 'PAIR_CHANGED', '当前昵称无法在主机上显示。');
        const id = random(18), check = String(randomInt(1_000_000)).padStart(6, '0');
        db.prepare('UPDATE switch_pairs SET user_id = ?, owner_name = ?, claim_id = ?, digits = ? WHERE nonce_hash = ?')
            .run(user.id, user.name, id, check, pair.nonce_hash);
        return { state: 'claimed', claim: id, check, name: user.name, expiresAt: pair.expires_at, ttl: ttl(pair.expires_at, time) };
    }

    function exchange(op, key, body, time) {
        const pair = bySecret.get(key);
        if (!pair) fail(401, 'PAIR_INVALID', '主机配对凭据已失效。');
        if (op === 'pair/cancel') {
            removePair.run(key);
            return { state: 'cancelled' };
        }
        const current = pending(pair, time);
        if (op === 'pair/poll') return current;
        if (!pair.claim_id || pair.claim_id !== body.claim) fail(409, 'PAIR_CHANGED', '请核对当前配对请求。');
        const taken = new Set(byOwner.all(pair.user_id).map(device => device.name));
        if (taken.size >= MAX_DEVICES) fail(409, 'DEVICE_LIMIT', '已达到绑定主机数量上限。');
        let index = 1;
        while (taken.has('Switch ' + index)) index++;
        const token = random(32);
        db.prepare(`INSERT INTO switch_devices(id, user_id, name, token_hash, claim_id, created_at, last_seen_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(random(16), pair.user_id, 'Switch ' + index, digest(token), pair.claim_id, time, time);
        removePair.run(key);
        return { state: 'linked', token, name: pair.owner_name };
    }

    function summary(device) {
        return { id: device.id, name: device.name, createdAt: device.created_at, lastSeenAt: device.last_seen_at };
    }

    function unlink(userId, deviceId) {
        const removed = db.prepare('DELETE FROM switch_devices WHERE user_id = ? AND id = ?').run(userId, deviceId);
        if (!removed.changes) fail(404, 'DEVICE_NOT_FOUND', '未找到这台已绑定的主机。');
        return { state: 'unlinked' };
    }

    function send(userId, { deviceId, roomId }, time) {
        if (!db.prepare('SELECT 1 FROM switch_devices WHERE user_id = ? AND id = ?').get(userId, deviceId)) {
            fail(404, 'DEVICE_NOT_FOUND', '未找到这台已绑定的主机。');
        }
        const room = getRoom(roomId);
        const target = destination(room, roomId);
        if (!target) fail(409, 'ROOM_UNAVAILABLE', '该房间当前无法加入，请刷新房间列表。');
        db.prepare('DELETE FROM switch_invites WHERE expires_at <= ?').run(time);
        const expiresAt = time + INVITE_MS;
        // One slot per device. A replacement gets a fresh id so a delayed tap
        // on the Switch cannot accept or dismiss the newer invitation.
        db.prepare(`INSERT INTO switch_invites(device_id, id, room_id, target_hash, expires_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(device_id) DO UPDATE SET id = excluded.id, room_id = excluded.room_id,
                        target_hash = excluded.target_hash, expires_at = excluded.expires_at`)
            .run(deviceId, random(18), roomId, fingerprint(room, target), expiresAt);
        return { state: 'sent', deviceId, roomId, expiresAt, ttl: INVITE_MS / 1000 };
    }

    function inbox(op, key, body, time) {
        const device = byToken.get(key);
        const user = device && getUser(device.user_id);
        if (!user) fail(401, 'DEVICE_NOT_FOUND', '主机凭据已失效，请重新配对。');
        if (op === 'unlink') return unlink(user.id, device.id);
        if (!validName(user.name)) fail(409, 'PAIR_CHANGED', '当前昵称无法在主机上显示。');
        if (time - device.last_seen_at >= 10_000) touch.run(time, device.id);
        const row = invitation.get(device.id);
        if (op !== 'inbox' && row?.id !== body.id) return null;
        if (row && row.expires_at > time) {
            if (op === 'dismiss') {
                removeInvite.run(device.id);
                return { state: 'dismissed' };
            }
            const room = getRoom(row.room_id);
            const target = destination(room, row.room_id);
            if (target && fingerprint(room, target) === row.target_hash) {
                if (op === 'accept') removeInvite.run(device.id);
                return { state: op === 'accept' ? 'accepted' : 'invite', name: user.name, id: row.id,
                    ttl: ttl(row.expires_at, time), ...target };
            }
        }
        // Invalidate on mismatch even if an old room later reappears.
        if (row) removeInvite.run(device.id);
        return op === 'inbox' ? { state: 'empty', name: user.name } : null;
    }

    function consoleRequest(op, bearer, body = {}) {
        if (op === 'pair/start') {
            fields(body);
            if (bearer) fail(400, 'INVALID_INPUT', '发起配对无需凭据。');
            return transaction(start);
        }
        const pairing = ['pair/poll', 'pair/confirm', 'pair/cancel'].includes(op);
        if (!pairing && !['inbox', 'accept', 'dismiss', 'unlink'].includes(op)) {
            fail(404, 'UNKNOWN_ACTION', '未知主机操作。');
        }
        if (typeof bearer !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bearer)) {
            fail(401, pairing ? 'PAIR_INVALID' : 'DEVICE_NOT_FOUND', '主机凭据无效。');
        }
        if (op === 'pair/confirm') fields(body, 'claim');
        else if (op === 'accept' || op === 'dismiss') fields(body, 'id');
        else fields(body);
        const key = digest(bearer);
        const result = transaction(time => pairing ? exchange(op, key, body, time) : inbox(op, key, body, time));
        // Commit removal of a stale invitation before reporting expiration.
        if (!result) fail(410, 'INVITE_EXPIRED', '邀请已失效，请重新发送。');
        return result;
    }

    function execute(actorId, action, payload = {}) {
        return transaction(time => {
            const user = getUser(actorId);
            if (!user) fail(401, 'AUTH_REQUIRED', '当前身份已失效，请刷新后重试。');
            switch (action) {
                case 'device.claim':
                    fields(payload, 'nonce');
                    return claim(user, payload.nonce, time);
                case 'device.status':
                case 'device.cancel': {
                    fields(payload, 'claim');
                    const pair = db.prepare('SELECT * FROM switch_pairs WHERE user_id = ? AND claim_id = ?')
                        .get(actorId, payload.claim);
                    if (action === 'device.cancel') {
                        if (!pair) fail(410, 'PAIR_EXPIRED', '配对已结束。');
                        removePair.run(pair.secret_hash);
                        return { state: 'cancelled' };
                    }
                    if (!pair) {
                        const device = db.prepare('SELECT * FROM switch_devices WHERE user_id = ? AND claim_id = ?')
                            .get(actorId, payload.claim);
                        if (device) return { state: 'linked', device: summary(device) };
                    }
                    return { ...pending(pair, time), expiresAt: pair.expires_at };
                }
                case 'device.list':
                    fields(payload);
                    return { devices: byOwner.all(actorId).map(summary) };
                case 'device.unlink':
                    fields(payload, 'deviceId');
                    return unlink(actorId, payload.deviceId);
                case 'device.send':
                    fields(payload, 'deviceId', 'roomId');
                    return send(actorId, payload, time);
                default:
                    fail(404, 'UNKNOWN_ACTION', '未知设备操作。');
            }
        });
    }

    function revokeAll(actorId) {
        transaction(() => {
            db.prepare('DELETE FROM switch_pairs WHERE user_id = ?').run(actorId);
            db.prepare('DELETE FROM switch_devices WHERE user_id = ?').run(actorId);
        });
    }

    return { console: consoleRequest, execute, revokeAll };
}

module.exports = { createDevices };
