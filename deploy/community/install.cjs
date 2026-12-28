'use strict';

// Only built-in modules run as root. systemd launches the application under its own UID.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const source = path.resolve(__dirname, '../..');
const account = 'roomcircuit-community';
const unit = account + '.service';
const app = '/opt/roomcircuit-community';
const releases = app + '/releases';
const current = app + '/current';
const config = '/etc/roomcircuit-community/community.env';
const data = '/var/lib/roomcircuit-community';
const service = '/etc/systemd/system/' + unit;
const defaults = {
    ROOMCIRCUIT_RELAY_URL: 'http://127.0.0.1:11464',
    ROOMCIRCUIT_DB: data + '/community.sqlite',
    PORT: '11465',
};

function check(value, message) {
    if (!value) throw new Error(message);
}

function https(value) {
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password;
}

function validate(text) {
    const values = new Map();
    for (const [i, line] of text.split(/\r?\n/).entries()) {
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        const pair = /^([A-Z_]+)=([A-Za-z0-9_./:\-@+%]+)$/.exec(line);
        check(pair, 'Expected NAME=value on line ' + (i + 1));
        const [, name, value] = pair;
        check(!values.has(name), 'Repeated ' + name);
        values.set(name, value);
        let valid = defaults[name] === value;
        if (name === 'ROOMCIRCUIT_COMMUNITY_KEY') valid = /^[A-Za-z0-9_-]{32,128}$/.test(value);
        if (name === 'ROOMCIRCUIT_ORIGIN' || name === 'ROOMCIRCUIT_WEB_ORIGIN')
            valid = (https(value) && new URL(value).origin === value) ||
                (name === 'ROOMCIRCUIT_WEB_ORIGIN' && value === defaults.ROOMCIRCUIT_RELAY_URL);
        if (name === 'ROOMCIRCUIT_TRANSLATE_URL') valid = value === 'http://127.0.0.1:5108/translate';
        if (name === 'WEB_PUSH_SUBJECT') valid = https(value) || /^mailto:[^@]+@[^@]+$/.test(value);
        check(valid, 'Invalid or unmanaged setting ' + name);
    }
    for (const name of ['ROOMCIRCUIT_ORIGIN', 'ROOMCIRCUIT_COMMUNITY_KEY'])
        check(values.has(name), 'Required setting missing: ' + name);
}

