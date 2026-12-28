'use strict';
// SPDX-License-Identifier: GPL-2.0-only

const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const test = require('node:test');
const {createIdentity} = require('./identity');
const {createSocial} = require('./social');

const ROOM = 'f'.repeat(32), EVENT = '18446744073709551615';
const room = 'room:' + ROOM, event = 'event:' + EVENT;
const roomCard = {kind: 'room', id: ROOM}, eventCard = {kind: 'event', id: EVENT};
const alice = {id: 'a', name: 'Alice', guest: false};
const bob = {id: 'b', name: '访客·0000000002', guest: true};

function fixture(t, {persist = false, ...options} = {}) {
    const dir = persist && mkdtempSync(join(tmpdir(), 'rc-social-'));
    const f = {
        time: 1798000000000,
        groups: new Map([[room, new Set(['a', 'b'])], [event, new Set(['a', 'c'])]]),
        invitations: [],
    };
    const member = (id, kind, target) => f.groups.get(kind + ':' + target)?.has(id) === true;
    f.restart = () => {
        f.db?.close();
        f.db = new DatabaseSync(dir ? join(dir, 'social.db') : ':memory:');
        const identity = createIdentity(f.db);
        const add = f.db.prepare(`INSERT OR IGNORE INTO users(id,name,username_key,password_hash,created_at)
            VALUES (?,?,?,?,?)`);
        for (const {id, name, guest} of [alice, bob, {id:'c', name:'小陈'}, {id:'d', name:'Daria'}])
            add.run(id, name, guest ? null : name.toLowerCase(), guest ? null : 'private', f.time);
        f.social = createSocial({
            db: f.db, now: () => f.time, findUser: identity.findUser,
            getUser(id) {
                const record = identity.getUser(id);
                return record && {...record, location: 'private', address: 'private', credential: 'private'};
            },
            canChat: member,
            canShare(id, kind, target, recipient) {
                f.invitations.push([id, kind, target, recipient]);
                return member(id, kind, target);
            },
            ...options,
        });
    };
    f.restart();
    t.after(() => {
        f.db.close();
        if (dir) rmSync(dir, {recursive: true, force: true});
    });
    f.call = (...args) => f.social.execute(...args);
    f.find = id => f.call(id, 'social.list');
    f.friend = (id, userId) => {
        f.call(id, 'friend.request', {userId});
        f.call(userId, 'friend.accept', {userId: id});
    };
    f.send = (id, clientId, text, channel = 'hall', extras = {}) =>
        f.call(id, 'chat.send', {clientId, text, channel, ...extras});
    f.read = (id, channel = 'hall', extras = {}) => f.call(id, 'chat.list', {channel, ...extras});
    return f;
}

function denied(fn, code, status) {
    assert.throws(fn, {code, status});
}

test('authentication, exact Unicode lookup, guest identities, and input validation', t => {
    const f = fixture(t);
    denied(() => f.call('unknown', 'social.list'), 'authentication_required', 401);
    denied(() => f.call('a', 'social.list', null), 'invalid_payload', 400);
    denied(() => f.call('a', 'social.list', []), 'invalid_payload', 400);
    denied(() => f.call('a', 'social.find', {name: ' ' }), 'invalid_name', 400);
    denied(() => f.call('a', 'social.find', {name: 'Alice'}), 'invalid_user', 400);
    denied(() => f.call('a', 'social.find', {name: '小'}), 'user_not_found', 404);
    denied(() => f.call('a', 'friend.request', {userId: 'z'}), 'user_not_found', 404);
    denied(() => f.call('a', 'user.block', {userId: 'a'}), 'invalid_user', 400);
    assert.deepEqual(f.call('b', 'social.find', {name: ' ＡＬＩＣＥ '}), {user: alice});
    assert.deepEqual(f.call('a', 'social.find', {name: bob.name}), {user: bob});
    assert.deepEqual(f.find('a').conversations, [
        {channel: 'hall', peer: null, lastMessage: null, unread: 0, muted: false, readThrough: 0},
    ]);
    assert.equal(f.social.canView('a', 'hall'), true);
    assert.equal(f.social.canView('missing', 'hall'), false);
    for (const channel of [null, '', '__proto__', 'room:', 'dm:a:b', 'room:abc/def', 'room:1\0', {}, 2]) {
        denied(() => f.read('a', channel), 'invalid_channel', 400);
        assert.equal(f.social.canView('a', channel), false);
    }
});

