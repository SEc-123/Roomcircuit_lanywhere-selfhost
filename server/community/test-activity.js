'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createActivity } = require('./activity');
const { createPlans } = require('./plans');
const { createPush } = require('./push');
const { createSocial } = require('./social');

const MIN = 60000;
const GAME = '0100a3d008c5c000', OTHER = 'abcde00000000001';
const EVENT = '18446744073709551615';
const game = { game: GAME, app: '01008f6008c5e000', en: 'Test Game', zh: '测试游戏' };
const room = { ...game, id: 'a'.repeat(32), players: 3, max: 4, joinable: true, host: 'PrivateHost' };
const nextRoom = { ...room, id: 'b'.repeat(32) };

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'rc-activity-'));
    const f = {
        time: 1798000000000,
        state: { games: [game], online: true, plansAvailable: true, rooms: [], events: [] },
        notices: [], changes: [],
    };
    const now = () => f.time;
    f.restart = () => {
        f.db?.close();
        const db = f.db = new DatabaseSync(join(dir, 'community.sqlite'));
        db.exec(`
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS community_prefs (user_id TEXT PRIMARY KEY, lang TEXT);
            INSERT OR IGNORE INTO users VALUES ('a'),('b'),('c'),('d'),('e'),('f'),('g');
            INSERT OR IGNORE INTO community_prefs VALUES ('a','zh'),('b','en');
        `);
        const getUser = id => db.prepare('SELECT id, id AS name FROM users WHERE id = ?').get(id);
        f.social = createSocial({ db, now, getUser });
        f.push = createPush({ db, now, env: {}, send: assert.fail });
        const plans = f.plans = createPlans({ db, now, getUser });
        plans.snapshot = user => {
            assert.equal(user, null);
            return { now: Math.floor(now() / 1000), ...f.state };
        };
        f.activity = createActivity({
            db, plans, now, emit: change => f.changes.push(change),
            notify(id, notice) {
                if (f.fail) throw new Error('Interrupted before inbox write');
                f.notices.push({ id, ...notice });
                return f.push.notify(id, notice);
            },
        });
    };
    f.restart();
    t.after(() => {
        f.db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    f.snapshot = id => f.activity.snapshot(id);
    f.tick = () => f.activity.tick();
    f.follow = (id, selected = GAME, follow = true) => f.activity.execute(id, 'game.follow', { game: selected, follow });
    f.want = (id, selected = GAME, want = true) => f.activity.execute(id, 'game.want', { game: selected, want });
    f.recruit = (id, target = room) => f.activity.execute(id, 'room.recruit', { roomId: target.id });
    f.friend = (id, userId) => {
        f.social.execute(id, 'friend.request', { userId });
        f.social.execute(userId, 'friend.accept', { userId: id });
    };
    f.remind = (id, remind = true, eventId = EVENT) => {
        f.db.prepare('INSERT OR REPLACE INTO community_plans VALUES (?, ?, 0, ?)').run(id, eventId, Number(remind));
    };
    f.inbox = id => f.push.execute(id, 'push.inbox');
    return f;
}

test('only valid LCIDs from picker, rooms and events can be added; removals work offline', t => {
    const f = fixture(t);
    const invalid = { status: 400, code: 'INVALID_INPUT' };
    assert.throws(() => f.snapshot('missing'), { status: 401 });
    assert.throws(() => f.want('missing'), { status: 401 });
    assert.throws(() => f.activity.execute('a', 'game.noop'), { status: 404 });
    for (const data of [null, [], {}, { game: GAME, want: 1 }, { game: GAME, want: 'true' },
        { game: GAME, want: false, userId: 'b' }]) {
        assert.throws(() => f.activity.execute('a', 'game.want', data), invalid);
    }
    for (const bad of [null, {}, 0, '0'.repeat(16), 'f'.repeat(16), GAME.toUpperCase(), OTHER, GAME + ' ']) {
        assert.throws(() => f.follow('a', bad), invalid);
    }
    f.state.rooms = [{ ...room, game: OTHER, joinable: false }];
    assert.deepEqual(f.follow('a', OTHER), { ok: true });
    f.state.rooms = [];
    f.state.events = [{ ...game, game: OTHER, id: EVENT, roomIds: [] }];
    f.want('a', OTHER);
    assert.deepEqual(f.snapshot('a').follows, [OTHER]);
    f.state.online = false;
    assert.throws(() => f.want('b', OTHER), invalid);
    f.follow('a', OTHER, false);
    f.want('a', OTHER, false);
    f.follow('b');
    assert.deepEqual(f.snapshot('a'), { follows: [], wants: [], waiting: [], recruiting: [] });
    assert.deepEqual(f.snapshot('b').follows, [GAME]);
});

test('presence is private, aggregate, idempotent, restart-safe and expires at exactly 30 minutes', t => {
    const f = fixture(t);
    const expiresAt = f.time + 30 * MIN;
    f.follow('b');
    f.want('a');
    f.time += MIN;
    f.follow('b');
    f.want('a');
    assert.deepEqual(f.changes, [{ type: 'lobby' }, { type: 'lobby' }]);
    f.want('b');
    f.restart();
    assert.deepEqual(f.snapshot('a'), {
        follows: [], wants: [{ game: GAME, expiresAt }], waiting: [{ game: GAME, count: 2 }], recruiting: [],
    });
    assert.deepEqual(f.snapshot('c'), { follows: [], wants: [], waiting: [{ game: GAME, count: 2 }], recruiting: [] });
    f.time = expiresAt;
    assert.deepEqual(f.snapshot('a').wants, []);
    assert.deepEqual(f.snapshot('b').waiting, [{ game: GAME, count: 1 }]);
    f.state.online = false;
    f.tick();
    f.tick();
    assert.equal(f.changes.length, 4);
    f.time += MIN;
    f.activity.prune();
    assert.equal(f.changes.length, 5);
    assert.deepEqual(f.snapshot('b').waiting, []);
    assert.deepEqual(f.snapshot('b').follows, [GAME]);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM activity_wants').get().n, 0);
});

test('presence and follow limits cannot be bypassed by repeated requests', t => {
    const f = fixture(t);
    f.state.games = Array.from({ length: 129 }, (_, i) => ({ game: (i + 1).toString(16).padStart(16, '0') }));
    for (const { game } of f.state.games.slice(0, 128)) f.follow('a', game);
    for (const { game } of f.state.games.slice(0, 8)) f.want('a', game);
    f.follow('a', f.state.games[0].game);
    f.want('a', f.state.games[0].game);
    assert.throws(() => f.follow('a', f.state.games[128].game), { status: 429 });
    assert.throws(() => f.want('a', f.state.games[8].game), { status: 429 });
    f.time += 30 * MIN;
    f.want('a', f.state.games[8].game);
    assert.equal(f.snapshot('a').wants.length, 1);
});

test('room alerts require real open seats and a current interest; dedupe survives restart and feed gaps', t => {
    const f = fixture(t);
    f.want('d');
    f.time += 30 * MIN;
    f.follow('a');
    f.want('a');
    f.want('b');
    for (const partial of [{ joinable: false }, { players: 4 }, { players: 0 }, { max: 0 }, { game: 'f'.repeat(16) }]) {
        f.state.rooms = [{ ...room, ...partial }];
        f.tick();
        assert.deepEqual(f.snapshot('a').recruiting, []);
    }
    f.state.rooms = [{ ...room, players: 1 }];
    f.state.online = false;
    f.tick();
    assert.equal(f.notices.length, 0);
    f.state.online = true;
    f.state.plansAvailable = false;
    f.tick();
    assert.deepEqual(f.notices.map(n => n.id).sort(), ['a', 'b']);
    assert.equal(f.inbox('a').items[0].body, '测试游戏 · 1/4 人');
    assert.equal(f.inbox('b').items[0].body, 'Test Game · 1/4 players');
    assert.equal(f.inbox('b').items[0].url, '/#room/' + room.id);
    assert.equal(f.inbox('a').items[0].type, 'room.open');
    f.follow('c');
    f.time += 2 * MIN;
    f.restart();
    f.tick();
    assert.equal(f.notices.length, 2, 'following after a room opens does not report it as new');
    f.state.rooms = [room];
    f.tick();
    assert.deepEqual(f.snapshot('a').recruiting, [room.id]);
    assert.equal(f.notices[2].type, 'room.last');
    assert.equal(f.notices[2].id, 'c');
    f.want('e');
    f.follow('f');
    f.follow('f', GAME, false);
    f.state.rooms = [{ ...room, players: 4 }];
    f.tick();
    f.time += 2 * MIN;
    f.state.rooms = [room];
    f.tick();
    f.tick();
    assert.deepEqual(f.notices.map(n => n.id).sort(), ['a', 'b', 'c', 'e']);
    assert.ok(!JSON.stringify(f.notices).includes(room.host));
});

test('manual recruiting only includes newly eligible friends; no pending, blocked, muted or unrelated peers', t => {
    const f = fixture(t);
    f.state.rooms = [room];
    f.friend('c', 'a');
    f.friend('b', 'c');
    f.friend('c', 'd');
    f.friend('e', 'c');
    f.friend('c', 'f');
    f.social.execute('g', 'friend.request', { userId: 'c' });
    for (const id of ['a', 'c', 'd', 'e', 'g']) f.follow(id);
    f.want('a');
    f.want('b');
    f.social.execute('d', 'user.block', { userId: 'c' });
    f.social.execute('e', 'chat.mute', { channel: 'dm:c', muted: true });
    assert.deepEqual(f.recruit('c'), { ok: true, count: 2 });
    assert.deepEqual(f.notices.map(n => n.id).sort(), ['a', 'b']);
    assert.equal(f.inbox('b').items[0].type, 'room.recruit');
    assert.equal(f.inbox('b').items[0].title, 'A friend shared a room');
    assert.equal(f.inbox('a').items[0].title, '好友推荐了一个房间');
    assert.ok(!JSON.stringify(f.notices).includes(room.host));
    f.restart();
    assert.throws(() => f.recruit('c'), { code: 'RATE_LIMITED', status: 429 });
    f.time += 5 * MIN;
    assert.deepEqual(f.recruit('c'), { ok: true, count: 0 });
    f.tick();
    assert.equal(f.inbox('a').items.length, 1);
    assert.equal(f.inbox('b').items.length, 1);
    assert.ok(f.inbox('a').items.every(item => item.count === 1));
});

test('manual room selection must be current, joinable and missing one player; caller budget is durable', t => {
    const f = fixture(t);
    const failed = { status: 409, code: 'ROOM_UNAVAILABLE' };
    assert.throws(() => f.recruit('a', { id: 1 }), { status: 400 });
    assert.throws(() => f.activity.execute('a', 'room.recruit', { roomId: room.id, host: 'spoof' }), { status: 400 });
    assert.throws(() => f.recruit('a'), failed);
    f.state.rooms = [room];
    f.state.online = false;
    assert.throws(() => f.recruit('a'), failed);
    f.state.online = true;
    for (const partial of [{ joinable: false }, { players: 4 }]) {
        f.state.rooms = [{ ...room, ...partial }];
        assert.throws(() => f.recruit('a'), failed);
    }
    f.state.rooms = [{ ...room, players: 2 }];
    assert.throws(() => f.recruit('a'), { status: 409, code: 'NOT_NEARLY_FULL' });
    f.state.rooms = [room, nextRoom];
    f.recruit('a');
    assert.throws(() => f.recruit('a', nextRoom), { status: 429 });
    f.time += MIN;
    assert.throws(() => f.recruit('a'), { status: 429 });
    f.recruit('a', nextRoom);
    f.time += 4 * MIN;
    f.recruit('a');
    f.restart();
    f.time += MIN;
    assert.throws(() => f.recruit('a', nextRoom), { status: 429 });
    f.time += 4 * MIN;
    f.activity.prune();
    f.recruit('a', nextRoom);
});

test('a burst of different room sessions cannot flood an interested user', t => {
    const f = fixture(t);
    f.follow('a');
    for (let i = 0; i < 10; i++) {
        f.state.rooms = Array.from({ length: 5 }, (_, j) =>
            ({ ...room, id: (i * 5 + j).toString(16).padStart(32, '0') }));
        f.tick();
        if (i === 5) f.restart();
        f.time += MIN;
    }
    assert.equal(f.notices.length, 8);
    f.state.rooms = [room];
    f.tick();
    assert.equal(f.notices.length, 9);
    f.time += 2 * 86400000;
    f.activity.prune();
    f.state.rooms = [];
    f.tick();
    f.state.rooms = [room];
    f.tick();
    assert.equal(f.notices.length, 9, 'pruning retains receipts for a room still open');
});

test('plan reminders are once per phase, use relay time, skip offline feeds and respect changes after restart', t => {
    const f = fixture(t);
    const starts = 1798123456;
    f.state.events = [{ ...game, id: EVENT, starts, roomIds: [] }];
    f.state.now = starts - 601;
    f.remind('a');
    f.remind('b');
    f.remind('c', false);
    f.tick();
    assert.equal(f.notices.length, 0);
    f.state.now++;
    f.state.plansAvailable = false;
    f.tick();
    f.state.online = false;
    f.state.plansAvailable = true;
    f.tick();
    assert.equal(f.notices.length, 0);
    f.state.online = true;
    f.tick();
    assert.equal(f.notices.length, 2);
    assert.equal(f.inbox('b').items[0].title, 'Starts within 10 min');
    assert.equal(f.inbox('a').items[0].url, '/#event/' + EVENT);
    assert.equal(f.notices[0].ttl, 600);
    f.time += 3 * MIN;
    f.state.now += 180;
    f.restart();
    f.tick();
    assert.equal(f.notices.length, 2, 'a restart cannot duplicate a pre-reminder');
    f.remind('b', false);
    f.remind('c');
    f.tick();
    assert.equal(f.notices[2].id, 'c');
    assert.equal(f.notices[2].ttl, 420);
    f.time += 8 * MIN;
    f.state.now = starts + 60;
    f.restart();
    f.tick();
    f.tick();
    assert.deepEqual(f.notices.slice(3).map(n => n.id).sort(), ['a', 'c']);
    assert.equal(f.inbox('a').items[0].type, 'plan.start');
    assert.equal(f.inbox('b').items.length, 1);
    assert.equal(f.notices[3].ttl, 240);
    assert.equal(f.notices.length, 5);
    f.remind('d');
    f.state.now = starts + 300;
    f.tick();
    assert.equal(f.notices.length, 5, 'no stale start or late pre-reminder');
    assert.deepEqual(f.changes.map(x => x.type), ['plans', 'plans', 'plans']);
});

test('only a room matched by the public plan triggers a plan alert and overlapping matches notify once', t => {
    const f = fixture(t);
    const starts = f.time / 1000 + 1200;
    const event = { ...game, id: EVENT, starts, roomIds: [] };
    f.state.events = [event, { ...event, id: '12', roomIds: [] }];
    f.state.rooms = [{ ...room, appointmentId: EVENT }];
    f.remind('a');
    f.remind('a', true, '12');
    f.remind('b', false);
    f.remind('c');
    f.follow('c');
    f.tick();
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].id, 'c');
    f.time += 2 * MIN;
    for (const e of f.state.events) e.roomIds.push(room.id);
    f.tick();
    assert.equal(f.notices.length, 2);
    assert.equal(f.notices[1].id, 'a');
    assert.equal(f.notices[1].type, 'plan.room');
    assert.equal(f.inbox('a').items[0].url, '/#room/' + room.id);
    f.remind('b');
    f.state.plansAvailable = false;
    f.tick();
    f.restart();
    f.state.plansAvailable = true;
    f.tick();
    assert.equal(f.notices.length, 2, 'a transient plan storage outage is not a new match');
    f.remind('b', false);
    f.time += 2 * MIN;
    f.state.rooms = [room, nextRoom];
    event.roomIds.push(nextRoom.id);
    f.tick();
    assert.equal(f.notices.length, 4);
    assert.ok(f.notices.slice(2).every(n => n.type === 'plan.room' && n.url === '/#room/' + nextRoom.id));
    assert.equal(f.inbox('b').items.length, 0);
});

