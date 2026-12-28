'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createTranslator } = require('./translate');

const offline = createTranslator({ env: {} });

async function fixture(t, handle) {
    const seen = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body });
        res.setHeader('Content-Type', 'application/json');
        handle(body, res, req);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    return { endpoint: 'http://127.0.0.1:' + server.address().port + '/translate', seen };
}

test('local translations preserve intent, mentions, emoji and punctuation in both directions', async () => {
    const rows = [
        ['你好，准备好了吗？', 'Hello, are you ready?', 'en'],
        ['大家好，一起玩吗？', 'Hello everyone, want to play together?', 'en'],
        ['@hello hello!', '@hello 你好！', 'zh'],
        ['@阿明 👋 我准备好了！', "@阿明 👋 I'm ready!", 'en'],
        ['Ready?', '准备好了吗？', 'zh'],
        ['Ready!', '我准备好了！', 'zh'],
        ['I’m not ready yet. Please wait!', '还没准备好。等一下！', 'zh'],
        ["DON'T START YET!", '先别开始！', 'zh'],
        ['先别开，等我一下', "Don't start yet, wait for me", 'en'],
        ['再来一局？', 'Another round?', 'en'],
        ['再来一局', "Let's play again", 'en'],
        ['GG! 👍', '打得不错！👍', 'zh'],
        ['我掉线了，重连中', "I got disconnected, I'm reconnecting", 'en'],
        ['Hello, can I join your room?', '你好，我可以加入吗？', 'zh'],
        ['有人想交换宝可梦吗？', 'Anyone want to trade Pokémon?', 'en'],
        ['Can we trade back?', '能交换回来吗？', 'zh'],
        ['我的游戏版本和你的不同', 'Our versions are different', 'en'],
        ['進不去', "I can't join", 'en'],
        ['Thanks!\nSee you later.', '谢谢！\n再见。', 'zh'],
    ];
    for (const [text, expected, target] of rows) {
        assert.deepEqual(await offline.translate(text, target), {
            text: expected, source: target === 'en' ? 'zh' : 'en', target, translated: true, provider: 'local',
        }, text);
    }
});

test('room codes, slots, time and passwords keep exact numbers and case', async () => {
    const rows = [
        ['房间号是01059，密码：Ab34-Z', 'en', 'Room code: 01059, password: Ab34-Z'],
        ['房间号是1234 密码是4567', 'en', 'Room code: 1234, password: 4567'],
        ['Room code: XY12 Password: ab-9', 'zh', '房间码：XY12，密码：ab-9'],
        ['Link code: 02345678', 'zh', '连接密码：02345678'],
        ['我的好友代码 SW-1234-5678-0123', 'en', 'Friend code: SW-1234-5678-0123'],
        ['ROOM CODE: XY0-a. Passcode: 0050', 'zh', '房间码：XY0-a。密码：0050'],
        ['Room password is 00X9', 'zh', '密码：00X9'],
        ['Password: MiXeD', 'zh', '密码：MiXeD'],
        ['Password is wrong!', 'zh', '密码不对！'],
        ['Room code please?', 'zh', '房间号是多少？'],
        ['Hi, 1,000', 'zh', '你好，1,000'],
        ['等我5分钟', 'en', 'Give me 5 minutes'],
        ['5分钟后开始', 'en', 'We start in 5 minutes'],
        ['Wait 1 minute', 'zh', '等1分钟'],
        ['Start in 20 mins', 'zh', '20分钟后开始'],
        ['还差1个人', 'en', 'We need 1 more player'],
        ['缺2人', 'en', 'We need 2 more players'],
        ['Need 3 more players', 'zh', '还差3人'],
    ];
    for (const [text, target, expected] of rows)
        assert.equal((await offline.translate(text, target)).text, expected, text);
});