test('friendship requires the actual recipient and remains symmetric after rejection, cancellation and blocking', t => {
    const f = fixture(t);
    const request = () => f.call('a', 'friend.request', {userId: 'b', sender: 'b'});
    assert.deepEqual(request(), {userId: 'b', relationship: 'outgoing', changed: true});
    assert.deepEqual(request(), {userId: 'b', relationship: 'outgoing', changed: false});
    assert.deepEqual(f.find('a').outgoing, [bob]);
    assert.deepEqual(f.find('b').incoming, [alice]);
    denied(() => f.call('b', 'friend.request', {userId: 'a'}), 'incoming_request', 409);
    for (const id of ['a', 'c']) {
        for (const action of ['friend.accept', 'friend.reject'])
            denied(() => f.call(id, action, {userId: 'b'}), 'request_not_found', 404);
    }
    f.call('b', 'friend.reject', {userId: 'a'});
    assert.deepEqual(f.find('a').outgoing, []);
    request();
    f.call('a', 'friend.remove', {userId: 'b'});
    assert.deepEqual(f.find('b').incoming, []);
    request();
    assert.equal(f.call('b', 'user.block', {userId: 'a'}).changed, true);
    assert.equal(f.call('b', 'user.block', {userId: 'a'}).changed, false);
    assert.deepEqual(f.find('a').outgoing, []);
    assert.deepEqual(f.find('b').blocked, [alice]);
    assert.deepEqual(f.find('a').blocked, []);
    assert.equal(f.social.isBlocked('a', 'b'), true);
    denied(request, 'blocked', 403);
    denied(() => f.call('a', 'social.find', {name: bob.name}), 'user_not_found', 404);
    f.call('a', 'user.block', {userId: 'b'});
    f.call('b', 'user.unblock', {userId: 'a'});
    denied(request, 'blocked', 403);
    f.call('a', 'user.unblock', {userId: 'b'});
    f.friend('a', 'b');
    assert.deepEqual(f.find('b').friends, [alice]);
    assert.deepEqual(f.find('a').friends, [bob]);
    assert.deepEqual(request(), {userId: 'b', relationship: 'friend', changed: false});
    assert.deepEqual(f.call('b', 'friend.accept', {userId: 'a'}), {userId:'a', relationship:'friend', changed:false});
    assert.deepEqual(f.call('a', 'user.unblock', {userId: 'b'}), {userId:'b', relationship:'friend', changed:false});
    denied(() => f.call('b', 'friend.reject', {userId: 'a'}), 'request_not_found', 404);
});

