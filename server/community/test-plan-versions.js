'use strict';
// SPDX-License-Identifier: GPL-2.0-only

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createPlans } = require('./plans');
const appointments = require('../relay/appointments');
const api = require('../relay/appointments-http');

const START = 1_800_000_600;
const PLAN = { game: '0100a3d008c5c000', app: '01008f6008c5e000', starts: START };

// Exercise the actual relay request validator, which only accepts its original
// command fields. Declarations must never cross this HTTP boundary.
async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-plan-versions-'));
    const state = { time: START - 600, commands: [] };
    const store = appointments.create({ filename: path.join(dir, 'appointments.json'), now: () => state.time });
    const bind = '127.0.0.1', key = 'a'.repeat(32);
    const handle = api.create({ store, available: () => true, rateAllowed: () => true });
    let feed;
    const server = http.createServer((req, res) => {
        if (req.url === '/api/appointments/community') return feed(req, res);
        const chunks = [];
        req.on('data', data => chunks.push(data));
        req.on('end', () => state.commands.push(JSON.parse(Buffer.concat(chunks))));
        return handle(req, res);
    });
    t.after(async () => {
        server.close();
        server.closeAllConnections();
        state.db?.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    server.listen(0, bind);
    await once(server, 'listening');
    const port = server.address().port;
    feed = api.createCommunity({ bind, port, key, rateAllowed: () => true, available: () => state.feedOnline !== false,
        snapshot: () => ({ now: state.time, rooms: [], generation: 'b'.repeat(32), total: 1, available: 1,
            events: store.communityEvents(state.time) }) });
    const relayUrl = 'http://' + bind + ':' + port;
    state.restart = async () => {
        state.db?.close();
        const db = state.db = new DatabaseSync(path.join(dir, 'community.sqlite'));
        db.exec(`PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY);
            INSERT OR IGNORE INTO users VALUES ('alice'), ('bob'), ('eve');`);
        const user = db.prepare('SELECT id FROM users WHERE id = ?');
        state.plans = createPlans({ db, getUser: id => user.get(id), now: () => state.time * 1000,
            relayUrl, relayOrigin: relayUrl, relayKey: key });
        assert(await state.plans.refresh());
    };
    state.event = (user, id) => state.plans.snapshot(user).events.find(row => row.id === id);
    state.count = () => state.db.prepare('SELECT COUNT(*) AS n FROM community_plan_versions').get().n;
    await state.restart();
    return state;
}

test('concurrent creates share a plan with independent versions and leases', async t => {
    const f = await fixture(t);
    const { plans, event } = f;
    const [{ id }, other] = await Promise.all([
        plans.execute('alice', 'plan.create', { ...PLAN, version: 'v1.02.3' }),
        plans.execute('bob', 'plan.create', { ...PLAN, version: '2.0.0' }),
    ]);
    assert.equal(other.id, id);
    const versions = [{ version: '1.2.3', count: 1 }, { version: '2.0.0', count: 1 }];
    assert.equal(event('alice', id).myVersion, '1.2.3');
    assert.equal(event('bob', id).myVersion, '2.0.0');
    assert.equal(event('eve', id).myVersion, '');
    assert.equal(event('eve', id).goingCount, 2);
    assert.deepEqual(event('eve', id).versions, versions);
    assert.equal(plans.versionFor('alice', id), '1.2.3');
    assert.equal(plans.versionFor('eve', id), '');
    assert.equal(Object.hasOwn(plans.getEvent(id), 'myVersion'), false);
    assert.equal(Object.hasOwn(plans.getEvent(id), 'versions'), false);

    await plans.execute('alice', 'plan.remind', { id, remind: false });
    await plans.execute('alice', 'plan.ready', { id, ready: true });
    await plans.execute('alice', 'plan.going', { id, going: true, version: 'V02.0.0' });
    // A stale phone retries both the original create and the attending state.
    await plans.execute('alice', 'plan.create', PLAN);
    await plans.execute('alice', 'plan.going', { id, going: true });
    await plans.execute('alice', 'plan.ready', { id, ready: true });
    assert.deepEqual(event('eve', id).versions, [{ version: '2.0.0', count: 2 }]);
    assert.equal(event('alice', id).remind, false);
    assert.equal(event('alice', id).ready, true);
    assert.equal(event('bob', id).ready, false);
    await f.restart();
    assert.equal(f.plans.versionFor('alice', id), '2.0.0');
    assert.equal(event('alice', id).remind, false);
    assert.equal(event('alice', id).ready, true);
    assert.deepEqual(event('bob', id).versions, [{ version: '2.0.0', count: 2 }]);

    await f.plans.execute('alice', 'plan.going', { id, going: true, version: '' });
    assert.equal(event('alice', id).myVersion, '');
    assert.equal(event('alice', id).ready, true);
    assert.equal(event('alice', id).goingCount, 2);
    assert.deepEqual(event('bob', id).versions, [{ version: '2.0.0', count: 1 }]);
    assert.equal(f.count(), 1);
    await f.plans.execute('bob', 'plan.going', { id, going: false });
    assert.equal(f.count(), 0);
    await f.plans.execute('bob', 'plan.going', { id, going: true });
    assert.equal(event('bob', id).myVersion, '');
    assert.deepEqual(event('bob', id).versions, []);
    assert(f.commands.every(command => !Object.hasOwn(command, 'version')));
});

test('joining, ready, leaving, account deletion and expiry affect only the selected attendance', async t => {
    const f = await fixture(t);
    const { plans, event } = f;
    const { id } = await plans.execute('alice', 'plan.create', { ...PLAN, version: '' });
    const next = await plans.execute('alice', 'plan.create', { ...PLAN, starts: START + 3600, version: '1.0.0' });
    await plans.execute('bob', 'plan.going', { id, going: true, version: '0.0.1' });
    await plans.execute('eve', 'plan.ready', { id, ready: true, version: 'V1023.1023.1023' });
    assert.equal(event('eve', id).ready, true);
    assert.equal(event('eve', id).myVersion, '1023.1023.1023');
    assert.equal(event('bob', id).myVersion, '0.0.1');
    assert.equal(event('bob', next.id).myVersion, '');
    assert.deepEqual(event('bob', next.id).versions, [{ version: '1.0.0', count: 1 }]);
    await assert.rejects(plans.execute('bob', 'plan.ready', { id: next.id, ready: true, version: '1.1.0' }),
        { code: 'READY_TOO_EARLY' });
    assert.equal(event('bob', next.id).going, false);
    await plans.execute('eve', 'plan.going', { id, going: false });
    assert.equal(event('eve', id).interested, 0);
    assert.equal(plans.versionFor('eve', id), '');
    assert.equal(f.count(), 2);
    f.db.prepare('DELETE FROM users WHERE id = ?').run('alice');
    assert.equal(f.count(), 1);
    assert.deepEqual(event('bob', next.id).versions, []);
    assert(f.commands.every(command => !Object.hasOwn(command, 'version')));

    f.time = START + 7199;
    await plans.refresh(true);
    assert.equal(plans.versionFor('bob', id), '0.0.1');
    f.time++;
    assert.equal(plans.versionFor('bob', id), '');
    assert.equal(event('bob', id), undefined);
    await plans.refresh(true);
    assert.equal(f.count(), 0);
});

test('version validation rejects malformed declarations before any relay or preference mutation', async t => {
    const f = await fixture(t);
    const { plans } = f;
    const { id } = await plans.execute('alice', 'plan.create', { ...PLAN, version: '1.2.3' });
    const reject = (action, data) => assert.rejects(plans.execute('alice', action, data),
        { status: 400, code: 'INVALID_INPUT' });
    for (const version of [null, false, undefined, 1, {}, ['1.2.3'], 'v', '1.2', '1.2.3.4', '1.2.3-beta',
        '-1.0.0', '0.0.0', 'V00.00.00', '1.2.3\n', '1.2.3\0', '1024.0.0', '1.1024.0', '1.0.1024']) {
        await reject('plan.create', { ...PLAN, version });
        await reject('plan.going', { id, going: true, version });
        await reject('plan.ready', { id, ready: true, version });
    }
    await reject('plan.going', { id, going: false, version: '' });
    await reject('plan.ready', { id, ready: false, version: '' });
    await reject('plan.remind', { id, remind: true, version: '1.2.3' });
    await reject('plan.going', { id, going: true, version: '2.3.4', user_id: 'bob' });
    assert.equal(f.commands.length, 1);
    assert.equal(plans.versionFor('alice', id), '1.2.3');
    assert.equal(f.count(), 1);
});

test('a successful create is pruned even if the feed stays offline until after expiry', async t => {
    const f = await fixture(t);
    // A cached live feed allows creation, but the post-create read fails.
    f.feedOnline = false;
    const { id } = await f.plans.execute('alice', 'plan.create', { ...PLAN, version: '1.2.3' });
    assert.equal(f.plans.versionFor('alice', id), '');
    assert.equal(f.count(), 1);
    f.time = START + 7200;
    f.feedOnline = true;
    assert(await f.plans.refresh(true));
    assert.equal(f.count(), 0);
});

test('pre-version preferences survive upgrade and failed writes roll back attendance', async t => {
    const f = await fixture(t);
    const { id } = await f.plans.execute('alice', 'plan.create', PLAN);
    await f.plans.execute('alice', 'plan.remind', { id, remind: false });
    // Return this temporary database to the legacy four-column plans schema.
    f.db.exec('DROP TABLE community_plan_versions');
    await f.restart();
    assert.equal(f.event('alice', id).going, true);
    assert.equal(f.event('alice', id).remind, false);
    assert.equal(f.event('alice', id).myVersion, '');
    assert.deepEqual(f.event('alice', id).versions, []);
    f.db.exec(`CREATE TEMP TRIGGER deny_version BEFORE INSERT ON community_plan_versions
        BEGIN SELECT RAISE(ABORT, 'version write failed'); END`);
    await assert.rejects(f.plans.execute('bob', 'plan.going', { id, going: true, version: '2.3.4' }),
        /version write failed/);
    assert.equal(f.event('bob', id).going, false);
    assert.equal(f.event('bob', id).remind, false);
    assert.equal(f.count(), 0);
});

test('version summary is bounded per plan and never truncates the viewer’s own declaration', async t => {
    const f = await fixture(t);
    const { plans, event } = f;
    const { id } = await plans.execute('alice', 'plan.create', { ...PLAN, version: '9.9.9' });
    const user = f.db.prepare('INSERT INTO users VALUES (?)');
    for (let i = 0; i < 18; i++) {
        user.run('visitor' + i);
        await plans.execute('visitor' + i, 'plan.going', { id, going: true, version: '1.0.' + i });
    }
    await plans.execute('bob', 'plan.going', { id, going: true, version: 'v1.0.9' });
    const result = event('alice', id);
    assert.equal(result.goingCount, 20);
    assert.equal(result.versions.length, 16);
    assert.deepEqual(result.versions[0], { version: '1.0.9', count: 2 });
    assert.equal(result.versions.some(row => row.version === '9.9.9'), false);
    assert.equal(result.myVersion, '9.9.9');
    assert.deepEqual(event('eve', id).versions, result.versions);
});