test('common phrases in other languages work offline with automatic and explicit language selection', async () => {
    const rows = [
        ['こんにちは！参加できますか？', 'ja', 'Hello! Can I join?', '你好！我可以加入吗？'],
        ['감사합니다', 'ko', 'Thanks', '谢谢'],
        ['¿Puedo unirme?', 'es', 'Can I join?', '我可以加入吗？'],
        ['Posso entrar?', 'pt', 'Can I join?', '我可以加入吗？'],
        ['Bien joué !', 'fr', 'Well played!', '干得好！'],
        ['Ich bin bereit', 'de', "I'm ready", '我准备好了'],
        ['Привет!', 'ru', 'Hello!', '你好！'],
        ['Grazie', 'it', 'Thanks', '谢谢'],
        ['Terima kasih', 'id', 'Thanks', '谢谢'],
        ['Xin chào!', 'vi', 'Hello!', '你好！'],
        ['مرحبا', 'ar', 'Hello', '你好'],
        ['สวัสดี', 'th', 'Hello', '你好'],
    ];
    for (const [text, source, en, zh] of rows) {
        assert.deepEqual(await offline.translate(text, 'en'), { text: en, source, target: 'en', translated: true, provider: 'local' });
        assert.equal((await offline.translate(text, 'zh', source)).text, zh);
    }
    assert.equal((await offline.translate('Posso entrar?', 'en', 'pt-BR')).source, 'pt');
    assert.equal((await offline.translate('Hi，准备好了吗？', 'zh')).text, '你好，准备好了吗？');
});

test('an unknown clause never produces a partial translation or a network request by default', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected call'); });
    for (const text of [
        'Hello! This sentence is not in the local dictionary.', '我不想让你开始', 'hi there unknown', '🕹️ 12345',
        'code review', 'password expired', 'password is', 'Room code: 10.0.0.1',
    ]) {
        assert.deepEqual(await offline.translate(text, 'zh'), {
            text, source: 'auto', target: 'zh', translated: false, provider: 'none', reason: 'unsupported',
        });
    }
    assert.equal((await offline.translate('Bonjour', 'en', 'ru')).reason, 'unsupported');
    assert.equal((await offline.translate('Hello!', 'en')).reason, 'same_language');
    assert.equal((await offline.translate('同一语言', 'zh', 'zh-CN')).reason, 'same_language');
    assert.equal(fetch.mock.callCount(), 0);
});