function initialConfig(env) {
    const values = { ...defaults };
    for (const name of [...Object.keys(defaults), 'ROOMCIRCUIT_ORIGIN', 'ROOMCIRCUIT_COMMUNITY_KEY',
        'ROOMCIRCUIT_WEB_ORIGIN', 'ROOMCIRCUIT_TRANSLATE_URL', 'WEB_PUSH_SUBJECT']) {
        if (env[name] !== undefined) {
            check(!/[\r\n]/.test(env[name]), 'Invalid ' + name);
            values[name] = env[name];
        }
    }
    return Object.entries(values).map(([key, value]) => key + '=' + value + '\n').join('');
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const command = (bin, ...args) => execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const succeeds = (bin, ...args) => spawnSync(bin, args, { stdio: 'ignore' }).status === 0;
const ctl = action => command('systemctl', action, unit);

function directory(dir, mode = 0o755) {
    if (!stat(dir)) fs.mkdirSync(dir, { mode });
    const info = stat(dir);
    check(info.isDirectory() && fs.realpathSync(dir) === dir && info.uid === 0 && !(info.mode & 0o022),
        'Unsafe directory ' + dir);
    fs.chmodSync(dir, mode);
}

function regular(file, rootOwned = false) {
    const info = stat(file);
    check(info?.isFile() && fs.realpathSync(file) === file && info.nlink === 1 &&
        (!rootOwned || (info.uid === 0 && !(info.mode & 0o022))), 'Unsafe file ' + file);
    return fs.readFileSync(file);
}

function ensureAccount() {
    if (!succeeds('getent', 'passwd', account))
        command('useradd', '--system', '--user-group', '--no-create-home', '--home-dir', data,
            '--shell', '/usr/sbin/nologin', account);
    const [, , uid, gid, , home, shell] = command('getent', 'passwd', account).split(':');
    check(Number(uid) > 0 && Number(gid) > 0 && home === data && /\/(?:nologin|false)$/.test(shell) &&
        command('id', '-gn', account) === account && command('id', '-G', account) === gid,
        'Unexpected existing service account');
    if (!stat(data)) fs.mkdirSync(data, { mode: 0o700 });
    const info = stat(data);
    check(info.isDirectory() && fs.realpathSync(data) === data && [0, Number(uid)].includes(info.uid),
        'Unsafe state directory');
    fs.chmodSync(data, 0o700);
    fs.chownSync(data, Number(uid), Number(gid));
    for (const file of fs.readdirSync(data)) {
        const entry = stat(path.join(data, file));
        check(!entry.isSymbolicLink() && (!entry.isFile() || entry.nlink === 1), 'Link in state directory');
    }
}

function prepareRelease(node) {
    const manifest = regular(source + '/SHA256SUMS');
    const files = new Map([['SHA256SUMS', manifest]]);
    for (const line of manifest.toString().trimEnd().split('\n')) {
        const pair = /^([0-9a-f]{64})  ([A-Za-z0-9_.@+/-]+)$/.exec(line);
        check(pair && !pair[2].split('/').some(p => !p || p === '.' || p === '..') && !files.has(pair[2]),
            'Invalid SHA256SUMS entry');
        const [, hash, name] = pair;
        const bytes = regular(path.join(source, name));
        check(digest(bytes) === hash, 'Checksum mismatch for ' + name);
        files.set(name, bytes);
    }
    for (const name of ['LICENSE', 'common/node-catalog.json', 'compatibility/title-catalog/catalog.json',
        'compatibility/title-catalog/LICENSE.titledb', 'server/community/server.js', 'server/community/package-lock.json',
        'server/community/web/index.html', 'server/community/web/licences.txt', 'server/community/web/sw.js',
        'server/community/node_modules/ws/package.json', 'server/community/node_modules/web-push/package.json',
        'deploy/community/install-systemd.sh', 'deploy/community/install.cjs', 'deploy/community/' + unit])
        check(files.has(name), 'Missing runtime file ' + name);
    files.set(unit, Buffer.from(files.get('deploy/community/' + unit).toString().replace('@NODE@', node)));
    const release = releases + '/' + digest(Buffer.concat([manifest, files.get(unit)])).slice(0, 24);
    if (stat(release)) {
        directory(release);
        const installed = fs.readdirSync(release, { recursive: true });
        for (const name of installed) {
            const info = stat(path.join(release, name));
            if (info?.isDirectory()) check(info.uid === 0 && !(info.mode & 0o022), 'Unsafe release subdirectory');
            else check(files.has(name), 'Unexpected file in release');
        }
        for (const [name, bytes] of files)
            check(regular(path.join(release, name), true).equals(bytes), 'Altered release file ' + name);
    } else {
        const stage = fs.mkdtempSync(releases + '/.stage-');
        try {
            for (const [name, bytes] of files) {
                const file = path.join(stage, name);
                fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
                fs.writeFileSync(file, bytes, { mode: name.endsWith('install-systemd.sh') ? 0o755 : 0o644, flag: 'wx' });
            }
            fs.chmodSync(stage, 0o755);
            fs.renameSync(stage, release);
        } finally {
            if (stat(stage)) fs.rmSync(stage, { recursive: true });
        }
    }
    command('systemd-analyze', 'verify', release + '/' + unit);
    return { release, contents: files.get(unit) };
}

function atomic(file, value) {
    if (value === undefined) return fs.unlinkSync(file);
    const temp = file + '.next-' + randomBytes(8).toString('hex');
    if (file === current) fs.symlinkSync(value, temp);
    else fs.writeFileSync(temp, value, { flag: 'wx', mode: 0o644 });
    try { fs.renameSync(temp, file); }
    finally { if (stat(temp)) fs.unlinkSync(temp); }
}

function verifyListener() {
    const pid = command('systemctl', 'show', '--property=MainPID', '--value', unit);
    check(/^[1-9][0-9]*$/.test(pid), 'Missing community service process');
    const uid = command('id', '-u', account);
    const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
    check(/^Uid:\s+(\d+)/m.exec(status)?.[1] === uid, 'Unexpected community process owner');
    // Check all listeners owned by the dedicated UID, including child processes.
    const addresses = [];
    for (const proto of ['tcp', 'tcp6']) {
        const file = '/proc/net/' + proto;
        if (!fs.existsSync(file)) continue;
        for (const row of fs.readFileSync(file, 'utf8').split('\n')) {
            const fields = row.trim().split(/\s+/);
            if (fields[3] === '0A' && fields[7] === uid) addresses.push(fields[1]);
        }
    }
    check(addresses.length === 1 && addresses[0] === '0100007F:' + Number(defaults.PORT).toString(16).toUpperCase(),
        'Community must listen only on 127.0.0.1:' + defaults.PORT);
}

async function ready() {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        try {
            const response = await fetch('http://127.0.0.1:' + defaults.PORT + '/healthz',
                { signal: AbortSignal.timeout(1000), redirect: 'error' });
            if (response.status === 200 && (await response.json()).ok === true &&
                    succeeds('systemctl', 'is-active', '--quiet', unit)) {
                verifyListener();
                return;
            }
        } catch (error) { if (error.name !== 'TypeError' && error.name !== 'TimeoutError') throw error; }
        await delay(250);
    }
    throw new Error('GET /healthz failed on the loopback listener');
}