test('DM keys are viewer-relative, friendship-scoped, and isolated even from a mutual friend', t => {
    const f = fixture(t);
    const first = () => f.send('a', 'same-id', '你好', 'dm:b');
    denied(first, 'channel_forbidden', 403);
    f.call('a', 'friend.request', {userId: 'b'});
    denied(first, 'channel_forbidden', 403);
    f.call('b', 'friend.accept', {userId: 'a'});
    f.friend('c', 'b');
    const {message: sent, recipientId, duplicate} = first();
    assert.equal(sent.channel, 'dm:b');
    assert.equal(recipientId, 'b');
    assert.equal(duplicate, false);
    assert.deepEqual(f.social.getMessage('b', 'dm:a', sent.id), {...sent, channel: 'dm:a'});
    assert.deepEqual(f.social.delivery('b', 'a', 'dm:b'), {channel: 'dm:a', muted: false});
    assert.deepEqual(f.social.delivery('a', 'a', 'dm:b'), {channel: 'dm:b', muted: false});
    assert.equal(f.social.delivery('c', 'a', 'dm:b'), null);
    assert.equal(f.read('b', 'dm:a').unread, 1);
    assert.equal(f.read('a', 'dm:b').unread, 0);
    assert.deepEqual(f.read('c', 'dm:b').messages, []);
    denied(() => f.social.getMessage('c', 'dm:b', sent.id), 'message_not_found', 404);
    denied(() => f.social.getMessage('c', 'dm:a', sent.id), 'channel_forbidden', 403);
    denied(() => f.call('c', 'chat.read', {channel: 'dm:b', messageId: sent.id}), 'message_not_found', 404);
    denied(() => f.call('c', 'chat.report', {channel: 'dm:b', messageId: sent.id, reason: 'x'}), 'message_not_found', 404);
    denied(() => f.send('a', 'fake', 'x', 'hall', {replyTo: sent.id}), 'message_not_found', 404);
    denied(() => f.send('a', 'same-id', '你好', 'hall'), 'client_id_conflict', 409);
    denied(() => f.call('b', 'chat.recall', {channel: 'dm:a', messageId: sent.id}), 'not_author', 403);

    const reply = f.send('b', 'same-id', '收到', 'dm:a', {replyTo: sent.id});
    assert.equal(reply.recipientId, 'a');
    assert.equal(reply.message.replyTo, sent.id);
    const thread = f.find('a').conversations[1];
    assert.deepEqual(thread.peer, bob);
    assert.equal(thread.lastMessage.channel, 'dm:b');
    assert.equal(thread.lastMessage.id, reply.message.id);
    assert.equal(thread.unread, 1);
    f.call('b', 'chat.mute', {channel: 'dm:a', muted: true});
    assert.deepEqual(f.social.delivery('b', 'a', 'dm:b'), {channel: 'dm:a', muted: true});
    f.call('b', 'friend.remove', {userId: 'a'});
    assert.equal(f.social.delivery('b', 'a', 'dm:b'), null);
    denied(first, 'channel_forbidden', 403);
    assert.equal(f.find('a').conversations.length, 1);
    f.friend('b', 'a');
    assert.deepEqual(f.read('b', 'dm:a').messages, []);
    assert.equal(f.read('b', 'dm:a').muted, false);
    denied(first, 'client_id_conflict', 409);
    f.call('a', 'user.block', {userId: 'b'});
    assert.deepEqual(f.find('b').friends.map(p => p.id), ['c']);
    assert.equal(f.social.canView('b', 'dm:a'), false);
    f.call('a', 'user.unblock', {userId: 'b'});
    assert.equal(f.social.canView('a', 'dm:b'), false);
});

