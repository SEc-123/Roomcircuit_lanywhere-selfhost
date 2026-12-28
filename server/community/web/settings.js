// The shell owns cookies, account changes, shared state and navigation.
export function mount(ctx) {
    let screen = openScreen(ctx);
    return {
        update(change) {
            if (screen.changed()) {
                screen.destroy();
                screen = openScreen(ctx);
            } else screen.update?.(change);
        },
        destroy() { screen.destroy(); }
    };
}

function openScreen(ctx) {
    const {el, path, state, t, icon} = ctx;
    const pair = path.startsWith('pair=');
    const title = pair ? t('绑定 Switch', 'Link a Switch') : {
        settings: t('设置', 'Settings'), devices: t('我的主机', 'My consoles'),
        account: t('账号', 'Account'), alerts: t('通知', 'Notifications')
    }[path];
    const controller = new AbortController();
    el.innerHTML = `<div class="rcs">
        ${path === 'settings' ? `<h1>${title}</h1>` : `<header class="rcs-header">
            <button type="button" class="rcs-back" aria-label="${t('返回', 'Back')}">${icon('arrow-left', 22)}</button>
            <h1>${title}</h1><span class="rcs-tools"></span>
        </header>`}
        <div class="rcs-content"></div></div>`;
    const find = selector => el.querySelector(selector);
    const uid = state.me.id, guest = state.me.guest, language = state.language, lang = state.lang;
    const {signal} = controller;
    el.addEventListener('click', event => {
        const target = event.target.closest('button[data-go], button.rcs-back');
        if (target?.dataset.go) ctx.go(target.dataset.go);
        else if (target) ctx.back(pair ? 'devices' : 'settings');
    }, {signal});
    const screen = pair ? pairing : {settings, devices, account, alerts}[path];
    const update = screen({...ctx, find, signal, body: find('.rcs-content')});
    return {
        changed: () => uid !== state.me.id || guest !== state.me.guest || language !== state.language || lang !== state.lang,
        update,
        destroy() { controller.abort(); }
    };
}

function failure(t, err) {
    const codes = {
        invalid_username: t('用户名限 2–24 个字、最多 64 字节，可用文字、数字、下划线和短横线。', 'Use 2–24 letters, digits, underscores or hyphens. Limit 64 bytes.'),
        invalid_password: t('密码限 8–128 个字符，不能全为空格。', 'Use 8–128 characters with at least one non-space character.'),
        password_unchanged: t('请输入与原密码不同的新密码。', 'Choose a different password.'),
        invalid_credentials: t('用户名或密码不正确。', 'Incorrect username or password.'),
        username_taken: t('用户名已被使用。', 'This username is taken.'),
        already_registered: t('当前身份已保存，请刷新。', 'Account already saved. Refresh this page.'),
        PAIR_EXPIRED: t('二维码已失效，请在 Switch 上重新生成。', 'This code has expired. Get a new QR code on your Switch.'),
        PAIR_INVALID: t('二维码无效，请重新扫码。', 'Invalid QR code. Scan again.'),
        PAIR_CLAIMED: t('二维码已被使用，请在 Switch 上重新生成。', 'This code is in use. Get a new QR code on your Switch.'),
        PAIR_CHANGED: t('配对身份已变更，请重新扫码。', 'Your identity changed. Scan a new QR code.'),
        DEVICE_LIMIT: t('最多可绑定 8 台主机。请先解绑一台或取消待确认的配对。', 'Limit of 8 consoles. Unlink one or cancel a pending request.'),
        DEVICE_NOT_FOUND: t('这台主机已解绑。', 'This console has been unlinked.'),
        invalid_push_endpoint: t('此浏览器的推送地址暂不受支持。', 'This push provider is not supported.'),
        push_conflict: t('本机订阅已失效，请重新开启。', 'The local subscription has expired. Turn it on again.'),
        push_limit: t('已达订阅上限，请先在其他设备关闭推送。', 'Subscription limit reached. Turn off push on another device.'),
        invalid_muted_games: t('最多可静音 256 款游戏。', 'Mute up to 256 games.'),
        invalid_time_zone: t('请选择有效的时区。', 'Choose a valid time zone.')
    };
    if (codes[err?.code]) return codes[err.code];
    if (err?.status === 401) return t('身份已失效，请刷新页面。', 'Session expired. Refresh this page.');
    if (err?.status === 429) return t('操作过于频繁，请稍后再试。', 'Too many requests. Try again later.');
    return t('操作未完成，请重试。', 'Couldn’t complete this action. Try again.');
}

