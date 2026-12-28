import { canonical, incompatible } from './version.js';

const READY_BEFORE = 30 * 60;
const GRACE = 2 * 60 * 60;
const MAX_AHEAD = 7 * 86400;
const PAGE = 24;

function localTime(seconds) {
    const d = new Date(seconds * 1000);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function errorText(ctx, error) {
    const { t } = ctx;
    const messages = {
        INVALID_INPUT: t('请重新选择游戏和时间', 'Check your game and time'),
        INVALID_VERSION: t('请填写游戏版本，如 4.0.1，或留空', 'Enter a game version like 4.0.1 or leave it blank'),
        INVALID_START: t('请选择未来 7 天内的时间', 'Choose a time in the next 7 days'),
        READY_TOO_EARLY: t('开局前 30 分钟可以就绪', 'You can mark ready 30 minutes before the start'),
        EVENT_NOT_FOUND: t('这场约局已结束', 'This plan has ended'),
        RELAY_UNAVAILABLE: t('暂时连不上联机服务器，请稍后重试', 'Relay unavailable. Try again shortly.'),
        RATE_LIMITED: t('操作太频繁，请稍后重试', 'Too many requests. Try again shortly.'),
        AUTH_REQUIRED: t('登录已过期，请刷新页面', 'Session expired. Reload the page.'),
    };
    return messages[String(error?.code).toUpperCase()] ||
        t('操作失败，请检查网络后重试', 'Check your connection and try again');
}

function header(ctx, title, action = '') {
    return `<div class="pl-header">
        <button type="button" data-act="back" aria-label="${ctx.t('返回', 'Back')}">${ctx.icon('chevron-left', 24)}</button>
        <h1>${title}</h1>${action}
    </div>`;
}

function search(ctx, placeholder) {
    return `<label class="pl-search">${ctx.icon('search', 18)}
        <input type="search" placeholder="${placeholder}" aria-label="${placeholder}" autocomplete="off" maxlength="100">
    </label>`;
}

function gameKey(game) {
    // Different editions can intentionally share the same LCID.
    return game.game + '/' + game.app;
}

// A new plan can reuse a version from this account and edition. An existing
// membership always uses its own server value, including an explicit blank.
function localVersion(ctx, game, value) {
    if (!ctx.state.me?.id) return '';
    const key = 'rc.version.' + ctx.state.me.id + '.' + gameKey(game);
    try {
        if (value === undefined) return canonical(localStorage.getItem(key));
        if (value) localStorage.setItem(key, value);
        else localStorage.removeItem(key);
    } catch { /* Storage may be unavailable in a private tab. */ }
    return '';
}

function versionInput(ctx, value, busy = false) {
    return `<input id="pl-version" name="version" type="text" maxlength="32" value="${ctx.esc(value)}"
        autocomplete="off" autocapitalize="none" spellcheck="false" ${busy ? 'disabled' : ''}
        placeholder="${ctx.t('选填，如 4.0.1', 'Optional, e.g. 4.0.1')}">`;
}

function parseVersion(value) {
    return value.trim() ? canonical(value.trim()) || null : '';
}

function createForm(ctx, now) {
    const { el, state, t, esc, icon } = ctx;
    const requested = ctx.path.split('/')[2]?.toLowerCase();
    const editions = state.games.filter(g => g.game === requested);
    let selected = editions.length === 1 ? editions[0] : null;
    let choosing = !selected;
    let limit = PAGE;
    let saving = false;
    let createdId = null;
    let destroyed = false;
    const formTitle = t('发起约局', 'New plan');
    el.innerHTML = header(ctx, formTitle) + `
        <form class="pl-form" novalidate>
            <fieldset>
                <div class="pl-field">
                    <span class="pl-label">${t('游戏', 'Game')}</span>
                    <button type="button" class="pl-select" data-act="choose" aria-controls="pl-picker"></button>
                    <div id="pl-picker">
                        ${search(ctx, t('搜索游戏', 'Search games'))}
                        <div class="pl-games"></div>
                    </div>
                </div>
                <div class="pl-field pl-new-version">
                    <label class="pl-label" for="pl-version">${t('游戏版本', 'Game version')}</label>
                    ${versionInput(ctx, selected ? localVersion(ctx, selected) : '')}
                </div>
                <div class="pl-field">
                    <label class="pl-label" for="pl-starts">${t('开局时间', 'Start time')}
                        <span>${t('本地时间', 'Local time')}</span></label>
                    <input id="pl-starts" name="starts" type="datetime-local" required step="60">
                    <div class="pl-shortcuts"></div>
                </div>
            </fieldset>
            <div>
                <p class="pl-error" role="alert"></p>
                <button class="pl-button pl-primary pl-publish" type="submit">${t('发布约局', 'Create plan')}</button>
            </div>
        </form>`;
    const form = el.querySelector('form');
    const choose = el.querySelector('.pl-select');
    const picker = el.querySelector('#pl-picker');
    const query = picker.querySelector('input');
    const games = picker.querySelector('.pl-games');
    const starts = form.elements.starts;
    const version = form.elements.version;
    const error = form.querySelector('.pl-error');
    const shortcuts = form.querySelector('.pl-shortcuts');
    const publish = form.querySelector('.pl-publish');

    function choices() {
        const value = query.value.trim();
        if (value) return ctx.matchGames(value);
        const follows = new Set(state.follows);
        const rank = g => g.game === requested ? 0 : follows.has(g.game) ? 1 : 2;
        return [...state.games].sort((a, b) => rank(a) - rank(b));
    }

    function showChoices() {
        const list = choices();
        games.innerHTML = list.slice(0, limit).map(g =>
            `<button type="button" class="pl-choice" data-game="${esc(gameKey(g))}">
                ${ctx.art(g)}<span>${esc(ctx.gameName(g))}${g.source==='room'?' · '+t('公开房间','Public room'):''}</span>
                ${selected && gameKey(selected) === gameKey(g) ? icon('check', 18) : ''}
            </button>`).join('') || `<p class="pl-note">${t('没有找到游戏', 'No matching games')}</p>`;
        if (list.length > limit) games.insertAdjacentHTML('beforeend',
            `<button type="button" data-act="more" class="pl-text">${t('更多游戏', 'More games')}</button>`);
    }

    function showPicker() {
        choose.hidden = !selected;
        choose.setAttribute('aria-expanded', String(choosing));
        picker.hidden = !choosing;
        version.parentElement.hidden = choosing;
        publish.disabled = !selected || choosing;
        if (selected) choose.innerHTML = `${ctx.art(selected)}<span>${esc(ctx.gameName(selected))}</span>
            ${icon(choosing ? 'chevron-up' : 'chevron-down', 18)}`;
        if (choosing) showChoices();
    }

    function select(game) {
        if (!game) return;
        if (!selected || gameKey(selected) !== gameKey(game)) version.value = localVersion(ctx, game);
        selected = game;
        choosing = false;
        query.value = '';
        limit = PAGE;
        error.textContent = '';
        showPicker();
        choose.focus({ preventScroll: true });
    }

    function times() {
        const current = now();
        const evening = new Date(current * 1000);
        evening.setHours(20, 0, 0, 0);
        const tomorrow = evening.getTime() <= current * 1000;
        if (tomorrow) evening.setDate(evening.getDate() + 1);
        return [
            [t('半小时后', 'In 30 min'), current + 1800],
            [t('一小时后', 'In 1 hour'), current + 3600],
            [tomorrow ? t('明晚 20:00', 'Tomorrow 20:00') : t('今晚 20:00', 'Today 20:00'), evening.getTime() / 1000],
        ];
    }

    function showTimes() {
        starts.min = localTime(now() + 60);
        starts.max = localTime(now() + MAX_AHEAD);
        shortcuts.innerHTML = times().map(([label, seconds], index) =>
            `<button type="button" data-shortcut="${index}" aria-pressed="${starts.value === localTime(seconds)}">${label}</button>`
        ).join('');
    }

    starts.value = localTime(times()[0][1]);
    showTimes();
    showPicker();
    query.addEventListener('input', () => {
        limit = PAGE;
        games.scrollTop = 0;
        showChoices();
    });
    query.addEventListener('keydown', e => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            const matches = choices();
            if (query.value.trim() && matches.length === 1) select(matches[0]);
        } else if (e.key === 'Escape' && selected) {
            e.preventDefault();
            select(selected);
        }
    });
    version.addEventListener('input', () => { error.textContent = ''; });
    starts.addEventListener('input', () => {
        error.textContent = '';
        showTimes();
    });
    el.addEventListener('click', e => {
        const button = e.target.closest('button');
        if (!button || button.disabled) return;
        const { act, game, shortcut } = button.dataset;
        if (act === 'back') return ctx.back('plan');
        if (act === 'choose') {
            choosing = !choosing;
            showPicker();
            if (choosing) query.focus();
        } else if (act === 'more') {
            limit += PAGE;
            showChoices();
        } else if (game) {
            select(state.games.find(g => gameKey(g) === game));
        } else if (shortcut !== undefined) {
            starts.value = localTime(times()[Number(shortcut)][1]);
            error.textContent = '';
            showTimes();
        }
    });
    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (saving || destroyed || choosing || !selected) return;
        const report = parseVersion(version.value);
        if (report === null) {
            error.textContent = errorText(ctx, { code: 'INVALID_VERSION' });
            version.focus();
            return;
        }
        const seconds = Date.parse(starts.value) / 1000;
        const current = now();
        // Round-trip the local value to reject nonexistent wall times on DST changes.
        if (!createdId && (!Number.isSafeInteger(seconds) || seconds <= current || seconds > current + MAX_AHEAD ||
            localTime(seconds) !== starts.value)) {
            error.textContent = errorText(ctx, { code: 'INVALID_START' });
            starts.focus();
            return;
        }
        saving = true;
        publish.disabled = true;
        form.querySelector('fieldset').disabled = true;
        error.textContent = '';
        publish.textContent = createdId ? t('正在加载…', 'Loading…') : t('正在发布…', 'Creating…');
        try {
            if (!createdId) {
                const { game, app } = selected;
                const result = await ctx.api('plan.create', { game, app, starts: seconds, version: report });
                createdId = result.id;
                localVersion(ctx, selected, report);
            }
            await ctx.refresh();
            if (!destroyed) ctx.go('event/' + createdId);
        } catch (err) {
            if (!destroyed) error.textContent = createdId ?
                t('约局已发布，暂时无法加载详情', 'Plan created. Couldn’t load details.') : errorText(ctx, err);
        } finally {
            saving = false;
            form.querySelector('fieldset').disabled = Boolean(createdId);
            publish.disabled = false;
            publish.textContent = createdId ? t('查看约局', 'View plan') : t('发布约局', 'Create plan');
        }
    });
    return {
        update() {
            // Keep an explicit selection stable while refreshing the available time range.
            if (starts.min !== localTime(now() + 60)) showTimes();
        },
        destroy() { destroyed = true; },
    };
}

