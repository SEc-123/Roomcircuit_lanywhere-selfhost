// Community views share the shell's session, live feed and navigation.
// User-supplied text is always appended as text nodes.
function el(tag, cls, ...children) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    for (const child of children) if (child != null && child !== false) node.append(child);
    return node;
}

function artwork(html) {
    const span = el('span', 'cc-art');
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = html; // Only the shell's icon() and art() produce markup.
    return span;
}

const icon = (ctx, name, size = 20) => artwork(ctx.icon(name, size));
const label = text => el('span', 'cc-label', text);
const note = text => el('span', 'cc-note', text);
const blank = text => el('p', 'cc-blank', text);
const dmPath = user => 'chat/dm:' + user.id;
const isMe = (ctx, user) => user.id === ctx.state.me.id;
const count = n => n > 0 && el('span', 'cc-count', n > 99 ? '99+' : n);
const social = ctx => ctx.state.social;

function button(cls, action, ...content) {
    const b = el('button', 'cc-btn ' + cls, ...content);
    b.type = 'button';
    if (action) b.addEventListener('click', action);
    return b;
}

function tool(ctx, name, title, action) {
    const b = button('cc-tool', action, icon(ctx, name, 21));
    b.title = title;
    b.setAttribute('aria-label', title);
    return b;
}

function back(ctx, fallback) {
    return tool(ctx, 'arrow-left', ctx.t('返回', 'Back'), () => ctx.back(fallback));
}

function avatar(user) {
    const name = user.guest ? user.name.slice(-2) : Array.from(user.name)[0]?.toUpperCase();
    const color = Array.from(user.id).reduce((n, c) => (n * 33 + c.charCodeAt(0)) % 5, 0);
    const node = el('span', 'cc-avatar cc-hue' + color, name);
    node.setAttribute('aria-hidden', 'true');
    return node;
}

function errorText(ctx, error) {
    const {t} = ctx;
    const codes = {
        user_not_found: t('未找到该用户，请核对完整用户名', 'No match. Check the exact username.'),
        invalid_name: t('请输入完整用户名', 'Enter the exact username.'),
        invalid_user: t('无法添加此用户', 'You can’t add this user.'),
        blocked: t('无法与此用户互动', 'You can’t interact with this user.'),
        request_not_found: t('好友申请已失效', 'This request is no longer available.'),
        incoming_request: t('对方已发来申请，请在好友页处理', 'Check your incoming friend requests.'),
        channel_forbidden: t('当前无法访问此会话', 'This conversation is unavailable.'),
        invalid_channel: t('会话不存在', 'Conversation not found.'),
        invalid_text: t('消息限 1 至 500 个字', 'Use 1 to 500 characters.'),
        invalid_reason: t('举报理由限 1 至 200 个字', 'Use 1 to 200 characters.'),
        invalid_reply: t('无法回复这条消息', 'You can no longer reply to this message.'),
        message_not_found: t('消息已失效', 'This message is unavailable.'),
        message_recalled: t('消息已撤回', 'This message was recalled.'),
        card_unavailable: t('当前无法分享此邀请', 'This invite can’t be shared.'),
        social_limit: t('已达到操作上限，请稍后再试', 'Limit reached. Try again later.')
    };
    if (codes[error?.code]) return codes[error.code];
    if (error?.status === 429) return t('操作太快，请稍后再试', 'Too many requests. Try again later.');
    if (error?.status === 401) return t('身份已失效，请刷新页面', 'Session expired. Reload the page.');
    return t('操作未完成，请重试', 'Couldn’t complete this action. Try again.');
}

function refreshSocial(ctx) {
    Promise.resolve(ctx.refreshSocial()).catch(() => {
        if (ctx.el.isConnected) ctx.toast(ctx.t('消息同步失败', 'Couldn’t refresh messages.'));
    });
}