test('hall pagination and reply projections filter blocks before counting and paging', t => {
    const f = fixture(t);
    const first = f.send('c', '1', '一').message;
    const hidden = f.send('a', '2', '不可见').message;
    const reply = f.send('c', '3', '三', 'hall', {replyTo: hidden.id}).message;
    const fourth = f.send('d', '4', '四').message;
    f.send('a', '5', '同样不可见');
    assert.equal(f.read('b').unread, 5);
    f.call('b', 'user.block', {userId: 'a'});
    const recent = f.read('b', 'hall', {limit: 2});
    assert.equal(recent.unread, 3);
    assert.deepEqual(recent.messages, [{...reply, replyTo: null}, fourth]);
    assert.equal(recent.hasMore, true);
    assert.equal(recent.nextBefore, reply.id);
    assert.deepEqual(f.find('b').conversations[0].lastMessage, fourth);
    const previous = f.read('b', 'hall', {before: recent.nextBefore, limit: 2});
    assert.deepEqual(previous.messages, [first]);
    assert.equal(previous.hasMore, false);
    assert.equal(previous.nextBefore, null);
    assert.equal(f.social.getMessage('d', 'hall', reply.id).replyTo, hidden.id);
    assert.equal(f.social.getMessage('b', 'hall', reply.id).replyTo, null);
    denied(() => f.social.getMessage('b', 'hall', hidden.id), 'message_not_found', 404);
    denied(() => f.send('b', 'fake', '引用', 'hall', {replyTo: hidden.id}), 'message_not_found', 404);
    denied(() => f.call('b', 'chat.read', {messageId: hidden.id}), 'message_not_found', 404);
    assert.equal(f.social.delivery('a', 'b', 'hall'), null);
    assert.equal(f.social.delivery('b', 'a', 'hall'), null);
    f.send('b', '6', '反向不可见');
    assert.ok(f.read('a').messages.every(m => m.author.id !== 'b'));
    assert.deepEqual(f.call('b', 'chat.mute', {muted: true}), {channel:'hall', readThrough:0, muted:true, unread:3});
    assert.equal(f.social.delivery('b', 'c', 'hall').muted, true);
    assert.deepEqual(f.call('b', 'chat.read', {messageId: reply.id}),
        {channel: 'hall', readThrough: reply.id, muted: true, unread: 1});
    assert.equal(f.call('b', 'chat.read', {messageId: first.id}).readThrough, reply.id);
    assert.equal(f.call('b', 'chat.mute', {muted: false}).readThrough, reply.id);
    denied(() => f.call('b', 'chat.read', {messageId: 9999}), 'message_not_found', 404);
    assert.equal(f.find('b').conversations[0].unread, 1);
});

test('dynamic room and appointment membership applies to all actions and deliveries', t => {
    const f = fixture(t, {listChannels: () => [event, event, room, 'room:gibberish', 'invalid']});
    assert.deepEqual(f.find('a').conversations.map(c => c.channel), ['hall', event, room]);
    assert.deepEqual(f.find('b').conversations.map(c => c.channel), ['hall', room]);
    assert.deepEqual(f.find('c').conversations.map(c => c.channel), ['hall', event]);
    const sent = f.send('a', '1', '房间限定', room).message;
    f.send('a', '2', '约局限定', event);
    assert.deepEqual(f.read('b', room).messages, [sent]);
    assert.equal(f.read('c', event).messages.length, 1);
    denied(() => f.read('c', room), 'channel_forbidden', 403);
    denied(() => f.read('b', event), 'channel_forbidden', 403);
    assert.equal(f.social.delivery('c', 'a', room), null);
    assert.deepEqual(f.social.delivery('b', 'a', room), {channel: room, muted: false});
    assert.equal(f.social.canView('b', room), true);
    assert.equal(f.social.canView('b', event), false);

    f.groups.get(room).delete('b');
    assert.equal(f.social.canView('b', room), false);
    assert.equal(f.social.delivery('b', 'a', room), null);
    assert.deepEqual(f.find('b').conversations.map(c => c.channel), ['hall']);
    denied(() => f.social.getMessage('b', room, sent.id), 'channel_forbidden', 403);
    for (const action of ['list', 'read', 'mute', 'report', 'send', 'recall'])
        denied(() => f.call('b', 'chat.' + action, {channel: room, messageId: sent.id}), 'channel_forbidden', 403);
    f.groups.delete(event);
    denied(() => f.read('a', event), 'channel_forbidden', 403);
    assert.deepEqual(f.find('a').conversations.map(c => c.channel), ['hall', room]);

    const closed = fixture(t, {canChat: undefined, canShare: undefined});
    assert.equal(closed.social.canView('a', room), false);
    denied(() => closed.send('a', 'x', '', 'hall', {card: roomCard}), 'card_unavailable', 409);
    const asyncPermission = fixture(t, {canChat: async () => true, canShare: async () => true});
    assert.equal(asyncPermission.social.canView('a', room), false);
    denied(() => asyncPermission.send('a', 'x', '', 'hall', {card: roomCard}), 'card_unavailable', 409);
});