function actions(ctx, event, busy, detail) {
    const { t, icon } = ctx;
    const going = event.going ? t('已约', 'Going') : t('我也来', 'Join');
    const remind = event.remind ? t('已开提醒', 'Alerts on') : t('开房提醒', 'Room alert');
    return `<div class="pl-actions">
        <button type="button" class="pl-button" data-act="going" aria-pressed="${event.going}"
            ${busy ? 'disabled' : ''} title="${event.going ? t('退出约局', 'Leave plan') : going}">
            ${icon(event.going ? (detail ? 'minus' : 'check') : 'plus', 17)}${detail && event.going ? t('退出约局', 'Leave') : going}
        </button>
        <button type="button" class="pl-button" data-act="remind" aria-pressed="${event.remind}" ${busy ? 'disabled' : ''}>
            ${icon('bell', 16)}${remind}
        </button>
        <button type="button" class="pl-button" data-act="chat">${icon('message-circle', 16)}${t('群聊', 'Chat')}</button>
    </div>`;
}

function versionSummary(ctx, event, detail, mine) {
    const { t, esc } = ctx;
    const groups = event.versions || [];
    const saved = !detail && !event.going && mine;
    if (!groups.length && !saved) return '';
    const reports = groups.map(({ version, count }) =>
        `<span class="${event.myVersion === version ? 'pl-active' : ''}">v${esc(version)} × ${esc(count)}</span>`);
    if (saved) reports.push(`<span class="pl-active">${t('我', 'Me')} · v${esc(mine)}</span>`);

    // Some games only have a few confirmed incompatible pairs. Comparing
    // every group to the first one would miss conflicts between other pairs.
    let conflict = groups.find(row => incompatible(event.app, row.version, mine));
    let other = mine;
    for (let i = 1; !conflict && i < groups.length; i++) {
        other = groups[i].version;
        conflict = groups.find((row, j) => j < i && incompatible(event.app, row.version, other));
    }
    const warning = conflict ? t(`v${other} 与 v${conflict.version} 不兼容`,
        `v${other} and v${conflict.version} can’t play together`) : '';
    return `<span class="pl-versions">${groups.length ? t('游戏版本', 'Game versions') : ''}${reports.join('')}</span>
        ${warning ? `<span class="pl-warning">${esc(warning)}</span>` : ''}`;
}

