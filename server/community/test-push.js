'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dns = require('node:dns');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { promisify } = require('node:util');
const webPush = require('web-push');
const { createPush } = require('./push');

const GAME = '0100feed00000001';
const NOTICE = { type: 'event.ready', title: '即将开始', body: '预约还有五分钟开始。', url: '/#event/42', gameId: GAME };

function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/' + crypto.randomUUID()) {
    return {
        endpoint, expirationTime: null,
        keys: { p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'),
            auth: crypto.randomBytes(16).toString('base64url') },
    };
}

function fixture(t, { persist = false, env = {}, send } = {}) {
    const dir = persist && mkdtempSync(join(tmpdir(), 'rc-push-'));
    const f = { calls: [], time: Date.parse('2026-12-28T13:59:00Z') };
    f.start = () => {
        f.db?.close();
        f.db = new DatabaseSync(dir ? join(dir, 'test.db') : ':memory:');
        f.db.exec(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY);
            INSERT OR IGNORE INTO users VALUES ('alice'), ('bob');`);
        f.push = createPush({ db: f.db, now: () => f.time, env, send: async (target, payload, options) => {
            f.calls.push({ target, payload, options });
            return send ? send(target, payload, options) : { statusCode: 201 };
        } });
    };
    f.start();
    t.after(() => {
        f.db.close();
        if (dir) rmSync(dir, { recursive: true, force: true });
    });
    f.exec = (action, args, user = 'alice') => f.push.execute(user, 'push.' + action, args);
    f.notify = (fields, user = 'alice') => f.push.notify(user, { ...NOTICE, ...fields });
    return f;
}

test('generated VAPID identity, browser, preferences, inbox and dedupe survive reopening the actual database', async t => {
    const f = fixture(t, { persist: true, env: { ROOMCIRCUIT_ORIGIN: 'https://rooms.example.org' } });
    const subscription = browser();
    const initial = f.exec('get');
    assert.match(initial.publicKey, /^[\w-]{87}$/);
    assert.deepEqual(initial.preferences, {
        enabled: true, timeZone: 'UTC', quietStart: null, quietEnd: null, mutedGames: [],
    });
    f.exec('subscribe', { subscription });
    const settings = f.exec('preferences', { timeZone: 'Asia/Shanghai' });
    const pending = f.notify({ dedupeKey: 'reminder:42', tag: 'event:42', ttl: 90 });
    assert.equal(f.exec('inbox').unread, 1);
    const report = await pending;
    assert.equal(report.sent, 1);
    assert.equal(f.calls.length, 1);
    const { target, payload, options } = f.calls[0];
    assert.deepEqual(JSON.parse(payload), report.item);
    assert.equal(options.vapidDetails.subject, 'https://rooms.example.org');
    // Exercise the official library's real encryption and VAPID signing, with no network call.
    const request = webPush.generateRequestDetails(target, payload, options);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.TTL, 90);
    assert.match(request.headers.Topic, /^[\w-]{32}$/);
    assert.match(request.headers.Authorization, /^vapid /);
    assert.equal(request.headers['Content-Encoding'], 'aes128gcm');
    assert.ok(!request.body.includes(NOTICE.title));
    assert.equal(request.agent, options.agent);
    const responses = JSON.stringify([initial, settings, report, f.exec('inbox')]);
    for (const secret of [options.vapidDetails.privateKey, subscription.endpoint, ...Object.values(subscription.keys)]) {
        assert.equal(responses.includes(secret), false);
    }
    f.start();
    assert.deepEqual(f.exec('get'), { ...settings, unread: 1 });
    assert.equal(f.exec('inbox').items[0].id, report.item.id);
    assert.equal((await f.notify({ dedupeKey: 'reminder:42' })).suppressed, 'duplicate');
    assert.equal(f.calls.length, 1);
    f.time += 90000;
    assert.equal((await f.notify({ dedupeKey: 'reminder:42' })).sent, 1);
});

test('configured VAPID pair is validated, used per instance and not written to SQLite', async t => {
    const keys = webPush.generateVAPIDKeys();
    const env = { WEB_PUSH_PUBLIC_KEY: keys.publicKey, WEB_PUSH_PRIVATE_KEY: keys.privateKey,
        WEB_PUSH_SUBJECT: 'mailto:push@example.org' };
    const f = fixture(t, { env });
    assert.equal(f.exec('get').publicKey, keys.publicKey);
    assert.equal(f.db.prepare('SELECT count(*) n FROM push_vapid').get().n, 0);
    f.exec('subscribe', { subscription: browser() });
    await f.notify();
    assert.deepEqual(f.calls[0].options.vapidDetails, { ...keys, subject: env.WEB_PUSH_SUBJECT });
    for (const bad of [{ WEB_PUSH_PRIVATE_KEY: keys.privateKey }, { WEB_PUSH_PUBLIC_KEY: keys.publicKey },
        { ...env, WEB_PUSH_PRIVATE_KEY: webPush.generateVAPIDKeys().privateKey },
        { ...env, WEB_PUSH_SUBJECT: 'http://internal.local' }]) {
        assert.throws(() => createPush({ db: f.db, env: bad }), e =>
            /Invalid/.test(e.message) && !e.message.includes(keys.privateKey));
    }
});

test('a VAPID key rotation requires browser re-registration without losing preferences or inbox history', async t => {
    const env = {};
    const f = fixture(t, { env, persist: true });
    const subscription = browser();
    f.exec('subscribe', { subscription });
    f.exec('preferences', { timeZone: 'Asia/Shanghai' });
    const keys = webPush.generateVAPIDKeys();
    env.WEB_PUSH_PUBLIC_KEY = keys.publicKey;
    env.WEB_PUSH_PRIVATE_KEY = keys.privateKey;
    f.start();
    const status = f.exec('get', { endpoint: subscription.endpoint });
    assert.equal(status.subscribed, false);
    assert.equal(status.subscriptions, 0);
    assert.equal(status.preferences.timeZone, 'Asia/Shanghai');
    assert.equal((await f.notify()).suppressed, 'unsubscribed');
    assert.equal(f.calls.length, 0);
    f.exec('subscribe', { subscription: browser(), previousEndpoint: subscription.endpoint });
    assert.equal((await f.notify()).sent, 1);
    assert.equal(f.calls[0].options.vapidDetails.publicKey, keys.publicKey);
    assert.equal(f.exec('get').unread, 2);
});

test('accept only the configured push vendors, canonical HTTPS URLs and well-formed browser keys', async t => {
    const f = fixture(t);
    const subscription = browser();
    for (const endpoint of [
        'https://fcm.googleapis.com/fcm/send/opaque:token',
        'https://fcm.googleapis.com/wp/browser',
        'https://updates.push.services.mozilla.com/wpush/v2/browser',
        'https://web.push.apple.com/opaque',
        'https://wns2-db5p.notify.windows.com/w/?token=opaque%2Ftoken',
        'https://db5p.notify.windows.com/w/?token=opaque',
    ]) f.exec('subscribe', { subscription: { ...subscription, endpoint } });
    for (const endpoint of [
        'http://fcm.googleapis.com/fcm/send/x', 'https://fcm.googleapis.com:8080/a',
        'https://fcm.googleapis.com@localhost/a', 'https://x:y@web.push.apple.com/a',
        'https://web.push.apple.com.attacker.invalid/x', 'https://fcm.googleapis.com./x',
        'https://evilfcm.googleapis.com/a', 'https://user-content.notify.windows.com/a',
        'https://wns2-db5p.notify.windows.com.example.org/a', 'https://updates.push.services.mozilla.com/x#y',
        'https://127.0.0.1/a', 'https://[::1]/a', 'https://[::ffff:10.0.0.2]/a',
        'https://169.254.169.254/latest/', 'https://web.push.apple.com/', 'file:///etc/hosts',
        'https://fcm.googleapis.com/abc\n', 'https://web.push.apple.com/' + 'x'.repeat(4096), null, 42,
    ]) {
        assert.throws(() => f.exec('subscribe', { subscription: { ...subscription, endpoint } }),
            { code: 'invalid_push_endpoint' });
    }
    for (const keys of [{}, null, { ...subscription.keys, auth: 'too-short' },
        { ...subscription.keys, auth: subscription.keys.auth + '=' },
        { ...subscription.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') },
        { ...subscription.keys, p256dh: Buffer.alloc(65).toString('base64url') }]) {
        assert.throws(() => f.exec('subscribe', { subscription: { ...subscription, keys } }), { code: 'invalid_push_keys' });
    }
    for (const expirationTime of [f.time, -1, '123']) {
        assert.throws(() => f.exec('subscribe', { subscription: { ...subscription, expirationTime } }),
            { code: 'expired_subscription' });
    }
    assert.equal((await f.notify()).sent, 6);
});

test('the HTTPS connection lookup refuses nonpublic DNS answers including mapped and transition addresses', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    await f.notify();
    const lookup = promisify(f.calls[0].options.agent.options.lookup);
    const host = 'web.push.apple.com';
    const answers = [];
    t.mock.method(dns, 'lookup', (hostname, options, callback) => {
        assert.equal(hostname, host);
        assert.equal(options.all, true);
        callback(null, answers);
    });
    for (const address of ['0.0.0.0', '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254',
        '192.168.3.2', '172.31.4.5', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1',
        '64:ff9b::7f00:1', '2002:7f00:1::1', '2001:db8::1']) {
        answers.push({ address, family: address.includes(':') ? 6 : 4 });
    }
    await assert.rejects(lookup(host, { all: true }), /unavailable/);
    await assert.rejects(lookup('untrusted.invalid', {}), /unavailable/);
    const publicAnswers = [{ address: '1.1.1.1', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
    answers.push(...publicAnswers);
    assert.deepEqual(await lookup(host, { all: true }), publicAnswers);
    assert.equal(await lookup(host, {}), '1.1.1.1');
});

test('browser refresh, ownership conflict rollback, per-browser and account-wide logout', async t => {
    const f = fixture(t);
    const first = browser(), second = browser(), foreign = browser(), replacement = browser();
    assert.throws(() => f.exec('get', {}, 'nobody'), { status: 401 });
    assert.equal(f.exec('subscribe', { subscription: first }).subscribed, true);
    assert.equal(f.exec('subscribe', { subscription: first }).subscriptions, 1);
    assert.equal(f.exec('subscribe', { subscription: second }).subscriptions, 2);
    f.exec('subscribe', { subscription: foreign }, 'bob');
    assert.equal(f.exec('get', { endpoint: foreign.endpoint }).subscribed, false);
    assert.throws(() => f.exec('subscribe', { subscription: foreign, previousEndpoint: first.endpoint }),
        { status: 409, code: 'push_conflict' });
    assert.equal(f.exec('get', { endpoint: first.endpoint }).subscribed, true);
    f.exec('subscribe', { subscription: replacement, previousEndpoint: first.endpoint });
    assert.equal(f.exec('get', { endpoint: first.endpoint }).subscribed, false);
    f.exec('unsubscribe', { endpoint: foreign.endpoint });
    f.push.logout('alice', foreign.endpoint);
    f.push.logout('alice', 'https://unsupported.invalid/endpoint');
    assert.equal(f.exec('get', { endpoint: foreign.endpoint }, 'bob').subscribed, true);
    assert.equal((await f.notify()).sent, 2);
    assert.deepEqual(new Set(f.calls.map(c => c.target.endpoint)), new Set([second.endpoint, replacement.endpoint]));
    f.push.logout('alice', second.endpoint);
    assert.equal(f.exec('get').subscriptions, 1);
    assert.equal(f.exec('unsubscribe', { endpoint: replacement.endpoint }).subscribed, false);
    assert.equal((await f.notify()).suppressed, 'unsubscribed');
    f.exec('subscribe', { subscription: first });
    f.push.logout('alice');
    assert.equal(f.exec('get').subscriptions, 0);
    assert.equal(f.exec('unsubscribe', { all: true }, 'bob').subscriptions, 0);
    assert.throws(() => f.exec('unsubscribe', {}), { status: 400 });
    assert.throws(() => f.exec('unsubscribe', { endpoint: first.endpoint, all: true }), { status: 400 });
    assert.throws(() => f.exec('notify', NOTICE), { status: 404 });
});

test('the per-account registration limit allows refresh and replacement but rejects another endpoint', t => {
    const f = fixture(t);
    const active = Array.from({ length: 12 }, () => browser());
    for (const subscription of active) f.exec('subscribe', { subscription });
    assert.throws(() => f.exec('subscribe', { subscription: browser() }), { code: 'push_limit' });
    assert.equal(f.exec('subscribe', { subscription: active[0] }).subscriptions, 12);
    assert.equal(f.exec('subscribe', { subscription: browser(), previousEndpoint: active[0].endpoint }).subscriptions, 12);
    assert.equal(f.exec('get', { endpoint: active[0].endpoint }).subscribed, false);
});

test('push.test targets exactly the selected registered browser with fixed localized content and no inbox entry', async t => {
    const f = fixture(t);
    const first = browser(), second = browser('https://web.push.apple.com/selected');
    f.exec('subscribe', { subscription: first });
    f.exec('subscribe', { subscription: second });
    const { endpoint } = second;
    for (const lang of [undefined, 'zh', 'en']) {
        const request = f.exec('test', { endpoint, lang });
        assert.ok(request instanceof Promise);
        assert.deepEqual(await request, { sent: true });
        const { target, payload, options } = f.calls.at(-1);
        assert.deepEqual(target, { endpoint, keys: second.keys });
        const notice = JSON.parse(payload);
        assert.equal(notice.title, 'RoomCircuit');
        assert.equal(notice.url, '/#settings');
        assert.match(notice.body, lang === 'en' ? /test notification/ : /测试通知/);
        assert.equal(options.timeout, 5000);
        assert.equal(options.agent.options.rejectUnauthorized, true);
        const details = webPush.generateRequestDetails(target, payload, options);
        assert.match(details.headers.Authorization, /^vapid /);
        assert.equal(details.headers.TTL, 30);
        assert.equal(details.headers['Content-Encoding'], 'aes128gcm');
    }
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.exec('inbox'), { items: [], unread: 0, nextBefore: null });
});

test('push.test hides ownership, rejects arbitrary destinations and content, and honors account quiet hours', async t => {
    const f = fixture(t);
    const subscription = { ...browser(), expirationTime: f.time + 1000 };
    const { endpoint } = subscription;
    f.exec('subscribe', { subscription });
    for (const input of [{}, { endpoint: 'https://127.0.0.1/unsafe' }, { endpoint, title: 'custom' },
        { endpoint, subscription }, { endpoint, lang: 'xx' }, { endpoint, all: true }]) {
        assert.deepEqual(await f.exec('test', input), { sent: false, reason: 'unsupported' });
    }
    const expired = { sent: false, reason: 'expired' };
    assert.deepEqual(await f.exec('test', { endpoint }, 'bob'), expired);
    assert.deepEqual(await f.exec('test', { endpoint: browser().endpoint }), expired);
    f.exec('preferences', { enabled: false });
    assert.deepEqual(await f.exec('test', { endpoint }), { sent: false, reason: 'disabled' });
    f.exec('preferences', { enabled: true, quietStart: '21:00', quietEnd: '08:00', timeZone: 'Asia/Shanghai' });
    assert.deepEqual(await f.exec('test', { endpoint }), { sent: false, reason: 'quiet' });
    f.time += 1000;
    assert.deepEqual(await f.exec('test', { endpoint }), expired);
    assert.equal(f.calls.length, 0);
});

test('push.test isolates timeouts, concurrent tests and provider failures, and retires only the exact gone endpoint', async t => {
    let fail;
    const f = fixture(t, { send: () => new Promise((resolve, reject) => { fail = reject; }) });
    const first = browser(), other = browser();
    const { endpoint } = first;
    f.exec('subscribe', { subscription: first });
    f.exec('subscribe', { subscription: other });
    const unavailable = { sent: false, reason: 'unavailable' };
    const pending = f.exec('test', { endpoint });
    assert.deepEqual(await f.exec('test', { endpoint }), unavailable);
    fail(Object.assign(new Error('sensitive ' + endpoint), { code: 'ETIMEDOUT' }));
    assert.deepEqual(await pending, unavailable);
    for (const statusCode of [429, 503, 403, 410]) {
        const test = f.exec('test', { endpoint });
        fail({ statusCode, body: 'private details', endpoint });
        assert.deepEqual(await test, statusCode === 410 ? { sent: false, reason: 'expired' } : unavailable);
    }
    assert.equal(f.calls.length, 5);
    assert.equal(f.exec('get', { endpoint }).subscribed, false);
    assert.equal(f.exec('get', { endpoint: other.endpoint }).subscribed, true);
    assert.equal(f.exec('inbox').items.length, 0);
});

test('push.test ends a stalled connection after five seconds and frees its slot for a later test', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let stalled = true;
    const f = fixture(t, { send: () => stalled ? new Promise(() => {}) : { statusCode: 201 } });
    const subscription = browser();
    f.exec('subscribe', { subscription });
    const input = { endpoint: subscription.endpoint };
    const pending = f.exec('test', input);
    const destroy = t.mock.method(f.calls[0].options.agent, 'destroy');
    t.mock.timers.tick(5000);
    assert.deepEqual(await pending, { sent: false, reason: 'unavailable' });
    assert.equal(destroy.mock.callCount(), 1);
    stalled = false;
    assert.deepEqual(await f.exec('test', input), { sent: true });
    assert.equal(f.calls.length, 2);
});

test('tagged alerts get one bounded retry with the same payload and topic, reduced TTL and no second inbox item', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const attempts = new Map();
    const f = fixture(t, { send: (target, payload, options) => {
        const { tag } = JSON.parse(payload);
        if (!attempts.has(tag)) attempts.set(tag, []);
        const sends = attempts.get(tag);
        sends.push({ target, payload, topic: options.topic, ttl: options.TTL });
        if (sends.length === 2 && tag !== 'persistent') return { statusCode: 201 };
        if (tag === 'rate') throw { statusCode: 429, headers: { 'retry-after': '2' } };
        if (tag === 'outage') return { statusCode: 503, headers: { 'retry-after': new Date(f.time + 3000).toUTCString() } };
        if (tag === 'persistent') throw { statusCode: 502 };
        if (tag === 'timeout') throw Object.assign(new Error(), { code: 'ETIMEDOUT' });
        if (tag === 'socket') throw Error('Socket timeout');
        if (tag === 'deferred') throw { statusCode: 429, headers: { 'retry-after': '120' } };
        if (tag === 'invalid') throw { statusCode: 400 };
        throw { statusCode: 503 };
    } });
    f.exec('subscribe', { subscription: browser() });
    const tags = ['rate', 'outage', 'persistent', 'timeout', 'socket', 'deferred', 'invalid', 'short'];
    const deliveries = tags.map(tag => f.notify({ tag, dedupeKey: tag, ttl: tag === 'short' ? 1 : 30 }));
    await new Promise(setImmediate);
    assert.equal(f.calls.length, tags.length);
    f.time += 1500;
    t.mock.timers.tick(1500);
    assert.equal(attempts.get('rate').length, 1);
    assert.equal(attempts.get('outage').length, 1);
    f.time += 1500;
    t.mock.timers.tick(1500);
    const results = await Promise.all(deliveries);
    assert.deepEqual(results.map(r => r.sent), [1, 1, 0, 1, 1, 0, 0, 0]);
    for (const [tag, sends] of attempts) {
        assert.equal(sends.length, ['deferred', 'invalid', 'short'].includes(tag) ? 1 : 2);
        if (sends.length === 2) {
            assert.ok(sends[1].ttl < sends[0].ttl);
            assert.deepEqual({ ...sends[1], ttl: sends[0].ttl }, sends[0]);
        }
    }
    assert.equal(f.exec('inbox').items.length, tags.length);
    assert.equal((await f.notify({ tag: 'rate', dedupeKey: 'rate' })).suppressed, 'duplicate');
});

test('retry cancels after logout, renewal, read, replacement, expiry, mute, disabled alerts or quiet hours', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scenarios = ['logout', 'refresh', 'read', 'replace', 'expired', 'muted', 'disabled', 'quiet'];
    const checks = scenarios.map(async scenario => {
        const f = fixture(t, { send: (target, payload) =>
            ({ statusCode: JSON.parse(payload).body === 'fresh' ? 201 : 503 }) });
        const subscription = browser();
        f.exec('subscribe', { subscription });
        const pending = f.notify({ tag: 'room', ttl: 60 });
        await new Promise(setImmediate);
        if (scenario === 'logout') f.push.logout('alice');
        if (scenario === 'refresh') f.exec('subscribe', { subscription });
        if (scenario === 'read') f.exec('read', { all: true });
        if (scenario === 'replace') await f.notify({ tag: 'room', body: 'fresh' });
        if (scenario === 'expired') f.time += 60000;
        if (scenario === 'muted') f.exec('preferences', { mutedGames: [GAME] });
        if (scenario === 'disabled') f.exec('preferences', { enabled: false });
        if (scenario === 'quiet') f.exec('preferences', { quietStart: '13:00', quietEnd: '14:00' });
        assert.equal((await pending).sent, 0);
        assert.equal(f.calls.length, scenario === 'replace' ? 2 : 1, scenario);
    });
    await new Promise(setImmediate);
    t.mock.timers.tick(2000);
    await Promise.all(checks);
});

test('expired and gone subscriptions are deleted, transient failures are isolated and never leak provider bodies', async t => {
    const healthy = browser(), stale = browser(), gone = browser(), flaky = browser();
    const f = fixture(t, { send: target => {
        if (target.endpoint === healthy.endpoint) return { statusCode: 202 };
        if (target.endpoint === stale.endpoint) return { statusCode: 404 };
        throw Object.assign(new Error('secret response from ' + target.endpoint), {
            statusCode: target.endpoint === gone.endpoint ? 410 : 503,
        });
    } });
    for (const subscription of [healthy, stale, gone, flaky, { ...browser(), expirationTime: f.time + 1 }]) {
        f.exec('subscribe', { subscription });
    }
    f.time++;
    const { item, ...outcome } = await f.notify();
    assert.deepEqual(outcome, { sent: 1, failed: 1, expired: 2, suppressed: null });
    assert.equal(f.calls.length, 4);
    assert.equal(f.exec('inbox').items[0].id, item.id);
    assert.equal(f.exec('get').subscriptions, 2);
    assert.equal(f.exec('get', { endpoint: flaky.endpoint }).subscribed, true);
    assert.equal(f.exec('get', { endpoint: gone.endpoint }).subscribed, false);
});

test('delayed provider failure cannot delete a replacement or a new owner at the same endpoint', async t => {
    let rejectDelivery;
    const f = fixture(t, { send: () => new Promise((resolve, reject) => { rejectDelivery = reject; }) });
    const subscription = browser();
    f.exec('subscribe', { subscription });
    const pending = f.notify();
    f.push.logout('alice', subscription.endpoint);
    f.exec('subscribe', { subscription: browser(subscription.endpoint) }, 'bob');
    rejectDelivery({ statusCode: 410 });
    await pending;
    assert.equal(f.exec('get', { endpoint: subscription.endpoint }, 'bob').subscribed, true);
});

test('an activity savepoint writes the inbox synchronously but only committed transitions reach the provider', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    f.db.exec('SAVEPOINT activity_write');
    const canceled = f.notify({ dedupeKey: 'plan:42' });
    assert.equal(f.exec('get').unread, 1);
    assert.equal(f.calls.length, 0);
    f.db.exec('ROLLBACK TO activity_write; RELEASE activity_write');
    assert.equal(f.calls.length, 0);
    assert.equal(f.exec('get').unread, 0);
    f.db.exec('SAVEPOINT activity_write');
    const committed = f.notify({ dedupeKey: 'plan:42', title: '最新预约时间' });
    assert.equal(f.calls.length, 0);
    f.db.exec('RELEASE activity_write');
    assert.equal((await canceled).sent, 0);
    assert.equal((await committed).sent, 1);
    assert.equal(f.calls.length, 1);
});

test('SQLite inbox failure reaches the outer savepoint and does not consume dedupe or send a push', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    f.db.exec(`CREATE TRIGGER fail_inbox BEFORE INSERT ON push_inbox BEGIN
        SELECT RAISE(ABORT, 'inbox unavailable'); END;
        SAVEPOINT activity_write`);
    assert.throws(() => f.notify({ dedupeKey: 'plan:42' }), /inbox unavailable/);
    assert.ok(f.db.isTransaction);
    f.db.exec('ROLLBACK TO activity_write; RELEASE activity_write; DROP TRIGGER fail_inbox');
    assert.equal(f.exec('get').unread, 0);
    assert.equal(f.calls.length, 0);
    assert.equal((await f.notify({ dedupeKey: 'plan:42' })).sent, 1);
});

test('provider backpressure rechecks logout, TTL, and muted preferences before queued sends', async t => {
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const f = fixture(t, { send: () => paused });
    const device = browser();
    f.exec('subscribe', { subscription: device });
    f.exec('subscribe', { subscription: browser() }, 'bob');
    const deliveries = Array.from({ length: 12 }, () => f.notify());
    const expired = f.notify({ ttl: 1 });
    const muted = f.notify({ ttl: 5 });
    const fresh = f.notify({ ttl: 5, gameId: null });
    const signedOut = f.notify({}, 'bob');
    assert.equal(f.calls.length, 12);
    f.push.logout('bob');
    f.exec('preferences', { mutedGames: [GAME] });
    f.time += 2000;
    release({ statusCode: 201 });
    await Promise.all(deliveries);
    assert.equal((await expired).sent, 0);
    assert.equal((await muted).sent, 0);
    assert.equal((await signedOut).sent, 0);
    assert.equal((await fresh).sent, 1);
    assert.equal(f.calls.length, 13);
    assert.equal(f.calls.at(-1).options.TTL, 3);
});

test('DND crosses midnight in local time and follows DST, with explicit half-open boundaries', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    f.exec('preferences', { quietStart: '22:00', quietEnd: '07:30', timeZone: 'Asia/Shanghai' });
    for (const [instant, reason] of [
        ['2026-12-28T13:59:59Z', null], ['2026-12-28T14:00:00Z', 'quiet'],
        ['2026-12-28T16:00:00Z', 'quiet'], ['2026-12-28T23:29:59Z', 'quiet'],
        ['2026-12-28T23:30:00Z', null],
    ]) {
        f.time = Date.parse(instant);
        const result = await f.notify();
        assert.equal(result.suppressed, reason);
        assert.equal(result.item.readAt, reason ? f.time : null);
    }
    assert.equal(f.calls.length, 2);
    assert.equal(f.exec('inbox').items.length, 5);
    assert.equal(f.exec('inbox').unread, 2);
    f.exec('preferences', { timeZone: 'America/New_York', quietStart: '01:00', quietEnd: '02:00' });
    for (const [instant, reason] of [
        ['2027-11-07T05:30:00Z', 'quiet'], ['2027-11-07T06:30:00Z', 'quiet'], ['2027-11-07T07:00:00Z', null],
    ]) {
        f.time = Date.parse(instant);
        assert.equal((await f.notify()).suppressed, reason);
    }
    f.exec('preferences', { quietStart: null, quietEnd: null });
    assert.equal(f.exec('get').preferences.quietStart, null);
});

test('per-game mute, disabled delivery, unrelated game and account, invalid settings never alter saved values', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    f.exec('subscribe', { subscription: browser() }, 'bob');
    const prefs = f.exec('preferences', { mutedGames: [GAME, GAME] }).preferences;
    assert.deepEqual(prefs.mutedGames, [GAME]);
    assert.equal((await f.notify()).suppressed, 'muted');
    assert.equal((await f.notify({ gameId: '0100feed00000002' })).sent, 1);
    assert.equal((await f.notify({ gameId: null })).sent, 1);
    assert.equal((await f.notify({}, 'bob')).sent, 1);
    assert.equal(f.exec('inbox').unread, 2);
    assert.equal(f.exec('inbox', {}, 'bob').unread, 1);
    for (const input of [
        { enabled: 'false' }, { mutedGames: ['bad'] }, { mutedGames: [GAME.toUpperCase()] },
        { mutedGames: Array(257).fill(GAME) }, { timeZone: 'Not/A_Time_Zone' },
        { quietStart: '10:00' }, { quietStart: '13:00', quietEnd: '13:00' },
        { quietStart: '00:00', quietEnd: '24:00' }, { privateKey: 'client key' },
    ]) assert.throws(() => f.exec('preferences', input), { status: 400 });
    assert.deepEqual(f.exec('get').preferences, prefs);
    f.exec('preferences', { enabled: false, mutedGames: [] });
    assert.equal((await f.notify()).suppressed, 'disabled');
    f.exec('preferences', { enabled: true });
    assert.equal((await f.notify()).sent, 1);
});

test('group unread events, dedupe independently of grouping, preserve read or older groups and page newest first', async t => {
    const f = fixture(t);
    f.exec('subscribe', { subscription: browser() });
    const tag = 'event:42';
    const first = await f.notify({ tag, dedupeKey: 'start:42' });
    const second = await f.notify({ tag, dedupeKey: 'ready:42', body: '队友已准备好。' });
    assert.equal(second.item.count, 2);
    assert.equal(f.calls[0].options.topic, f.calls[1].options.topic);
    assert.equal((await f.notify({ tag, dedupeKey: 'start:42' })).suppressed, 'duplicate');
    assert.equal(f.calls.length, 2);
    assert.equal(f.exec('inbox').items.length, 1);
    assert.equal(f.exec('read', { id: first.item.id }).unread, 1);
    f.exec('read', { id: second.item.id }, 'bob');
    assert.equal(f.exec('inbox').unread, 1);
    assert.equal(f.exec('read', { id: second.item.id }).unread, 0);
    assert.equal((await f.notify({ tag })).item.count, 1);
    f.time += 300000;
    const recent = await f.notify({ tag, ttl: 0 });
    assert.equal(recent.item.count, 1);
    assert.equal(f.calls.at(-1).options.TTL, 0);
    const page = f.exec('inbox', { limit: 2 });
    assert.equal(page.unread, 2);
    assert.equal(page.items[0].id, recent.item.id);
    assert.equal(page.items[1].id, page.nextBefore);
    const older = f.exec('inbox', { limit: 2, before: page.nextBefore });
    assert.equal(older.items[0].id, second.item.id);
    assert.equal(older.nextBefore, null);
    assert.equal(f.exec('read', { all: true }).unread, 0);
    assert.equal(f.exec('inbox', {}, 'bob').items.length, 0);
});

test('a full dedupe history keeps new short-lived alerts and newly renewed keys ahead of older receipts', async t => {
    const f = fixture(t);
    const first = { dedupeKey: 'short-1', ttl: 5 };
    await f.notify(first);
    for (let i = 0; i < 1023; i++) await f.notify({ dedupeKey: 'long-' + i, ttl: 3600 });
    f.time += 5000;
    assert.equal((await f.notify(first)).suppressed, 'unsubscribed');
    const second = { dedupeKey: 'short-2', ttl: 5 };
    await f.notify(second);
    assert.equal((await f.notify(first)).suppressed, 'duplicate');
    assert.equal((await f.notify(second)).suppressed, 'duplicate');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM push_dedupe').get().n, 1024);
});

test('bounded history, invalid link rejection, retention and account deletion', async t => {
    const f = fixture(t);
    for (const fields of [{ url: 'https://other.example.org/' }, { url: '//bad.example.org' },
        { url: '/#\n' }, { url: '/#pair=secret' }, { url: '/#pair%3Dsecret' }, { ttl: -1 }, { ttl: Infinity }, { gameId: 'bad' }, { title: '' }]) {
        assert.throws(() => f.notify(fields), { status: 400 });
    }
    assert.equal(f.exec('inbox').items.length, 0);
    for (let i = 0; i < 201; i++) await f.notify({ title: '提醒 ' + i });
    assert.equal(f.exec('inbox').unread, 200);
    assert.equal(f.exec('inbox').items[0].title, '提醒 200');
    f.time += 30 * 86400 * 1000;
    assert.equal(f.exec('inbox').items.length, 0);
    f.push.prune();
    assert.equal(f.db.prepare('SELECT count(*) n FROM push_inbox').get().n, 0);
    f.exec('subscribe', { subscription: browser() });
    f.exec('preferences', { timeZone: 'Asia/Tokyo' });
    await f.notify({ dedupeKey: 'example' });
    f.db.exec("DELETE FROM users WHERE id = 'alice'");
    for (const table of ['push_preferences', 'push_subscriptions', 'push_dedupe', 'push_inbox']) {
        assert.equal(f.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    }
});
