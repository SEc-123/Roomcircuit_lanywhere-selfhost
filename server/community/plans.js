'use strict';

const { randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const http = require('node:http');
const { isIP } = require('node:net');
const path = require('node:path');
const { familyPair } = require('../relay/game-family');
const { games: picker, documented } = require('../relay/web-appointment-games');
const { canonical } = require('./web/version.js');

const ZERO = '0000000000000000', UNKNOWN = 'ffffffffffffffff';
const AHEAD = 7 * 86400, GRACE = 7200, READY_BEFORE = 1800, LEASE = 300;
const CACHE_MS = 2000, STALE_MS = 15000;
const VERSION_LIMIT = 16;
const games = Object.freeze(picker.map(row => Object.freeze({
    game: row.game.toLowerCase(), app: row.app.toLowerCase(), zh: row.zh, en: row.name,
    source: documented.includes(row) ? 'documented' : 'verified',
})));
const reserved = new Set(games.flatMap(row => [row.game, row.app]));
const byApp = new Map(games.map(game => [game.app, game]));
const catalog = path.join(__dirname, '../../compatibility/title-catalog/catalog.json');
// The optional offline AppID catalog supplies labels only. Never turn a
// catalog record into a selectable communication ID or guess a shared edition.
if (existsSync(catalog)) {
    for (const { appid, zh, en, original } of require(catalog).records) {
        const key = appid.toLowerCase();
        if (!byApp.has(key)) byApp.set(key, { zh, en: en || original });
    }
}

function title({ game, app, zh, en }) {
    const known = byApp.get(app);
    const choices = app === ZERO ? games.filter(row => row.game === game) : [];
    return { game, app,
        zh: known?.zh || clean(zh) || choices.map(row => row.zh).join(' / '),
        en: known?.en || clean(en) || choices.map(row => row.en).join(' / ') };
}

function clean(value) {
    return typeof value === 'string' && value.length <= 256 ?
        value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim() : '';
}

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

const invalid = () => fail(400, 'INVALID_INPUT', '预约参数不正确。');
const unavailable = () => fail(503, 'RELAY_UNAVAILABLE', '暂时无法读取预约，请稍后再试。');
const ended = () => fail(404, 'EVENT_NOT_FOUND', '预约不存在或已结束。');
const invalidStart = () => fail(400, 'INVALID_START', '请选择未来七天内的开始时间。');
const tooEarly = () => fail(409, 'READY_TOO_EARLY', '开始前 30 分钟内才可就绪。');

function eventId(id) {
    return typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn;
}

function hex(value) {
    return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

function validate(action, data, choices) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) invalid();
    const hasVersion = Object.hasOwn(data, 'version');
    let version;
    if (hasVersion) {
        if (action !== 'plan.create' && !(action === 'plan.going' && data.going === true) &&
            !(action === 'plan.ready' && data.ready === true)) invalid();
        version = canonical(data.version);
        if (data.version !== '' && !version) invalid();
    }
    if (action === 'plan.create') {
        if (Object.keys(data).length !== (hasVersion ? 4 : 3) || !hex(data.game) || !hex(data.app) ||
            !choices.some(row => row.game === data.game && row.app === data.app) ||
            !Number.isSafeInteger(data.starts)) invalid();
        return { game: data.game, app: data.app, starts: data.starts, version };
    }
    if (!['plan.going', 'plan.remind', 'plan.ready'].includes(action))
        fail(404, 'UNKNOWN_ACTION', '未知预约操作。');
    const field = action.slice(5);
    if (Object.keys(data).length !== (hasVersion ? 3 : 2) || !eventId(data.id) || typeof data[field] !== 'boolean') invalid();
    return { id: data.id, [field]: data[field], version };
}