function versionControl(ctx, event, editing, busy) {
    const { t, esc } = ctx;
    const label = t('我的游戏版本', 'My game version');
    const disabled = busy ? 'disabled' : '';
    if (event.going && !editing) {
        return `<button type="button" class="pl-edit-version" data-act="edit-version" ${disabled}>
            <span>${label}${event.myVersion ? ' · v' + esc(event.myVersion) : ''}</span>
            <span class="pl-active">${event.myVersion ? t('修改', 'Edit') : t('添加', 'Add')}</span>
        </button>`;
    }
    return `<div class="pl-version-entry">
        <label for="pl-version">${label}</label>
        ${versionInput(ctx, event.going ? event.myVersion : localVersion(ctx, event), busy)}
        ${event.going ? `
            <button type="button" class="pl-text" data-act="cancel-version" ${disabled}>${t('取消', 'Cancel')}</button>
            <button type="button" class="pl-button pl-primary" data-act="save-version" ${disabled}>${t('保存', 'Save')}</button>` : ''}
    </div>`;
}

function summary(ctx, event, current, detail, mine) {
    const { t, esc } = ctx;
    // ctx.date ends with a 24-hour clock. The localized day may contain spaces.
    const stamp = ctx.date(event.starts);
    const split = stamp.lastIndexOf(' ');
    const day = esc(stamp.slice(0, split));
    const clock = esc(stamp.slice(split + 1));
    return `<span class="pl-summary">
        <span class="pl-when">
            <time datetime="${new Date(event.starts * 1000).toISOString()}"><span>${day}</span> <strong>${clock}</strong></time>
            ${event.starts <= current ? `<span class="pl-live">${t('已开始', 'Started')}</span>` : ''}
        </span>
        <span class="pl-title">${detail ? ctx.art(event) : ''}<strong>${esc(ctx.gameName(event))}</strong></span>
        <span class="pl-stats">
            <span>${t(event.goingCount + ' 人想玩', event.goingCount + ' interested')}</span>
            <span class="${event.interested ? 'pl-active' : ''}">${t(event.interested + ' 人就绪', event.interested + ' ready')}</span>
        </span>
        ${versionSummary(ctx, event, detail, mine)}
    </span>`;
}