async function refresh(ctx) {
    try { await ctx.refresh(); }
    catch { ctx.toast(ctx.t('同步失败，请刷新页面。', 'Couldn’t sync. Refresh this page.')); }
}

function profile({state: {me}, esc, t, icon}, link = false) {
    const initial = me.guest ? icon('user-round', 24) : esc([...me.name][0].toUpperCase());
    const hint = me.guest
        ? (link ? t('保存账号或登录', 'Save account or sign in') : t('访客', 'Guest'))
        : (link ? t('账号与安全', 'Account and security') : t('已登录', 'Signed in'));
    const tag = link ? 'button' : 'div';
    return `<${tag} class="rcs-profile rcs-row" ${link ? 'type="button" data-go="account"' : ''}>
        <span class="rcs-avatar" aria-hidden="true">${initial}</span>
        <span class="rcs-grow"><bdi>${esc(me.name)}</bdi><small>${hint}</small></span>
        ${link ? icon('chevron-right') : ''}
    </${tag}>`;
}

function account(ctx) {
    const {body, find, state, t, api, signal, toast} = ctx;
    const guest = state.me.guest;
    const save = t('保存账号', 'Save account'), login = t('登录', 'Sign in');
    const change = t('修改密码', 'Change password');
    body.innerHTML = `<div class="rcs-group">${profile(ctx)}</div>
        ${guest ? `<div class="rcs-tabs">
            <button type="button" data-auth="register">${save}</button>
            <button type="button" data-auth="login">${login}</button>
        </div>` : `<h2>${change}</h2>`}
        <form class="rcs-form" method="post"></form>
        <p class="rcs-error" role="alert"></p>
        ${guest ? '' : `<div class="rcs-group rcs-logout">
            <button type="button" class="rcs-row" data-auth="logout">${t('退出登录', 'Sign out')}</button>
            <button type="button" class="rcs-row rcs-danger" data-auth="logoutAll">${t('退出所有设备', 'Sign out everywhere')}</button>
        </div>`}`;
    const form = find('form'), error = find('.rcs-error');
    let mode, busy = false;
    function fields(action) {
        mode = action;
        const register = action === 'register', signIn = action === 'login';
        const hint = register ? t('保存后可在其他设备登录，保留好友、消息和已绑定主机。', 'Keep your friends, messages and linked consoles. Sign in from other devices.')
            : signIn ? t('访客资料单独保留，退出登录后可恢复。', 'Your guest data stays separate. Sign out to return to this guest profile.')
                : t('修改密码会退出其他设备，解绑所有 Switch，并关闭所有设备的推送。', 'Changing your password signs out other sessions, unlinks all consoles and turns off push on every device.');
        for (const button of body.querySelectorAll('.rcs-tabs button')) {
            button.setAttribute('aria-pressed', String(button.dataset.auth === action));
        }
        error.textContent = '';
        form.innerHTML = `<p class="rcs-hint">${hint}</p>
            ${guest ? `<label>${t('用户名', 'Username')}
                <input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="128"
                    placeholder="${register ? t('2–24 个字，支持中文', '2–24 characters') : ''}">
            </label>` : `<label>${t('原密码', 'Current password')}
                <input name="currentPassword" type="password" autocomplete="current-password" required maxlength="256"></label>`}
            <label>${guest ? t('密码', 'Password') : t('新密码', 'New password')}
                <input name="${guest ? 'password' : 'newPassword'}" type="password" required maxlength="256"
                    autocomplete="${signIn ? 'current-password' : 'new-password'}"
                    placeholder="${signIn ? '' : t('8–128 个字符', '8–128 characters')}">
            </label>
            <button type="submit" class="rcs-primary">${register ? save : signIn ? login : change}</button>`;
    }
    async function authorize(action, payload = {}) {
        if (busy) return;
        busy = true;
        const controls = body.querySelectorAll('button, input');
        controls.forEach(control => { control.disabled = true; });
        error.textContent = '';
        try {
            if (action === 'logoutAll' && !await ctx.confirm(t('退出所有设备、解绑所有 Switch 并关闭推送？', 'Sign out everywhere, unlink all consoles and turn off push?'))) return;
            if (signal.aborted) return;
            await api('auth.' + action, payload);
            form.reset();
            toast({
                register: t('账号已保存', 'Account saved'), login: t('已登录', 'Signed in'),
                changePassword: t('密码已修改', 'Password changed'), logout: t('已退出', 'Signed out'),
                logoutAll: t('已退出所有设备', 'Signed out everywhere')
            }[action]);
        } catch (err) {
            error.textContent = failure(t, err);
        } finally {
            busy = false;
            controls.forEach(control => { control.disabled = false; });
        }
    }
    fields(guest ? 'register' : 'changePassword');
    form.onsubmit = event => {
        event.preventDefault();
        const payload = Object.fromEntries(new FormData(form));
        if (guest) payload.username = payload.username.trim();
        authorize(mode, payload);
    };
    for (const button of body.querySelectorAll('[data-auth]')) {
        const action = button.dataset.auth;
        button.onclick = () => guest ? fields(action) : authorize(action);
    }
}

