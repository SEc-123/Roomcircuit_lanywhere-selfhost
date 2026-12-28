'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const webPush = require('web-push');

const DAY = 86400;
const HISTORY = 30 * DAY * 1000;
const GROUP_WINDOW = 5 * 60 * 1000;
const MAX_DELIVERIES = 12, MAX_WAITING = 2048;
const MAX_TESTS = 4, TEST_TIMEOUT = 5000;
const GAME = /^[0-9a-f]{16}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_SUBJECT = 'https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/issues';

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

function pushHost(host) {
    return host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' ||
        host === 'web.push.apple.com' || host === 'notify.windows.com' ||
        /^(?:wns\d?(?:-[a-z0-9]{1,16})?|[a-z]{2,4}\d{1,3}p)\.notify\.windows\.com$/.test(host);
}

// Require a canonical browser URL. In particular, do not accept userinfo,
// alternate ports, fragments, host suffix tricks, or ambiguous URL encodings.
function endpoint(value) {
    const url = typeof value === 'string' && value.length <= 4096 && URL.parse(value);
    if (!url || url.protocol !== 'https:' || url.href !== value || url.username || url.password ||
        url.port || value.includes('#') || !pushHost(url.hostname) || url.pathname === '/') {
        fail(400, 'invalid_push_endpoint', '不支持此浏览器的推送地址。');
    }
    return value;
}