test('push mute suppresses the badge, inbox text stays bounded and a failed write rolls back notification state', t => {
    const f = fixture(t);
    f.push.execute('a', 'push.preferences', { mutedGames: [GAME] });
    f.follow('a');
    f.state.rooms = [{ ...room, zh: '测试\n' + '⚽'.repeat(240) }];
    f.fail = true;
    assert.throws(f.tick, /Interrupted/);
    f.fail = false;
    f.restart();
    f.tick();
    const inbox = f.inbox('a');
    assert.equal(inbox.unread, 0);
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0].readAt, f.time);
    assert.ok(inbox.items[0].body.startsWith('测试⚽'));
    assert.ok([...inbox.items[0].body].length < 150);
    assert.equal(f.db.isTransaction, false);
    f.db.prepare('DELETE FROM users WHERE id = ?').run('a');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM activity_follows').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM activity_alerts').get().n, 0);
});

test('a single feed refresh favors a plan match, then a last seat, with fallback past already seen rooms', t => {
    const f = fixture(t);
    f.state.rooms = [{ ...room, players: 1 }, nextRoom, { ...room, id: 'c'.repeat(32), players: 2 }];
    const linked = f.state.rooms[2];
    f.state.events = [{ ...game, id: EVENT, starts: f.time / 1000 + 1200, roomIds: [linked.id] }];
    f.follow('a');
    f.remind('a');
    f.follow('b');
    f.tick();
    assert.equal(f.notices.length, 2);
    assert.equal(f.inbox('a').items[0].url, '/#room/' + linked.id);
    assert.equal(f.inbox('b').items[0].url, '/#room/' + nextRoom.id);
    f.state.rooms = [];
    f.tick();
    f.time += 6 * MIN;
    f.state.rooms = [nextRoom, room];
    f.tick();
    assert.equal(f.inbox('b').items[0].url, '/#room/' + room.id);
});

