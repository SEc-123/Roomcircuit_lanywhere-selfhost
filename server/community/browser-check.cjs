'use strict';
// SPDX-License-Identifier: GPL-2.0-only
// Optional acceptance test. With Node 24+, Playwright on NODE_PATH and Chrome installed,
// run "node server/community/browser-check.cjs". Only loopback endpoints are used.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { ConsolePeer, networkInfo, u64, until } = require('../relay/test-public-e2e');
const { createCommunity } = require('./server');

const HOST = '127.0.0.1';
const GAME = '0100a3d008c5c000', APP = '01008f6008c5e000';
const LCID = BigInt('0x' + GAME);

async function freePort() {
    const probe = net.createServer().listen(0, HOST);
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    return port;
}

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-community-browser-'));
    const web = await freePort();
    const relayUrl = 'http://' + HOST + ':' + web;
    const key = randomBytes(32).toString('hex');
    const child = spawn(process.execPath, [require.resolve('../relay/server'), '--port', '0'], {
        env: {
            LANYWHERE_STATE_DIR: dir, LANYWHERE_PUBLIC_PORT: '0', LANYWHERE_STATS_PORT: '0',
            LANYWHERE_SHUTDOWN_GRACE_MS: '0', LANYWHERE_CONTROL_BIND_ADDRESS: HOST,
            LANYWHERE_UDP_BIND_ADDRESS: HOST, LANYWHERE_UPSTREAM_BIND_ADDRESS: HOST,
            ROOMCIRCUIT_WEB_BIND: HOST, ROOMCIRCUIT_WEB_PORT: String(web),
            ROOMCIRCUIT_WEB_ORIGIN: relayUrl, ROOMCIRCUIT_COMMUNITY_KEY: key,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let output = '', service, peer, browser;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    t.after(async () => {
        await Promise.all(browser?.contexts().map(context => context.close()) || []);
        await browser?.close();
        peer?.close();
        // Chrome may speculatively open an unused HTTP socket. Drain those
        // connections too so shutdown does not wait for the header timeout.
        const closed = service?.close();
        service?.server.closeAllConnections();
        if (child.exitCode === null) child.kill();
        await Promise.all([closed, exited]);
        await fs.rm(dir, { recursive: true, force: true });
    });
    const port = await until(() => {
        if (child.exitCode !== null) throw Error(output);
        return output.includes('/appointments/') && Number(/datos UDP en (\d+)/.exec(output)?.[1]);
    }, 'local relay');
    const httpPort = await freePort();
    const origin = 'http://' + HOST + ':' + httpPort;
    service = createCommunity({ env: {
        PORT: String(httpPort), ROOMCIRCUIT_ORIGIN: origin, ROOMCIRCUIT_DB: ':memory:',
        ROOMCIRCUIT_RELAY_URL: relayUrl, ROOMCIRCUIT_WEB_ORIGIN: relayUrl,
        ROOMCIRCUIT_COMMUNITY_KEY: key,
    } });
    await service.listen();
    peer = new ConsolePeer('Local Host', port);
    await peer.open({ udp: false });
    browser = await chromium.launch({ channel: 'chrome', args: [
        // Keep Chrome's updater out of this isolated run, including on macOS shutdown.
        '--disable-updater', '--disable-component-update',
        '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
    ] });
    return { origin, browser, peer };
}

async function phone(site, locale, width, height) {
    const context = await site.browser.newContext({
        locale, timezoneId: locale === 'en-US' ? 'America/New_York' : 'Asia/Shanghai', isMobile: true, hasTouch: true, viewport: { width, height },
    });
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === site.origin) return route.continue();
        site.errors.push('External request to ' + url.origin);
        return route.abort();
    });
    context.on('page', page => {
        page.setDefaultTimeout(8000);
        page.on('pageerror', error => site.errors.push(error.stack));
        page.on('response', response => {
            if (response.status() >= 400) {
                const req = response.request();
                const action = req.method() === 'POST' ? req.postDataJSON()?.action : req.method();
                site.errors.push([action, response.status(), new URL(req.url()).pathname].join(' '));
            }
        });
    });
    const page = await context.newPage();
    const bootstrap = page.waitForResponse(site.origin + '/api/community/bootstrap');
    await page.goto(site.origin);
    const { me } = await (await bootstrap).json();
    assert.equal(me.guest, true);
    await page.locator('#mast .live-dot.up').waitFor();
    await page.waitForFunction(() => !!navigator.serviceWorker?.controller);
    await fits(page);
    return { page, me };
}