test('cards are validated references only and retries never duplicate after membership changes', t => {
    const f = fixture(t);
    f.friend('a', 'b');
    const invite = () => f.call('a', 'chat.send', {
        clientId: 'card', channel: 'dm:b', card: eventCard, author: bob, recipientId: 'c',
        coordinates: 'private', location: {address: 'private'},
    });
    const sent = invite();
    assert.deepEqual(sent.message, {id: 1, channel: 'dm:b', author: alice, text: '', card: eventCard,
        createdAt: f.time, replyTo: null, recalledAt: null});
    assert.deepEqual(f.invitations, [['a', 'event', EVENT, 'b']]);
    assert.equal(sent.recipientId, 'b');
    assert.equal(f.read('b', 'dm:a').messages[0].card.id, EVENT);
    assert.ok(!JSON.stringify(f.find('b')).includes('private'));
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM social_messages').all()).includes('private'));
    f.groups.delete(event);
    assert.deepEqual(invite(), {...sent, duplicate: true});
    denied(() => f.send('a', 'new', '', 'dm:b', {card: eventCard}), 'card_unavailable', 409);
    denied(() => f.send('a', 'card', '', 'dm:b', {card: roomCard}), 'client_id_conflict', 409);
    const open = f.send('a', 'public', '来吧', 'hall', {card: roomCard});
    assert.equal(open.recipientId, null);
    assert.deepEqual(f.invitations.at(-1), ['a', 'room', ROOM, null]);
    assert.deepEqual(open.message.card, roomCard);
    for (const card of [1, 'room', [], {kind:'room'}, {...roomCard, id: 1}, {...eventCard, kind:'dm'},
        {...roomCard, location:'private'}, {...roomCard, id:'127.0.0.1'}, {...eventCard, id:'1/2'}])
        denied(() => f.send('a', 'bad', '', 'hall', {card}), 'invalid_card', 400);
});

test('client IDs are scoped to sender and recall erases content from every read and retry', t => {
    const f = fixture(t);
    const first = () => f.send('a', 'one', '撤回正文', 'hall', {card: roomCard});
    const sent = first();
    const messageId = sent.message.id;
    f.time++;
    assert.deepEqual(first(), {...sent, duplicate: true});
    denied(() => f.send('a', 'one', '不同内容'), 'client_id_conflict', 409);
    const reply = f.send('b', 'one', '收到', 'hall', {replyTo: messageId});
    assert.equal(f.read('b').unread, 1);
    assert.equal(f.read('a').unread, 1);
    assert.equal(f.read('c').unread, 2);
    denied(() => f.call('b', 'chat.recall', {messageId, author: alice}), 'not_author', 403);
    const recalled = f.call('a', 'chat.recall', {messageId});
    assert.deepEqual(recalled.message,
        {...sent.message, card: null, text: '', replyTo: null, recalledAt: f.time});
    f.time++;
    assert.deepEqual(f.call('a', 'chat.recall', {messageId}), {...recalled, duplicate: true});
    assert.deepEqual(first(), {...recalled, duplicate: true});
    assert.equal(f.social.getMessage('b', 'hall', messageId).text, '');
    assert.equal(f.social.getMessage('b', 'hall', reply.message.id).replyTo, null);
    assert.equal(f.read('b').unread, 0);
    assert.equal(f.read('c').unread, 1);
    assert.equal(f.read('c').messages.length, 2);
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM social_messages').all()).includes('撤回正文'));
    denied(() => f.send('b', 'new', '回复', 'hall', {replyTo: messageId}), 'message_recalled', 409);
    denied(() => f.call('b', 'chat.report', {messageId, reason:'已撤回'}), 'message_recalled', 409);
});