// Never put drafts, message bodies or pending IDs in storage. A retry after
// a lost response must reuse the original ID, even if the sheet was closed.
const pending = new Map();
async function send(ctx, payload) {
    const key = JSON.stringify([ctx.state.me.id, payload]);
    if (!pending.has(key)) {
        if (pending.size >= 32) pending.delete(pending.keys().next().value);
        pending.set(key, {clientId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')});
    }
    const attempt = pending.get(key);
    if (!attempt.promise) {
        attempt.promise = ctx.api('chat.send', {...payload, clientId: attempt.clientId})
            .then(result => { pending.delete(key); return result; })
            .catch(error => {
                delete attempt.promise;
                if (error.status === 401 || error.status === 403 || error.code === 'client_id_conflict') pending.delete(key);
                throw error;
            });
    }
    return attempt.promise;
}

function sheet(ctx, heading, ...content) {
    ctx.el.querySelector('dialog.cc-sheet[open]')?.close();
    const dialog = el('dialog', 'cc-sheet');
    const close = () => dialog.close();
    const error = el('p', 'cc-error');
    error.setAttribute('role', 'alert');
    const title = el('h2', '', heading);
    dialog.setAttribute('aria-label', title.textContent);
    const head = el('div', 'cc-bar', title, tool(ctx, 'x', ctx.t('关闭', 'Close'), close));
    const body = el('div', 'cc-sheet-body', ...content);
    dialog.append(head, body, error);
    dialog.addEventListener('click', e => {
        const box = dialog.getBoundingClientRect();
        if (e.target === dialog && (e.clientY < box.top || e.clientY > box.bottom ||
            e.clientX < box.left || e.clientX > box.right)) close();
    });
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    ctx.el.append(dialog);
    dialog.showModal();
    const row = (name, title, onClick, cls = '') => {
        const item = button('cc-menu ' + cls, onClick, name && icon(ctx, name), title);
        body.append(item);
        return item;
    };
    async function submit(work) {
        if (body.inert) return;
        body.inert = true;
        error.textContent = '';
        try {
            await work();
            close();
        } catch (e) {
            if (dialog.open) error.textContent = errorText(ctx, e);
        } finally {
            body.inert = false;
        }
    }
    return {dialog, body, row, close, submit};
}

function resolve(ctx, card) {
    if (!card) return null;
    const pool = card.kind === 'room' ? ctx.state.rooms : ctx.state.events;
    return pool.find(obj => String(obj.id) === card.id);
}

function groupCard(channel) {
    const [kind, id] = channel.split(':');
    if (kind === 'room' || kind === 'event') return {kind, id};
    return null;
}

function kindName(ctx, kind) {
    return kind === 'room' ? ctx.t('房间', 'Room') : ctx.t('约局', 'Plan');
}

function contextLabel(ctx, card, obj) {
    const detail = card.kind === 'room' ? [ctx.t(obj.nodeZh, obj.nodeEn), obj.players + '/' + obj.max]
        : [ctx.date(obj.starts)];
    return [kindName(ctx, card.kind), ...detail].filter(Boolean).join(' · ');
}

function visit(ctx, card) {
    if (resolve(ctx, card)) ctx.go(card.kind + '/' + card.id);
    else ctx.toast(ctx.t('已结束', 'Ended'));
}

function gameRow(ctx, card, action) {
    const obj = resolve(ctx, card);
    const room = card.kind === 'room';
    const title = kindName(ctx, card.kind);
    if (!obj) {
        return el('div', 'cc-card cc-ended', icon(ctx, room ? 'gamepad-2' : 'calendar-days'),
            title + ctx.t('已结束', ' ended'));
    }
    const text = el('span', 'cc-main', label(ctx.gameName(obj)), note(contextLabel(ctx, card, obj)));
    const art = artwork(ctx.art(obj));
    return action ? button('cc-card', action, art, text, icon(ctx, 'chevron-right', 16))
        : el('div', 'cc-card', art, text);
}

function selectCard(ctx, select) {
    const {t, state} = ctx;
    const {row, body, close} = sheet(ctx, t('分享邀请', 'Share an invite'));
    const rooms = state.rooms.filter(room => room.joinable);
    const events = state.events;
    if (!rooms.length && !events.length) {
        body.append(blank(t('暂无可分享的房间或约局', 'No rooms or plans to share.')));
        row('calendar-days', t('发起约局', 'Create a plan'), () => { close(); ctx.go('plan/new'); });
    }
    for (const [kind, items] of [['room', rooms], ['event', events]]) {
        if (!items.length) continue;
        body.append(el('h3', '', kindName(ctx, kind)));
        for (const obj of items) {
            const card = {kind, id: String(obj.id)};
            body.append(gameRow(ctx, card, () => { close(); select(card); }));
        }
    }
}

function confirmInvite(ctx, user, card) {
    const {t} = ctx;
    const {row, submit} = sheet(ctx, user.name, gameRow(ctx, card));
    if (!resolve(ctx, card)) return;
    row('send', t('发送邀请', 'Send invite'), () => submit(async () => {
        await send(ctx, {channel: 'dm:' + user.id, card});
        refreshSocial(ctx);
        if (ctx.el.isConnected) ctx.toast(t('邀请已发送', 'Invite sent'));
    }), 'cc-primary');
}

export function inviteFriend(ctx, card) {
    const {t} = ctx;
    const {row, body, close} = sheet(ctx, t('邀请好友', 'Invite a friend'), gameRow(ctx, card));
    if (!resolve(ctx, card)) return;
    if (!social(ctx).friends.length) {
        row('user-plus', t('添加好友', 'Add a friend'), () => { close(); ctx.go('friends'); });
        return;
    }
    for (const user of social(ctx).friends) {
        body.append(button('cc-person', () => confirmInvite(ctx, user, card),
            avatar(user), label(user.name), icon(ctx, 'chevron-right', 18)));
    }
}

function relationship(ctx, user) {
    return ['blocked', 'friends', 'incoming', 'outgoing'].find(key =>
        social(ctx)[key].some(item => item.id === user.id));
}

async function changeFriend(ctx, user, action) {
    const {t} = ctx;
    const feedback = {
        'friend.request': t('已发送好友申请', 'Request sent'),
        'friend.accept': t('已添加好友', 'Friend added'),
        'friend.reject': t('已拒绝申请', 'Request declined'),
        'friend.remove': t('已移除', 'Removed'),
        'user.block': t('已屏蔽', 'Blocked'),
        'user.unblock': t('已取消屏蔽', 'Unblocked')
    };
    try {
        await ctx.api(action, {userId: user.id});
        if (ctx.el.isConnected) ctx.toast(feedback[action]);
    } finally {
        refreshSocial(ctx);
    }
}

function confirmFriendChange(ctx, user, action) {
    const {t} = ctx;
    const block = action === 'user.block';
    const text = block ? t('屏蔽后将解除好友关系，双方不再看到彼此的消息。', 'Blocking ends the friendship and hides messages in both directions.')
        : t('移除后将无法继续私聊。', 'Removing this friend ends your private chat.');
    const {row, submit} = sheet(ctx, user.name, el('p', 'cc-copy', text));
    row(block ? 'ban' : 'user-round-minus', block ? t('确认屏蔽', 'Block') : t('确认移除', 'Remove friend'),
        () => submit(() => changeFriend(ctx, user, action)), 'cc-danger');
}

export function openUser(ctx, user, mention) {
    const {t} = ctx;
    if (isMe(ctx, user)) return ctx.go('account');
    const {row, submit, close} = sheet(ctx, el('span', 'cc-person', avatar(user), user.name));
    const change = action => () => submit(() => changeFriend(ctx, user, action));
    const status = relationship(ctx, user);
    if (status === 'blocked') {
        row('ban', t('取消屏蔽', 'Unblock'), change('user.unblock'));
        return;
    }
    if (mention) row('at-sign', t('提及', 'Mention'), () => { close(); mention(user); });
    if (status === 'friends') {
        if (ctx.path !== dmPath(user)) {
            row('message-circle', t('发消息', 'Message'), () => { close(); ctx.go(dmPath(user)); });
        }
        row('gamepad-2', t('邀请一起玩', 'Invite to play'), () =>
            selectCard(ctx, card => confirmInvite(ctx, user, card)));
        row('user-round-minus', t('移除好友', 'Remove friend'), () => confirmFriendChange(ctx, user, 'friend.remove'));
    } else if (status === 'incoming') {
        row('check', t('接受申请', 'Accept request'), change('friend.accept'), 'cc-accent');
        row('x', t('拒绝申请', 'Decline request'), change('friend.reject'));
    } else if (status === 'outgoing') {
        row('x', t('撤销好友申请', 'Cancel request'), change('friend.remove'));
    } else {
        row('user-plus', t('添加好友', 'Add friend'), change('friend.request'), 'cc-accent');
    }
    row('ban', t('屏蔽', 'Block'), () => confirmFriendChange(ctx, user, 'user.block'), 'cc-danger');
}


function mountFriends(ctx) {
    const {el: root, t} = ctx;
    root.classList.add('cc', 'cc-friends');
    const input = el('input');
    const hint = t('输入完整用户名', 'Exact username');
    Object.assign(input, {type: 'search', name: 'name', placeholder: hint, required: true,
        maxLength: 128, autocomplete: 'off', spellcheck: false});
    input.setAttribute('aria-label', hint);
    input.setAttribute('autocapitalize', 'none');
    const find = button('cc-chip cc-primary', null, t('查找', 'Find'));
    find.type = 'submit';
    const form = el('form', 'cc-search', icon(ctx, 'search', 18), input, find);
    const lists = el('div', 'cc-lists');
    const result = el('div', 'cc-result');
    result.setAttribute('aria-live', 'polite');
    root.append(el('div', 'cc-bar', back(ctx, 'messages'), el('h1', '', t('好友', 'Friends'))),
        form, result, lists);

    let found;
    let query = 0;
    function person(user) {
        const name = button('cc-person', () => openUser(ctx, user), avatar(user), label(user.name));
        const row = el('div', 'cc-row', name);
        function change(action, caption, primary = false) {
            row.append(button('cc-chip' + (primary ? ' cc-primary' : ''), async () => {
                row.inert = true;
                try { await changeFriend(ctx, user, action); }
                catch (err) { ctx.toast(errorText(ctx, err)); }
                finally { row.inert = false; }
            }, caption));
        }
        if (isMe(ctx, user)) {
            row.append(note(t('我', 'You')));
        } else {
            switch (relationship(ctx, user)) {
                case 'friends':
                    row.append(tool(ctx, 'message-circle', t('发消息', 'Message') + ' · ' + user.name,
                        () => ctx.go(dmPath(user))));
                    break;
                case 'incoming':
                    change('friend.reject', t('拒绝', 'Decline'));
                    change('friend.accept', t('接受', 'Accept'), true);
                    break;
                case 'outgoing': change('friend.remove', t('撤销申请', 'Cancel request')); break;
                case 'blocked': change('user.unblock', t('取消屏蔽', 'Unblock')); break;
                default: change('friend.request', t('添加好友', 'Add friend'), true);
            }
        }
        return row;
    }

    function update() {
        if (found) result.replaceChildren(person(found));
        const expanded = lists.querySelector('details')?.open;
        const data = social(ctx);
        lists.replaceChildren();
        for (const [key, title] of [['incoming', t('好友申请', 'Requests')], ['friends', t('我的好友', 'My friends')],
            ['outgoing', t('已发出', 'Sent requests')], ['blocked', t('已屏蔽', 'Blocked')]]) {
            if (!data[key].length) {
                if (key === 'friends') lists.append(blank(t('还没有好友', 'No friends yet')));
                continue;
            }
            const blocked = key === 'blocked';
            const section = el(blocked ? 'details' : 'section', 'cc-section',
                el(blocked ? 'summary' : 'h2', '', title + ' · ' + data[key].length),
                ...data[key].map(person));
            if (blocked) section.open = !!expanded;
            lists.append(section);
        }
    }
    input.addEventListener('input', () => {
        query++;
        find.disabled = false;
        found = null;
        result.replaceChildren();
    });
    form.addEventListener('submit', async e => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) return input.focus();
        const request = ++query;
        found = null;
        find.disabled = true;
        result.replaceChildren(blank(t('正在查找…', 'Searching…')));
        try {
            const {user} = await ctx.api('social.find', {name});
            if (query !== request) return;
            found = user;
            result.replaceChildren(person(user));
            input.blur();
        } catch (err) {
            if (query === request) result.replaceChildren(blank(errorText(ctx, err)));
        } finally {
            if (query === request) find.disabled = false;
        }
    });
    update();
    return {update, destroy() { query++; }};
}