function matchedRooms(ctx, event) {
    const ids = new Set(event.roomIds);
    return ctx.state.rooms.filter(room => ids.has(room.id) && room.joinable && room.players < room.max &&
        (!room.appointmentId || room.appointmentId === event.id));
}

function roomRow(ctx, event, room) {
    const { t, esc, icon } = ctx;
    const status = room.appointmentId === event.id ? t('本场约局', 'Linked to this plan') :
        (!room.app || /^0+$/.test(room.app) || !event.app || /^0+$/.test(event.app) ?
            t('联机 ID 匹配', 'LCID match') : t('同款游戏', 'Same game'));
    const node = t(room.nodeZh, room.nodeEn) || room.nodeEn || room.nodeZh;
    return `<div class="pl-room" data-room="${esc(room.id)}">
        <button type="button" class="pl-room-info" data-act="room">
            <span><strong>${esc(room.host || ctx.gameName(room))}</strong>
                <small>${esc([room.version && 'v' + room.version.replace(/^v/i, ''), status, node,
                    room.players + '/' + room.max].filter(Boolean).join(' · '))}</small>
            </span>${icon('chevron-right', 16)}
        </button>
        <button type="button" class="pl-button" data-act="send">${icon('send', 16)}${t('发到主机', 'Send to Switch')}</button>
    </div>`;
}