function switchRequirement(t) {
    return t('Switch 需安装 RoomCircuit 0.9.26 或更高版本。旧版请在应用内选「更新」在线升级。',
        'Requires RoomCircuit 0.9.26 or later on Switch. Select Update in the app to upgrade online.');
}

function devices(ctx) {
    const {body, find, state, t, icon, esc, date, signal} = ctx;
    body.innerHTML = `<div class="rcs-devices"></div>
        <section class="rcs-guide">
            <h2>${t('绑定 Switch', 'Link a Switch')}</h2>
            <p class="rcs-hint">${switchRequirement(t)}</p>
            <ol>
                <li>${t('在 RoomCircuit 大厅按下右摇杆（RS），或点「手机」。', 'In the RoomCircuit lobby, press the right stick (RS) or tap Phone.')}</li>
                <li>${t('用手机相机扫码，确认绑定身份。', 'Scan with your phone camera and check your profile.')}</li>
                <li>${t('核对两边的名字和六位数字，一致后在 Switch 上确认。', 'Confirm on your Switch only if the names and all six digits match.')}</li>
            </ol>
        </section>`;
    const list = find('.rcs-devices');
    let removing = false;
    function render() {
        const devices = state.devices;
        list.innerHTML = devices.length ? `<div class="rcs-group">${devices.map((item, i) => `
            <div class="rcs-row">
                ${icon('gamepad-2', 22)}
                <span class="rcs-grow"><bdi>${esc(item.name)}</bdi>
                    <small>${t('最近在线', 'Last seen')} ${esc(date(item.lastSeenAt / 1000))}</small>
                </span>
                <button type="button" data-index="${i}" class="rcs-text rcs-danger">${t('解绑', 'Unlink')}</button>
            </div>`).join('')}</div>`
            : `<p class="rcs-empty">${t('还没有绑定主机', 'No linked consoles')}</p>`;
        for (const button of list.querySelectorAll('button')) {
            const device = devices[button.dataset.index];
            button.onclick = async () => {
                if (removing) return;
                removing = button.disabled = true;
                try {
                    if (!await ctx.confirm(t(`解绑 ${device.name}？这台主机将无法再接收邀请。`, `Unlink ${device.name}? It will stop receiving invites.`)) || signal.aborted) return;
                    await ctx.api('device.unlink', {deviceId: device.id});
                    ctx.toast(t('已解绑', 'Console unlinked'));
                    await refresh(ctx);
                } catch (err) {
                    ctx.toast(failure(t, err));
                    if (err.code === 'DEVICE_NOT_FOUND') await refresh(ctx);
                } finally {
                    removing = button.disabled = false;
                }
            };
        }
    }
    render();
    return change => { if (['devices', 'sync'].includes(change.type)) render(); };
}

