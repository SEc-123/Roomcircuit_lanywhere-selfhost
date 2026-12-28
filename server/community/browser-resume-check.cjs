'use strict';
// SPDX-License-Identifier: GPL-2.0-only
// Optional test with the same Playwright/Chrome setup as browser-check.cjs.
// Requests and socket events come entirely from fixtures, with no live service.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');

const origin = 'https://community.test';
const guest = { id: 'guest', name: 'Mobile guest', guest: true };
const member = { id: 'member', name: 'Member', guest: false };
const social = { conversations: [], incoming: [], friends: [], blocked: [] };

async function phone(t, locale, width) {
    const browser = await chromium.launch({channel: 'chrome', args: [
        '--disable-updater', '--disable-component-update', '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND'
    ]});
    t.after(() => browser.close());
    const page = await browser.newPage({locale, isMobile: true, hasTouch: true, serviceWorkers: 'block',
        viewport: {width, height: 660}});
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const site = {me: guest, online: true, items: [], enabled: true, errors};
    await page.addInitScript(() => {
        window.WebSocket = class {
            constructor() { window.socketFixture = this; }
            close() {}
            emit(type) { this.onmessage({data: JSON.stringify({type})}); }
        };
        // Stub permission checks. This test never prompts or calls a push provider.
        Object.defineProperty(navigator, 'serviceWorker', {value: {
            register: async () => {}, addEventListener() {}, getRegistration: async () => null,
            ready: Promise.resolve({pushManager: {getSubscription: async () => null}})
        }});
    });
    await page.route('**/*', route => {
        const {origin: host, pathname} = new URL(route.request().url());
        if (host === origin && /^\/(?:[\w.-]+)?$/.test(pathname))
            return route.fulfill({path: path.join(__dirname, 'web', pathname === '/' ? 'index.html' : pathname)});
        const unread = site.items.length;
        const push = {unread, preferences: {enabled: site.enabled, mutedGames: [], timeZone: 'UTC'}};
        if (host === origin && pathname === '/api/community/bootstrap') {
            if (!site.online) return route.abort('internetdisconnected');
            return route.fulfill({json: {me: site.me, social, push, devices: [], online: true}});
        }
        if (host === origin && pathname === '/api/community') {
            switch (route.request().postDataJSON().action) {
                case 'social.list': return route.fulfill({json: social});
                case 'push.get': return route.fulfill({json: push});
                case 'push.inbox': return route.fulfill({json: {unread, items: site.items, nextBefore: null}});
                case 'auth.login':
                    site.me = member;
                    site.online = false; // The next bootstrap fails after a successful login.
                    return route.fulfill({json: {user: member}});
            }
        }
        errors.push('Unexpected request to ' + host + pathname);
        return route.abort();
    });
    return {page, site};
}

test('Mobile language defaults, saved opt-out and Switch instructions', async t => {
    const {page, site} = await phone(t, 'zh-Hant-TW', 320);
    await page.goto(origin + '/#settings');
    const translate = page.locator('[name=translate]');
    assert.equal(await translate.isChecked(), true);
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.match(await page.locator('.rcs [data-go=devices]').innerText(), /0\.9\.26.*在线升级/);
    await translate.uncheck();
    await page.locator('[name=language]').selectOption('en');
    await page.reload();
    assert.equal(await translate.isChecked(), false);
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    await page.locator('.rcs [data-go=devices]').click();
    assert.match(await page.locator('.rcs-guide').innerText(), /0\.9\.26 or later.*upgrade online/);
    await page.goto(origin + '/#pair=' + 'a'.repeat(32));
    assert.match(await page.locator('.rcs-pair').innerText(), /0\.9\.26 or later.*upgrade online/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(site.errors, []);
});

test('Offline history restore, reconnect, and lost bootstrap after login', async t => {
    const {page, site} = await phone(t, 'ja-JP', 390);
    await page.goto(origin + '/#account');
    await page.getByText(guest.name).waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    site.online = false;
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
    await page.getByRole('button', {name: 'Reconnect'}).waitFor();
    assert.equal(await page.getByText(guest.name).count(), 0);
    site.online = true;
    await page.evaluate(() => dispatchEvent(new Event('online')));
    await page.locator('[data-auth=login]').click();
    await page.locator('[name=username]').fill(member.name);
    await page.locator('[name=password]').fill('fixture-only');
    await page.locator('form [type=submit]').click();
    await page.locator('#retry').waitFor();
    assert.equal(await page.locator('.rcs-profile').count(), 0);
    site.online = true;
    await page.locator('#retry').click();
    await page.getByText(member.name, {exact: true}).waitFor();
    assert.deepEqual(site.errors, []);
});

test('A push batched with other socket events refreshes an open notifications page', async t => {
    const {page, site} = await phone(t, 'en-US', 375);
    await page.goto(origin + '/#alerts');
    await page.getByText('No notifications yet').waitFor();
    site.items.push({id: 1, title: 'New invite', body: 'A game is ready', url: '/#hall', createdAt: Date.now()});
    await page.evaluate(() => {
        window.socketFixture.emit('chat');
        window.socketFixture.emit('push');
        window.socketFixture.emit('social');
    });
    await page.getByText('New invite').waitFor();
    await page.getByText('Notification settings').click();
    assert.equal(await page.locator('[name=enabled]').isChecked(), true);
    site.enabled = false;
    await page.evaluate(() => window.socketFixture.emit('push'));
    await page.waitForFunction(() => !document.querySelector('[name=enabled]').checked);
    assert.deepEqual(site.errors, []);
});