function empty(ctx, label, action = '') {
    return `<div class="pl-empty">${ctx.icon('calendar-days', 30)}<p>${label}</p>${action}</div>`;
}

function eventDetail(ctx, event, current, busy, editing, mine) {
    const { t, icon, esc } = ctx;
    const invite = event ? `<button type="button" class="pl-text" data-act="invite">${icon('user-plus', 18)}${t('邀请', 'Invite')}</button>` : '';
    const top = header(ctx, t('约局详情', 'Plan details'), invite);
    if (ctx.state.plansAvailable === false)
        return top + empty(ctx, t('暂时连不上联机服务器', 'Relay unavailable'));
    if (!event)
        return top + empty(ctx, t('这场约局已结束', 'This plan has ended'),
            `<button type="button" class="pl-text" data-act="list">${t('查看其他约局', 'View other plans')}</button>`);

    const open = current >= event.starts - READY_BEFORE;
    const candidates = open ? matchedRooms(ctx, event) : [];
    const rooms = candidates.filter(room => !incompatible(event.app, room.version, mine));
    const hidden = candidates.length - rooms.length;
    const readyHint = open ? t('每次就绪有效 5 分钟', 'Ready status lasts 5 minutes') :
        t('开局前 30 分钟可就绪', 'Ready opens 30 minutes before the start');
    const roomHint = open ? t('暂无可加入的房间', 'No rooms open yet') :
        t('开局前 30 分钟开始匹配房间', 'Room matching starts 30 minutes before the plan');
    return `${top}
        <section class="pl-card pl-detail" data-id="${esc(event.id)}">
            ${summary(ctx, event, current, true, mine)}
            ${versionControl(ctx, event, editing, busy)}
            ${actions(ctx, event, busy, true)}
            <div class="pl-ready">
                <span class="pl-note">${readyHint}</span>
                <button type="button" class="pl-button pl-primary" data-act="ready" aria-pressed="${event.ready}"
                    ${busy || !open ? 'disabled' : ''}>${icon(event.ready ? 'minus' : 'check', 17)}${event.ready ? t('取消就绪', 'Unready') : t('我已就绪', 'I’m ready')}</button>
            </div>
        </section>
        <section class="pl-rooms">
            <h2>${t('可加入的房间', 'Available rooms')}</h2>
            ${hidden ? `<p class="pl-warning">${t(`已隐藏 ${hidden} 个与你的版本不兼容的房间`,
                `${hidden} ${hidden === 1 ? 'room' : 'rooms'} hidden due to incompatible versions`)}</p>` : ''}
            ${candidates.length ? rooms.map(room => roomRow(ctx, event, room)).join('') : `<p class="pl-note">${roomHint}</p>`}
        </section>`;
}