function pairing(ctx) {
    const {body, find, path, t, icon, api, esc, signal} = ctx;
    const nonce = path.slice(5);
    const startLabel = t('开始配对', 'Start pairing'), cancelLabel = t('取消配对', 'Cancel pairing');
    let timer, clock, request = 0, current, deadline;
    function stop() {
        ++request;
        clearTimeout(timer);
        clearInterval(clock);
    }
    signal.addEventListener('abort', stop, {once: true});
    function finish(title, hint, symbol = 'qr-code') {
        stop();
        body.innerHTML = `<div class="rcs-pair" role="status">
            ${icon(symbol, 40)}<h2>${esc(title)}</h2><p>${esc(hint)}</p>
            <button class="rcs-primary" data-go="devices">${t('我的主机', 'My consoles')}</button>
        </div>`;
    }
    function tick() {
        const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        find('.rcs-clock').textContent = remaining ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
            : t('正在核对绑定状态…', 'Checking link status…');
        find('.rcs-digits').hidden = !remaining;
    }
    function waiting(result) {
        if (current && (result.claim !== current.claim || result.check !== current.check || result.name !== current.name)) {
            finish(t('配对已中止', 'Pairing stopped'), failure(t, {code: 'PAIR_CHANGED'}));
            return;
        }
        deadline = Date.now() + result.ttl * 1000;
        if (!current) {
            current = result;
            body.innerHTML = `<div class="rcs-pair">
                ${icon('gamepad-2', 40)}
                <h2>${t('在 Switch 上确认', 'Confirm on your Switch')}</h2>
                <bdi>${esc(result.name)}</bdi>
                <strong class="rcs-digits" dir="ltr">${esc(result.check)}</strong>
                <p>${t('两边的名字和六位数字完全一致时再确认。', 'Confirm only if the names and all six digits match.')}</p>
                <div class="rcs-clock" role="timer"></div><small role="status"></small>
                <button type="button" class="rcs-secondary">${cancelLabel}</button>
            </div>`;
            find('.rcs-secondary').onclick = () => run('cancel');
            clock = setInterval(tick, 1000);
        }
        tick();
        find('.rcs-pair small').textContent = '';
        timer = setTimeout(() => run('status'), 3000);
    }

    async function run(action) {
        clearTimeout(timer);
        const sequence = ++request;
        const button = find('.rcs-pair button');
        if (action !== 'status') {
            button.disabled = true;
            button.textContent = action === 'claim' ? t('正在配对…', 'Pairing…') : t('正在取消…', 'Cancelling…');
        }
        try {
            const result = await api('device.' + action, action === 'claim' ? {nonce} : {claim: current.claim});
            if (signal.aborted || sequence !== request) return;
            if (result.state === 'linked') {
                finish(t('已绑定', 'Linked'), result.device.name, 'circle-check');
                await refresh(ctx);
            } else if (result.state === 'cancelled') {
                finish(t('已取消配对', 'Pairing cancelled'), t('再次绑定时请重新扫码。', 'Scan a new QR code to try again.'));
            } else if (result.state === 'claimed' && /^\d{6}$/.test(result.check) && result.claim) {
                waiting(result);
            } else {
                finish(t('无法配对', 'Unable to pair'), failure(t, {code: 'PAIR_INVALID'}));
            }
        } catch (err) {
            if (signal.aborted || sequence !== request) return;
            // The console may have confirmed while our cancellation was in flight.
            if (action === 'cancel' && err.status === 410) return run('status');
            if ([400, 401, 403, 404, 409, 410].includes(err.status)) {
                finish(t('无法配对', 'Unable to pair'), failure(t, err));
            } else if (action === 'status' && Date.now() < deadline + 10000) {
                find('.rcs-pair small').textContent = t('连接中断，正在重试…', 'Reconnecting…');
                timer = setTimeout(() => run('status'), 5000);
            } else if (action === 'status') {
                finish(t('连接中断', 'Connection lost'),
                    t('暂时无法确认结果，请检查主机列表。', 'Couldn’t verify the result. Check My consoles.'));
            } else {
                ctx.toast(failure(t, err));
                if (action === 'cancel') timer = setTimeout(() => run('status'), 3000);
            }
        } finally {
            if (sequence === request && button.isConnected && button.disabled) {
                button.disabled = false;
                button.textContent = current ? cancelLabel : startLabel;
            }
        }
    }

    if (!/^[\w-]{32}$/.test(nonce)) {
        finish(t('无法配对', 'Unable to pair'), failure(t, {code: 'PAIR_INVALID'}));
        return;
    }
    body.innerHTML = `<div class="rcs-pair">
        <h2>${t('确认绑定身份', 'Check your profile')}</h2>
        ${profile(ctx)}
        <p>${switchRequirement(t)}</p>
        <p>${t('请只扫描自己 Switch 上的二维码。', 'Only scan QR codes on your own Switch.')}</p>
        <button type="button" class="rcs-primary">${startLabel}</button>
        ${ctx.state.me.guest ? `<button type="button" class="rcs-text" data-go="account">${t('保存账号或登录', 'Save account or sign in')}</button>` : ''}
    </div>`;
    find('.rcs-primary').onclick = () => run('claim');
}

function alertPath(url) {
    if (url === '/') return 'hall';
    if (typeof url !== 'string' || !url.startsWith('/#')) return '';
    try {
        const path = decodeURIComponent(url.slice(2));
        return /^[a-z][a-zA-Z0-9_:/-]*$/.test(path) ? path : '';
    } catch { return ''; }
}

