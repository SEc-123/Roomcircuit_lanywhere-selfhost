'use strict';

const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const DUMMY_SALT = randomBytes(16);
const DAY = 86400;
const GUEST_AGE = 365 * DAY;
const ACCOUNT_AGE = 30 * DAY;
let pendingHashes = 0;

function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code });
}

function username(value) {
    if (typeof value === 'string' && value.length <= 128 && !/\p{Cc}/u.test(value)) {
        const name = value.normalize('NFKC').trim();
        if (Buffer.byteLength(name) <= 64 && /^[\p{L}\p{Nd}_-]{2,24}$/u.test(name) && /[\p{L}\p{Nd}]/u.test(name) &&
            !/\p{Default_Ignorable_Code_Point}/u.test(name)) return name;
    }
    return null;
}

function password(value) {
    const length = typeof value === 'string' && value.length <= 256 ? [...value].length : 0;
    if (length < 8 || length > 128 || !value.isWellFormed() || !value.trim()) {
        fail(400, 'invalid_password', '密码需为 8 至 128 个字符。');
    }
    return value;
}

async function key(password, salt) {
    // Bound memory and libuv pool use even across several service instances in one process.
    if (pendingHashes >= 2) fail(429, 'auth_busy', '同时登录的人较多，请稍后再试。');
    pendingHashes++;
    try {
        return await derive(password, salt, 32, SCRYPT);
    } finally {
        pendingHashes--;
    }
}

async function hashPassword(value) {
    const salt = randomBytes(16);
    const bytes = await key(value, salt);
    return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), bytes.toString('hex')].join('$');
}

async function matches(value, hash) {
    // Unknown accounts follow the same KDF path. Never accept work parameters from a record.
    const match = /^scrypt\$32768\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(hash || '');
    const salt = match ? Buffer.from(match[1], 'hex') : DUMMY_SALT;
    const expected = match ? Buffer.from(match[2], 'hex') : Buffer.alloc(32);
    return timingSafeEqual(await key(value, salt), expected) && Boolean(match);
}

function digest(token) {
    return createHash('sha256').update(token).digest('hex');
}

function cookieHash(req, name) {
    let token;
    for (const part of (req.headers.cookie || '').split(';')) {
        const pair = part.trim();
        if (!pair.startsWith(name + '=')) continue;
        if (token !== undefined) return null;
        token = pair.slice(name.length + 1);
    }
    return token && /^[\w-]{43}$/.test(token) ? digest(token) : null;
}

function publicUser(row) {
    return row ? { id: row.id, name: row.name, guest: row.username_key === null } : null;
}