async function fits(page) {
    const bounds = await page.evaluate(() => {
        const root = document.documentElement;
        const edges = [...document.querySelectorAll('button, input, textarea, select, dialog[open]')]
            .filter(node => {
                const r = node.getBoundingClientRect();
                return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
            }).map(node => node.className);
        return { content: root.scrollWidth, width: innerWidth, edges };
    });
    assert.deepEqual(bounds, { content: page.viewportSize().width, width: page.viewportSize().width, edges: [] },
        'Horizontal overflow at ' + new URL(page.url()).hash.split('=')[0]);
}

const press = (page, act) => page.locator('[data-act="' + act + '"]').click();
const nav = (page, tab) => page.locator('#nav [data-go="' + tab + '"]').click();
const button = (page, name) => page.getByRole('button', { name, exact: true }).click();
const pressed = (page, act, value) =>
    page.locator('[data-act="' + act + '"][aria-pressed="' + value + '"]:enabled').waitFor();

async function message(from, to, text) {
    await from.locator('.cc-input').fill(text);
    await from.locator('.cc-send').click();
    await Promise.all([from, to].map(page => page.getByRole('button', { name: new RegExp(text + '$') }).waitFor()));
}

async function friends(a, b) {
    await Promise.all([nav(a, 'chat'), nav(b, 'chat')]);
    await message(a, b, '有人一起玩吗？');
    await b.locator('.cc-translated').first().waitFor();
    await b.locator('.cc-words').filter({ hasText: 'Anyone want to play?' }).waitFor();
    await message(b, a, 'Yes, let’s play!');
    await Promise.all([fits(a), fits(b)]);
    await a.locator('.cc-item .cc-face').click();
    await button(a, '添加好友');
    await button(b, 'Friends');
    await button(b, 'Accept');
    await b.locator('.cc-lists .cc-tool').click();
    await button(a, '好友');
    await a.locator('.cc-lists .cc-tool').click();
    await message(b, a, 'Private game tonight');
    await Promise.all([fits(a), fits(b)]);
}