test('reports use observed content, stay private and cannot be weaponized to remove messages', t => {
    const f = fixture(t, {reportRetentionMs: 50});
    const msg = f.send('a', '1', '原文', room, {card: roomCard}).message;
    const input = {channel: room, messageId: msg.id, reason:' 人身攻击 ', body:'伪造', author:'d'};
    denied(() => f.call('a', 'chat.report', input), 'cannot_report_own', 403);
    denied(() => f.call('c', 'chat.report', input), 'channel_forbidden', 403);
    denied(() => f.call('b', 'chat.report', {...input, reason: ' '}), 'invalid_reason', 400);
    denied(() => f.call('b', 'chat.report', {...input, reason: 'x'.repeat(201)}), 'invalid_reason', 400);
    assert.deepEqual(f.call('b', 'chat.report', input), {reported:true});
    assert.deepEqual(f.call('b', 'chat.report', {...input, reason: '改写'}), {reported:true});
    assert.deepEqual(f.social.reports(), [
        {id: 1, messageId: msg.id, reporter:'b', author:'a', text:'原文', reason:'人身攻击', createdAt:f.time},
    ]);
    for (const action of ['reports', 'moderate', 'social.reports', 'chat.moderate', 'prune', '__proto__'])
        denied(() => f.call('a', action, {reportId: 1, decision:'remove'}), 'invalid_action', 400);
    assert.equal(f.read('a', room).messages[0].text, '原文');
    assert.ok(!JSON.stringify(f.find('a')).includes('人身攻击'));
    const second = f.send('a', '2', '第二条').message;
    for (const id of ['b', 'c'])
        f.call(id, 'chat.report', {messageId: second.id, reason:'第二条举报'});
    assert.equal(f.social.reports({limit:1})[0].id, 3);
    assert.equal(f.social.reports({before:3, limit:1})[0].id, 2);
    denied(() => f.social.moderate(2, 'unsupported'), 'invalid_decision', 400);
    assert.deepEqual(f.social.moderate(3, 'dismiss'), {messageId:second.id, decision:'dismiss'});
    assert.equal(f.social.getMessage('c', 'hall', second.id).text, '第二条');
    f.social.moderate(2, 'remove');
    denied(() => f.social.moderate(2, 'remove'), 'report_not_found', 404);
    assert.equal(f.social.getMessage('a', 'hall', second.id).text, '');
    assert.equal(f.read('c').unread, 0);
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM social_reports').all()).includes('第二条'));
    f.call('a', 'chat.recall', input);
    assert.equal(f.social.reports()[0].text, '原文');
    f.time += 50;
    assert.deepEqual(f.social.reports(), []);
    denied(() => f.social.moderate(1, 'remove'), 'report_not_found', 404);
    f.social.prune();
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM social_reports').get().n, 0);
});

test('history is bounded by age, per-channel count and total count without reviving old reply references', t => {
    const f = fixture(t, {maxPerChannel: 2, maxMessages: 3, retentionMs: 10, reportRetentionMs: 30});
    const first = f.send('a', 'one', '旧').message;
    const second = f.send('a', 'two', '回复', 'hall', {replyTo: first.id}).message;
    f.call('b', 'chat.report', {messageId: first.id, reason:'内容'});
    f.send('a', 'three', '新');
    assert.deepEqual(f.read('b').messages.map(m => m.id), [2, 3]);
    assert.equal(f.read('b').messages[0].replyTo, null);
    denied(() => f.social.getMessage('a', 'hall', first.id), 'message_not_found', 404);
    f.time++;
    f.send('a', 'four', '组', room);
    f.send('a', 'five', '约', event);
    denied(() => f.social.getMessage('b', 'hall', second.id), 'message_not_found', 404);
    assert.equal(f.read('b').unread, 1);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM social_messages').get().n, 3);
    f.time += 9;
    assert.equal(f.read('b').unread, 0);
    assert.equal(f.find('b').conversations[0].lastMessage, null);
    assert.equal(f.read('b', room).messages.length, 1);
    f.time++;
    denied(() => f.social.getMessage('a', room, 4), 'message_not_found', 404);
    f.social.prune();
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM social_messages').get().n, 0);
    assert.equal(f.social.reports()[0].text, '旧');
    f.time += 19;
    f.social.prune();
    assert.deepEqual(f.social.reports(), []);
    const later = f.send('a', 'one', '新消息');
    assert.ok(later.message.id > 5);
    assert.equal(later.duplicate, false);
    assert.throws(() => createSocial({db: f.db, maxPerChannel: 0}), RangeError);
});