function conversationTitle(ctx, channel, peer) {
    if (channel === 'hall') return ctx.t('公共大厅', 'Public chat');
    if (peer) return peer.name;
    const card = groupCard(channel);
    const obj = resolve(ctx, card);
    return obj ? ctx.gameName(obj) : card ? kindName(ctx, card.kind) : ctx.t('私聊', 'Private chat');
}

function preview(ctx, msg, privateRow = false) {
    if (!msg) return ctx.t('暂无消息', 'No messages yet');
    if (msg.recalledAt != null) return ctx.t('消息已撤回', 'Message recalled');
    const name = isMe(ctx, msg.author) ? ctx.t('我', 'You') : msg.author.name;
    const text = msg.text || (msg.card && '[' + kindName(ctx, msg.card.kind) + ']');
    return privateRow && !isMe(ctx, msg.author) ? text : name + ' · ' + text;
}

function dateLabel(ctx, ms) {
    const date = new Date(ms);
    if (date.toDateString() === new Date().toDateString()) return ctx.t('今天', 'Today');
    const year = date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined;
    return date.toLocaleDateString(ctx.state.lang, {year, month: 'short', day: 'numeric'});
}

function clock(ms) {
    const date = new Date(ms);
    return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
}

function mountMessages(ctx) {
    const {el: root, t} = ctx;
    root.classList.add('cc', 'cc-messages');
    const update = () => {
        const {incoming, conversations} = social(ctx);
        const shortcuts = el('div', 'cc-shortcuts',
            button('cc-shortcut', () => ctx.go('friends'), icon(ctx, 'users'), t('好友', 'Friends'), count(incoming.length)),
            button('cc-shortcut', () => ctx.go('alerts'), icon(ctx, 'bell'), t('通知', 'Alerts'), count(ctx.state.push.unread)));
        const rows = conversations.map(({channel, peer, lastMessage, unread, muted}) => {
            const card = groupCard(channel);
            const obj = resolve(ctx, card);
            const picture = peer ? avatar(peer) : obj ? artwork(ctx.art(obj))
                : el('span', 'cc-avatar', icon(ctx, card ? (card.kind === 'room' ? 'gamepad-2' : 'calendar-days') : 'messages-square'));
            const title = conversationTitle(ctx, channel, peer);
            const summary = !lastMessage && obj ? contextLabel(ctx, card, obj) :
                (card ? kindName(ctx, card.kind) + ' · ' : '') + preview(ctx, lastMessage, !!peer);
            const content = el('span', 'cc-main', label(title), note(summary));
            const stamp = lastMessage?.createdAt;
            const recent = stamp && new Date(stamp).toDateString() === new Date().toDateString();
            const meta = el('span', 'cc-meta', stamp && note(recent ? clock(stamp) : dateLabel(ctx, stamp)),
                el('span', 'cc-badges', muted && icon(ctx, 'bell-off', 15), count(unread)));
            const row = button('cc-conversation' + (muted ? ' cc-muted' : ''), () =>
                ctx.go(channel === 'hall' ? 'chat' : 'chat/' + channel), picture, content, meta);
            row.dataset.channel = channel;
            if (muted) row.setAttribute('aria-label', title + t('，已静音，', ', muted, ') + summary + ' · ' + unread);
            return row;
        });
        root.replaceChildren(el('h1', '', t('消息', 'Messages')), shortcuts, ...rows);
    };
    update();
    return {update, destroy() {}};
}