// Resolve inside the agent's actual connect path. A separate DNS preflight
// would let the subsequent connection use a different, private address.
const excluded = new BlockList();
for (const [ip, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3],
]) excluded.addSubnet(ip, bits);
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    excluded.addSubnet(ip, bits, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicLookup(host, options, callback) {
    const denied = () => callback(new Error('Push address unavailable'));
    if (!pushHost(host)) return denied();
    dns.lookup(host, { ...options, all: true }, (error, records) => {
        if (error) return callback(error);
        const allowed = records.filter(({ address, family }) => {
            if (family !== isIP(address)) return false;
            if (family === 4) return !excluded.check(address);
            return family === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
        });
        if (!allowed.length) return denied();
        if (options.all) return callback(null, allowed);
        callback(null, allowed[0].address, allowed[0].family);
    });
}

function decodeKey(value, bytes) {
    if (typeof value !== 'string' || value.length !== Math.ceil(bytes * 4 / 3)) throw Error('Invalid key');
    const raw = Buffer.from(value, 'base64url');
    if (raw.length !== bytes || raw.toString('base64url') !== value) throw Error('Invalid key');
    return raw;
}

function vapidDetails(db, env) {
    const origin = URL.parse(env.ROOMCIRCUIT_ORIGIN || '');
    const subject = env.WEB_PUSH_SUBJECT || (origin?.protocol === 'https:' ? origin.origin : DEFAULT_SUBJECT);
    const parsed = URL.parse(subject);
    if (!(parsed?.protocol === 'https:' && !parsed.username && !parsed.password) &&
        !/^mailto:[^\s@?#]+@[^\s@?#]+$/i.test(subject)) throw Error('Invalid WEB_PUSH_SUBJECT');

    let publicKey = env.WEB_PUSH_PUBLIC_KEY, privateKey = env.WEB_PUSH_PRIVATE_KEY;
    if (publicKey === undefined && privateKey === undefined) {
        const read = db.prepare('SELECT publicKey, privateKey FROM push_vapid WHERE id = 1');
        let stored = read.get();
        if (!stored) {
            const pair = webPush.generateVAPIDKeys();
            db.prepare('INSERT OR IGNORE INTO push_vapid VALUES (1, ?, ?)').run(pair.publicKey, pair.privateKey);
            stored = read.get();
        }
        ({ publicKey, privateKey } = stored);
    }
    try {
        const key = crypto.createECDH('prime256v1');
        key.setPrivateKey(decodeKey(privateKey, 32));
        if (!key.getPublicKey().equals(decodeKey(publicKey, 65))) throw Error('Mismatched keys');
    } catch {
        throw Error('Invalid Web Push VAPID key pair');
    }
    return { subject, publicKey, privateKey };
}

function subscription(input, time) {
    const url = endpoint(input?.endpoint);
    const { auth, p256dh } = input.keys || {};
    try {
        decodeKey(auth, 16);
        const point = decodeKey(p256dh, 65);
        if (point[0] !== 4) throw Error('Invalid point');
        crypto.ECDH.convertKey(point, 'prime256v1');
    } catch {
        fail(400, 'invalid_push_keys', '浏览器推送密钥无效，请重新订阅。');
    }
    const expires = input.expirationTime ?? null;
    if (expires !== null && (!Number.isSafeInteger(expires) || expires <= time)) {
        fail(400, 'expired_subscription', '此浏览器的推送订阅已失效。');
    }
    return { url, auth, p256dh, expires };
}

function clock(timeZone) {
    return new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
}

function updatePreferences(previous, changes) {
    const prefs = { ...previous, ...changes };
    const { enabled, timeZone, quietStart, quietEnd, mutedGames } = prefs;
    if (Object.keys(changes).some(key => !Object.hasOwn(previous, key)) || typeof enabled !== 'boolean') {
        fail(400, 'invalid_preferences', '提醒设置无效。');
    }
    try {
        if (typeof timeZone !== 'string' || !/^[a-zA-Z][\w/+.-]{0,63}$/.test(timeZone)) throw Error();
        clock(timeZone);
    } catch {
        fail(400, 'invalid_time_zone', '请选择有效时区。');
    }
    if ((quietStart !== null || quietEnd !== null) && (typeof quietStart !== 'string' ||
        typeof quietEnd !== 'string' || !CLOCK.test(quietStart) || !CLOCK.test(quietEnd) || quietStart === quietEnd)) {
        fail(400, 'invalid_quiet_hours', '请设置不同的免打扰开始和结束时间，或同时清空。');
    }
    if (!Array.isArray(mutedGames) || mutedGames.length > 256 ||
        mutedGames.some(id => typeof id !== 'string' || !GAME.test(id))) {
        fail(400, 'invalid_muted_games', '静音游戏列表无效。');
    }
    prefs.mutedGames = [...new Set(mutedGames)];
    return prefs;
}

function silence({ enabled, timeZone, quietStart, quietEnd, mutedGames }, gameId, time) {
    if (!enabled) return 'disabled';
    if (gameId && mutedGames.includes(gameId)) return 'muted';
    if (quietStart !== null) {
        const local = clock(timeZone).format(time);
        const quiet = quietStart < quietEnd ? local >= quietStart && local < quietEnd :
            local >= quietStart || local < quietEnd;
        if (quiet) return 'quiet';
    }
    return null;
}

function validText(value, limit) {
    return typeof value === 'string' && value.length <= limit * 2 && value.isWellFormed() &&
        value.trim() && !/\p{Cc}/u.test(value) && [...value].length <= limit;
}

function validRoute(url) {
    if (url === '/') return true;
    if (!validText(url, 256) || !url.startsWith('/#')) return false;
    // Only the shell's public route syntax. Never persist a pairing capability.
    try { return /^[\w:/-]+$/.test(decodeURIComponent(url.slice(2))); }
    catch { return false; }
}

function validateNotice({ type, title, body = '', url = '/', gameId = null, tag = null, dedupeKey = null, ttl = 300 }) {
    if (!validText(type, 64) || !validText(title, 96) || (body !== '' && !validText(body, 300)) ||
        !validRoute(url) ||
        (gameId !== null && (typeof gameId !== 'string' || !GAME.test(gameId))) ||
        (tag !== null && !validText(tag, 180)) || (dedupeKey !== null && !validText(dedupeKey, 256)) ||
        !Number.isInteger(ttl) || ttl < 0 || ttl > 28 * DAY) {
        fail(400, 'invalid_notice', '提醒内容无效。');
    }
    return { type, title, body, url, gameId, tag, dedupeKey, ttl };
}

function retryDelay(response, time) {
    const status = response?.statusCode;
    const timeout = response?.code === 'ETIMEDOUT' || response?.message === 'Socket timeout';
    if (!timeout && status !== 408 && status !== 429 && !(status >= 500 && status < 600)) return 0;
    const header = response?.headers?.['retry-after'] ?? response?.headers?.['Retry-After'];
    // Respect longer provider backoffs by skipping a retry altogether.
    if (header != null) {
        const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - time;
        return Number.isFinite(delay) && delay <= 5000 ? Math.max(1000, delay) : 0;
    }
    return (status === 429 ? 2000 : 1000) + crypto.randomInt(500);
}

function createPush({ db, now = Date.now, env = process.env, send = webPush.sendNotification }) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS push_vapid (
            id INTEGER PRIMARY KEY CHECK (id = 1), publicKey TEXT NOT NULL, privateKey TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
            vapid_key TEXT NOT NULL, expires INTEGER
        );
        CREATE INDEX IF NOT EXISTS push_subscriber ON push_subscriptions(user_id);
        CREATE INDEX IF NOT EXISTS push_expiration ON push_subscriptions(expires) WHERE expires IS NOT NULL;
        CREATE TABLE IF NOT EXISTS push_preferences (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            settings TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_inbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL,
            gameId TEXT, tag TEXT, count INTEGER NOT NULL, createdAt INTEGER NOT NULL, readAt INTEGER
        );
        CREATE INDEX IF NOT EXISTS push_inbox_user ON push_inbox(user_id, id);
        CREATE INDEX IF NOT EXISTS push_inbox_time ON push_inbox(createdAt);
        CREATE TABLE IF NOT EXISTS push_dedupe (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            event_key TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (user_id, event_key)
        );
        CREATE INDEX IF NOT EXISTS push_dedupe_time ON push_dedupe(expires);
        CREATE INDEX IF NOT EXISTS push_dedupe_user ON push_dedupe(user_id);
    `);
    const vapid = vapidDetails(db, env);
    const agent = new https.Agent({ lookup: publicLookup, rejectUnauthorized: true,
        keepAlive: true, maxSockets: MAX_DELIVERIES, maxTotalSockets: 32, timeout: 10000 });
    const exists = db.prepare('SELECT 1 FROM users WHERE id = ?');
    const current = db.prepare('SELECT settings FROM push_preferences WHERE user_id = ?');
    const registered = db.prepare(`SELECT 1 FROM push_subscriptions WHERE user_id = ?
        AND endpoint = ? AND vapid_key = ? AND (expires IS NULL OR expires > ?)`);
    const testDevice = db.prepare(`SELECT id, endpoint, p256dh, auth FROM push_subscriptions
        WHERE user_id = ? AND endpoint = ? AND vapid_key = ? AND (expires IS NULL OR expires > ?)`);
    const devices = db.prepare(`SELECT count(*) n FROM push_subscriptions WHERE user_id = ?
        AND vapid_key = ? AND (expires IS NULL OR expires > ?)`);
    const remove = db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?');
    const unread = db.prepare(`SELECT count(*) n FROM push_inbox
        WHERE user_id = ? AND createdAt > ? AND readAt IS NULL`);

    function write(fn) {
        db.exec('SAVEPOINT push_write');
        try {
            const result = fn();
            db.exec('RELEASE push_write');
            return result;
        } catch (error) {
            db.exec('ROLLBACK TO push_write; RELEASE push_write');
            throw error;
        }
    }

    function preferences(user) {
        const row = current.get(user);
        return row ? JSON.parse(row.settings) :
            { enabled: true, timeZone: 'UTC', quietStart: null, quietEnd: null, mutedGames: [] };
    }

    function settings(user, time, url) {
        const result = { publicKey: vapid.publicKey, subscriptions: devices.get(user, vapid.publicKey, time).n,
            preferences: preferences(user), unread: unread.get(user, time - HISTORY).n };
        if (url) result.subscribed = !!registered.get(user, url, vapid.publicKey, time);
        return result;
    }

    function logout(user, url) {
        // An unsupported browser endpoint must not prevent an account sign-out.
        if (url == null) db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(user);
        else if (typeof url === 'string') remove.run(user, url);
    }

    function subscribe(user, { subscription: input, previousEndpoint }, time) {
        const { url, p256dh, auth, expires } = subscription(input, time);
        const previous = previousEndpoint == null ? null : endpoint(previousEndpoint);
        return write(() => {
            // Allocate a new row id even for a refresh. A late 410 for an old
            // delivery must never delete a newly established subscription.
            db.prepare('DELETE FROM push_subscriptions WHERE expires <= ?').run(time);
            db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND vapid_key <> ?')
                .run(user, vapid.publicKey);
            if (previous && previous !== url) remove.run(user, previous);
            remove.run(user, url);
            const inserted = db.prepare(`INSERT INTO push_subscriptions(user_id, endpoint, p256dh, auth, vapid_key, expires)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO NOTHING`)
                .run(user, url, p256dh, auth, vapid.publicKey, expires);
            if (!inserted.changes) fail(409, 'push_conflict', '请先取消此浏览器原有的订阅，再重新开启。');
            const result = settings(user, time, url);
            if (result.subscriptions > 12) fail(409, 'push_limit', '已达到设备上限，请先取消旧设备的订阅。');
            return result;
        });
    }

    function prune(time = now()) {
        db.prepare('DELETE FROM push_subscriptions WHERE expires <= ?').run(time);
        db.prepare('DELETE FROM push_dedupe WHERE expires <= ?').run(time);
        db.prepare('DELETE FROM push_inbox WHERE createdAt <= ?').run(time - HISTORY);
    }

    function inbox(user, { limit = 40, before = Number.MAX_SAFE_INTEGER }, time) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(before) || before < 1) {
            fail(400, 'invalid_page', '提醒页码无效。');
        }
        const items = db.prepare(`SELECT id, type, title, body, url, gameId, tag, count, createdAt, readAt
            FROM push_inbox WHERE user_id = ? AND createdAt > ? AND id < ? ORDER BY id DESC LIMIT ?`)
            .all(user, time - HISTORY, before, limit + 1);
        const more = items.length > limit;
        if (more) items.pop();
        return { items, unread: unread.get(user, time - HISTORY).n, nextBefore: more ? items.at(-1).id : null };
    }

    // Tests are confined to the caller's exact registration. They never enter
    // the account-wide inbox or normal fan-out, and clients supply no content.
    const testing = new Set();
    async function testPush(user, input, time) {
        const { lang = 'zh' } = input;
        if (!['zh', 'en'].includes(lang) || Object.keys(input).some(key => !['endpoint', 'lang'].includes(key))) {
            return { sent: false, reason: 'unsupported' };
        }
        let url;
        try { url = endpoint(input.endpoint); }
        catch { return { sent: false, reason: 'unsupported' }; }
        const device = testDevice.get(user, url, vapid.publicKey, time);
        if (!device) return { sent: false, reason: 'expired' };
        const reason = silence(preferences(user), null, time);
        if (reason) return { sent: false, reason };
        if (testing.size >= MAX_TESTS || testing.has(device.id)) return { sent: false, reason: 'unavailable' };

        const payload = JSON.stringify({ type: 'test', title: 'RoomCircuit',
            body: lang === 'en' ? 'This is a test notification for this device.' : '这是一条本机测试通知。',
            url: '/#settings', tag: 'roomcircuit-test' });
        // A private agent allows cancellation during DNS or TCP connect without
        // interrupting any normal notifications using the shared connection pool.
        const testAgent = new https.Agent({ lookup: publicLookup, rejectUnauthorized: true, maxSockets: 1 });
        let timer;
        testing.add(device.id);
        try {
            const result = await Promise.race([
                deliver(device, payload, { vapidDetails: vapid, TTL: 30, topic: 'roomcircuit-test',
                    agent: testAgent, timeout: TEST_TIMEOUT }),
                new Promise(resolve => { timer = setTimeout(() => resolve('failed'), TEST_TIMEOUT); }),
            ]);
            if (result === 'sent') return { sent: true };
            return { sent: false, reason: result === 'expired' ? 'expired' : 'unavailable' };
        } finally {
            clearTimeout(timer);
            testAgent.destroy();
            testing.delete(device.id);
        }
    }

    function execute(user, action, input = {}) {
        if (typeof user !== 'string' || !exists.get(user)) fail(401, 'login_required', '请先登录。');
        if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'invalid_request', '请求无效。');
        const time = now();
        switch (action) {
        case 'push.inbox':
            return inbox(user, input, time);
        case 'push.read':
            if (input.all === true && input.id === undefined) {
                db.prepare('UPDATE push_inbox SET readAt = ? WHERE user_id = ? AND readAt IS NULL').run(time, user);
            } else if (input.all === undefined && Number.isSafeInteger(input.id) && input.id > 0) {
                db.prepare('UPDATE push_inbox SET readAt = ? WHERE user_id = ? AND id = ? AND readAt IS NULL')
                    .run(time, user, input.id);
            } else fail(400, 'invalid_notice_id', '请选择要标为已读的提醒。');
            return { unread: unread.get(user, time - HISTORY).n };
        case 'push.get':
            return settings(user, time, input.endpoint == null ? null : endpoint(input.endpoint));
        case 'push.test':
            return testPush(user, input, time);
        case 'push.subscribe':
            return subscribe(user, input, time);
        case 'push.unsubscribe':
            if (input.all === true && input.endpoint === undefined) logout(user);
            else if (input.all === undefined) remove.run(user, endpoint(input.endpoint));
            else fail(400, 'invalid_request', '请指定要取消订阅的设备。');
            return { ...settings(user, time), subscribed: false };
        case 'push.preferences': {
            const prefs = updatePreferences(preferences(user), input);
            db.prepare(`INSERT INTO push_preferences(user_id, settings) VALUES (?, ?)
                ON CONFLICT(user_id) DO UPDATE SET settings = excluded.settings`).run(user, JSON.stringify(prefs));
            return settings(user, time);
        }
        default:
            fail(404, 'unknown_action', '未知的提醒操作。');
        }
    }

    function record(user, { type, title, body, url, gameId, tag, dedupeKey, ttl }, time, suppressed) {
        if (dedupeKey) {
            // Renew expired keys with a fresh row id so the cap evicts the
            // oldest receipt, regardless of the new notice's delivery TTL.
            const accepted = db.prepare(`INSERT OR REPLACE INTO push_dedupe(user_id, event_key, expires)
                SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM push_dedupe
                    WHERE user_id = ? AND event_key = ? AND expires > ?)`)
                .run(user, dedupeKey, time + Math.max(ttl, 1) * 1000, user, dedupeKey, time);
            if (!accepted.changes) return null;
            db.prepare(`DELETE FROM push_dedupe WHERE rowid IN (SELECT rowid FROM push_dedupe
                WHERE user_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET 1024)`).run(user);
        }
        let count = 1;
        if (tag && !suppressed) {
            const group = db.prepare(`SELECT id, count FROM push_inbox
                WHERE user_id = ? AND tag = ? AND gameId IS ? AND readAt IS NULL AND createdAt > ?
                ORDER BY id DESC LIMIT 1`).get(user, tag, gameId, time - GROUP_WINDOW);
            if (group) {
                count += group.count;
                db.prepare('DELETE FROM push_inbox WHERE id = ?').run(group.id);
            }
        }
        const readAt = suppressed ? time : null;
        const { lastInsertRowid: id } = db.prepare(`INSERT INTO push_inbox
            (user_id, type, title, body, url, gameId, tag, count, createdAt, readAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(user, type, title, body, url, gameId, tag, count, time, readAt);
        db.prepare(`DELETE FROM push_inbox WHERE id IN (SELECT id FROM push_inbox
            WHERE user_id = ? ORDER BY id DESC LIMIT -1 OFFSET 200)`).run(user);
        const item = { id, type, title, body, url, gameId, tag, count, createdAt: time, readAt };
        if (Buffer.byteLength(JSON.stringify(item)) > 3900) fail(400, 'notice_too_large', '提醒内容过长。');
        return item;
    }

    const deliverable = db.prepare(`SELECT i.* FROM push_subscriptions s JOIN push_inbox i ON s.user_id = i.user_id
        WHERE s.id = ? AND (s.expires IS NULL OR s.expires > ?) AND i.id = ? AND i.readAt IS NULL`);
    const waiting = [];
    let sending = 0, retrying = 0;

    async function dispatch(user, device, item, payload, options, retry = false) {
        // Limit work before web-push allocates an encrypted request and socket.
        // The durable inbox remains available even if the provider stalls.
        if (!db.isOpen) return 'expired';
        const inTransaction = db.isTransaction;
        const queued = sending >= MAX_DELIVERIES;
        let outcome, attempt = options;
        if (queued) {
            if (waiting.length >= MAX_WAITING) return 'failed';
            await new Promise(resolve => waiting.push(resolve));
        } else sending++;
        try {
            // Activity changes and their inbox items share a synchronous outer
            // savepoint. Never dispatch an alert for a rolled-back transition.
            if (inTransaction && !queued) await Promise.resolve();
            if (queued || inTransaction || retry) {
                const time = now();
                const elapsed = Math.max(0, Math.floor((time - item.createdAt) / 1000));
                if (!db.isOpen || db.isTransaction || (elapsed && elapsed >= options.TTL)) return 'expired';
                // A rolled-back SQLite row id may already belong to a different event.
                const current = deliverable.get(device.id, time, item.id);
                if (!current || current.user_id !== user || Object.keys(item).some(k => current[k] !== item[k]) ||
                    silence(preferences(user), item.gameId, time)) {
                    return 'expired';
                }
                attempt = { ...options, TTL: options.TTL - elapsed };
            }
            // A timeout may follow acceptance. Retry only a tagged notification
            // whose provider topic and browser replacement tag are both stable.
            outcome = await deliver(device, payload, attempt, !retry && !!options.topic);
        } finally {
            if (waiting.length) waiting.shift()();
            else sending--;
        }
        if (typeof outcome !== 'number') return outcome;
        if (!db.isOpen || retrying >= MAX_WAITING || now() + outcome >= item.createdAt + options.TTL * 1000) {
            return 'failed';
        }
        // Do not occupy active delivery slots during the single bounded backoff.
        retrying++;
        try { await new Promise(resolve => setTimeout(resolve, outcome)); }
        finally { retrying--; }
        return dispatch(user, device, item, payload, options, true);
    }

    async function deliver(device, payload, options, canRetry = false) {
        let status, response;
        try {
            const target = { endpoint: endpoint(device.endpoint), keys: { p256dh: device.p256dh, auth: device.auth } };
            response = await send(target, payload, options);
            status = response?.statusCode ?? 201;
        } catch (error) {
            // Never forward or log provider errors, which include endpoint URLs.
            response = error;
            status = error?.statusCode;
        }
        if (status === 404 || status === 410) {
            if (db.isOpen) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(device.id);
            return 'expired';
        }
        if (status >= 200 && status < 300) return 'sent';
        return (canRetry && retryDelay(response, now())) || 'failed';
    }

    let nextPrune = 0;
    // Synchronous storage errors must reach any enclosing activity savepoint.
    // Only network delivery is asynchronous and isolated from that transaction.
    function notify(user, input) {
        const notice = validateNotice(input);
        const time = now();
        if (time >= nextPrune) {
            prune(time);
            nextPrune = time + 60 * 1000;
        }
        const suppressed = silence(preferences(user), notice.gameId, time);
        const item = write(() => record(user, notice, time, suppressed));
        const result = { item, sent: 0, failed: 0, expired: 0, suppressed: item ? suppressed : 'duplicate' };
        if (result.suppressed) return Promise.resolve(result);
        const rows = db.prepare(`SELECT id, endpoint, p256dh, auth FROM push_subscriptions
            WHERE user_id = ? AND vapid_key = ? AND (expires IS NULL OR expires > ?)`).all(user, vapid.publicKey, time);
        if (!rows.length) return Promise.resolve({ ...result, suppressed: 'unsubscribed' });

        const options = { vapidDetails: vapid, TTL: notice.ttl, agent, timeout: 10000 };
        if (notice.tag) {
            // RFC 8030 Topic replaces pending pushes without exposing raw chat or room identifiers.
            options.topic = crypto.createHash('sha256').update(JSON.stringify([user, notice.gameId, notice.tag]))
                .digest('base64url').slice(0, 32);
        }
        const payload = JSON.stringify(item);
        return Promise.all(rows.map(device => dispatch(user, device, item, payload, options))).then(outcomes => {
            for (const outcome of outcomes) result[outcome]++;
            return result;
        });
    }

    return { execute, logout, notify, prune };
}

module.exports = { createPush };