function alerts(ctx) {
    const {body, find, t, icon, api, esc, date, signal} = ctx;
    find('.rcs-tools').innerHTML = `<button type="button" class="rcs-text">${t('全部已读', 'Mark all read')}</button>`;
    body.innerHTML = `<div class="rcs-group rcs-inbox"></div>
        <p class="rcs-hint rcs-inbox-status" role="status"></p>
        <button type="button" class="rcs-secondary" hidden></button>
        <button type="button" class="rcs-text rcs-wide" data-go="settings">${icon('settings-2', 17)} ${t('通知设置', 'Notification settings')}</button>`;
    const list = find('.rcs-inbox'), status = find('.rcs-inbox-status'), more = find('.rcs-secondary');
    const all = find('.rcs-tools button');
    let items = [], before, unread = 0, loading = false, reload = false, reading = false;
    all.hidden = true;

    function render() {
        // Keep the visible notification in place when new entries arrive above it.
        const anchor = list.getBoundingClientRect().top < 0 &&
            [...list.children].find(node => node.getBoundingClientRect().bottom > 0);
        const top = anchor && anchor.getBoundingClientRect().top;
        const focus = list.contains(document.activeElement) && document.activeElement.dataset.notice;
        all.hidden = !unread;
        status.textContent = items.length ? '' : t('还没有通知', 'No notifications yet');
        list.innerHTML = items.map((item, i) => `
            <button type="button" class="rcs-row rcs-alert" data-index="${i}" data-notice="${esc(String(item.id))}">
                ${item.readAt == null ? `<span class="rcs-dot" aria-label="${t('未读', 'Unread')}"></span>` : ''}
                <span class="rcs-grow"><strong>${esc(item.title)}</strong>
                    ${item.count > 1 ? `<span class="rcs-badge">×${esc(String(item.count))}</span>` : ''}
                    <small>${esc(item.body)}</small><small>${esc(date(item.createdAt / 1000))}</small>
                </span>
                ${alertPath(item.url) ? icon('chevron-right', 17) : ''}
            </button>`).join('');
        const rowFor = id => [...list.children].find(node => node.dataset.notice === id);
        if (focus) rowFor(focus)?.focus({preventScroll: true});
        const restored = anchor && rowFor(anchor.dataset.notice);
        if (restored) window.scrollBy({top: restored.getBoundingClientRect().top - top, behavior: 'instant'});
        more.textContent = t('加载更多', 'Load more');
        more.hidden = before == null;
        more.onclick = () => load(true);
    }
    async function load(append = false) {
        if (loading || reading) { reload = true; return; }
        loading = true;
        more.disabled = true;
        if (!items.length) status.textContent = t('正在加载…', 'Loading…');
        try {
            // A live refresh must cover previously expanded pages. The server
            // returns at most 100 rows at once and may replace grouped notices.
            const oldest = items.at(-1)?.id;
            let page = await api('push.inbox', append ? {before} : {limit: Math.min(100, Math.max(40, items.length))});
            const rows = append ? items.concat(page.items) : page.items.slice();
            while (!signal.aborted && !append && page.nextBefore > oldest) {
                page = await api('push.inbox', {before: page.nextBefore, limit: 100});
                rows.push(...page.items);
            }
            if (signal.aborted) return;
            items = rows;
            unread = page.unread;
            before = page.nextBefore;
            render();
        } catch (err) {
            status.textContent = failure(t, err);
            more.hidden = false;
            more.textContent = t('重试', 'Retry');
            more.onclick = () => load(append);
        } finally {
            loading = more.disabled = false;
            if (reload && !signal.aborted) { reload = false; load(); }
        }
    }
    async function read(item) {
        if (reading) return;
        const path = alertPath(item?.url);
        reading = all.disabled = true;
        try {
            if (item?.readAt == null) {
                const result = await api('push.read', item ? {id: item.id} : {all: true});
                if (signal.aborted) return;
                unread = result.unread;
                for (const row of items) {
                    if (!item || item.id === row.id) row.readAt ??= Date.now();
                }
                render();
                if (loading) reload = true;
                Promise.resolve(ctx.refreshSocial()).catch(() => ctx.toast(t('未读数同步失败', 'Couldn’t refresh unread count.')));
            }
            if (path) ctx.go(path);
        } catch (err) {
            ctx.toast(failure(t, err));
        } finally {
            reading = all.disabled = false;
            if (reload && !signal.aborted) { reload = false; load(); }
        }
    }
    list.onclick = event => {
        const button = event.target.closest('[data-index]');
        if (button) read(items[button.dataset.index]);
    };
    all.onclick = () => read();
    load();
    return change => { if (change.type === 'sync' || change.type === 'push') load(); };
}