function plansList(ctx, current, query, mine, limit, pending) {
    const { t, icon, esc } = ctx;
    if (ctx.state.plansAvailable === false) return empty(ctx, t('暂时连不上联机服务器', 'Relay unavailable'));
    const needle = query.trim().toLowerCase();
    const matches = needle ? new Set(ctx.matchGames(needle).map(gameKey)) : null;
    const events = ctx.state.events.filter(event => {
        if (event.starts + GRACE <= current || (mine && !event.going)) return false;
        return !matches || matches.has(gameKey(event)) || [event.zh, event.en, event.game, ctx.gameName(event)]
            .some(value => value && value.toLowerCase().includes(needle));
    }).sort((a, b) => a.starts - b.starts);
    if (!events.length) {
        const label = needle ? t('没有找到相关约局', 'No matching plans') :
            mine ? t('你还没参加约局', 'You haven’t joined any plans') : t('暂无约局', 'No plans yet');
        return empty(ctx, label);
    }
    return events.slice(0, limit).map(event => `
        <article class="pl-card" data-id="${esc(event.id)}">
            <button type="button" class="pl-open" data-act="open">
                ${summary(ctx, event, current, false, event.going ? event.myVersion : localVersion(ctx, event))}${icon('chevron-right', 17)}
            </button>
            ${actions(ctx, event, pending.has(event.id), false)}
        </article>`).join('') + (events.length > limit ?
            `<button type="button" class="pl-text" data-act="more">${t('查看更多', 'Show more')}</button>` : '');
}