test('reopening a real SQLite file preserves friendships, reports, idempotence, read and mute state', t => {
    const f = fixture(t, {persist:true});
    f.friend('a', 'b');
    f.call('a', 'friend.request', {userId:'c'});
    f.call('a', 'user.block', {userId:'d'});
    const first = f.send('a', '1', '甲', 'dm:b');
    f.call('b', 'chat.read', {channel: 'dm:a', messageId: first.message.id});
    f.call('b', 'chat.mute', {channel: 'dm:a', muted: true});
    const second = f.send('a', '2', '乙', 'dm:b');
    f.call('b', 'chat.report', {channel:'dm:a', messageId:second.message.id, reason:'待核实'});
    f.read('b', room);
    f.restart();
    assert.deepEqual(f.find('a').friends, [bob]);
    assert.deepEqual(f.find('a').outgoing.map(p => p.id), ['c']);
    assert.deepEqual(f.find('a').blocked.map(p => p.id), ['d']);
    assert.deepEqual(f.find('b').conversations.map(c => c.channel), ['hall', 'dm:a', room]);
    const thread = f.read('b', 'dm:a');
    assert.equal(thread.readThrough, first.message.id);
    assert.equal(thread.unread, 1);
    assert.equal(thread.muted, true);
    assert.deepEqual(thread.messages.map(m => m.text), ['甲', '乙']);
    assert.deepEqual(f.send('a', '2', '乙', 'dm:b'), {...second, duplicate: true});
    assert.equal(f.social.reports()[0].text, '乙');
    assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('account upgrades retain history while deleting an identity retires both DM cursors', t => {
    const f = fixture(t);
    f.friend('a', 'b');
    const first = f.send('b', 'one', '原文', 'dm:a').message;
    f.call('a', 'chat.read', {channel:'dm:b', messageId:first.id});
    f.call('b', 'chat.mute', {channel:'dm:a', muted:true});
    f.call('a', 'chat.report', {channel:'dm:b', messageId:first.id, reason:'待处理'});
    f.db.exec("UPDATE users SET name='Bob', username_key='bob', password_hash='private' WHERE id='b'");
    const upgraded = {id:'b', name:'Bob', guest:false};
    assert.deepEqual(f.find('a').friends, [upgraded]);
    assert.deepEqual(f.social.getMessage('a', 'dm:b', first.id).author, upgraded);
    assert.equal(f.read('a', 'dm:b').readThrough, first.id);
    assert.equal(f.read('b', 'dm:a').muted, true);
    f.db.exec("DELETE FROM users WHERE id='b'");
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM social_state').get().n, 0);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM social_messages').get().n, 0);
    assert.deepEqual(f.social.reports(), []);
    assert.deepEqual(f.find('a').friends, []);
    denied(() => f.read('a', 'dm:b'), 'channel_forbidden', 403);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('strict message, pagination, and action validation supports full Unicode without trusting client metadata', t => {
    const f = fixture(t);
    for (const text of ['', ' ', '\0', '\u202ehello', '\u200b', '\ud800', 'x'.repeat(501), {}, 1, null])
        denied(() => f.send('a', 'x', text), 'invalid_text', 400);
    for (const key of [undefined, '', null, ' '.repeat(8), 'x'.repeat(129), 'a\nb', 0, {}])
        denied(() => f.send('a', key, 'ok'), 'invalid_client_id', 400);
    for (const invalid of [null, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', {}, []]) {
        denied(() => f.read('a', 'hall', {limit:invalid}), 'invalid_page', 400);
        denied(() => f.read('a', 'hall', {before:invalid}), 'invalid_page', 400);
        denied(() => f.call('a', 'chat.read', {messageId:invalid}), 'invalid_message', 400);
        denied(() => f.call('a', 'chat.mute', {muted:invalid}), 'invalid_mute', 400);
        if (invalid !== null) denied(() => f.send('a', 'x', 'ok', 'hall', {replyTo:invalid}), 'invalid_reply', 400);
    }
    denied(() => f.read('a', 'hall', {limit:101}), 'invalid_page', 400);
    const text = '🙂'.repeat(500);
    const sent = f.call('a', 'chat.send', {text,clientId:'x', author: bob, createdAt:1, channelId:room});
    assert.deepEqual(sent.message.author, alice);
    assert.equal(sent.message.text, text);
    assert.equal(sent.message.channel, 'hall');
    assert.equal(sent.message.createdAt, f.time);
    const plain = f.send('a', 'safe', '  小陈\r\n“好” <b>ok</b>  ');
    assert.equal(plain.message.text, '小陈\n“好” <b>ok</b>');
});

test('write failures never leave partial social changes or commit the caller’s transaction', t => {
    const f = fixture(t);
    f.friend('a', 'b');
    f.db.exec(`CREATE TRIGGER block_failure BEFORE INSERT ON social_blocks
        BEGIN SELECT RAISE(ABORT, 'storage error'); END;`);
    assert.throws(() => f.call('a', 'user.block', {userId:'b'}), /storage error/);
    assert.deepEqual(f.find('a').friends, [bob]);
    assert.equal(f.db.isTransaction, false);
    f.db.exec('BEGIN IMMEDIATE');
    f.send('a', '1', '草稿', 'dm:b');
    assert.throws(() => f.call('a', 'user.block', {userId:'b'}), /storage error/);
    assert.deepEqual(f.find('a').friends, [bob]);
    assert.equal(f.db.isTransaction, true);
    assert.equal(f.read('b', 'dm:a').messages.length, 1);
    f.db.exec('ROLLBACK');
    assert.equal(f.read('b', 'dm:a').messages.length, 0);
});

test('pending requests and reports are bounded and duplicate retries still succeed at the limit', t => {
    const f = fixture(t);
    for (let i = 0; i < 101; i++) {
        const id = 'guest_' + i;
        f.db.prepare('INSERT INTO users(id, name, created_at) VALUES (?, ?, ?)').run(id, id, f.time);
        if (i < 100) f.call('a', 'friend.request', {userId:id});
    }
    denied(() => f.call('a', 'friend.request', {userId:'guest_100'}), 'social_limit', 429);
    assert.equal(f.call('a', 'friend.request', {userId:'guest_0'}).relationship, 'outgoing');
    f.call('guest_0', 'friend.reject', {userId:'a'});
    f.call('a', 'friend.request', {userId:'guest_100'});
    assert.equal(f.find('a').outgoing.length, 100);
    const report = messageId => f.call('b', 'chat.report', {messageId, reason:'spam'});
    for (let i = 0; i < 51; i++) {
        const {message} = f.send('a', 'msg_' + i, 'message');
        if (i < 50) report(message.id);
    }
    denied(() => report(51), 'social_limit', 429);
    assert.deepEqual(report(1), {reported:true});
    f.time += 86400000;
    assert.deepEqual(report(51), {reported:true});
    assert.equal(f.social.reports({limit:100}).length, 51);
});