function settings(ctx) {
    const {body, t, icon, state, find, signal} = ctx;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const toggle = name => `<input type="checkbox" role="switch" class="rcs-switch" name="${name}">`;
    const row = (symbol, title, right) => `${icon(symbol)}<span class="rcs-grow">${title}</span>${right}`;
    const link = (page, symbol, title) => `<button type="button" class="rcs-row" data-go="${page}">
        ${row(symbol, title, `<span class="rcs-count"></span>${icon('chevron-right', 18)}`)}
    </button>`;
    const summary = (symbol, title) => `<summary class="rcs-row">${row(symbol, title,
        `<span class="rcs-count"></span>${icon('chevron-down', 18)}`)}</summary>`;
    body.innerHTML = `<div class="rcs-group">
            ${profile(ctx, true)}
            ${link('devices', 'gamepad-2', t('我的主机', 'My consoles') +
                `<small>${t('需 0.9.26 及以上，可在线升级', 'Requires 0.9.26 or later')}</small>`)}
            ${link('alerts', 'bell', t('通知中心', 'Notifications'))}
        </div>
        <h2>${t('通用', 'General')}</h2>
        <div class="rcs-group">
            <label class="rcs-row">${row('globe', t('语言', 'Language'), `<select name="language">
                <option value="auto">${t('跟随系统', 'System')}</option><option value="zh">简体中文</option>
                <option value="en">English</option></select>`)}</label>
            <label class="rcs-row">${row('languages', t('自动翻译聊天', 'Auto-translate chats'), toggle('translate'))}</label>
        </div>
        <h2>${t('通知', 'Notifications')}</h2>
        <div class="rcs-group">
            <div class="rcs-row rcs-browser">${row('smartphone', t('本机推送', 'Push on this device') + '<small role="status"></small>',
                '<button type="button" class="rcs-text" disabled></button>')}</div>
            <button class="rcs-row rcs-probe" type="button" hidden>${row('bell-dot',t('测试本机推送','Test this device'),icon('send',18))}</button>
            <label class="rcs-row">${row('bell-ring', t('账号提醒', 'Account alerts') +
                `<small>${t('关闭后保留记录，不推送、不标未读。', 'When off, keep history without push or unread badges.')}</small>`, toggle('enabled'))}</label>
            <details class="rcs-quiet">
                ${summary('moon', t('免打扰', 'Do not disturb'))}
                <form class="rcs-form" method="post">
                    <div class="rcs-hours">
                        <label>${t('开始', 'From')}<input required type="time" name="quietStart"></label>
                        <label>${t('结束', 'Until')}<input required type="time" name="quietEnd"></label>
                    </div>
                    <label>${t('时区', 'Time zone')}<select name="timeZone"></select></label>
                    <button class="rcs-primary" type="submit">${t('保存时段', 'Save schedule')}</button>
                    <button class="rcs-text rcs-wide" type="button">${t('关闭免打扰', 'Turn off do not disturb')}</button>
                </form>
            </details>
            <details class="rcs-mutes">
                ${summary('bell-off', t('游戏静音', 'Muted games'))}
                <div class="rcs-game-picker">
                    <input type="search" placeholder="${t('搜索游戏', 'Search games')}" aria-label="${t('搜索游戏', 'Search games')}">
                    <div class="rcs-games"></div>
                    <button type="button" class="rcs-text rcs-wide" hidden>${t('显示更多', 'Show more')}</button>
                </div>
            </details>
        </div>`;
    const language = find('[name=language]'), translate = find('[name=translate]');
    const enabled = find('[name=enabled]'), quiet = find('.rcs-quiet');
    const form = find('form'), {quietStart, quietEnd, timeZone} = form.elements;
    const clear = find('form button[type=button]');
    const mutes = find('.rcs-mutes'), games = find('.rcs-games');
    const search = find('input[type=search]'), more = find('.rcs-game-picker button');
    let prefs = state.push.preferences;
    let saving = false, limit = 20;
    let pinned = [];
    language.value = state.language;
    language.onchange = () => ctx.setLanguage(language.value);
    translate.onchange = () => ctx.setAutoTranslate(translate.checked);

    function populateHours() {
        quietStart.value = prefs.quietStart || '22:00';
        quietEnd.value = prefs.quietEnd || '08:00';
        const selected = prefs.quietStart || prefs.timeZone !== 'UTC' ? prefs.timeZone : zone;
        const names = new Set([zone, 'UTC', selected, ...(Intl.supportedValuesOf?.('timeZone') || [])]);
        timeZone.replaceChildren(...Array.from(names, name => new Option(name, name)));
        timeZone.value = selected;
    }
    function renderGames() {
        if (!mutes.open) return;
        const muted = new Set(prefs.mutedGames);
        const query = search.value.trim();
        const matches = query ? ctx.matchGames(query) : state.games;
        const byGame = new Map(matches.map(item => [item.game, item]));
        const ids = query ? [...byGame.keys()] : [...new Set([...pinned, ...state.follows, ...byGame.keys()])];
        games.innerHTML = ids.slice(0, limit).map(id => {
            const item = byGame.get(id), name = item ? ctx.gameName(item) : id;
            return `<label class="rcs-row">
                ${item ? ctx.art(item) : icon('gamepad-2')}
                <span class="rcs-grow">${ctx.esc(name)}</span>
                <input class="rcs-switch" type="checkbox" role="switch" value="${ctx.esc(id)}"
                    aria-label="${ctx.esc(t('静音 ', 'Mute ') + name)}" ${muted.has(id) ? 'checked' : ''}>
            </label>`;
        }).join('') || `<p class="rcs-empty">${t('没有匹配的游戏', 'No matching games')}</p>`;
        more.hidden = limit >= ids.length;
    }
    function render() {
        find('[data-go=devices] .rcs-count').textContent = state.devices.length || '';
        find('[data-go=alerts] .rcs-count').textContent = state.push.unread || '';
        translate.checked = state.autoTranslate;
        enabled.checked = prefs.enabled;
        find('.rcs-quiet .rcs-count').textContent = prefs.quietStart
            ? `${prefs.quietStart} – ${prefs.quietEnd}` : t('关', 'Off');
        clear.hidden = !prefs.quietStart;
        find('.rcs-mutes .rcs-count').textContent = prefs.mutedGames.length || t('无', 'None');
    }
    async function save(patch) {
        if (saving) { render(); renderGames(); return; }
        saving = true;
        const controls = body.querySelectorAll('[name=enabled], form button, .rcs-games input');
        controls.forEach(control => { control.disabled = true; });
        try {
            const result = await ctx.api('push.preferences', patch);
            prefs = result.preferences;
            if ('quietStart' in patch) quiet.open = false;
            await refresh(ctx);
        } catch (err) {
            ctx.toast(failure(t, err));
        } finally {
            saving = false;
            controls.forEach(control => { control.disabled = false; });
            if (!signal.aborted) { render(); renderGames(); }
        }
    }
    enabled.onchange = () => save({enabled: enabled.checked});
    // Initialize before the native disclosure opens so a fast edit is never overwritten.
    find('.rcs-quiet summary').onclick = () => { if (!quiet.open) populateHours(); };
    form.onsubmit = event => {
        event.preventDefault();
        if (quietStart.value === quietEnd.value) {
            ctx.toast(t('开始和结束时间不能相同。', 'Choose different start and end times.'));
            return;
        }
        save({quietStart: quietStart.value, quietEnd: quietEnd.value, timeZone: timeZone.value});
    };
    clear.onclick = () => save({quietStart: null, quietEnd: null});
    mutes.ontoggle = () => {
        // Keep the row order stable while players select several games.
        pinned = prefs.mutedGames;
        renderGames();
    };
    more.onclick = () => { limit += 20; renderGames(); };
    search.oninput = () => { limit = 20; renderGames(); };
    games.onchange = ({target}) => {
        const ids = new Set(prefs.mutedGames);
        if (target.checked) ids.add(target.value);
        else ids.delete(target.value);
        save({mutedGames: [...ids]});
    };
    render();
    const inspect = browserPush(ctx, zone);
    return change => {
        if (!saving) prefs = state.push.preferences;
        render();
        if (change.type === 'sync' || change.type === 'push') {
            if (!saving) renderGames();
            inspect();
        }
    };
}