function client(relayUrl, relayKey, relayOrigin) {
    const url = new URL(relayUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash ||
        !['/', '/api/appointments', '/api/appointments/'].includes(url.pathname))
        throw new Error('Use a loopback HTTP URL for the community relay');
    const origin = new URL(relayOrigin || url.origin);
    const port = Number(url.port || 80);
    // The private GET requires a loopback Host and rejects Origin. The normal
    // appointments POST still checks the configured web Origin and Host.
    return async function request(command, source) {
        if (typeof relayKey !== 'string' || !/^[!-~]{32,512}$/.test(relayKey)) unavailable();
        const body = command && Buffer.from(JSON.stringify(command));
        // Only the HTTP wrapper supplies this address. It is never accepted
        // in a browser payload, persisted here, or attached to the feed.
        const forwarded = body && origin.protocol === 'https:' && isIP(source || '') ?
            { 'X-Real-IP': source } : {};
        const response = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1', port, agent: false, signal: AbortSignal.timeout(4000),
                method: body ? 'POST' : 'GET',
                path: body ? '/api/appointments' : '/api/appointments/community',
                headers: body ? { Host: origin.host, Origin: origin.origin, ...forwarded,
                    'Content-Type': 'application/json', 'Content-Length': body.length } :
                    { Host: '127.0.0.1:' + port, Authorization: 'Bearer ' + relayKey },
            }, res => {
                const chunks = [];
                let size = 0;
                res.on('error', reject);
                res.on('data', chunk => {
                    size += chunk.length;
                    if (size > (body ? 16384 : 16 * 1024 * 1024)) res.destroy(new Error('Oversize relay response'));
                    else chunks.push(chunk);
                });
                res.on('end', () => {
                    try { resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) }); }
                    catch (error) { reject(error); }
                });
            });
            req.on('error', reject);
            req.end(body);
        }).catch(unavailable);
        const { status, data } = response;
        if (status === 429) fail(429, 'RATE_LIMITED', '请求较多，请稍后重试。');
        if (command && status === 404 && data?.error === 'not_found') ended();
        if (command && status === 400 && data?.error === 'invalid') {
            if (command.action === 'create') invalidStart();
            if (command.action === 'ready') tooEarly();
            invalid();
        }
        if (status !== 200 || !Number.isSafeInteger(data?.now) || data.now <= 0) unavailable();
        return data;
    };
}

// Keep the browser projection separate from selection data, including in
// snapshots for the room host. No spread of input objects from the relay.
function projectRoom(row) {
    if (!row || row.restricted || row.private || row.passcode || row.password ||
        typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id) ||
        !hex(row.game) || row.game === ZERO || !hex(row.app) ||
        !Number.isInteger(row.players) || !Number.isInteger(row.max) ||
        row.players < 1 || row.players > row.max || row.max > 8 ||
        !Number.isInteger(row.nodeId) || row.nodeId < 0 || row.nodeId > 24 ||
        !(row.appointmentId == null || eventId(row.appointmentId))) return null;
    const { id, players, max, nodeId } = row;
    const target = row.target;
    const joinable = row.joinable === true && players < max && target?.game === row.game &&
        target.nodeId === nodeId && typeof target.code === 'string' && /^[A-HJ-NP-Z2-9]{6}$/.test(target.code) &&
        [1, 2].includes(target.flags) && typeof target.provider === 'string' &&
        typeof target.locatorHash === 'string' &&
        (nodeId === 24 ? target.locatorHash === '' : /^[a-f0-9]{64}$/.test(target.locatorHash));
    const room = { id, ...title(row), players, max, host: clean(row.host), version: clean(row.version),
        nodeId, nodeZh: clean(row.nodeZh), nodeEn: clean(row.nodeEn), region: clean(row.region),
        country: clean(row.country), crossplay: row.crossplay === true, appointmentId: row.appointmentId || null, joinable };
    return { room, program: hex(row.program) ? row.program : ZERO,
        target: joinable ? { game: row.game, code: target.code, nodeId, flags: target.flags,
        provider: target.provider, locatorHash: target.locatorHash } : null };
}