function createIdentity(db, { secureCookies = true, now = Date.now, onRevokeAll } = {}) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL UNIQUE,
            username_key TEXT UNIQUE,
            password_hash TEXT,
            created_at INTEGER NOT NULL,
            auth_epoch INTEGER NOT NULL DEFAULT 0,
            CHECK ((username_key IS NULL) = (password_hash IS NULL))
        );
        CREATE TABLE IF NOT EXISTS identity_sessions (
            token_hash TEXT PRIMARY KEY NOT NULL,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('active', 'resume')),
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS identity_sessions_user ON identity_sessions(user_id, expires_at);
        CREATE INDEX IF NOT EXISTS identity_sessions_expiry ON identity_sessions(expires_at);
    `);

    const prefix = secureCookies ? '__Host-' : '';
    const sessionName = prefix + 'rc_session';
    const resumeName = prefix + 'rc_guest';
    const byId = db.prepare('SELECT id, name, username_key FROM users WHERE id = ?');
    const byKey = db.prepare('SELECT * FROM users WHERE username_key = ?');
    const byGuest = db.prepare('SELECT id, name, username_key FROM users WHERE name = ? AND username_key IS NULL');
    const byToken = db.prepare(`
        SELECT u.id, u.name, u.username_key, s.token_hash
        FROM identity_sessions s JOIN users u ON s.user_id = u.id
        WHERE s.token_hash = ? AND s.kind = ? AND s.expires_at > ?
          AND (s.kind = 'active' OR u.username_key IS NULL)
    `);
    const remove = db.prepare('DELETE FROM identity_sessions WHERE token_hash = ?');
    const removeAll = db.prepare('DELETE FROM identity_sessions WHERE user_id = ?');
    const addGuest = db.prepare('INSERT INTO users(id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
    const addSession = db.prepare('INSERT INTO identity_sessions(token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)');
    const prune = db.prepare(`DELETE FROM identity_sessions WHERE token_hash IN (
        SELECT token_hash FROM identity_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 128
    )`);
    const failures = new Map();

    function getUser(id) {
        return typeof id === 'string' && id.length <= 64 && !id.includes('\0') ? publicUser(byId.get(id)) : null;
    }

    function findUser(value) {
        const name = username(value);
        if (name) return publicUser(byKey.get(name.toLowerCase()));
        if (typeof value === 'string' && /^访客·[A-F0-9]{10}$/.test(value)) return publicUser(byGuest.get(value));
        return null;
    }

    function session(req, kind = 'active') {
        const hash = cookieHash(req, kind === 'active' ? sessionName : resumeName);
        return hash ? byToken.get(hash, kind, now()) : null;
    }

    function current(req) {
        return publicUser(session(req));
    }

    function checkSession(req, previous) {
        if (!previous || session(req)?.token_hash !== previous.token_hash) {
            fail(401, 'session_expired', '当前身份已失效，请刷新后重试。');
        }
    }

    function cookie(name, token = '', age = 0) {
        return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secureCookies ? '; Secure' : ''}`;
    }

    // No awaited work inside a write transaction. Expose cookies only after commit.
    function write(res, fn) {
        const cookies = [];
        db.exec('BEGIN IMMEDIATE');
        let result;
        try {
            result = fn(cookies);
            db.exec('COMMIT');
        } catch (error) {
            if (db.isTransaction) db.exec('ROLLBACK');
            throw error;
        }
        // Logout and bootstrap can share one response. Keep a single final value per cookie.
        const prior = [].concat(res.getHeader('Set-Cookie') || []);
        const retained = prior.filter(line => !cookies.some(next => next.startsWith(line.split('=')[0] + '=')));
        res.setHeader('Set-Cookie', retained.concat(cookies));
        return result;
    }

    function issue(cookies, user, kind = 'active') {
        const age = user.guest ? GUEST_AGE : ACCOUNT_AGE;
        const token = randomBytes(32).toString('base64url');
        const time = now();
        prune.run(time);
        if (!user.guest) {
            db.prepare(`DELETE FROM identity_sessions WHERE token_hash IN (
                SELECT token_hash FROM identity_sessions WHERE user_id = ?
                ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET 31
            )`).run(user.id);
        }
        addSession.run(digest(token), user.id, kind, time + age * 1000);
        if (kind === 'active') cookies.unshift(cookie(sessionName, token, age));
        else cookies.push(cookie(resumeName, token, age));
        return user;
    }

    function ensure(req, res) {
        const existing = current(req);
        if (existing) return existing;
        return write(res, cookies => {
            // A saved guest can be restored only here, never during a write as another account.
            const saved = session(req, 'resume');
            if (saved) {
                remove.run(saved.token_hash);
                cookies.push(cookie(resumeName));
                return issue(cookies, publicUser(saved));
            }
            for (let i = 0; i < 4; i++) {
                const id = 'u_' + randomBytes(16).toString('base64url');
                const name = '访客·' + randomBytes(5).toString('hex').toUpperCase();
                if (addGuest.run(id, name, now()).changes) return issue(cookies, { id, name, guest: true });
            }
            fail(503, 'guest_unavailable', '暂时无法创建访客，请稍后再试。');
        });
    }

    async function authenticate(name, value) {
        const label = name.toLowerCase();
        const previous = failures.get(label);
        if (previous && previous.until > now() && previous.count >= 8) {
            fail(429, 'too_many_attempts', '登录尝试过多，请稍后再试。');
        }
        const account = byKey.get(label);
        if (!await matches(value, account?.password_hash)) {
            const entry = failures.get(label);
            if (entry && entry.until > now()) entry.count++;
            else {
                if (failures.size >= 4096) failures.delete(failures.keys().next().value);
                failures.set(label, { count: 1, until: now() + 60000 });
            }
            fail(401, 'invalid_credentials', '用户名或密码不正确。');
        }
        failures.delete(label);
        return account;
    }

    async function register(req, res, input) {
        const guest = session(req);
        if (!guest) fail(401, 'session_expired', '请先进入访客身份。');
        if (guest.username_key !== null) fail(409, 'already_registered', '当前身份已注册。');
        const name = username(input?.username);
        if (!name) fail(400, 'invalid_username', '用户名需为 2 至 24 个字符，最多 64 字节，可用中文、字母、数字、下划线和短横线。');
        const label = name.toLowerCase();
        const hash = await hashPassword(password(input?.password));
        return write(res, cookies => {
            checkSession(req, guest);
            if (byKey.get(label)) fail(409, 'username_taken', '这个用户名已经有人使用。');
            db.prepare('UPDATE users SET name = ?, username_key = ?, password_hash = ? WHERE id = ?')
                .run(name, label, hash, guest.id);
            removeAll.run(guest.id);
            failures.delete(label);
            cookies.push(cookie(resumeName));
            return issue(cookies, { id: guest.id, name, guest: false });
        });
    }

    async function login(req, res, input) {
        const previous = session(req);
        const name = username(input?.username);
        if (!name) fail(401, 'invalid_credentials', '用户名或密码不正确。');
        const account = await authenticate(name, password(input?.password));
        return write(res, cookies => {
            if (previous) checkSession(req, previous);
            const latest = byKey.get(account.username_key);
            if (latest?.id !== account.id || latest.auth_epoch !== account.auth_epoch) {
                fail(401, 'session_expired', '账号状态已改变，请重新登录。');
            }
            if (previous) {
                remove.run(previous.token_hash);
                if (previous.username_key === null) issue(cookies, publicUser(previous), 'resume');
            }
            return issue(cookies, publicUser(latest));
        });
    }

    function revokeAll(id) {
        db.prepare('UPDATE users SET auth_epoch = auth_epoch + 1 WHERE id = ?').run(id);
        removeAll.run(id);
        // Device/push stores share this SQLite transaction and must use synchronous operations.
        if (onRevokeAll?.(id)?.then) throw new TypeError('onRevokeAll must be synchronous');
    }

    function logout(req, res, all = false) {
        return write(res, cookies => {
            const active = session(req);
            if (active && all) revokeAll(active.id);
            else if (active) remove.run(active.token_hash);
            cookies.push(cookie(sessionName));
        });
    }

    async function changePassword(req, res, input) {
        const active = session(req);
        if (!active || active.username_key === null) fail(401, 'login_required', '请先登录账号。');
        const next = password(input?.newPassword);
        const account = await authenticate(active.name, password(input?.currentPassword));
        if (next === input.currentPassword) fail(400, 'password_unchanged', '请使用与当前密码不同的新密码。');
        const hash = await hashPassword(next);
        return write(res, cookies => {
            checkSession(req, active);
            db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, account.id);
            revokeAll(account.id);
            return issue(cookies, publicUser(account));
        });
    }

    return { current, ensure, getUser, findUser, register, login, logout, changePassword };
}

module.exports = { createIdentity };