function reportMessage(ctx, channel, msg) {
    const {t} = ctx;
    const input = el('textarea', 'cc-reason');
    input.required = true;
    input.placeholder = t('举报理由（最多 200 字）', 'Reason for reporting (200 characters max)');
    input.setAttribute('aria-label', t('举报理由', 'Reason for reporting'));
    const confirm = button('cc-menu cc-primary', null, t('提交举报', 'Submit report'));
    confirm.type = 'submit';
    const form = el('form', '', input, confirm);
    const {submit, dialog} = sheet(ctx, t('举报消息', 'Report message'), note(preview(ctx, msg)), form);
    dialog.dataset.messageId = String(msg.id);
    dialog.classList.add('cc-report');
    form.addEventListener('submit', e => {
        e.preventDefault();
        const reason = input.value.trim();
        submit(async () => {
            if (!reason || Array.from(reason).length > 200) throw {code: 'invalid_reason'};
            await ctx.api('chat.report', {channel, messageId: msg.id, reason});
            ctx.toast(t('举报已提交', 'Report submitted'));
        });
    });
    input.focus();
}


function mountThread(ctx) {
    const {state, t, el: root} = ctx;
    const channel = ctx.path === 'chat' ? 'hall' : ctx.path.slice('chat/'.length);
    const current = () => social(ctx).conversations.find(c => c.channel === channel);
    const card = groupCard(channel);
    const isDM = channel.startsWith('dm:');
    const startUser = state.me.id;
    let messages = [];
    let nextBefore;
    let readThrough = 0;
    let openingCursor;
    let selected;
    let attachment;
    let muted = !!current()?.muted;
    let auto = state.autoTranslate;
    let loading = false;
    let reload = false;
    let reading = false;
    let sending = false;
    let pinned = true;
    let active = true;
    let forbidden = false;
    const translations = new Map();
    const findMessage = id => messages.find(m => m.id === id);

    root.classList.add('cc', 'cc-thread');
    const header = el('div', 'cc-bar');
    const log = el('div', 'cc-log', blank(t('加载中…', 'Loading…')));
    log.tabIndex = 0;
    log.setAttribute('role', 'log');
    log.setAttribute('aria-label', t('聊天记录', 'Chat history'));
    const jump = button('cc-jump', bottom, icon(ctx, 'arrow-down', 17), t('最新消息', 'Latest'));
    jump.hidden = true;
    const notice = el('div', 'cc-notice');
    notice.setAttribute('role', 'status');
    const draft = el('div', 'cc-draft');
    const input = el('textarea', 'cc-input');
    input.name = 'text';
    input.rows = 1;
    input.autocomplete = 'off';
    input.enterKeyHint = 'send';
    input.placeholder = t('写消息…', 'Message…');
    input.setAttribute('aria-label', t('消息内容', 'Message'));
    const add = tool(ctx, 'plus', t('分享邀请', 'Share an invite'), () => selectCard(ctx, item => {
        attachment = item;
        updateDraft();
        input.focus();
    }));
    const submit = tool(ctx, 'send', t('发送', 'Send'));
    submit.classList.add('cc-send');
    submit.type = 'submit';
    const compose = el('form', 'cc-compose', add, input, submit);
    const footer = el('div', 'cc-footer', notice, draft, compose);
    root.append(header, el('div', 'cc-history', log, jump), footer);

    function renderHeader() {
        const fallback = card && resolve(ctx, card) ? card.kind + '/' + card.id : 'messages';
        const peer = current()?.peer;
        const title = conversationTitle(ctx, channel, peer);
        const obj = resolve(ctx, card);
        const art = obj ? artwork(ctx.art(obj)) : peer ? avatar(peer) : null;
        const detail = peer ? () => openUser(ctx, peer) : obj ? () => visit(ctx, card) : null;
        const name = el('span', 'cc-main', label(title), obj && note(contextLabel(ctx, card, obj)));
        const heading = detail ? button('cc-heading', detail, art, name) : el('h1', 'cc-heading', name);
        if (muted) heading.append(icon(ctx, 'bell-off', 16));
        const side = card && obj ? tool(ctx, 'user-plus', t('邀请好友', 'Invite a friend'), () => inviteFriend(ctx, card)) :
            tool(ctx, 'users', t('好友', 'Friends'), () => ctx.go('friends'));
        if (social(ctx).incoming.length && !(card && obj)) side.append(el('span', 'cc-dot'));
        header.replaceChildren(back(ctx, fallback), heading, side,
            tool(ctx, 'ellipsis', t('会话选项', 'Chat options'), options));
    }

    function options() {
        const {row, submit, close} = sheet(ctx, t('会话选项', 'Chat options'));
        row('messages-square', t('所有消息', 'All messages'), () => { close(); ctx.go('messages'); });
        row(muted ? 'bell' : 'bell-off', muted ? t('取消静音', 'Unmute') : t('静音', 'Mute'), () => submit(async () => {
            const data = await api('chat.mute', {muted: !muted});
            muted = data.muted;
            renderHeader();
            refreshSocial(ctx);
        }));
        row('languages', auto ? t('关闭自动翻译', 'Turn off auto-translate') :
            t('开启自动翻译', 'Turn on auto-translate'), () => {
            close();
            ctx.setAutoTranslate(!auto);
            syncTranslation();
            ctx.toast(auto ? t('自动翻译已开启', 'Auto-translate on') : t('自动翻译已关闭', 'Auto-translate off'));
        });
    }

    function updateDraft() {
        draft.replaceChildren();
        if (selected) {
            draft.append(el('div', 'cc-preview', icon(ctx, 'reply', 16), note(preview(ctx, selected)),
                tool(ctx, 'x', t('取消回复', 'Cancel reply'), () => { selected = null; updateDraft(); })));
        }
        if (attachment) {
            draft.append(el('div', 'cc-preview', gameRow(ctx, attachment),
                tool(ctx, 'x', t('移除邀请', 'Remove invite'), () => { attachment = null; updateDraft(); })));
        }
        submit.disabled = sending || (!input.value.trim() && !attachment);
    }

    function fitInput() {
        input.style.height = 'auto';
        input.style.height = input.scrollHeight + 'px';
        submit.disabled = sending || (!input.value.trim() && !attachment);
        if (pinned) bottom();
    }

    function mention(user) {
        const index = input.selectionStart;
        const space = index > 0 && !/\s/.test(input.value[index - 1]) ? ' ' : '';
        input.setRangeText(space + '@' + user.name + ' ', index, input.selectionEnd, 'end');
        input.focus();
        fitInput();
    }

    function deny(error) {
        forbidden = true;
        messages = [];
        selected = attachment = null;
        input.value = '';
        draft.replaceChildren();
        notice.replaceChildren();
        translations.clear();
        root.querySelector('dialog[open]')?.close();
        observer.disconnect();
        visibleRows.clear();
        header.replaceChildren(back(ctx, 'messages'), el('h1', 'cc-heading', t('消息', 'Messages')));
        footer.hidden = jump.hidden = true;
        log.replaceChildren(blank(errorText(ctx, error)), button('cc-chip cc-center', () => ctx.go('messages'),
            t('返回消息', 'Back to messages')));
        refreshSocial(ctx);
    }

    async function api(action, payload = {}) {
        try {
            return await ctx.api(action, {channel, ...payload});
        } catch (error) {
            if (active && !forbidden && (error.status === 401 || error.code === 'channel_forbidden' ||
                error.code === 'invalid_channel')) deny(error);
            throw error;
        }
    }

    async function sendDraft(e) {
        e.preventDefault();
        if (sending || forbidden) return;
        const text = input.value.trim();
        if (!text && !attachment) return;
        if (Array.from(text).length > 500) return ctx.toast(errorText(ctx, {code: 'invalid_text'}));
        const payload = {channel, text};
        if (attachment) payload.card = attachment;
        if (selected) payload.replyTo = selected.id;
        sending = true;
        add.disabled = submit.disabled = draft.inert = true;
        input.readOnly = true;
        try {
            const {message} = await send(ctx, payload);
            if (!active || forbidden) return;
            input.value = '';
            selected = attachment = null;
            pinned = true;
            if (!findMessage(message.id)) {
                messages.push(message);
                messages.sort((a, b) => a.id - b.id);
                renderMessages();
            }
            load();
        } catch (error) {
            if (!active) return;
            if (error.status === 401 || error.code === 'channel_forbidden') deny(error);
            else ctx.toast(errorText(ctx, error));
        } finally {
            sending = false;
            input.readOnly = add.disabled = draft.inert = false;
            updateDraft();
            fitInput();
        }
    }

    function messageOptions(msg) {
        const mine = isMe(ctx, msg.author);
        const {row, close, submit, dialog} = sheet(ctx, msg.author.name, note(msg.text || kindName(ctx, msg.card.kind)));
        dialog.dataset.messageId = String(msg.id);
        row('reply', t('回复', 'Reply'), () => {
            close();
            selected = msg;
            updateDraft();
            input.focus();
        });
        if (!mine && !isDM) row('at-sign', t('提及', 'Mention'), () => { close(); mention(msg.author); });
        if (msg.text) {
            const translated = translations.get(msg.id)?.text;
            row('languages', translated ? t('查看原文', 'Show original') : t('翻译', 'Translate'), () => {
                close();
                if (translated) {
                    translations.set(msg.id, {hidden: true});
                    replaceMessage(msg);
                } else translate(msg, true);
            });
            if (navigator.clipboard?.writeText) {
                row('copy', t('复制', 'Copy'), () => submit(async () => {
                    await navigator.clipboard.writeText(msg.text);
                    ctx.toast(t('已复制', 'Copied'));
                }));
            }
        }
        if (mine) {
            row('undo-2', t('撤回', 'Recall'), () => submit(async () => {
                const {message} = await api('chat.recall', {messageId: msg.id});
                messages = messages.map(m => m.id === message.id ? message : m);
                renderMessages();
                load();
                refreshSocial(ctx);
            }), 'cc-danger');
        } else {
            row('user-round', t('查看用户', 'View profile'), () => openUser(ctx, msg.author));
            row('flag', t('举报', 'Report'), () => reportMessage(ctx, channel, msg), 'cc-danger');
        }
    }

    async function translate(msg, manual) {
        if (!active || forbidden || !msg.text || translations.get(msg.id)?.pending) return;
        const target = state.lang;
        const task = {pending: true, manual};
        translations.set(msg.id, task);
        try {
            const data = await api('chat.translate', {messageId: msg.id, target});
            if (!active || forbidden || translations.get(msg.id) !== task || target !== state.lang ||
                findMessage(msg.id)?.text !== msg.text) return;
            const text = data.translated && data.text !== msg.text && data.text;
            translations.set(msg.id, {text, manual});
            if (text) replaceMessage(msg);
            else if (manual) ctx.toast(data.reason === 'same_language'
                ? t('已是当前语言', 'Already in your language')
                : t('暂无可用译文', 'No translation available'));
        } catch (err) {
            if (translations.get(msg.id) === task) translations.set(msg.id, {manual});
            if (manual && active && !forbidden) ctx.toast(errorText(ctx, err));
        }
    }

    // Only translate messages on screen. A redraw or a delayed response cannot
    // resurrect a blocked/removed post or restart an in-flight translation.
    let translating = 0;
    const visibleRows = new Set();
    function drainTranslations() {
        if (!auto || !active || forbidden || document.hidden) return;
        for (const row of visibleRows) {
            if (translating >= 2) break;
            visibleRows.delete(row);
            const id = Number(row.dataset.messageId);
            const msg = findMessage(id);
            if (!row.isConnected || !msg?.text || translations.has(id)) continue;
            const box = row.getBoundingClientRect();
            const bounds = log.getBoundingClientRect();
            if (box.bottom <= bounds.top || box.top >= bounds.bottom) continue;
            translating++;
            translate(msg, false).finally(() => {
                translating--;
                drainTranslations();
            });
        }
    }
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (entry.isIntersecting && entry.target.isConnected) visibleRows.add(entry.target);
            else visibleRows.delete(entry.target);
        }
        drainTranslations();
    }, {root: log});

    function syncTranslation() {
        if (auto === state.autoTranslate) return;
        auto = state.autoTranslate;
        for (const [id, entry] of translations) if (!entry.manual) translations.delete(id);
        renderMessages();
    }


    function messageRow(msg, compact) {
        const mine = isMe(ctx, msg.author);
        const profile = () => openUser(ctx, msg.author, isDM ? null : mention);
        const face = !mine && !compact && button('cc-face', profile, avatar(msg.author));
        if (face) face.setAttribute('aria-label', msg.author.name);
        const name = !mine && button('cc-name', profile, msg.author.name);
        const time = el('time', '', clock(msg.createdAt));
        time.dateTime = new Date(msg.createdAt).toISOString();
        const byline = !compact && el('div', 'cc-byline', name, time);
        const content = el('div', 'cc-content', byline);
        const row = el('article', 'cc-item' + (mine ? ' cc-own' : '') + (compact ? ' cc-compact' : ''), face, content);
        row.dataset.messageId = String(msg.id);
        if (msg.recalledAt != null) {
            content.append(note(t('消息已撤回', 'Message recalled')));
            return row;
        }
        const action = () => messageOptions(msg);
        const body = button('cc-bubble', action);
        body.setAttribute('aria-label', msg.author.name + ' · ' + clock(msg.createdAt) + ' · ' +
            (msg.text || kindName(ctx, msg.card.kind)));
        if (msg.replyTo) {
            const parent = findMessage(msg.replyTo);
            const text = parent ? preview(ctx, parent) : t('回复了一条消息', 'Reply to a message');
            body.append(el('span', 'cc-quote', text));
        }
        const translation = translations.get(msg.id)?.text;
        if (msg.text) {
            const text = translation || msg.text;
            const words = el('span', 'cc-words');
            let index = 0;
            for (const match of text.matchAll(/(?:^|\s)(@[\p{L}\p{Nd}·_-]+)/gu)) {
                if (match[1].slice(1) !== state.me.name) continue;
                const end = match.index + match[0].length;
                words.append(text.slice(index, end - match[1].length), el('mark', 'cc-mention', match[1]));
                index = end;
            }
            words.append(text.slice(index));
            words.dir = 'auto';
            body.append(words);
            if (translation) body.append(el('span', 'cc-translated', icon(ctx, 'languages', 13), t('译文', 'Translated')));
            content.append(body);
            if (msg.card) content.append(gameRow(ctx, msg.card, () => visit(ctx, msg.card)));
        } else {
            const menu = tool(ctx, 'ellipsis', t('消息选项', 'Message options'), action);
            const invite = gameRow(ctx, msg.card, () => visit(ctx, msg.card));
            if (msg.replyTo) content.append(body);
            content.append(el('div', 'cc-offer', invite, menu));
        }
        if (auto && !mine && msg.text && !translations.has(msg.id)) observer.observe(row);
        return row;
    }

    function replaceMessage(msg) {
        const row = log.querySelector('[data-message-id="' + msg.id + '"]');
        if (!row) return;
        const focus = row.contains(document.activeElement);
        const next = messageRow(findMessage(msg.id), row.classList.contains('cc-compact'));
        observer.unobserve(row);
        visibleRows.delete(row);
        row.replaceWith(next);
        if (focus) next.querySelector('.cc-bubble')?.focus({preventScroll: true});
        if (pinned) bottom();
    }

    function bottom() {
        pinned = true;
        jump.hidden = true;
        log.scrollTop = log.scrollHeight;
        markRead();
    }

    function renderMessages() {
        if (!active || forbidden) return;
        const top = log.getBoundingClientRect().top;
        const anchor = !pinned && Array.from(log.querySelectorAll('.cc-item')).find(item =>
            item.getBoundingClientRect().bottom > top);
        const offset = anchor && anchor.getBoundingClientRect().top;
        const focus = document.activeElement.closest('.cc-item')?.dataset.messageId;
        const openSheet = root.querySelector('dialog[open]');
        const sheetId = Number(openSheet?.dataset.messageId);
        if (sheetId && findMessage(sheetId)?.recalledAt !== null) openSheet.close();
        observer.disconnect();
        visibleRows.clear();
        for (const id of translations.keys()) if (!findMessage(id)?.text) translations.delete(id);
        const list = document.createDocumentFragment();
        if (nextBefore) list.append(button('cc-earlier', () => load(true), t('查看更早消息', 'Load earlier messages')));
        if (!messages.length) {
            list.append(el('div', 'cc-empty', icon(ctx, 'messages-square', 34),
                t('还没有消息', 'No messages yet')));
        }
        const firstUnread = openingCursor == null ? null : messages.find(m =>
            m.id > openingCursor && !isMe(ctx, m.author) && m.recalledAt == null)?.id;
        let last;
        for (const msg of messages) {
            const day = new Date(msg.createdAt).toDateString();
            const newDay = !last || day !== new Date(last.createdAt).toDateString();
            const separator = msg.id === firstUnread;
            if (newDay) list.append(el('div', 'cc-day', dateLabel(ctx, msg.createdAt)));
            if (separator) list.append(el('div', 'cc-day cc-unread', t('未读消息', 'Unread')));
            const compact = !newDay && !separator && last.author.id === msg.author.id &&
                msg.createdAt - last.createdAt < 90000 && last.recalledAt == null && msg.recalledAt == null;
            list.append(messageRow(msg, compact));
            last = msg;
        }
        log.replaceChildren(list);
        if (focus && !openSheet) {
            log.querySelector('[data-message-id="' + focus + '"] .cc-bubble')?.focus({preventScroll: true});
        }
        if (anchor) {
            const same = log.querySelector('[data-message-id="' + anchor.dataset.messageId + '"]');
            if (same) log.scrollTop += same.getBoundingClientRect().top - offset;
        }
        if (selected && findMessage(selected.id)?.recalledAt !== null) {
            selected = null;
            updateDraft();
        }
        if (pinned) bottom();
        else jump.hidden = false;
    }

    async function markRead() {
        const messageId = messages.at(-1)?.id;
        if (!active || !messageId || messageId <= readThrough || forbidden || reading || !pinned ||
            document.hidden || root.querySelector('dialog[open]') || !root.isConnected) return;
        reading = true;
        try {
            const data = await api('chat.read', {messageId});
            if (!active) return;
            readThrough = Math.max(readThrough, data.readThrough);
            refreshSocial(ctx);
        } catch {
            // A reconnect or the next visibility change retries the same cursor.
        } finally {
            reading = false;
            if (messages.at(-1)?.id > messageId) markRead();
        }
    }

    async function load(older = false) {
        if (!active || forbidden) return;
        if (loading) { if (!older) reload = true; return; }
        loading = true;
        log.setAttribute('aria-busy', 'true');
        try {
            const previous = messages[0]?.id;
            const limit = older || !messages.length ? 40 : Math.min(messages.length + 20, 100);
            let page = await api('chat.list', older ? {before: nextBefore, limit} : {limit});
            if (!active || forbidden) return;
            if (card && nextBefore === undefined && !current()) refreshSocial(ctx);
            let incoming = page.messages;
            if (openingCursor === undefined && !older) openingCursor = page.unread ? page.readThrough : null;
            // Revalidate older pages as well. Recalls and bilateral blocks can
            // remove any previously visible post, including reply targets.
            while (!older && previous && page.hasMore && incoming[0].id > previous &&
                incoming.length < messages.length + 100) {
                page = await api('chat.list', {before: page.nextBefore, limit: 100});
                if (!active || forbidden) return;
                incoming = page.messages.concat(incoming);
            }
            if (older) {
                pinned = false;
                incoming = incoming.concat(messages);
            }
            const changed = nextBefore !== page.nextBefore || JSON.stringify(incoming) !== JSON.stringify(messages);
            nextBefore = page.nextBefore;
            messages = incoming;
            muted = page.muted;
            readThrough = Math.max(readThrough, page.readThrough);
            notice.replaceChildren();
            if (changed || !log.children.length) renderMessages();
            renderHeader();
            markRead();
        } catch (err) {
            if (!active || forbidden) return;
            notice.replaceChildren(note(errorText(ctx, err)),
                button('cc-chip', () => load(older), t('重试', 'Retry')));
            if (!messages.length) log.replaceChildren();
        } finally {
            log.setAttribute('aria-busy', 'false');
            loading = false;
            if (reload) { reload = false; load(); }
        }
    }

    function visible() {
        if (document.hidden) return;
        drainTranslations();
        if (pinned) bottom();
    }
    function viewport() {
        const view = window.visualViewport;
        if (view && view.scale === 1) {
            root.style.setProperty('--cc-height', view.height + 'px');
            root.style.setProperty('--cc-top', view.offsetTop + 'px');
            root.style.setProperty('--cc-bottom',
                Math.max(0, document.documentElement.clientHeight - view.height - view.offsetTop) + 'px');
        }
        root.classList.toggle('cc-low', (view?.height || innerHeight) < 330);
        if (document.activeElement === input) footer.scrollTop = footer.scrollHeight;
        if (pinned) bottom();
    }
    const resize = new ResizeObserver(() => { if (pinned) bottom(); });
    resize.observe(log);
    window.visualViewport?.addEventListener('resize', viewport);
    window.visualViewport?.addEventListener('scroll', viewport);
    document.addEventListener('visibilitychange', visible);
    root.addEventListener('close', markRead, true);
    log.addEventListener('scroll', () => {
        pinned = log.scrollHeight - log.scrollTop - log.clientHeight <= 28;
        jump.hidden = pinned;
        if (pinned) markRead();
    }, {passive: true});
    input.addEventListener('input', fitInput);
    submit.addEventListener('pointerdown', event => {
        if (document.activeElement === input) event.preventDefault();
    });
    input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && !event.shiftKey) {
            event.preventDefault();
            compose.requestSubmit();
        }
    });
    compose.addEventListener('submit', sendDraft);
    renderHeader();
    updateDraft();
    viewport();
    load();

    const signature = () => JSON.stringify([social(ctx).blocked.map(u => u.id), current()?.peer?.id]);
    let previousSocial = signature();
    function update({type, channel: changed}) {
        if (!active || forbidden) return;
        if (startUser !== state.me.id) return deny({status: 401});
        const newSocial = signature();
        if (newSocial !== previousSocial || type === 'sync' || (type === 'chat' && (!changed || changed === channel))) {
            previousSocial = newSocial;
            load();
        }
        if (type === 'plans' || type === 'lobby' || type === 'sync') {
            if (card && !resolve(ctx, card)) load();
            if (messages.some(m => m.card)) renderMessages();
            if (attachment) updateDraft();
        }
        syncTranslation();
        if (current()) muted = current().muted;
        renderHeader();
    }
    function destroy() {
        active = false;
        observer.disconnect();
        visibleRows.clear();
        resize.disconnect();
        root.querySelector('dialog[open]')?.close();
        document.removeEventListener('visibilitychange', visible);
        window.visualViewport?.removeEventListener('resize', viewport);
        window.visualViewport?.removeEventListener('scroll', viewport);
        root.removeEventListener('close', markRead, true);
    }
    return {update, destroy};
}

export function mount(ctx) {
    if (ctx.path === 'messages') return mountMessages(ctx);
    if (ctx.path === 'friends') return mountFriends(ctx);
    return mountThread(ctx);
}
