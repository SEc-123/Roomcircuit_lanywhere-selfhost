'use strict';
// SPDX-License-Identifier: GPL-2.0-only

const DAY = 86400000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHANNEL = /^(room|event|dm):([A-Za-z0-9_-]{1,128})$/;

function fail(status, code, message) {
    throw Object.assign(new Error(message), {status, code});
}

function validId(value) {
    return typeof value === 'string' && ID.test(value);
}

function positive(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function page({before = Number.MAX_SAFE_INTEGER, limit = 40}) {
    if (!positive(before) || !positive(limit) || limit > 100)
        fail(400, 'invalid_page', '分页参数无效。');
    return {before, limit};
}

function plain(value, max, code) {
    if (typeof value === 'string' && value.length <= 2 * max && value.isWellFormed()) {
        const text = value.replace(/\r\n?/g, '\n').trim();
        if ([...text].length <= max && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text) &&
            (!text || /[^\s\p{Default_Ignorable_Code_Point}]/u.test(text))) return text;
    }
    fail(400, code, '内容过长或含有无效字符。');
}

function createSocial({
    db, getUser, findUser, canChat = () => false, canShare = () => false, listChannels = () => [],
    now = Date.now, retentionMs = 30 * DAY, reportRetentionMs = 90 * DAY,
    maxPerChannel = 2000, maxMessages = 100000,
}) {
    if (![retentionMs, reportRetentionMs, maxPerChannel, maxMessages].every(positive))
        throw new RangeError('Invalid chat retention policy');

    // A new friendship gets a fresh private thread, even when the same pair reconnects.
    db.exec(`
        CREATE TABLE IF NOT EXISTS social_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            lo TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            hi TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            sender TEXT NOT NULL CHECK (sender IN (lo, hi)),
            requested_at INTEGER NOT NULL,
            accepted_at INTEGER,
            CHECK (lo < hi),
            UNIQUE (lo, hi)
        );
        CREATE INDEX IF NOT EXISTS social_links_hi ON social_links(hi);
        CREATE TABLE IF NOT EXISTS social_blocks (
            owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            target TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            CHECK (owner <> target),
            PRIMARY KEY (owner, target)
        );
        CREATE INDEX IF NOT EXISTS social_blocks_target ON social_blocks(target, owner);
        CREATE TABLE IF NOT EXISTS social_state (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            channel TEXT NOT NULL,
            read_through INTEGER NOT NULL DEFAULT 0,
            muted INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, channel)
        );
        CREATE INDEX IF NOT EXISTS social_state_age ON social_state(updated_at);
        CREATE INDEX IF NOT EXISTS social_state_channel ON social_state(channel, updated_at DESC);
        CREATE TRIGGER IF NOT EXISTS social_remove_dm_state AFTER DELETE ON social_links
        BEGIN
            DELETE FROM social_state WHERE channel = 'dm:' || OLD.id;
        END;
        CREATE TABLE IF NOT EXISTS social_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel TEXT NOT NULL,
            author TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            client_id TEXT NOT NULL,
            body TEXT NOT NULL,
            card_kind TEXT CHECK (card_kind IN ('room','event')),
            card_id TEXT,
            reply_to INTEGER,
            created_at INTEGER NOT NULL,
            recalled_at INTEGER,
            UNIQUE (author, client_id)
        );
        CREATE INDEX IF NOT EXISTS social_messages_channel ON social_messages(channel, id);
        CREATE INDEX IF NOT EXISTS social_unread ON social_messages(channel, author, id, created_at)
            WHERE recalled_at IS NULL;
        CREATE INDEX IF NOT EXISTS social_messages_age ON social_messages(created_at);
        CREATE TABLE IF NOT EXISTS social_reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id INTEGER NOT NULL,
            reporter TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            author TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            body TEXT NOT NULL,
            reason TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            UNIQUE (reporter, message_id)
        );
        CREATE INDEX IF NOT EXISTS social_reports_age ON social_reports(created_at);
        CREATE INDEX IF NOT EXISTS social_reports_message ON social_reports(message_id);
        CREATE INDEX IF NOT EXISTS social_reports_author ON social_reports(author);
    `);

    const statements = new Map();
    function sql(query) {
        if (!statements.has(query)) statements.set(query, db.prepare(query));
        return statements.get(query);
    }

    // Membership checks, idempotency, and writes share one snapshot, including when
    // invoked inside an outer service transaction. No asynchronous work crosses it.
    function transaction(fn) {
        const nested = db.isTransaction;
        db.exec(nested ? 'SAVEPOINT social' : 'BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec(nested ? 'RELEASE social' : 'COMMIT');
            return result;
        } catch (error) {
            if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO social; RELEASE social' : 'ROLLBACK');
            throw error;
        }
    }

    function user(id) {
        const record = validId(id) && getUser(id);
        return record && record.id === id && typeof record.name === 'string'
            ? {id, name: record.name, guest: Boolean(record.guest)} : null;
    }

    function actor(id) {
        if (!user(id)) fail(401, 'authentication_required', '请刷新后重试。');
    }

    function isBlocked(a, b) {
        return Boolean(sql(`SELECT 1 FROM social_blocks
            WHERE (owner = ? AND target = ?) OR (owner = ? AND target = ?)`).get(a, b, b, a));
    }

    function link(a, b) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        return sql('SELECT * FROM social_links WHERE lo = ? AND hi = ?').get(lo, hi);
    }

    function lookup(id, name) {
        if (typeof name !== 'string' || !name.trim() || name.length > 128 || /\p{Cc}/u.test(name))
            fail(400, 'invalid_name', '请输入完整昵称。');
        name = name.normalize('NFKC').trim();
        const found = findUser ? findUser(name) : sql('SELECT id FROM users WHERE name = ?').get(name);
        const peer = found && user(found.id);
        if (!peer || isBlocked(id, peer.id)) fail(404, 'user_not_found', '未找到用户。');
        if (peer.id === id) fail(400, 'invalid_user', '不能添加自己。');
        return {user: peer};
    }

    function relationship(id, action, userId, time) {
        if (!validId(userId) || id === userId) fail(400, 'invalid_user', '用户无效。');
        if (!user(userId)) fail(404, 'user_not_found', '未找到用户。');
        const row = link(id, userId);
        const result = (relationship, changed = true) => ({userId, relationship, changed});
        const remove = () => {
            if (row) sql('DELETE FROM social_links WHERE id = ?').run(row.id);
        };
        if (action === 'user.block') {
            remove();
            const {changes} = sql('INSERT OR IGNORE INTO social_blocks(owner, target, created_at) VALUES (?, ?, ?)')
                .run(id, userId, time);
            return result('blocked', changes > 0);
        }
        if (action === 'user.unblock') {
            const {changes} = sql('DELETE FROM social_blocks WHERE owner = ? AND target = ?').run(id, userId);
            if (!row) return result('none', changes > 0);
            return result(row.accepted_at !== null ? 'friend' : row.sender === id ? 'outgoing' : 'incoming', false);
        }
        if (isBlocked(id, userId)) fail(403, 'blocked', '暂时无法操作该用户。');
        if (action === 'friend.remove') {
            remove();
            return result('none', Boolean(row));
        }
        if (action === 'friend.request') {
            if (row) {
                if (row.accepted_at !== null) return result('friend', false);
                if (row.sender === id) return result('outgoing', false);
                fail(409, 'incoming_request', '对方已申请添加你，请在好友申请中处理。');
            }
            const [lo, hi] = id < userId ? [id, userId] : [userId, id];
            const pending = sql(`SELECT count(*) AS n, count(*) FILTER (WHERE sender = ?) AS outgoing
                FROM social_links WHERE (lo = ? OR hi = ?) AND accepted_at IS NULL`);
            if (pending.get(id, id, id).outgoing >= 100 || pending.get(userId, userId, userId).n >= 500)
                fail(429, 'social_limit', '待处理的好友申请过多，请稍后重试。');
            sql('INSERT INTO social_links(lo, hi, sender, requested_at) VALUES (?, ?, ?, ?)').run(lo, hi, id, time);
            return result('outgoing');
        }
        if (action === 'friend.accept' && row && row.accepted_at !== null) return result('friend', false);
        if (!row || row.sender === id || row.accepted_at !== null)
            fail(404, 'request_not_found', '好友申请已失效。');
        if (action === 'friend.accept') {
            const accepted = sql(`SELECT count(*) AS n FROM social_links
                WHERE (lo = ? OR hi = ?) AND accepted_at IS NOT NULL`);
            if (accepted.get(id, id).n >= 500 || accepted.get(userId, userId).n >= 500)
                fail(429, 'social_limit', '好友数量已达上限。');
            sql('UPDATE social_links SET accepted_at = ? WHERE id = ?').run(time, row.id);
            return result('friend');
        }
        remove();
        return result('none');
    }

    function channelFor(id, channel) {
        if (channel === 'hall') return {id, channel, key: channel, peer: null};
        const match = typeof channel === 'string' && CHANNEL.exec(channel);
        if (!match) fail(400, 'invalid_channel', '会话无效。');
        const [, kind, target] = match;
        if (kind === 'dm') {
            const row = link(id, target);
            if (row && row.accepted_at !== null && !isBlocked(id, target) && user(target))
                return {id, channel, key: 'dm:' + row.id, peer: target};
        } else if (canChat(id, kind, target) === true) {
            return {id, channel, key: channel, peer: null};
        }
        fail(403, 'channel_forbidden', '会话已结束或你无法访问。');
    }

    function optionalChannel(id, channel) {
        try {
            return user(id) ? channelFor(id, channel) : null;
        } catch (error) {
            if (error.code === 'invalid_channel' || error.code === 'channel_forbidden') return null;
            throw error;
        }
    }

    function canView(id, channel) {
        return Boolean(optionalChannel(id, channel));
    }

    function state({id, key}) {
        const row = sql('SELECT read_through, muted FROM social_state WHERE user_id = ? AND channel = ?').get(id, key);
        return {readThrough: row?.read_through ?? 0, muted: Boolean(row?.muted)};
    }

    function delivery(viewerId, actorId, actorChannel) {
        const source = optionalChannel(actorId, actorChannel);
        if (!source || !validId(viewerId) || isBlocked(viewerId, actorId)) return null;
        if (source.peer && viewerId !== source.peer && viewerId !== actorId) return null;
        const channel = source.peer === viewerId ? 'dm:' + actorId : actorChannel;
        const target = viewerId === actorId ? source : optionalChannel(viewerId, channel);
        return target ? {channel, muted: state(target).muted} : null;
    }

    function updateState({id, key}, time, read = 0, muted = null) {
        sql(`INSERT INTO social_state(user_id, channel, updated_at, read_through, muted)
            VALUES (?, ?, ?, ?, coalesce(?, 0))
            ON CONFLICT(user_id, channel) DO UPDATE SET
                updated_at = excluded.updated_at,
                read_through = max(read_through, excluded.read_through),
                muted = coalesce(?, muted)`).run(id, key, time, read, muted, muted);
    }

    // All history, reply references, previews, reports, translation and unread
    // calculations use the same bilateral visibility filter before pagination.
    const visible = alias => `${alias}.channel = :channel AND ${alias}.created_at > :cutoff
        AND NOT EXISTS (SELECT 1 FROM social_blocks b WHERE
            (b.owner = :viewer AND b.target = ${alias}.author) OR
            (b.owner = ${alias}.author AND b.target = :viewer))`;
    const projection = `SELECT m.*, (
        SELECT p.id FROM social_messages p WHERE p.id = m.reply_to AND p.recalled_at IS NULL AND ${visible('p')}
        ) AS visible_reply FROM social_messages m WHERE ${visible('m')}`;
    const scope = (ctx, time) => ({viewer: ctx.id, channel: ctx.key, cutoff: time - retentionMs});

    function message({channel}, row) {
        return {
            id: row.id, channel, author: user(row.author), text: row.body,
            card: row.card_kind ? {kind: row.card_kind, id: row.card_id} : null,
            replyTo: row.visible_reply, createdAt: row.created_at, recalledAt: row.recalled_at,
        };
    }

    function fetchMessage(ctx, messageId, time) {
        if (!positive(messageId)) fail(400, 'invalid_message', '消息编号无效。');
        const row = sql(projection + ' AND m.id = :id').get({...scope(ctx, time), id: messageId});
        if (!row) fail(404, 'message_not_found', '找不到消息。');
        return message(ctx, row);
    }

    function getMessage(id, channel = 'hall', messageId) {
        actor(id);
        return fetchMessage(channelFor(id, channel), messageId, now());
    }

    function summary(ctx, time) {
        const {readThrough, muted} = state(ctx);
        // A DM's sole possible sender is the already-authorized peer. Use the
        // covering index instead of checking the same block for every message.
        const {unread} = ctx.peer
            ? sql(`SELECT count(*) AS unread FROM social_messages WHERE channel = ? AND author = ?
                AND id > ? AND created_at > ? AND recalled_at IS NULL`)
                .get(ctx.key, ctx.peer, readThrough, time - retentionMs)
            : sql(`SELECT count(*) AS unread FROM social_messages m
                WHERE m.id > :read AND m.author <> :viewer AND m.recalled_at IS NULL AND ${visible('m')}`)
                .get({...scope(ctx, time), read: readThrough});
        return {channel: ctx.channel, unread, readThrough, muted};
    }

    function history(ctx, payload, time) {
        const {before, limit} = page(payload);
        if (!ctx.peer && ctx.channel !== 'hall') updateState(ctx, time);
        const rows = sql(projection + ' AND m.id < :before ORDER BY m.id DESC LIMIT :limit')
            .all({...scope(ctx, time), before, limit: limit + 1});
        const hasMore = rows.length > limit;
        if (hasMore) rows.pop();
        const messages = rows.reverse().map(row => message(ctx, row));
        return {...summary(ctx, time), messages, hasMore, nextBefore: hasMore ? messages[0].id : null};
    }

    function list(id, time) {
        const friends = [], incoming = [], outgoing = [];
        const blocked = sql('SELECT target FROM social_blocks WHERE owner = ? ORDER BY created_at DESC, target')
            .all(id).map(row => user(row.target)).filter(Boolean);
        const channels = new Set(['hall']);
        const conversations = [];
        function preview(ctx, peer) {
            const last = sql(projection + ' ORDER BY m.id DESC LIMIT 1').get(scope(ctx, time));
            conversations.push({...summary(ctx, time), peer, lastMessage: last ? message(ctx, last) : null});
        }
        // Fetch only unblocked links. The row provides both the authorized
        // counterpart and private thread key for the rest of this transaction.
        const rows = sql(`SELECT * FROM social_links l WHERE (lo = :viewer OR hi = :viewer)
            AND NOT EXISTS (SELECT 1 FROM social_blocks b WHERE
                (b.owner = l.lo AND b.target = l.hi) OR (b.owner = l.hi AND b.target = l.lo))
            ORDER BY coalesce(accepted_at, requested_at) DESC, id DESC`).all({viewer: id});
        for (const row of rows) {
            const other = row.lo === id ? row.hi : row.lo;
            const peer = user(other);
            if (!peer) continue;
            if (row.accepted_at !== null) {
                friends.push(peer);
                preview({id, channel: 'dm:' + other, key: 'dm:' + row.id, peer: other}, peer);
            } else if (row.sender === id) outgoing.push(peer);
            else incoming.push(peer);
        }
        for (const {channel} of sql(`SELECT channel FROM social_state
            WHERE user_id = ? AND (channel LIKE 'room:%' OR channel LIKE 'event:%')`).all(id)) channels.add(channel);
        for (const channel of listChannels(id)) {
            if (typeof channel === 'string' && (channel.startsWith('room:') || channel.startsWith('event:')))
                channels.add(channel);
        }
        for (const channel of channels) {
            const ctx = optionalChannel(id, channel);
            if (ctx) preview(ctx, null);
        }
        conversations.sort((a, b) => Number(b.channel === 'hall') - Number(a.channel === 'hall') ||
            (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0));
        return {friends, incoming, outgoing, blocked, conversations};
    }

    function cardData(card) {
        if (card == null) return null;
        if (!['room', 'event'].includes(card.kind) || !validId(card.id) ||
            Object.keys(card).some(key => key !== 'kind' && key !== 'id'))
            fail(400, 'invalid_card', '邀请内容无效。');
        return {kind: card.kind, id: card.id};
    }

    function change(ctx, msg, duplicate) {
        return {message: msg, recipientId: ctx.peer, duplicate};
    }

    function send(ctx, {clientId, text = '', card, replyTo = null}, time) {
        if (!validId(clientId)) fail(400, 'invalid_client_id', '消息标识无效。');
        text = plain(text, 500, 'invalid_text');
        card = cardData(card);
        if (!text && !card) fail(400, 'invalid_text', '请输入消息。');
        if (replyTo !== null && !positive(replyTo)) fail(400, 'invalid_reply', '回复目标无效。');

        expire(time);
        const old = sql('SELECT * FROM social_messages WHERE author = ? AND client_id = ?').get(ctx.id, clientId);
        if (old) {
            if (old.channel !== ctx.key || (old.recalled_at === null && (old.body !== text ||
                old.reply_to !== replyTo || old.card_kind !== (card?.kind ?? null) || old.card_id !== (card?.id ?? null))))
                fail(409, 'client_id_conflict', '消息标识已使用。');
            return change(ctx, fetchMessage(ctx, old.id, time), true);
        }
        if (card && canShare(ctx.id, card.kind, card.id, ctx.peer) !== true)
            fail(409, 'card_unavailable', '邀请已失效或无法分享。');
        if (replyTo !== null && fetchMessage(ctx, replyTo, time).recalledAt !== null)
            fail(409, 'message_recalled', '原消息已撤回。');

        const {lastInsertRowid} = sql(`INSERT INTO social_messages
            (channel, author, client_id, body, card_kind, card_id, reply_to, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(ctx.key, ctx.id, clientId, text, card?.kind ?? null, card?.id ?? null, replyTo, time);
        if (!ctx.peer && ctx.channel !== 'hall') updateState(ctx, time);
        trimChannel(ctx.key);
        trimTotal();
        return change(ctx, fetchMessage(ctx, lastInsertRowid, time), false);
    }

    function redact(messageId, time) {
        sql(`UPDATE social_messages SET body = '', card_kind = NULL, card_id = NULL,
            reply_to = NULL, recalled_at = ? WHERE id = ? AND recalled_at IS NULL`).run(time, messageId);
    }

    function recall(ctx, messageId, time) {
        const current = fetchMessage(ctx, messageId, time);
        if (current.author.id !== ctx.id) fail(403, 'not_author', '只能撤回自己的消息。');
        if (current.recalledAt !== null) return change(ctx, current, true);
        redact(messageId, time);
        return change(ctx, fetchMessage(ctx, messageId, time), false);
    }

    // Snapshot only the reported text. Do not store location, channel membership,
    // browser data, invitation details, or any unrelated conversation content.
    function report(ctx, {messageId, reason}, time) {
        const current = fetchMessage(ctx, messageId, time);
        if (current.author.id === ctx.id) fail(403, 'cannot_report_own', '不能举报自己的消息。');
        if (current.recalledAt !== null) fail(409, 'message_recalled', '原消息已撤回。');
        reason = plain(reason, 200, 'invalid_reason');
        if (!reason) fail(400, 'invalid_reason', '请输入举报原因。');
        expire(time);
        if (!sql('SELECT 1 FROM social_reports WHERE reporter = ? AND message_id = ?').get(ctx.id, messageId)) {
            const count = sql('SELECT count(*) AS n FROM social_reports WHERE reporter = ? AND created_at > ?');
            if (count.get(ctx.id, time - DAY).n >= 50 || sql('SELECT count(*) AS n FROM social_reports').get().n >= 50000)
                fail(429, 'social_limit', '举报过多，请稍后再试。');
            sql(`INSERT INTO social_reports(message_id, reporter, author, body, reason, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`).run(messageId, ctx.id, current.author.id, current.text, reason, time);
        }
        return {reported: true};
    }

    // Trusted local operators only. Deliberately absent from execute().
    function reports(options = {}) {
        const {before, limit} = page(options);
        return sql(`SELECT id, message_id AS messageId, reporter, author, body AS text, reason, created_at AS createdAt
            FROM social_reports WHERE status = 'pending' AND created_at > ? AND id < ? ORDER BY id DESC LIMIT ?`)
            .all(now() - reportRetentionMs, before, limit).map(row => ({...row}));
    }

    function moderate(reportId, decision) {
        if (!positive(reportId) || !['remove', 'dismiss'].includes(decision))
            fail(400, 'invalid_decision', '处理决定无效。');
        return transaction(() => {
            const time = now();
            const row = sql(`SELECT message_id FROM social_reports
                WHERE id = ? AND status = 'pending' AND created_at > ?`).get(reportId, time - reportRetentionMs);
            if (!row) fail(404, 'report_not_found', '找不到待处理的举报。');
            if (decision === 'remove') {
                redact(row.message_id, time);
                sql(`UPDATE social_reports SET status = 'removed', body = '', reason = ''
                    WHERE message_id = ?`).run(row.message_id);
            } else {
                sql(`UPDATE social_reports SET status = 'dismissed', body = '', reason = ''
                    WHERE id = ?`).run(reportId);
            }
            return {messageId: row.message_id, decision};
        });
    }

    function expire(time) {
        sql('DELETE FROM social_messages WHERE created_at <= ?').run(time - retentionMs);
        sql('DELETE FROM social_reports WHERE created_at <= ?').run(time - reportRetentionMs);
        sql(`DELETE FROM social_state WHERE updated_at <= ? AND
            (channel LIKE 'room:%' OR channel LIKE 'event:%')`).run(time - retentionMs);
    }

    function trimChannel(key) {
        sql(`DELETE FROM social_messages WHERE channel = ? AND id <=
            (SELECT id FROM social_messages WHERE channel = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`)
            .run(key, key, maxPerChannel);
    }

    function trimTotal() {
        const excess = sql('SELECT count(*) AS n FROM social_messages').get().n - maxMessages;
        if (excess > 0) sql(`DELETE FROM social_messages WHERE id IN
            (SELECT id FROM social_messages ORDER BY id LIMIT ?)`).run(excess);
    }

    function prune() {
        transaction(() => {
            expire(now());
            trimTotal();
            for (const {channel} of sql(`SELECT channel FROM social_messages
                GROUP BY channel HAVING count(*) > ?`).all(maxPerChannel)) trimChannel(channel);
        });
    }

    function execute(id, action, payload = {}) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload))
            fail(400, 'invalid_payload', '请求内容无效。');
        return transaction(() => {
            actor(id);
            const time = now();
            switch (action) {
            case 'social.list': return list(id, time);
            case 'social.find': return lookup(id, payload.name);
            case 'friend.request': case 'friend.accept': case 'friend.reject':
            case 'friend.remove': case 'user.block': case 'user.unblock':
                return relationship(id, action, payload.userId, time);
            case 'chat.list': case 'chat.send': case 'chat.recall':
            case 'chat.read': case 'chat.mute': case 'chat.report':
                break;
            default: fail(400, 'invalid_action', '操作无效。');
            }
            const ctx = channelFor(id, payload.channel === undefined ? 'hall' : payload.channel);
            switch (action) {
            case 'chat.list': return history(ctx, payload, time);
            case 'chat.send': return send(ctx, payload, time);
            case 'chat.recall': return recall(ctx, payload.messageId, time);
            case 'chat.report': return report(ctx, payload, time);
            case 'chat.read':
                fetchMessage(ctx, payload.messageId, time);
                updateState(ctx, time, payload.messageId);
                return summary(ctx, time);
            case 'chat.mute':
                if (typeof payload.muted !== 'boolean') fail(400, 'invalid_mute', '静音设置无效。');
                updateState(ctx, time, 0, Number(payload.muted));
                return summary(ctx, time);
            }
        });
    }

    prune();
    return {execute, canView, getMessage, isBlocked, delivery, prune, reports, moderate};
}

module.exports = {createSocial};
