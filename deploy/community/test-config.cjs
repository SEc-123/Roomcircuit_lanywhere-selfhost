'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { initialConfig, validate } = require('./install.cjs');

const key = 'aB01_-'.repeat(7);
const settings = { ROOMCIRCUIT_ORIGIN: 'https://example.org', ROOMCIRCUIT_COMMUNITY_KEY: key };

test('uses fixed local ports and state, with optional relay origin, push contact and translation', () => {
    const supplied = {
        ...settings,
        ROOMCIRCUIT_WEB_ORIGIN: 'https://relay.example.org',
        WEB_PUSH_SUBJECT: 'mailto:operator@example.org',
        ROOMCIRCUIT_TRANSLATE_URL: 'http://127.0.0.1:5108/translate',
        UNRELATED_SECRET: 'private',
    };
    const text = initialConfig(supplied);
    validate(text);
    validate(initialConfig({ ...settings, ROOMCIRCUIT_WEB_ORIGIN: 'http://127.0.0.1:11464' }));
    assert.match(text, /^PORT=11465$/m);
    assert.match(text, /^ROOMCIRCUIT_RELAY_URL=http:\/\/127\.0\.0\.1:11464$/m);
    assert.match(text, /^ROOMCIRCUIT_DB=\/var\/lib\/roomcircuit-community\/community\.sqlite$/m);
    assert(!text.includes('private'));
    validate('# existing config\nROOMCIRCUIT_ORIGIN=https://192.0.2.1\nROOMCIRCUIT_COMMUNITY_KEY=' + key);
});

test('rejects invalid or ambiguous configuration without echoing the key', () => {
    for (const invalid of [
        { ROOMCIRCUIT_COMMUNITY_KEY: undefined }, { ROOMCIRCUIT_COMMUNITY_KEY: 'x'.repeat(31) },
        { ROOMCIRCUIT_COMMUNITY_KEY: key + '/' }, { ROOMCIRCUIT_COMMUNITY_KEY: key + '\nPORT=1234' },
        { ROOMCIRCUIT_ORIGIN: undefined }, { ROOMCIRCUIT_ORIGIN: 'http://example.org' },
        { ROOMCIRCUIT_ORIGIN: 'https://example.org/' }, { ROOMCIRCUIT_ORIGIN: 'https://user@example.org' },
        { ROOMCIRCUIT_RELAY_URL: 'http://192.0.2.1:11464' }, { ROOMCIRCUIT_DB: '/var/lib/switch-online/appointments.json' },
        { ROOMCIRCUIT_TRANSLATE_URL: 'http://remote.example.org/translate' }, { WEB_PUSH_SUBJECT: 'file:///etc/passwd' },
        { PORT: '11464' },
    ]) assert.throws(() => validate(initialConfig({ ...settings, ...invalid })), e => !e.message.includes(key));
    for (const line of ['LD_PRELOAD=/tmp/bad.so', 'NODE_OPTIONS=--inspect', 'PORT=11465', 'ROOMCIRCUIT_COMMUNITY_KEY=' + key])
        assert.throws(() => validate(initialConfig(settings) + line), e => !e.message.includes(key));
});