test('plan alerts choose compatible rooms for each player and avoid duplicate incompatible follow alerts', t => {
    const f = fixture(t);
    f.plans.versionFor = id => ({ a: '1.0.0', b: '2.0.0', c: '3.0.0' })[id];
    const starts = f.time / 1000 + 1200;
    f.state.rooms = [{ ...room, version: 'v2.0.0' }, { ...nextRoom, version: '1.0.0' }];
    f.state.events = [{ ...game, id: EVENT, starts, roomIds: [room.id, nextRoom.id] }];
    for (const id of ['a', 'b', 'c', 'd']) { f.remind(id); f.follow(id); }
    f.tick();
    assert.equal(f.notices.length, 3);
    assert.ok(f.notices.every(n => n.type === 'plan.room'));
    assert.equal(f.notices.find(n => n.id === 'a').url, '/#room/' + nextRoom.id);
    assert.match(f.notices.find(n => n.id === 'b').body, /v2\.0\.0/);
    assert.equal(f.notices.find(n => n.id === 'd').url, '/#room/' + room.id);
    f.state.rooms = [{ ...room, id: 'c'.repeat(32), version: '' }];
    f.state.events[0].roomIds = [f.state.rooms[0].id];
    f.tick();
    assert.equal(f.notices.at(-1).id, 'c');
});
