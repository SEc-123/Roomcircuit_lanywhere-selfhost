'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { ServerResponse } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createIdentity } = require('./identity');

const credentials = { username: '小熊_Fox', password: '保留 空格的 密码 ' };
const DAY = 86400000;

function fixture(t, { persist = false, secureCookies = true, onRevokeAll } = {}) {
    const dir = persist && mkdtempSync(join(tmpdir(), 'rc-identity-'));
    const f = { time: 1798000000000 };
    f.restart = () => {
        f.db?.close();
        f.db = new DatabaseSync(dir ? join(dir, 'test.db') : ':memory:');
        f.identity = createIdentity(f.db, { secureCookies, now: () => f.time, onRevokeAll });
    };
    f.restart();
    t.after(() => {
        f.db.close();
        if (dir) rmSync(dir, { recursive: true, force: true });
    });
    return f;
}

function browser(f) {
    const jar = new Map();
    const client = {
        jar,
        request: () => ({ headers: { cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') } }),
        current: () => f.identity.current(client.request()),
        async call(action, input) {
            const res = new ServerResponse({ method: 'POST' });
            const result = await f.identity[action](client.request(), res, input);
            client.cookies = res.getHeader('Set-Cookie') || [];
            for (const line of client.cookies) {
                const [name, value] = line.split(';')[0].split('=');
                if (value) jar.set(name, value);
                else jar.delete(name);
            }
            return result;
        },
    };
    return client;
}

test('guest cookie survives a database reopen, expires server-side and cannot be chosen by a client', async t => {
    const f = fixture(t, { persist: true });
    const phone = browser(f);
    const name = '__Host-rc_session';
    const arbitrary = 'A'.repeat(43);
    phone.jar.set(name, arbitrary);
    assert.equal(phone.current(), null);
    const guest = await phone.call('ensure', { id: 'client-chosen', name: 'someone', guest: false });
    assert.match(guest.id, /^u_[\w-]{22}$/);
    assert.match(guest.name, /^访客·[0-9A-F]{10}$/);
    assert.equal(guest.guest, true);
    assert.notEqual(phone.jar.get(name), arbitrary);
    const [header] = phone.cookies;
    assert.match(header, /^__Host-rc_session=[\w-]{43}; /);
    for (const flag of ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure', 'Max-Age=31536000']) {
        assert.ok(header.split('; ').includes(flag), flag);
    }
    assert.doesNotMatch(header, /Domain=/i);
    const record = f.db.prepare('SELECT * FROM identity_sessions').get();
    assert.equal(record.token_hash, createHash('sha256').update(phone.jar.get(name)).digest('hex'));
    assert.ok(!JSON.stringify(record).includes(phone.jar.get(name)));
    const duplicate = phone.request();
    duplicate.headers.cookie += '; ' + name + '=' + arbitrary;
    assert.equal(f.identity.current(duplicate), null);
    f.restart();
    assert.deepEqual(await phone.call('ensure'), guest);
    assert.deepEqual(phone.cookies, []);
    assert.deepEqual(f.identity.findUser(guest.name), guest);
    assert.deepEqual(f.identity.getUser(guest.id), guest);
    assert.equal(f.identity.findUser(guest.name.slice(0, -1)), null);
    f.time += 365 * DAY;
    assert.equal(phone.current(), null);
    const fresh = await phone.call('ensure');
    assert.notEqual(fresh.id, guest.id);
    assert.notEqual(fresh.name, guest.name);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM identity_sessions').get().n, 1);
});

test('in-place registration preserves references, rotates tokens, and allows exact lookup and new devices', async t => {
    const f = fixture(t, { persist: true, secureCookies: false });
    const phone = browser(f);
    await assert.rejects(phone.call('register', credentials), { status: 401, code: 'session_expired' });
    const guest = await phone.call('ensure');
    assert.match(phone.cookies[0], /^rc_session=/);
    assert.doesNotMatch(phone.cookies[0], /; Secure/);
    f.db.exec('CREATE TABLE bookmarks (user_id TEXT REFERENCES users(id))');
    f.db.prepare('INSERT INTO bookmarks VALUES (?)').run(guest.id);
    const old = phone.request();
    const account = await phone.call('register', { ...credentials, username: ' 小熊_Ｆox ', id: 'other' });
    assert.deepEqual(account, { id: guest.id, name: credentials.username, guest: false });
    assert.equal(f.identity.current(old), null);
    assert.equal(f.identity.findUser(guest.name), null);
    assert.deepEqual(f.identity.findUser('小熊_FOX'), account);
    assert.deepEqual(f.identity.getUser(account.id), account);
    assert.equal(f.identity.findUser('小熊'), null);
    assert.equal(f.db.prepare('SELECT name FROM users JOIN bookmarks ON users.id=bookmarks.user_id').get().name, account.name);
    const row = f.db.prepare('SELECT * FROM users').get();
    assert.match(row.password_hash, /^scrypt\$32768\$8\$3\$[\da-f]{32}\$[\da-f]{64}$/);
    assert.ok(!JSON.stringify(row).includes(credentials.password));
    await assert.rejects(phone.call('register', credentials), { status: 409, code: 'already_registered' });
    f.restart();
    assert.deepEqual(phone.current(), account);
    const other = browser(f);
    await assert.rejects(other.call('login', { ...credentials, password: credentials.password.trim() }),
        { status: 401, code: 'invalid_credentials' });
    assert.deepEqual(await other.call('login', { ...credentials, username: '小熊_fox' }), account);
    const before = phone.request();
    await phone.call('logout');
    assert.equal(f.identity.current(before), null);
    assert.equal(phone.current(), null);
    assert.deepEqual(other.current(), account);
    const fresh = await phone.call('ensure');
    assert.equal(fresh.guest, true);
    assert.notEqual(fresh.id, account.id);
    f.time += 30 * DAY;
    assert.equal(other.current(), null);
    assert.deepEqual(phone.current(), fresh);
});

test('sign-in keeps the local guest separate, rotates its credential, and restores only a guest on sign-out', async t => {
    const f = fixture(t, { persist: true });
    const owner = browser(f);
    await owner.call('ensure');
    const account = await owner.call('register', credentials);
    const tablet = browser(f);
    const guest = await tablet.call('ensure');
    const oldGuest = tablet.request();
    assert.deepEqual(await tablet.call('login', credentials), account);
    assert.equal(f.identity.current(oldGuest), null);
    const backup = tablet.jar.get('__Host-rc_guest');
    assert.ok(backup);
    assert.equal(f.identity.current({ headers: { cookie: '__Host-rc_session=' + backup } }), null);
    assert.deepEqual(f.identity.getUser(guest.id), guest);
    f.restart();
    const oldAccount = tablet.request();
    await tablet.call('logout');
    assert.equal(f.identity.current(oldAccount), null);
    assert.equal(tablet.current(), null);
    assert.deepEqual(await tablet.call('ensure'), guest);
    assert.equal(tablet.jar.has('__Host-rc_guest'), false);
    assert.notDeepEqual(tablet.request(), oldGuest);
    const second = await tablet.call('register', { ...credentials, username: '另一个玩家' });
    assert.equal(second.id, guest.id);
    assert.notEqual(second.id, account.id);
    const stale = browser(f);
    stale.jar.set('__Host-rc_guest', backup);
    assert.notEqual((await stale.call('ensure')).id, second.id);
    assert.deepEqual(owner.current(), account);
    assert.equal(f.db.prepare('SELECT COUNT(DISTINCT password_hash) n FROM users').get().n, 2);
});

test('logout-all invalidates an in-flight login and remote sessions without deleting remote guest history', async t => {
    const f = fixture(t);
    const phone = browser(f);
    const remote = browser(f);
    await phone.call('ensure');
    const guest = await remote.call('ensure');
    await phone.call('register', credentials);
    await remote.call('login', credentials);
    const pending = browser(f).call('login', credentials);
    await phone.call('logout', true);
    await assert.rejects(pending, { status: 401, code: 'session_expired' });
    assert.equal(phone.current(), null);
    assert.equal(remote.current(), null);
    assert.deepEqual(await remote.call('ensure'), guest);
    await remote.call('logout');
    assert.notEqual((await remote.call('ensure')).id, guest.id);
});

test('changing a password requires the old one and atomically rotates all sessions', async t => {
    const f = fixture(t);
    const phone = browser(f);
    const other = browser(f);
    const change = { currentPassword: credentials.password, newPassword: 'different password' };
    await phone.call('ensure');
    await assert.rejects(phone.call('changePassword', change), { code: 'login_required' });
    const account = await phone.call('register', credentials);
    const old = phone.request();
    await other.call('login', credentials);
    await assert.rejects(phone.call('changePassword', { ...change, currentPassword: 'invalid-password' }),
        { code: 'invalid_credentials' });
    assert.deepEqual(other.current(), account);
    await assert.rejects(phone.call('changePassword', { ...change, newPassword: credentials.password }),
        { code: 'password_unchanged' });
    assert.deepEqual(await phone.call('changePassword', change), account);
    assert.equal(f.identity.current(old), null);
    assert.equal(other.current(), null);
    assert.deepEqual(phone.current(), account);
    await assert.rejects(other.call('login', credentials), { code: 'invalid_credentials' });
    assert.deepEqual(await other.call('login', { ...credentials, password: change.newPassword }), account);
});

test('logout with immediate bootstrap sends one final cookie per name and keeps independent headers', async t => {
    const f = fixture(t);
    const phone = browser(f);
    await phone.call('ensure');
    const req = phone.request();
    const res = new ServerResponse({ method: 'POST' });
    res.setHeader('Set-Cookie', 'language=en; Path=/');
    f.identity.logout(req, res);
    const guest = f.identity.ensure(req, res);
    const cookies = res.getHeader('Set-Cookie');
    assert.equal(cookies.length, 2);
    assert.equal(cookies[0], 'language=en; Path=/');
    assert.equal(f.identity.current(req), null);
    assert.deepEqual(f.identity.current({ headers: { cookie: cookies[1].split(';')[0] } }), guest);
});

test('registration rejects unsafe or oversized names and passwords without altering the guest', async t => {
    const f = fixture(t);
    const phone = browser(f);
    const guest = await phone.call('ensure');
    for (const username of [null, {}, 99, 'X', '任\u200d意', '坏\u202e名', ' a b ', 'x\na', '---', guest.name,
        'a'.repeat(25), '玩'.repeat(22), 'a'.repeat(10000), 'x\0y', 'ㅤㅤ']) {
        await assert.rejects(phone.call('register', { ...credentials, username }), { status: 400, code: 'invalid_username' });
    }
    for (const password of [null, {}, 99999999, 'short', ' '.repeat(10), '😀'.repeat(7), 'x'.repeat(129), 'bad\ud800utf8']) {
        await assert.rejects(phone.call('register', { ...credentials, password }), { status: 400, code: 'invalid_password' });
    }
    assert.deepEqual(phone.current(), guest);
    const bounds = { username: '玩'.repeat(21) + '1', password: '😀'.repeat(128) };
    const account = await phone.call('register', bounds);
    assert.equal(Buffer.byteLength(account.name), 64);
    assert.deepEqual(await browser(f).call('login', bounds), account);
});

test('simultaneous normalized duplicate names have exactly one winner, with no lost guest or partial registration', async t => {
    const f = fixture(t);
    const clients = [browser(f), browser(f)];
    const guests = await Promise.all(clients.map(c => c.call('ensure')));
    const attempts = await Promise.allSettled([
        clients[0].call('register', credentials),
        clients[1].call('register', { ...credentials, username: '小熊_ＦＯＸ' }),
    ]);
    const winner = attempts.findIndex(r => r.status === 'fulfilled');
    assert.notEqual(winner, -1);
    const loser = 1 - winner;
    assert.equal(attempts[loser].reason.code, 'username_taken');
    assert.equal(attempts[loser].reason.status, 409);
    assert.deepEqual(clients[loser].current(), guests[loser]);
    assert.equal(f.identity.findUser(credentials.username).id, guests[winner].id);
    const remaining = clients[loser];
    const pair = await Promise.allSettled(['玩家甲', '玩家乙'].map(username =>
        remaining.call('register', { ...credentials, username })));
    assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(pair.find(r => r.status === 'rejected').reason.code, 'session_expired');
    assert.equal(remaining.current().id, guests[loser].id);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM users').get().n, 2);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM identity_sessions').get().n, 2);
});

test('failure to insert a replacement session rolls registration back, without issuing a cookie', async t => {
    const f = fixture(t);
    const phone = browser(f);
    const guest = await phone.call('ensure');
    f.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON identity_sessions
        BEGIN SELECT RAISE(ABORT,'test write failure'); END;`);
    const res = new ServerResponse({ method: 'POST' });
    await assert.rejects(f.identity.register(phone.request(), res, credentials), /test write failure/);
    assert.equal(res.getHeader('Set-Cookie'), undefined);
    assert.deepEqual(phone.current(), guest);
    assert.equal(f.identity.findUser(credentials.username), null);
    assert.equal(f.db.isTransaction, false);
});

test('a delayed registration cannot revive a logged-out guest, and excessive concurrent hashes are refused', async t => {
    const f = fixture(t);
    const phone = browser(f);
    const guest = await phone.call('ensure');
    const one = phone.call('register', credentials);
    const two = browser(f).call('login', { ...credentials, username: '没有此人' });
    await assert.rejects(browser(f).call('login', credentials), { status: 429, code: 'auth_busy' });
    await phone.call('logout');
    await Promise.all([
        assert.rejects(one, { code: 'session_expired' }),
        assert.rejects(two, { status: 401, code: 'invalid_credentials' }),
    ]);
    assert.deepEqual(f.identity.getUser(guest.id), guest);
    assert.equal(phone.current(), null);
    assert.equal(f.identity.findUser(credentials.username), null);
});

test('failed attempts share a bounded time window across name spelling variants', async t => {
    const f = fixture(t);
    const phone = browser(f);
    await phone.call('ensure');
    const account = await phone.call('register', credentials);
    const other = browser(f);
    for (let i = 0; i < 8; i++) {
        const username = i % 2 ? '小熊_ＦＯＸ' : credentials.username;
        await assert.rejects(other.call('login', { username, password: 'incorrect' }),
            { status: 401, code: 'invalid_credentials' });
    }
    await assert.rejects(other.call('login', credentials), { status: 429, code: 'too_many_attempts' });
    assert.deepEqual(phone.current(), account);
    f.time += 60000;
    assert.deepEqual(await other.call('login', credentials), account);
});

test('device revocation, password change and browser session invalidation commit or roll back together', async t => {
    let abort = true;
    const f = fixture(t, { onRevokeAll(id) {
        assert.equal(f.db.isTransaction, true);
        f.db.prepare('DELETE FROM links WHERE owner = ?').run(id);
        if (abort) throw new Error('test revoke failure');
    } });
    f.db.exec('CREATE TABLE links(owner TEXT REFERENCES users(id))');
    const phone = browser(f);
    const guest = await phone.call('ensure');
    const add = () => f.db.prepare('INSERT INTO links VALUES (?)').run(guest.id);
    const count = () => f.db.prepare('SELECT COUNT(*) n FROM links').get().n;
    add();
    const account = await phone.call('register', credentials);
    const other = browser(f);
    await other.call('login', credentials);
    await other.call('logout');
    assert.equal(count(), 1);
    const change = { currentPassword: credentials.password, newPassword: 'my new password' };
    await assert.rejects(phone.call('changePassword', change), /test revoke failure/);
    assert.deepEqual(phone.current(), account);
    assert.equal(count(), 1);
    assert.deepEqual(await other.call('login', credentials), account);
    await assert.rejects(phone.call('logout', true), /test revoke failure/);
    assert.deepEqual(phone.current(), account);
    assert.deepEqual(other.current(), account);
    assert.equal(count(), 1);
    abort = false;
    await phone.call('changePassword', change);
    assert.equal(count(), 0);
    assert.equal(other.current(), null);
    add();
    await phone.call('logout', true);
    assert.equal(count(), 0);
    assert.equal(phone.current(), null);
});