export function mount(ctx) {
    const { el, state, t, icon } = ctx;
    el.classList.add('pl-page');
    let serverTime = state.now;
    let offset = Number.isFinite(serverTime) ? serverTime - Date.now() / 1000 : 0;
    function now() {
        if (serverTime !== state.now && Number.isFinite(state.now)) {
            serverTime = state.now;
            offset = serverTime - Date.now() / 1000;
        }
        return Math.floor(Date.now() / 1000 + offset);
    }
    const detail = ctx.path.startsWith('event/');
    const id = detail ? ctx.path.slice('event/'.length) : null;
    if (ctx.path === 'plan/new' || ctx.path.startsWith('plan/new/')) return createForm(ctx, now);

    let mine = false;
    let editing = false;
    let draft = null;
    let wasGoing;
    let limit = PAGE;
    let destroyed = false;
    let last = '';
    let timer;
    const pending = new Set();
    if (!detail) el.innerHTML = `<div class="pl-head">
        <h1>${t('约局', 'Plans')}</h1>
        <button type="button" class="pl-text" data-act="new">${icon('plus', 18)}${t('发起约局', 'New plan')}</button>
    </div>
    <div class="pl-filters">
        ${search(ctx, t('搜索游戏', 'Search games'))}
        <button type="button" class="pl-button" data-act="mine" aria-pressed="false">${t('我参与的', 'My plans')}</button>
    </div>
    <div class="pl-list"></div>`;
    const list = detail ? el.appendChild(document.createElement('div')) : el.querySelector('.pl-list');
    const query = el.querySelector('input');
    const find = eventId => state.plansAvailable !== false &&
        state.events.find(event => event.id === eventId && event.starts + GRACE > now());

    function myVersion(event) {
        if (event.going) return event.myVersion;
        return draft === null ? localVersion(ctx, event) : canonical(draft.trim());
    }

    function render() {
        if (destroyed) return;
        const current = now();
        const event = detail && find(id);
        if (event && wasGoing !== event.going) {
            wasGoing = event.going;
            editing = false;
            draft = null;
        }
        const markup = detail ? eventDetail(ctx, event, current, pending.has(id), editing, event && myVersion(event)) :
            plansList(ctx, current, query.value, mine, limit, pending);
        if (last !== markup) {
            last = markup;
            const focused = list.contains(document.activeElement) ? document.activeElement : null;
            const row = focused?.closest('[data-id]')?.dataset.id;
            const room = focused?.closest('[data-room]')?.dataset.room;
            list.innerHTML = markup;
            const input = detail && list.querySelector('#pl-version');
            if (input && draft !== null) input.value = draft;
            if (input && focused?.id === 'pl-version') {
                input.focus({ preventScroll: true });
                input.setSelectionRange(focused.selectionStart, focused.selectionEnd);
            } else if (focused?.dataset.act) {
                [...list.querySelectorAll('button')].find(button => button.dataset.act === focused.dataset.act &&
                    button.closest('[data-id]')?.dataset.id === row && button.closest('[data-room]')?.dataset.room === room)
                    ?.focus({ preventScroll: true });
            }
        }
        clearTimeout(timer);
        let next = current + 60;
        for (const item of detail ? (event ? [event] : []) : state.events) {
            for (const edge of [item.starts - READY_BEFORE, item.starts, item.starts + GRACE])
                if (edge > current) next = Math.min(next, edge);
        }
        timer = setTimeout(render, (next - current) * 1000);
    }

    async function toggle(event, field, saveVersion = false) {
        if (pending.has(event.id)) return;
        const value = saveVersion || !event[field];
        const payload = { id: event.id, [field]: value };
        const joining = !event.going && value && (field === 'going' || field === 'ready');
        if (saveVersion || joining) {
            const input = detail && list.querySelector('#pl-version');
            const version = input ? parseVersion(input.value) : localVersion(ctx, event);
            if (version === null) {
                ctx.toast(errorText(ctx, { code: 'INVALID_VERSION' }));
                input.focus();
                return;
            }
            if (saveVersion || version || draft !== null) payload.version = version;
        }
        pending.add(event.id);
        render();
        try {
            await ctx.api('plan.' + field, payload);
            if (payload.version !== undefined) localVersion(ctx, event, payload.version);
            if (saveVersion) {
                editing = false;
                draft = null;
            }
            await ctx.refresh();
        } catch (err) {
            if (!destroyed) ctx.toast(errorText(ctx, err));
            if (err?.status === 404 || err?.status === 409) await ctx.refresh().catch(() => {});
        } finally {
            pending.delete(event.id);
            render();
        }
    }

    function click(e) {
        const button = e.target.closest('button[data-act]');
        if (!button || button.disabled) return;
        const { act } = button.dataset;
        if (act === 'new') return ctx.go('plan/new');
        if (act === 'list') return ctx.go('plan');
        if (act === 'back') return ctx.back('plan');
        if (act === 'mine') {
            mine = !mine;
            button.setAttribute('aria-pressed', String(mine));
            limit = PAGE;
            return render();
        }
        if (act === 'more') {
            limit += PAGE;
            return render();
        }
        const event = find(id || button.closest('[data-id]')?.dataset.id);
        if (!event) return render();
        if (act === 'open') return ctx.go('event/' + event.id);
        if (act === 'invite') return ctx.invite({ kind: 'event', id: event.id });
        if (act === 'chat') return ctx.go('chat/event:' + event.id);
        if (act === 'edit-version' || act === 'cancel-version') {
            editing = act === 'edit-version';
            draft = null;
            render();
            list.querySelector(editing ? '#pl-version' : '[data-act=edit-version]')?.focus();
            return;
        }
        if (act === 'save-version' && editing && event.going) return toggle(event, 'going', true);
        if (['going', 'ready', 'remind'].includes(act)) return toggle(event, act);
        const roomId = button.closest('[data-room]')?.dataset.room;
        const room = matchedRooms(ctx, event).find(item => item.id === roomId);
        if (!room || incompatible(event.app, room.version, myVersion(event))) return render();
        if (act === 'room') return ctx.go('room/' + room.id);
        if (act === 'send') return ctx.sendRoom(room);
    }

    query?.addEventListener('input', () => { limit = PAGE; render(); });
    if (detail) {
        list.addEventListener('input', e => {
            if (e.target.id !== 'pl-version') return;
            draft = e.target.value;
            if (!editing) render();
        });
        list.addEventListener('keydown', e => {
            if (e.target.id !== 'pl-version' || e.isComposing) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                list.querySelector(editing ? '[data-act=save-version]' : '[data-act=going]')?.click();
            } else if (e.key === 'Escape' && editing) list.querySelector('[data-act=cancel-version]')?.click();
        });
    }
    el.addEventListener('click', click);
    document.addEventListener('visibilitychange', render);
    render();
    return {
        update(change) {
            if (['sync', 'plans', 'lobby', 'account'].includes(change.type)) render();
        },
        destroy() {
            destroyed = true;
            clearTimeout(timer);
            el.removeEventListener('click', click);
            document.removeEventListener('visibilitychange', render);
        },
    };
}