// Subscription endpoints stay in memory. Permission prompts and changes to
// the browser subscription are restricted to the explicit button action.
function browserPush(ctx, zone) {
    const {t, find, state, api, signal, toast} = ctx;
    const button = find('.rcs-browser button'), note = find('.rcs-browser small');
    const testPush = find('.rcs-probe');
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
    const unavailable = t('此浏览器不支持推送。', 'Push is unavailable in this browser.');
    if ((ios && !standalone) || !window.isSecureContext || !navigator.serviceWorker || !window.Notification) {
        button.hidden = true;
        note.textContent = ios && !standalone
            ? t('在 Safari 的「分享」中选「添加到主屏幕」，再从主屏幕打开。', 'In Safari, tap Share, then Add to Home Screen. Open from the Home Screen.')
            : unavailable;
        return () => {};
    }
    const denied = t('请在系统或浏览器设置中允许通知。', 'Allow notifications in system or browser settings.');
    const retry = t('重试', 'Retry');
    let busy = false;
    function display(text, action, handler) {
        testPush.hidden = true;
        note.textContent = text;
        button.hidden = !action;
        button.disabled = false;
        button.textContent = action || '';
        button.onclick = handler || null;
    }
    async function inspect() {
        if (busy || signal.aborted) return;
        busy = button.disabled = true;
        let timer;
        try {
            const ready = await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
                timer = setTimeout(reject, 8000);
            })]);
            if (!ready.pushManager) return display(unavailable);
            const manager = ready.pushManager;
            const subscription = await manager.getSubscription();
            if (signal.aborted) return;
            const active = subscription && (await api('push.get', {endpoint: subscription.endpoint})).subscribed;
            if (signal.aborted) return;
            if (active) {
                const status = state.push.preferences.enabled ? t('已订阅', 'Subscribed') : t('已订阅，账号提醒已关闭', 'Subscribed. Account alerts are off.');
                display(Notification.permission === 'denied' ? denied : status, t('关闭', 'Turn off'), () => toggle(manager, subscription, true));
                testPush.hidden = Notification.permission !== 'granted' || !state.push.preferences.enabled;
                testPush.onclick=async()=>{
                    if (testPush.disabled || signal.aborted) return;
                    testPush.disabled=true;
                    try {
                        const result=await api('push.test',{endpoint:subscription.endpoint,lang:state.lang});
                        if (signal.aborted) return;
                        if(result.sent)toast(t('已提交给推送服务，请查看系统通知。','Test sent. Check your notifications.'));
                        else if(result.reason==='quiet')toast(t('现在是免打扰时段。','Do not disturb is on.'));
                        else toast(t('暂时无法推送。提醒仍会保存在通知中心。','Push unavailable. Check Notifications for alerts.'));
                    } catch(err) { toast(failure(t,err)); }
                    finally{testPush.disabled=false;}
                };
            } else if (Notification.permission === 'denied') {
                display(denied);
            } else {
                display(t('未订阅', 'Not subscribed'), t('开启', 'Turn on'), () => toggle(manager, subscription, false));
            }
        } catch (err) {
            if (err?.code === 'invalid_push_endpoint') display(unavailable);
            else display(t('无法读取推送状态。', 'Couldn’t check push status.'), retry, inspect);
        } finally {
            clearTimeout(timer);
            busy = false;
        }
    }
    async function toggle(manager, old, turnOff) {
        if (busy || signal.aborted) return;
        busy = button.disabled = true;
        try {
            if (turnOff) {
                await api('push.unsubscribe', {endpoint: old.endpoint});
                await old.unsubscribe();
            } else {
                const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
                if (permission !== 'granted' || signal.aborted) {
                    if (!signal.aborted) toast(permission === 'denied' ? denied : t('未允许通知。', 'Permission not granted.'));
                    return;
                }
                const key = state.push.publicKey.replace(/-/g, '+').replace(/_/g, '/');
                const applicationServerKey = Uint8Array.from(atob(key), c => c.charCodeAt(0));
                // A previous profile may still own a local subscription after a session expired.
                if (old) await old.unsubscribe();
                if (signal.aborted) return;
                const subscription = await manager.subscribe({userVisibleOnly: true, applicationServerKey});
                if (signal.aborted) {
                    await subscription.unsubscribe();
                    return;
                }
                const payload = {subscription: subscription.toJSON()};
                if (old) payload.previousEndpoint = old.endpoint;
                let result;
                try {
                    result = await api('push.subscribe', payload);
                } catch (err) {
                    // Keep the local subscription on ambiguous network errors.
                    // A subsequent push.get can check whether registration succeeded.
                    if (err.status >= 400 && err.status < 500) await subscription.unsubscribe().catch(() => {});
                    throw err;
                }
                if (!signal.aborted && !result.preferences.quietStart && result.preferences.timeZone === 'UTC' && zone !== 'UTC') {
                    try { await api('push.preferences', {timeZone: zone}); }
                    catch { toast(t('推送已开启，时区同步失败。', 'Push enabled. Couldn’t sync the time zone.')); }
                }
            }
            await refresh(ctx);
        } catch (err) {
            toast(err?.name === 'NotAllowedError' ? denied : failure(t, err));
        } finally {
            busy = false;
            inspect();
        }
    }
    note.textContent = t('正在检查…', 'Checking…');
    document.addEventListener('visibilitychange', () => { if (!document.hidden) inspect(); }, {signal});
    inspect();
    return inspect;
}