function projectFeed(data) {
    if (!Array.isArray(data.rooms) || (data.events !== null && !Array.isArray(data.events)) ||
        !Number.isInteger(data.available) || !Number.isInteger(data.total) ||
        data.available < 0 || data.available > data.total || data.total > 25 ||
        typeof data.generation !== 'string' || !/^[a-f0-9]{32}$/.test(data.generation)) unavailable();
    const rooms = new Map(), byGame = new Map(), events = new Map();
    for (const row of data.rooms) {
        const projected = projectRoom(row);
        if (!projected) continue;
        const { room } = projected;
        if (rooms.has(room.id)) unavailable();
        rooms.set(room.id, projected);
        if (room.joinable) {
            if (!byGame.has(room.game)) byGame.set(room.game, []);
            byGame.get(room.game).push(room);
        }
    }
    for (const row of data.events || []) {
        if (!eventId(row?.id) || events.has(row.id) || !hex(row.game) || [ZERO, UNKNOWN].includes(row.game) ||
            !hex(row.app) || !Number.isSafeInteger(row.starts) || row.starts < 1 ||
            !Number.isInteger(row.interested) || row.interested < 0) unavailable();
        const { id, game, app, starts, interested } = row;
        if (starts + GRACE <= data.now) continue;
        // As on Switch: exact LCID first, then explicit binding and edition.
        const roomIds = (byGame.get(game) || []).filter(room =>
            (!room.appointmentId || room.appointmentId === id) &&
            (app === ZERO || room.app === ZERO || app === room.app ||
                familyPair(BigInt('0x' + game), BigInt('0x' + app), BigInt('0x' + room.app))))
            .map(room => room.id);
        events.set(id, { id, ...title({ game, app }), starts, interested, roomIds });
    }
    return { rooms, events, now: data.now, generation: data.generation, plansAvailable: data.events !== null,
        available: data.available, total: data.total, refreshing: data.refreshing === true };
}