async function consoleRequest(site, op, token, payload = {}) {
    const headers = { 'Content-Type': 'application/json', Accept: 'text/plain' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(site.origin + '/api/switch/' + op, {
        method: 'POST', body: JSON.stringify(payload), headers, redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200, op);
    return Object.fromEntries((await response.text()).trimEnd().split('\n').map(line => line.split('=')));
}

async function pair(site, page, user) {
    const { nonce, secret } = await consoleRequest(site, 'pair/start');
    await page.goto(site.origin + '/#pair=' + nonce);
    assert.equal(await page.locator('.rcs-pair bdi').innerText(), user.name);
    await page.locator('.rcs-pair').getByText(/0\.9\.26/).first().waitFor();
    await page.locator('.rcs-pair .rcs-primary').click();
    const digits = await page.locator('.rcs-digits').innerText();
    assert.match(digits, /^\d{6}$/);
    const claim = await consoleRequest(site, 'pair/poll', secret);
    assert.equal(claim.name, user.name);
    assert.equal(claim.check, digits);
    await fits(page);
    const linked = await consoleRequest(site, 'pair/confirm', secret, { claim: claim.claim });
    await page.locator('.rcs-pair [data-go=devices]').click();
    assert.equal(await page.locator('.rcs-devices bdi').innerText(), 'Switch 1');
    return linked.token;
}

async function follow(site, a, b) {
    await Promise.all([a, b].map(page => page.goto(site.origin + '/#hall')));
    const emptyArt = a.locator('.rc-empty img');
    await emptyArt.waitFor();
    assert.ok(await emptyArt.evaluate(async image => { await image.decode(); return image.naturalWidth > 0; }));
    await a.locator('#view > .frame > .split [data-act=games]').click();
    await a.locator('input[type=search]').fill('紫');
    for (const action of ['follow', 'want']) {
        const choice = '[data-act=' + action + '][data-id="' + GAME + '"]';
        await a.locator(choice).click();
        await a.locator(choice + '.selected:enabled[aria-pressed=true]').waitFor();
    }
    await b.getByText('1 waiting', { exact: true }).waitFor();
    await Promise.all([fits(a), fits(b)]);
    await press(a, 'back');
}

async function plans(site, a, b, alice) {
    await Promise.all([nav(a, 'plan'), nav(b, 'plan')]);
    await press(a, 'new');
    await fits(a);
    await a.locator('.pl-search input').fill('紫');
    await a.locator('[data-game="' + GAME + '/' + APP + '"]').click();
    await a.locator('#pl-version').fill('v3.0.1');
    await a.locator('[data-shortcut="0"]').click();
    await fits(a);
    const starts = await a.locator('#pl-starts').evaluate(input => Date.parse(input.value));
    await a.locator('.pl-publish').click();
    await pressed(a, 'going', true);
    const id = await a.locator('.pl-detail').getAttribute('data-id');
    assert.equal(Date.parse(await a.locator('.pl-when time').getAttribute('datetime')), starts);
    await b.locator('article[data-id="' + id + '"]').waitFor();
    await fits(b);
    await press(b, 'open');
    await pressed(b, 'going', false);
    assert.equal(Date.parse(await b.locator('.pl-when time').getAttribute('datetime')), starts);
    await b.locator('.pl-versions').filter({ hasText:'3.0.1' }).first().waitFor();
    await b.locator('#pl-version').fill('3.0.0');
    await press(b, 'going');
    await pressed(b, 'going', true);
    await b.locator('.pl-warning').first().waitFor();
    await a.locator('.pl-versions').filter({ hasText:'3.0.0' }).first().waitFor();
    await Promise.all([fits(a), fits(b)]);
    await press(b, 'edit-version');
    await b.locator('#pl-version').fill('3.0.1');
    await press(b, 'save-version');
    await b.locator('.pl-warning').first().waitFor({ state: 'hidden' });
    await Promise.all([a, b].map(async page => {
        await press(page, 'ready');
        await pressed(page, 'ready', true);
    }));
    await a.locator('.pl-stats').getByText('2 人就绪').waitFor();
    await b.locator('.pl-stats').getByText('2 ready').waitFor();
    await press(a, 'remind');
    await pressed(a, 'remind', false);
    await pressed(b, 'remind', true);
    // A live update must not dismiss the invite picker while a friend is being chosen.
    await press(a, 'invite');
    const friend = a.locator('dialog[open] button.cc-person');
    await friend.waitFor();
    await press(b, 'ready');
    await pressed(b, 'ready', false);
    await a.locator('.pl-stats').getByText('1 人就绪').waitFor();
    await friend.click();
    await button(a, '发送邀请');
    await b.goto(site.origin + '/#messages');
    await b.locator('[data-channel="dm:' + alice.id + '"]').click();
    await b.locator('.cc-log button.cc-card').filter({ hasText: 'Plan ·' }).click();
    assert.equal(a.url(), b.url());
    await press(b, 'ready');
    await pressed(b, 'ready', true);
    await a.locator('.pl-stats').getByText('2 人就绪').waitFor();
    await Promise.all([a, b].map(page => press(page, 'chat')));
    await message(a, b, '大家都准备好了');
    await Promise.all([button(a, '返回'), button(b, 'Back')]);
    await Promise.all([a, b].map(page => pressed(page, 'ready', true)));
    await Promise.all([fits(a), fits(b)]);
    return id;
}

async function room(site, a, b, id) {
    const { peer } = site;
    // The console's appointment list independently confirms the exact edition,
    // event ID and ready count, including two simultaneous browser writes.
    const list = Buffer.alloc(56);
    list[0] = 1;
    list.fill(0x71, 8, 24);
    peer.send(0x26, list);
    const reply = await peer.frame(0xa6);
    assert.equal(reply.readUInt32LE(), 0);
    assert.equal(reply.readUInt32LE(4), 1);
    assert.equal(reply.readBigUInt64LE(24).toString(), id);
    assert.equal(reply.readBigUInt64LE(48), BigInt('0x' + APP));
    assert.equal(reply.readUInt32LE(56), 2);
    await peer.create(LCID);
    const metadata = Buffer.alloc(272);
    metadata.writeBigUInt64LE(BigInt('0x' + APP));
    metadata.writeBigUInt64LE(BigInt('0x' + APP), 8);
    peer.send(0x21, metadata);
    const info = networkInfo([peer], 2, LCID);
    await peer.publish(Buffer.concat([info, u64(BigInt(id))]));
    const version = Buffer.alloc(16);
    version.write('3.0.1');
    peer.send(0x3b, u64(BigInt('0x' + APP)), info.subarray(0, 32), version);
    await peer.barrier();
    await Promise.all([a, b].map(async page => {
        await page.locator('.pl-room').getByText(peer.name).waitFor({ timeout: 12000 });
        await fits(page);
        await press(page, 'room');
        await page.locator('.detail-stat strong').filter({ hasText:'3.0.1' }).waitFor();
        await page.locator('.rc-host').filter({ hasText: peer.name }).waitFor();
        const how = page.locator('.rc-steps');
        assert.equal(await how.evaluate(el => el.open), false);
        await how.locator('summary').click();
        await how.locator('p').getByText(/0\.9\.26/).waitFor();
        await how.locator('summary').click();
        await fits(page);
    }));
    assert.equal(a.url(), b.url());
    assert.match(a.url(), /#room\/[a-f0-9]{32}$/);
    assert.equal(await b.locator('.room-focus-header h2').innerText(), 'Pokémon Violet');
    await Promise.all([a, b].map(page => press(page, 'chat')));
    await message(b, a, 'One seat left');
    await Promise.all([button(a, '返回'), button(b, 'Back')]);
}

async function invite(site, a, b, token, alice) {
    await press(a, 'send');
    await button(a, 'Switch 1');
    await a.locator('#toast').filter({ hasText: '已发送，请在 Switch' }).waitFor();
    const invitation = await consoleRequest(site, 'inbox', token);
    assert.equal(invitation.state, 'invite');
    assert.equal(invitation.name, alice.name);
    assert.equal(invitation.code, site.peer.code);
    assert.equal(invitation.game, GAME);
    const result = await consoleRequest(site, 'accept', token, { id: invitation.id });
    assert.equal(result.state, 'accepted');
    assert.equal((await consoleRequest(site, 'inbox', token)).state, 'empty');
    await press(a, 'invite');
    const friend = a.locator('dialog[open] button.cc-person');
    await friend.waitFor();
    const synced = a.waitForResponse(async response =>
        response.url() === site.origin + '/api/community/bootstrap' &&
        (await response.json()).waiting.some(row => row.game === GAME && row.count === 2));
    await press(b, 'want');
    await b.locator('[data-act=want].selected').waitFor();
    await synced;
    await b.goto(site.origin + '/#messages');
    await b.locator('[data-channel="dm:' + alice.id + '"]').click();
    await friend.click();
    await button(a, '发送邀请');
    await b.locator('.cc-log button.cc-card').filter({ hasText: 'Room ·' }).click();
    assert.equal(a.url(), b.url());
    return result;
}

async function join(site, a, b, invitation, id) {
    const { peer } = site;
    const visitor = new ConsolePeer('Local Guest', peer.port);
    try {
        await visitor.open({ udp: false });
        assert.equal(await visitor.join(invitation.code, { game: BigInt('0x' + invitation.game) }), 2);
        const info = networkInfo([peer, visitor], 2, LCID);
        await peer.publish(Buffer.concat([info, u64(BigInt(id))]));
        await Promise.all([a, b].map(async page => {
            await page.locator('.rc-seats strong').filter({ hasText: '2 / 2' }).waitFor({ timeout: 12000 });
            assert.equal(await page.locator('[data-act=send], [data-act=invite]').count(), 0);
            await fits(page);
        }));
    } finally {
        visitor.close();
    }
}

async function checkShell(page) {
    const { paths, manifest, icons } = await page.evaluate(async () => {
        const cached = await Promise.all((await caches.keys()).map(async key => (await caches.open(key)).keys()));
        const paths = cached.flat().map(request => new URL(request.url).pathname);
        const manifest = await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
        const icons = await Promise.all(manifest.icons.map(async icon => {
            const image = new Image();
            image.src = icon.src;
            await image.decode();
            return image.naturalWidth + 'x' + image.naturalHeight;
        }));
        return { paths, manifest, icons };
    });
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.deepEqual(icons, ['192x192', '512x512']);
    assert.ok(paths.includes('/') && paths.includes('/app.js') && paths.includes('/version.js') &&
        paths.includes('/game-art.js') && paths.includes('/waiting.svg'));
    assert.equal(paths.some(path => path.startsWith('/api/')), false, 'No account or chat data in shell cache');
}

async function accountSwitch(site, a, b, alice, bob) {
    const username = 'PlayTester';
    const password = randomBytes(18).toString('hex');
    const openAccount = async page => {
        await page.goto(site.origin + '/#hall');
        await nav(page, 'settings');
        await fits(page);
        await page.locator('[data-go=account]').click();
        await fits(page);
    };
    const authorize = async (page, action) => {
        await page.locator('[data-auth=' + action + ']').click();
        await page.locator('[name=username]').fill(username);
        await page.locator('[name=password]').fill(password);
        await page.locator('.rcs-form [type=submit]').click();
        await page.locator('[data-auth=logout]').waitFor();
        assert.equal(await page.locator('.rcs-profile bdi').innerText(), username);
    };
    const dm = user => '[data-channel="dm:' + user.id + '"]';
    await openAccount(a);
    await authorize(a, 'register');
    await a.goto(site.origin + '/#devices');
    assert.equal(await a.locator('.rcs-devices bdi').innerText(), 'Switch 1');

    // Watch the inbox in a second tab during identity changes. Each identity must see
    // only its own peer. Logout from a signed-in account restores the original guest.
    await openAccount(b);
    const inbox = await b.context().newPage();
    await inbox.goto(site.origin + '/#messages');
    await inbox.locator(dm(alice)).waitFor();
    await authorize(b, 'login');
    await inbox.locator(dm(bob)).waitFor();
    assert.equal(await inbox.locator(dm(alice)).count(), 0);
    await inbox.locator(dm(bob)).click();
    await inbox.getByText('Private game tonight', { exact: true }).waitFor();
    await inbox.goto(site.origin + '/#devices');
    assert.equal(await inbox.locator('.rcs-devices bdi').innerText(), 'Switch 1');
    await b.locator('[data-auth=logout]').click();
    await b.locator('[data-auth=register]').waitFor();
    assert.equal(await b.locator('.rcs-profile bdi').innerText(), bob.name);
    await inbox.locator('.rcs-devices .rcs-empty').waitFor();
    assert.equal(await inbox.locator('.rcs-devices bdi').count(), 0);
    await inbox.goto(site.origin + '/#messages');
    await inbox.locator(dm(alice)).waitFor();
    assert.equal(await inbox.locator(dm(bob)).count(), 0);
    await inbox.close();

    // Signing out of the upgraded guest starts a fresh guest. Private inbox and
    // device data must disappear, and both must be recoverable by signing in.
    await openAccount(a);
    const other = await a.context().newPage();
    await other.goto(site.origin + '/#messages');
    await other.locator(dm(bob)).waitFor();
    await a.locator('[data-auth=logout]').click();
    await a.locator('[data-auth=register]').waitFor();
    assert.notEqual(await a.locator('.rcs-profile bdi').innerText(), alice.name);
    await other.locator(dm(bob)).waitFor({ state: 'detached' });
    await other.locator('.cc-messages').waitFor();
    assert.equal(await other.locator('[data-channel^="dm:"]').count(), 0);
    await authorize(a, 'login');
    await other.locator(dm(bob)).click();
    await other.getByText('Private game tonight', { exact: true }).waitFor();
    await other.close();
}

test('Mobile community through Chrome, HTTP, WebSocket and a loopback relay', { timeout: 90000 }, async t => {
    const site = { ...await fixture(t), errors: [] };
    const [{ page: a, me: alice }, { page: b, me: bob }] = await Promise.all([
        phone(site, 'zh-CN', 390, 844), phone(site, 'en-US', 320, 568)
    ]);
    try {
        assert.notEqual(alice.id, bob.id);
        t.diagnostic('Two mobile guests with active service workers and WebSockets');
        await friends(a, b);
        t.diagnostic('Guest hall, friend request, acceptance and private chat');
        const token = await pair(site, a, alice);
        t.diagnostic('Browser and synthetic Switch match guest identity and six digits');
        await follow(site, a, b);
        t.diagnostic('Follow and play-now waiting count');
        const id = await plans(site, a, b, alice);
        t.diagnostic('Plan joined and ready on both phones, invitation survives live readiness change');
        await room(site, a, b, id);
        t.diagnostic('Real relay room discovered, opened and used for group chat');
        const accepted = await invite(site, a, b, token, alice);
        t.diagnostic('Switch and DM invites accepted, room invitation survives a live lobby refresh');
        await join(site, a, b, accepted, id);
        t.diagnostic('Second simulated console joined by accepted code and both phones reported a full room');
        await accountSwitch(site, a, b, alice, bob);
        t.diagnostic('Guest upgrade, sign-in, cross-tab identity isolation, preserved DM and linked console');
        await Promise.all([checkShell(a), checkShell(b)]);
        t.diagnostic('Standalone manifest, decoded icons, cached shell and uncached private APIs');
        assert.deepEqual(site.errors, []);
    } catch (error) {
        for (const p of [a, b]) {
            const route = new URL(p.url()).hash.replace(/^#pair=.*/, '#pair');
            console.error(route, await p.locator('body').innerText());
        }
        console.error(site.errors);
        throw error;
    }
});