async function install() {
    const node = process.execPath;
    check(process.getuid() === 0 && Number(process.versions.node.split('.')[0]) >= 24 &&
        /^\/[A-Za-z0-9_./-]+$/.test(node), 'Use root and an absolute Node.js 24+ path');
    process.umask(0o022);
    check(fs.realpathSync(path.dirname(service)) === path.dirname(service), 'Unsafe unit directory');
    directory(app);
    directory(releases);
    directory(path.dirname(config), 0o700);
    const previous = stat(current) && fs.readlinkSync(current);
    if (previous) {
        check(path.dirname(previous) === releases && /^[a-f0-9]{24}$/.test(path.basename(previous)) &&
            stat(previous)?.isDirectory(), 'Unexpected current release pointer');
        directory(previous);
        regular(previous + '/server/community/server.js', true);
    }
    const oldUnit = stat(service) && regular(service, true);
    check(Boolean(previous) === Boolean(oldUnit), 'Incomplete community installation');
    const existing = stat(config);
    const text = existing ? regular(config, true).toString() : initialConfig(process.env);
    delete process.env.ROOMCIRCUIT_COMMUNITY_KEY;
    validate(text);
    const { release, contents } = prepareRelease(node);
    ensureAccount();
    if (existing) fs.chmodSync(config, 0o600);
    else fs.writeFileSync(config, text, { flag: 'wx', mode: 0o600 });

    const active = succeeds('systemctl', 'is-active', '--quiet', unit);
    const enabled = succeeds('systemctl', 'is-enabled', '--quiet', unit);
    check(previous || (!active && !enabled), 'A different community service is already registered');
    let unitChanged = false, switched = false;
    try {
        atomic(service, contents);
        unitChanged = true;
        atomic(current, release);
        switched = true;
        command('systemctl', 'daemon-reload');
        ctl('restart');
        await ready();
        if (!enabled) ctl('enable');
    } catch (error) {
        console.error('Community startup failed. Restoring previous release:', previous || '(none)');
        if (switched) {
            succeeds('systemctl', 'stop', unit);
            if (!enabled) succeeds('systemctl', 'disable', unit);
            atomic(current, previous);
        }
        if (unitChanged) atomic(service, oldUnit);
        command('systemctl', 'daemon-reload');
        if (switched && active) {
            ctl('start');
            await ready();
        }
        throw error;
    }
    console.log('Community ready on 127.0.0.1:' + defaults.PORT, release);
    if (previous && previous !== release) console.log('Previous release:', previous);
}

if (require.main === module) install().catch(error => {
    console.error('Community installation failed:', error.message);
    process.exitCode = 1;
});

module.exports = { validate, initialConfig };