test('invalid input and untrusted destinations cannot forward a message', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected call'); });
    const translator = createTranslator({ endpoint: 'https://operator.example/translate' });
    for (const args of [
        [null, 'zh'], ['', 'en'], ['   ', 'en'], ['\uD800', 'zh'], ['\u202ehello', 'zh'],
        ['a'.repeat(2049), 'en'], ['hello', 'ja'], ['message', 'zh', 'https://example.test'],
        ['message', 'zh', null], ['message', 'zh', { endpoint: 'http://127.0.0.1/' }],
    ]) assert.equal((await translator.translate(...args)).reason, 'invalid');
    for (const endpoint of [
        'broken url', 'file:///tmp/translate', 'http://untrusted.example/translate', 'http://127.0.0.1.example/translate',
        'https://user:pass@operator.example/translate', 'http://localhost:5000/?key=demo', 'https://example.test/#url',
    ]) {
        const service = createTranslator({ endpoint });
        assert.equal((await service.translate('Say something new', 'zh')).reason, 'unavailable');
        assert.equal((await service.translate('hello', 'zh')).text, '你好');
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test('configured operator receives only unknown messages, as plain text via POST', async t => {
    const { endpoint, seen } = await fixture(t, ({ target }, res) => {
        res.end(JSON.stringify(target === 'zh'
            ? { translatedText: '我可以带一位朋友来吗？', detectedLanguage: { language: 'fr', confidence: 95 } }
            : { translatedText: 'I will bring another controller.' }));
    });
    const service = createTranslator({ env: {
        ROOMCIRCUIT_TRANSLATE_URL: endpoint,
        ROOMCIRCUIT_TRANSLATE_API_KEY: 'test-only',
    } });
    assert.equal((await service.translate('房间号是012345，密码：ABC123', 'en')).provider, 'local');
    assert.equal((await service.translate('Hello', 'en')).reason, 'same_language');
    assert.equal((await service.translate('unrecognized text', 'en', 'en-US')).reason, 'same_language');
    assert.equal(seen.length, 0);
    const text = 'Puis-je venir avec un ami ?';
    assert.deepEqual(await service.translate(text, 'zh'), {
        text: '我可以带一位朋友来吗？', source: 'fr', target: 'zh', translated: true, provider: 'libretranslate',
    });
    assert.deepEqual(seen, [{
        method: 'POST', url: '/translate', type: 'application/json',
        body: { q: text, target: 'zh', source: 'auto', format: 'text', api_key: 'test-only' },
    }]);
    const other = createTranslator({ endpoint: new URL(endpoint).origin, apiKey: '' });
    assert.deepEqual(await other.translate('我会带另一个手柄。', 'en', 'zh-Hans'), {
        text: 'I will bring another controller.', source: 'zh', target: 'en', translated: true, provider: 'libretranslate',
    });
    assert.deepEqual(seen[1].body, { q: '我会带另一个手柄。', target: 'en', source: 'zh', format: 'text' });
});

test('a failed or unsafe reply preserves the original and never follows a redirect', async t => {
    const { endpoint, seen } = await fixture(t, ({ q }, res) => {
        switch (q) {
            case 'redirect': return res.writeHead(307, { Location: '/unexpected' }).end();
            case 'outage': return res.writeHead(503).end('technical error');
            case 'unrecognized': return res.writeHead(422).end();
            case 'broken': return res.end('{');
            case 'oversize':
                res.write('{"translatedText":"');
                return res.end('x'.repeat(33000) + '"}');
            case 'empty': return res.end('{}');
            case 'echo': return res.end('{"translatedText":" ECHO! "}');
            case 'wrong script': return res.end('{"translatedText":"こんにちは"}');
            case 'bad controls': return res.end(JSON.stringify({ translatedText: 'translated\u202e' }));
            case 'already English': return res.end(JSON.stringify({ translatedText: q, detectedLanguage: { language: 'en' } }));
            default: return res.end('{"translatedText":"internal diagnostics","error":"cannot translate"}');
        }
    });
    const service = createTranslator({ endpoint, apiKey: '' });
    const cases = [
        ['redirect'], ['outage'], ['broken'], ['oversize'], ['empty'], ['bad controls'], ['error field'],
        ['unrecognized', 'unsupported'], ['echo', 'unsupported'], ['wrong script', 'unsupported'], ['already English', 'same_language'],
    ];
    for (const [text, reason = 'unavailable'] of cases) {
        const res = await service.translate(text, 'en');
        assert.equal(res.reason, reason, text);
        assert.equal(res.translated, false);
        assert.equal(res.text, text);
        assert.equal(res.provider, 'none');
    }
    assert.equal(seen.length, cases.length);
    assert.ok(seen.every(row => row.url === '/translate'));
});

test('timeout applies to body reads and releases the pending slot for a retry', { timeout: 5000 }, async t => {
    let stuck = true;
    const { endpoint, seen } = await fixture(t, (_, res) => {
        if (stuck) res.write('{"translatedText":"');
        else res.end('{"translatedText":"今晚见。"}');
    });
    const service = createTranslator({ endpoint, apiKey: '', timeoutMs: 300 });
    assert.equal((await service.translate('See you tonight.', 'zh')).reason, 'unavailable');
    stuck = false;
    assert.equal((await service.translate('See you tonight.', 'zh')).text, '今晚见。');
    assert.equal(seen.length, 2);
});

test('concurrent work is bounded and shared only until completion', async t => {
    const { endpoint, seen } = await fixture(t, (_, res) => res.end('{"translatedText":"一起看回放吧。"}'));
    const service = createTranslator({ endpoint, apiKey: '' });
    const call = i => service.translate('Watch the replay ' + i, 'zh');
    const pending = [0, 1, 2, 3, 1].map(call);
    assert.equal((await call(4)).reason, 'unavailable');
    assert.equal((await service.translate('thanks', 'zh')).text, '谢谢');
    for (const row of await Promise.all(pending)) assert.equal(row.provider, 'libretranslate');
    assert.equal(seen.length, 4);
    assert.equal((await call(1)).translated, true);
    assert.equal(seen.length, 5);
});
