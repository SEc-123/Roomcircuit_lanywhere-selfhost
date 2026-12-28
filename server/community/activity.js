'use strict';

const { incompatible, canonical } = require('./web/version.js');
const MINUTE = 60000;
const WANT_TTL = 30 * MINUTE;
const ROOM_ID = /^[0-9a-f]{32}$/;

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

const invalid = () => fail(400, 'INVALID_INPUT', '请检查游戏和房间信息。');
const limited = () => fail(429, 'RATE_LIMITED', '操作过于频繁，请稍后重试。');

function validGame(game) {
    return typeof game === 'string' && /^[0-9a-f]{16}$/.test(game) &&
        game !== 'ffffffffffffffff' && game !== '0000000000000000';
}

function open(room) {
    return room.joinable === true && typeof room.id === 'string' && ROOM_ID.test(room.id) &&
        validGame(room.game) && Number.isInteger(room.players) && Number.isInteger(room.max) &&
        room.players > 0 && room.players < room.max && room.max <= 8;
}

function nameOf(game, en) {
    const title = (en ? game.en || game.zh : game.zh || game.en) || game.game;
    return [...title.toWellFormed().replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim()].slice(0, 120).join('') || game.game;
}

function createActivity({ db, plans, notify, emit = () => {}, now = Date.now }) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS activity_follows (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            game TEXT NOT NULL, PRIMARY KEY(user_id, game)
        );
        CREATE INDEX IF NOT EXISTS activity_follow_game ON activity_follows(game, user_id);
        CREATE TABLE IF NOT EXISTS activity_wants (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            game TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(user_id, game)
        );
        CREATE INDEX IF NOT EXISTS activity_want_game ON activity_wants(game, expires_at, user_id);
        CREATE INDEX IF NOT EXISTS activity_want_time ON activity_wants(expires_at);
        CREATE TABLE IF NOT EXISTS activity_recruits (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            room_id TEXT NOT NULL, created_at INTEGER NOT NULL,
            PRIMARY KEY(user_id, created_at)
        );
        CREATE INDEX IF NOT EXISTS activity_recruit_time ON activity_recruits(created_at);
        CREATE TABLE IF NOT EXISTS activity_open (
            room_id TEXT PRIMARY KEY, last_seat INTEGER NOT NULL, events TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS activity_alerts (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            notice_key TEXT NOT NULL, room_id TEXT, game TEXT NOT NULL, created_at INTEGER NOT NULL,
            PRIMARY KEY(user_id, notice_key)
        );
        CREATE INDEX IF NOT EXISTS activity_alert_time ON activity_alerts(created_at);
        CREATE INDEX IF NOT EXISTS activity_room_rate ON activity_alerts(user_id, created_at)
            WHERE room_id IS NOT NULL;
    `);
    const statements = new Map();
    function sql(query) {
        if (!statements.has(query)) statements.set(query, db.prepare(query));
        return statements.get(query);
    }

    // push.notify persists its inbox item synchronously. Commit it with the
    // transition and receipt, without waiting for any network deliveries.
    function write(fn) {
        db.exec('SAVEPOINT activity_write');
        try {
            const result = fn();
            db.exec('RELEASE activity_write');
            return result;
        } catch (error) {
            db.exec('ROLLBACK TO activity_write; RELEASE activity_write');
            throw error;
        }
    }

    function actor(id) {
        if (typeof id !== 'string' || !sql('SELECT 1 FROM users WHERE id = ?').get(id))
            fail(401, 'AUTH_REQUIRED', '请刷新后重新进入。');
    }

    function snapshot(id, state) {
        actor(id);
        state ??= plans.snapshot(null);
        const time = now();
        return {
            follows: sql('SELECT game FROM activity_follows WHERE user_id = ? ORDER BY game').all(id).map(r => r.game),
            wants: sql(`SELECT game, expires_at AS expiresAt FROM activity_wants
                WHERE user_id = ? AND expires_at > ? ORDER BY expires_at, game`).all(id, time).map(r => ({ ...r })),
            waiting: sql(`SELECT game, COUNT(*) AS count FROM activity_wants
                WHERE expires_at > ? GROUP BY game ORDER BY game`).all(time).map(r => ({ ...r })),
            recruiting: state.online === false ? [] :
                state.rooms.filter(room => open(room) && room.max - room.players === 1).map(room => room.id),
        };
    }

    function follow(id, game, enabled) {
        if (!enabled) return sql('DELETE FROM activity_follows WHERE user_id = ? AND game = ?').run(id, game).changes;
        if (sql('SELECT 1 FROM activity_follows WHERE user_id = ? AND game = ?').get(id, game)) return 0;
        if (sql('SELECT COUNT(*) AS n FROM activity_follows WHERE user_id = ?').get(id).n >= 128) limited();
        return sql('INSERT INTO activity_follows VALUES (?, ?)').run(id, game).changes;
    }

    function want(id, game, enabled, time) {
        if (!enabled) return sql('DELETE FROM activity_wants WHERE user_id = ? AND game = ?').run(id, game).changes;
        // Retrying an already successful request must not keep presence alive.
        if (sql('SELECT 1 FROM activity_wants WHERE user_id = ? AND game = ? AND expires_at > ?').get(id, game, time)) return 0;
        if (sql('SELECT COUNT(*) AS n FROM activity_wants WHERE user_id = ? AND expires_at > ?').get(id, time).n >= 8) limited();
        return sql(`INSERT INTO activity_wants VALUES (?, ?, ?) ON CONFLICT(user_id, game)
            DO UPDATE SET expires_at = excluded.expires_at`).run(id, game, time + WANT_TTL).changes;
    }

    function deliver(id, notice, time, roomId = null) {
        const receipt = sql(`INSERT INTO activity_alerts VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, notice_key) DO NOTHING`).run(id, notice.dedupeKey, roomId, notice.gameId, time);
        if (!receipt.changes) return 0;
        // Network failures cannot undo an inbox notification.
        Promise.resolve(notify(id, notice)).catch(() => {});
        return 1;
    }

    // One room alert per person across follows, waiting, plans and friends.
    // A different relay session or friend cannot bypass the per-person budget.
    function roomAlert({ user_id: id, lang }, rooms, type, time) {
        const rate = sql(`SELECT COUNT(*) AS n, MAX(created_at) FILTER (WHERE game = ?) AS latest
            FROM activity_alerts WHERE user_id = ? AND room_id IS NOT NULL AND created_at > ?`)
            .get(rooms[0].game, id, time - 10 * MINUTE);
        if (rate.n >= 8 || (rate.latest !== null && rate.latest > time - MINUTE)) return 0;
        const room = rooms.find(r => !sql('SELECT 1 FROM activity_alerts WHERE user_id = ? AND notice_key = ?')
            .get(id, 'activity:room:' + r.id));
        if (!room) return 0;
        const en = lang !== 'zh';
        const last = room.max - room.players === 1;
        let title = last ? (en ? 'One spot left' : '房间还差一人') : (en ? 'Open room' : '有房间可加入');
        if (type === 'room.recruit') title = en ? 'A friend shared a room' : '好友推荐了一个房间';
        if (type === 'plan.room') title = en ? 'A room matches your plan' : '有符合预约的房间';
        const name = nameOf(room, en);
        const version = canonical(room.version);
        const label = version ? name + ' · v' + version : name;
        const body = en ? `${label} · ${room.players}/${room.max} players` : `${label} · ${room.players}/${room.max} 人`;
        return deliver(id, {
            type: type || (last ? 'room.last' : 'room.open'), title, body, url: '/#room/' + room.id, gameId: room.game,
            tag: 'rooms:' + room.game, dedupeKey: 'activity:room:' + room.id, ttl: 60,
        }, time, room.id);
    }

    function recruit(id, roomId, time) {
        if (typeof roomId !== 'string' || !ROOM_ID.test(roomId)) invalid();
        const state = plans.snapshot(null);
        const room = state.online !== false && state.rooms.find(r => r.id === roomId);
        if (!room || !open(room)) fail(409, 'ROOM_UNAVAILABLE', '该房间暂时无法加入。');
        if (room.max - room.players !== 1) fail(409, 'NOT_NEARLY_FULL', '房间还差一人时可提醒好友。');
        const rate = sql(`SELECT COUNT(*) AS n, MAX(created_at) AS latest,
            MAX(created_at) FILTER (WHERE room_id = ?) AS sameRoom
            FROM activity_recruits WHERE user_id = ? AND created_at > ?`).get(roomId, id, time - 10 * MINUTE);
        if (rate.n >= 3 || (rate.latest !== null && rate.latest > time - MINUTE) ||
            (rate.sameRoom !== null && rate.sameRoom > time - 5 * MINUTE)) limited();
        sql('INSERT INTO activity_recruits VALUES (?, ?, ?)').run(id, roomId, time);
        const friends = sql(`WITH friends AS (
            SELECT id, CASE WHEN lo = ? THEN hi ELSE lo END AS peer FROM social_links
            WHERE (lo = ? OR hi = ?) AND accepted_at IS NOT NULL
        )
        SELECT peer AS user_id, lang FROM friends f
            LEFT JOIN community_prefs p ON p.user_id = f.peer
            WHERE (EXISTS (SELECT 1 FROM activity_follows WHERE user_id = f.peer AND game = ?)
                OR EXISTS (SELECT 1 FROM activity_wants WHERE user_id = f.peer AND game = ? AND expires_at > ?))
            AND NOT EXISTS (SELECT 1 FROM social_blocks
                WHERE (owner = ? AND target = f.peer) OR (owner = f.peer AND target = ?))
            AND NOT EXISTS (SELECT 1 FROM social_state
                WHERE user_id = f.peer AND channel = 'dm:' || f.id AND muted = 1)`)
            .all(id, id, id, room.game, room.game, time, id, id);
        let count = 0;
        for (const peer of friends) count += roomAlert(peer, [room], 'room.recruit', time);
        return { ok: true, count };
    }

    function execute(id, action, data = {}) {
        actor(id);
        if (!data || typeof data !== 'object' || Array.isArray(data)) invalid();
        if (action === 'room.recruit') {
            if (Object.keys(data).length !== 1) invalid();
            return write(() => recruit(id, data.roomId, now()));
        }
        if (action !== 'game.follow' && action !== 'game.want') fail(404, 'UNKNOWN_ACTION', '未知大厅操作。');
        const { game } = data, enabled = data[action.slice(5)];
        if (Object.keys(data).length !== 2 || !validGame(game) || typeof enabled !== 'boolean') invalid();
        if (enabled) {
            const state = plans.snapshot(null);
            const matches = row => row.game === game;
            if (!state.games.some(matches) && (state.online === false ||
                (!state.rooms.some(matches) && !state.events.some(matches)))) invalid();
        }
        const changed = write(() => action === 'game.follow' ? follow(id, game, enabled) : want(id, game, enabled, now()));
        if (changed) emit({ type: 'lobby' }, action === 'game.follow' ? id : null);
        return { ok: true };
    }

    function reminders(eventId, key = null) {
        return sql(`SELECT c.user_id, p.lang FROM community_plans c
            LEFT JOIN community_prefs p ON p.user_id = c.user_id
            WHERE c.event_id = ? AND c.remind = 1 AND NOT EXISTS (
                SELECT 1 FROM activity_alerts WHERE user_id = c.user_id AND notice_key = ?
            )`).all(eventId, key);
    }

    function planAlerts(event, seconds, time) {
        const remaining = event.starts - seconds;
        if (remaining > 600 || remaining <= -300) return false;
        const before = remaining > 0;
        const type = before ? 'plan.soon' : 'plan.start';
        const key = 'activity:' + type + ':' + event.id;
        const recipients = reminders(event.id, key);
        for (const { user_id: id, lang } of recipients) {
            const en = lang !== 'zh';
            const minutes = Math.ceil(remaining / 60);
            const title = before ? (en ? `Starts within ${minutes} min` : `预约将在 ${minutes} 分钟内开始`) :
                (en ? 'Your scheduled time has arrived' : '预约时间到了');
            deliver(id, { type, title, body: nameOf(event, en), gameId: event.game, url: '/#event/' + event.id,
                tag: 'plan:' + event.id, dedupeKey: key, ttl: before ? remaining : 300 + remaining }, time);
        }
        return recipients.length > 0;
    }

    function expire(time) {
        if (!sql('SELECT 1 FROM activity_wants WHERE expires_at <= ? LIMIT 1').get(time)) return false;
        return sql('DELETE FROM activity_wants WHERE expires_at <= ?').run(time).changes > 0;
    }

    function tick() {
        const state = plans.snapshot(null), time = now();
        let changed = expire(time), planChanged = false;
        if (state.online !== false) write(() => {
            const editions = new Map(), links = new Map(), planned = new Map(), openings = new Map();
            if (state.plansAvailable !== false) for (const event of state.events) {
                editions.set(event.id, event.app);
                if (planAlerts(event, state.now ?? Math.floor(time / 1000), time)) planChanged = true;
                // Only the plans projection knows edition compatibility and time windows.
                for (const roomId of event.roomIds) {
                    if (!links.has(roomId)) links.set(roomId, []);
                    links.get(roomId).push(event.id);
                }
            }
            const previous = new Map(sql('SELECT * FROM activity_open').all().map(r => [r.room_id, r]));
            for (const room of state.rooms) {
                if (!open(room)) continue;
                const old = previous.get(room.id);
                previous.delete(room.id);
                const last = Number(room.players + 1 === room.max);
                const ids = links.get(room.id) || [];
                // An unavailable plan feed provides no evidence of a lost link.
                const events = state.plansAvailable === false && old ? old.events : JSON.stringify(ids);
                if (old && old.last_seat === last && old.events === events) continue;
                const priorEvents = new Set(old ? JSON.parse(old.events) : []);
                for (const id of ids) {
                    if (priorEvents.has(id)) continue;
                    if (!planned.has(id)) planned.set(id, []);
                    planned.get(id).push(room);
                }
                if (!old || (last && !old.last_seat)) {
                    if (!openings.has(room.game)) openings.set(room.game, []);
                    openings.get(room.game).push(room);
                }
                sql('INSERT OR REPLACE INTO activity_open VALUES (?, ?, ?)').run(room.id, last, events);
                changed = true;
            }
            for (const roomId of previous.keys()) {
                sql('DELETE FROM activity_open WHERE room_id = ?').run(roomId);
                changed = true;
            }
            // A simultaneous generic opening should not consume the budget
            // before a better match. Query each event and game audience once.
            const skipped = new Map();
            for (const [id, rooms] of planned) {
                for (const person of reminders(id)) {
                    const version = plans.versionFor?.(person.user_id, id);
                    const matches = !version ? rooms : rooms.filter(room => {
                        const app = room.app && room.app !== '0000000000000000' ? room.app : editions.get(id);
                        if (!incompatible(app, version, room.version)) return true;
                        if (!skipped.has(person.user_id)) skipped.set(person.user_id, new Set());
                        skipped.get(person.user_id).add(room.id);
                        return false;
                    });
                    if (matches.length) roomAlert(person, matches, 'plan.room', time);
                }
            }
            for (const [game, rooms] of openings) {
                rooms.sort((a, b) => (a.max - a.players) - (b.max - b.players));
                const audience = sql(`SELECT i.user_id, p.lang FROM (
                    SELECT user_id FROM activity_follows WHERE game = ?
                    UNION SELECT user_id FROM activity_wants WHERE game = ? AND expires_at > ?
                ) i LEFT JOIN community_prefs p ON p.user_id = i.user_id`).all(game, game, time);
                for (const person of audience) {
                    const excluded = skipped.get(person.user_id);
                    const options = excluded ? rooms.filter(r => !excluded.has(r.id)) : rooms;
                    if (options.length) roomAlert(person, options, null, time);
                }
            }
        });
        if (changed) emit({ type: 'lobby' });
        if (planChanged) emit({ type: 'plans' });
    }

    function prune() {
        const time = now();
        if (expire(time)) emit({ type: 'lobby' });
        sql('DELETE FROM activity_recruits WHERE created_at <= ?').run(time - 10 * MINUTE);
        // Keep receipts for long-lived rooms even after the normal retention window.
        sql(`DELETE FROM activity_alerts WHERE created_at <= ? AND
            (room_id IS NULL OR room_id NOT IN (SELECT room_id FROM activity_open))`).run(time - 24 * 60 * MINUTE);
    }

    return { snapshot, execute, tick, prune };
}

module.exports = { createActivity };