// Public room metadata is a host declaration, not a catalog correction.
// Retain only the exact pair and day, never a room identifier or host text.
function createPicker(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS community_room_games (
        game TEXT NOT NULL, app TEXT NOT NULL, seen_day INTEGER NOT NULL,
        PRIMARY KEY (game, app)
    )`);
    const observe = db.prepare(`INSERT INTO community_room_games(game, app, seen_day)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?) WHERE true
        ON CONFLICT(game, app) DO UPDATE SET seen_day = excluded.seen_day WHERE seen_day < excluded.seen_day`);
    const order = 'ORDER BY seen_day DESC, rowid DESC';
    const trim = db.prepare(`DELETE FROM community_room_games WHERE rowid IN (
        SELECT rowid FROM community_room_games ${order} LIMIT -1 OFFSET 512)`);
    const recent = db.prepare(`SELECT game, app FROM community_room_games ${order} LIMIT 512`);
    function candidate({ game, app }) {
        return hex(game) && ![ZERO, UNKNOWN].includes(game) && !reserved.has(game) &&
            !reserved.has(app) && byApp.has(app);
    }
    function read() {
        const extra = recent.all().filter(candidate).map(pair => Object.freeze({ ...title(pair), source: 'room' }));
        return Object.freeze([...games, ...extra]);
    }
    let choices = read(), previous = '';
    function update(feed) {
        const day = Math.floor(feed.now / 86400), pairs = new Map();
        for (const { room, program } of feed.rooms.values()) {
            if (room.app === program && candidate(room)) pairs.set(room.game + room.app, [room.game, room.app]);
        }
        const batch = JSON.stringify([...pairs.values()]);
        if (previous === day + batch) return false;
        previous = day + batch;
        if (!pairs.size || !observe.run(day, batch).changes) return false;
        trim.run();
        choices = read();
        return true;
    }
    return { update, get choices() { return choices; } };
}

function createPlans({ db, getUser, relayUrl = 'http://127.0.0.1:11464', relayKey,
    relayOrigin = process.env.ROOMCIRCUIT_WEB_ORIGIN, now = Date.now, onChange = () => {} }) {
    const request = client(relayUrl, relayKey, relayOrigin);
    const picker = createPicker(db);
    db.exec(`
        CREATE TABLE IF NOT EXISTS community_plans (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            event_id TEXT NOT NULL,
            going INTEGER NOT NULL CHECK (going IN (0,1)),
            remind INTEGER NOT NULL CHECK (remind IN (0,1)),
            PRIMARY KEY (user_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS community_going ON community_plans(event_id, going);
        CREATE INDEX IF NOT EXISTS community_reminders ON community_plans(remind, event_id);
        CREATE TABLE IF NOT EXISTS community_plan_versions (
            user_id TEXT NOT NULL, event_id TEXT NOT NULL,
            version TEXT NOT NULL CHECK (length(version) BETWEEN 5 AND 14),
            PRIMARY KEY (user_id, event_id),
            FOREIGN KEY (user_id, event_id) REFERENCES community_plans(user_id, event_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS community_version_counts ON community_plan_versions(event_id, version);
        CREATE TABLE IF NOT EXISTS community_plan_identities (
            user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            identity TEXT NOT NULL UNIQUE,
            ready_event TEXT, ready_until INTEGER, generation TEXT
        );
        CREATE INDEX IF NOT EXISTS community_active_leases ON community_plan_identities(ready_until)
            WHERE ready_event IS NOT NULL;
    `);
    const identity = db.prepare('SELECT * FROM community_plan_identities WHERE user_id = ?');
    const issue = db.prepare('INSERT INTO community_plan_identities(user_id, identity) VALUES (?, ?)');
    const lease = db.prepare('UPDATE community_plan_identities SET ready_event = ?, ready_until = ?, generation = ? WHERE user_id = ?');
    const expire = db.prepare(`UPDATE community_plan_identities SET ready_event = NULL, ready_until = NULL, generation = NULL
        WHERE ready_event IS NOT NULL AND (ready_until <= ? OR generation <> ?)`);
    const mine = db.prepare(`SELECT event_id, going, remind, version FROM community_plans
        LEFT JOIN community_plan_versions USING(user_id, event_id) WHERE user_id = ?`);
    const ownVersion = db.prepare(`SELECT version FROM community_plan_versions
        JOIN community_plans USING(user_id, event_id) WHERE user_id = ? AND event_id = ? AND going = 1`);
    const versionCounts = db.prepare(`SELECT event_id, version, n FROM (
        SELECT event_id, version, COUNT(*) AS n,
            ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY COUNT(*) DESC, version) AS rank
        FROM community_plan_versions JOIN community_plans USING(user_id, event_id)
        WHERE going = 1 GROUP BY event_id, version
    ) WHERE rank <= ? ORDER BY event_id, rank`);
    const setVersion = db.prepare(`INSERT INTO community_plan_versions(user_id, event_id, version) VALUES (?, ?, ?)
        ON CONFLICT(user_id, event_id) DO UPDATE SET version = excluded.version WHERE version <> excluded.version`);
    const clearVersion = db.prepare('DELETE FROM community_plan_versions WHERE user_id = ? AND event_id = ?');
    const counts = db.prepare('SELECT event_id, COUNT(*) AS n FROM community_plans WHERE going = 1 GROUP BY event_id');
    const countOne = db.prepare('SELECT COUNT(*) AS n FROM community_plans WHERE event_id = ? AND going = 1');
    const setGoing = db.prepare(`INSERT INTO community_plans VALUES (?, ?, 1, 1)
        ON CONFLICT(user_id, event_id) DO UPDATE SET going = 1, remind = 1 WHERE going = 0`);
    const leave = db.prepare('DELETE FROM community_plans WHERE user_id = ? AND event_id = ?');
    const setRemind = db.prepare(`INSERT INTO community_plans VALUES (?, ?, 0, ?)
        ON CONFLICT(user_id, event_id) DO UPDATE SET remind = excluded.remind`);
    const prune = db.prepare('DELETE FROM community_plans WHERE event_id NOT IN (SELECT value FROM json_each(?))');

    let feed = null, signature = '', activeIds = '', fetched = -Infinity, running, queued, scheduled;
    const live = () => feed && now() >= fetched && now() - fetched < STALE_MS;
    const seconds = () => live() ? feed.now + Math.floor((now() - fetched) / 1000) : Math.floor(now() / 1000);

    // A relay mutation and its local preference update form one visible change.
    function changed() {
        if (scheduled) return;
        scheduled = setImmediate(() => { scheduled = null; onChange(); });
    }

    async function load() {
        let next;
        try { next = projectFeed(await request()); }
        catch { next = null; }
        const previous = signature;
        // Include entry into the ready window, without sending an
        // invalidation on every clock tick or serializing all derived links.
        signature = next ? JSON.stringify([next.generation, next.plansAvailable, next.available, next.total,
            next.refreshing, [...next.rooms.values()].map(entry => entry.room),
            [...next.events.values()].map(e => [e.id, e.game, e.app, e.starts, e.interested, e.starts <= next.now + READY_BEFORE])]) : '';
        feed = next;
        fetched = now();
        if (feed?.plansAvailable) {
            const ids = JSON.stringify([...feed.events.keys()]);
            if (activeIds !== ids) prune.run(ids);
            activeIds = ids;
            expire.run(feed.now, feed.generation);
        }
        const choicesChanged = feed && picker.update(feed);
        if (previous !== signature || choicesChanged) changed();
        return Boolean(feed);
    }

    function refresh(force = false) {
        // A force request made during a read needs a new sample after that
        // read. Collapse overlapping requests without reusing pre-write data.
        if (running) {
            if (!force) return running;
            if (!queued) queued = running.catch(() => {}).then(() => { queued = null; return refresh(true); });
            return queued;
        }
        const age = now() - fetched;
        if (!force && age >= 0 && age < CACHE_MS) return Promise.resolve(Boolean(feed));
        running = load().finally(() => { running = null; });
        return running;
    }

    function getRoom(id) {
        const entry = live() && feed.rooms.get(id);
        return entry ? { ...entry.room, program: entry.program, target: entry.target && { ...entry.target } } : null;
    }

    function publicEvent(event, time, goingCount) {
        return { ...event, goingCount, roomIds: time < event.starts - READY_BEFORE ? [] : [...event.roomIds] };
    }

    function getEvent(id) {
        const event = live() && feed.events.get(id);
        const time = seconds();
        return event && event.starts + GRACE > time ? publicEvent(event, time, countOne.get(id).n) : null;
    }

    function versionFor(userId, eventId) {
        const event = live() && feed.events.get(eventId);
        if (!event || event.starts + GRACE <= seconds()) return '';
        return ownVersion.get(userId ?? null, eventId)?.version || '';
    }

    function snapshot(userId) {
        const time = seconds();
        const state = { now: time, games: picker.choices, rooms: [], events: [], online: false, plansAvailable: false,
            available: 0, total: 0, refreshing: false };
        if (!live()) return state;
        Object.assign(state, { online: true, plansAvailable: feed.plansAvailable, available: feed.available,
            total: feed.total, refreshing: feed.refreshing });
        for (const { room } of feed.rooms.values()) state.rooms.push({ ...room });
        if (!feed.events.size) return state;
        const prefs = new Map(mine.all(userId ?? null).map(row => [row.event_id, row]));
        const attending = new Map(counts.all().map(row => [row.event_id, row.n]));
        const versions = new Map();
        for (const { event_id, version, n } of versionCounts.all(VERSION_LIMIT)) {
            if (!versions.has(event_id)) versions.set(event_id, []);
            versions.get(event_id).push({ version, count: n });
        }
        const own = identity.get(userId ?? null);
        for (const event of feed.events.values()) {
            if (event.starts + GRACE <= time) continue;
            const pref = prefs.get(event.id);
            state.events.push({ ...publicEvent(event, time, attending.get(event.id) || 0),
                going: Boolean(pref?.going), remind: Boolean(pref?.remind),
                myVersion: pref?.going ? pref.version || '' : '', versions: versions.get(event.id) || [],
                ready: event.interested > 0 && own?.ready_event === event.id &&
                    own.generation === feed.generation && own.ready_until > time });
        }
        return state;
    }

    function getIdentity(userId) {
        const known = identity.get(userId);
        if (known) return known.identity;
        const value = randomBytes(16).toString('hex');
        issue.run(userId, value);
        return value;
    }

    // Omitting a version preserves it on retries from older phones. Only an
    // explicit empty string clears a declaration without leaving the plan.
    function attend(userId, id, version, ready) {
        if (version === undefined && !ready) return setGoing.run(userId, id);
        db.exec('SAVEPOINT plan_attend');
        try {
            setGoing.run(userId, id);
            if (version) setVersion.run(userId, id, version);
            else if (version === '') clearVersion.run(userId, id);
            if (ready) lease.run(id, ready.until, ready.generation, userId);
            db.exec('RELEASE plan_attend');
        } catch (error) {
            db.exec('ROLLBACK TO plan_attend; RELEASE plan_attend');
            throw error;
        }
    }

    async function mutate(userId, action, data, source) {
        if (!getUser(userId)) fail(401, 'AUTH_REQUIRED', '请刷新后重新进入。');
        if (!await refresh() || !feed?.plansAvailable) unavailable();
        const time = seconds();
        if (action === 'plan.create') {
            if (data.starts < time || data.starts > time + AHEAD) invalidStart();
            const { game, app, starts } = data;
            const { created } = await request({ action: 'create', identity: getIdentity(userId), game, app, starts }, source);
            if (!eventId(created?.id) || created.game !== data.game || created.app !== data.app ||
                created.starts !== data.starts) unavailable();
            await refresh(true);
            // A failed read can hide this entire event until it expires.
            // Prune on recovery even if the pre-create ID list repeats.
            if (!feed?.events.has(created.id)) activeIds = '';
            attend(userId, created.id, data.version);
            changed();
            return { id: created.id };
        }

        const { id } = data;
        const event = getEvent(id);
        if (!event) ended();
        if (data.ready && time < event.starts - READY_BEFORE) tooEarly();
        const ownsLease = identity.get(userId)?.ready_event === id;
        if (action === 'plan.ready' || (data.going === false && ownsLease)) {
            const generation = feed.generation;
            const result = await request({ action: data.ready ? 'ready' : 'leave', id, identity: getIdentity(userId) }, source);
            // Only one live ready lease per relay identity. The relay puts
            // that specific event first, even when it was on a later page.
            if (data.ready) {
                if (result.rows?.[0]?.id !== id || result.rows[0].ready !== true) unavailable();
                attend(userId, id, data.version, { generation, until: Math.min(result.now + LEASE, event.starts + GRACE) });
            } else if (ownsLease) lease.run(null, null, null, userId);
            await refresh(true);
        }
        if (action === 'plan.going') {
            if (data.going) attend(userId, id, data.version);
            else leave.run(userId, id);
        }
        if (action === 'plan.remind') setRemind.run(userId, id, Number(data.remind));
        changed();
        return { ok: true };
    }

    // Do not interleave two devices changing the same user's single lease.
    // Different users do not share a queue or any SQLite transaction over IO.
    const pending = new Map();
    async function execute(userId, action, payload, source) {
        const data = validate(action, payload, picker.choices);
        const operation = (pending.get(userId) || Promise.resolve()).catch(() => {})
            .then(() => mutate(userId, action, data, source));
        pending.set(userId, operation);
        try { return await operation; }
        finally { if (pending.get(userId) === operation) pending.delete(userId); }
    }
    return { refresh, snapshot, execute, getRoom, getEvent, versionFor };
}

module.exports = { createPlans };
