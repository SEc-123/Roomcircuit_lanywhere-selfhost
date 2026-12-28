'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { parseEndpoint } = require(fs.existsSync(path.join(__dirname, 'regional-directory.js')) ?
    './regional-directory.js' : '../server/relay/regional-directory.js');
const { validOrigin, validRelayHost } = require(fs.existsSync(path.join(__dirname, 'appointments-web.js')) ?
    './appointments-web.js' : '../server/relay/appointments-web.js');

// Keep the managed service ports and state directory in the unit, and only
// accept managed tuning, regional addresses, operations and feed credentials here.
const integerRanges = new Map([
    ['LANYWHERE_LANPLAY_PORT', [0, 65535]],
    ['ROOMCIRCUIT_EDEN_PORT', [0, 65535]],
    ['ROOMCIRCUIT_YUZU_PORT', [0, 65535]],
    ['ROOMCIRCUIT_RYULDN_PORT', [0, 65535]],
    ['ROOMCIRCUIT_WEB_PORT', [0, 65535]],
    ['LANYWHERE_ENABLE_PUBLIC_UPSTREAM', [0, 1]],
    ['LANYWHERE_ENABLE_COMMUNITY_DIRECT', [0, 1]],
    ['LANYWHERE_ENABLE_LANPLAY_UPSTREAM', [0, 1]],
    ['LANYWHERE_MAX_CONNECTIONS', [1, 16000]],
    ['LANYWHERE_MAX_CONNECTIONS_PER_IP', [1, 1024]],
    ['LANYWHERE_CONTROL_FRAMES_PER_SEC', [1, 10000]],
    ['LANYWHERE_DATA_BYTES_PER_SEC', [1, 64 * 1024 * 1024]],
    ['LANYWHERE_DATA_PACKETS_PER_SEC', [1, 10000]],
    ['LANYWHERE_GRACE_MS', [1, 300000]],
    ['LANYWHERE_MATCH_WAIT_MS', [1, 300000]],
    ['LANYWHERE_MATCH_HOLD_MS', [1, 120000]],
    ['LANYWHERE_SHUTDOWN_GRACE_MS', [0, 300000]],
    ['LANYWHERE_JOIN_TIMEOUT_MS', [100, 120000]],
    ['LANYWHERE_CREATE_PER_MIN', [1, 1000]],
]);

function validateConfig(source, { localAddresses = Object.values(os.networkInterfaces()).flat().filter(Boolean)
    .filter(address => address.family === 'IPv4' || address.family === 4).map(address => address.address) } = {}) {
    const settings = new Map();
    for (const [index, line] of source.split(/\r?\n/).entries()) {
        const text = line.trim();
        if (text === '' || text.startsWith('#')) continue;
        const match = /^([A-Z_]+)=([^\s]+)$/.exec(text);
        const prefix = `line ${index + 1}`;
        if (!match) throw new Error(`${prefix}: expected NAME=value without quotes or inline comments`);
        const [, key, value] = match;
        if (settings.has(key)) throw new Error(`${prefix}: repeated ${key}`);
        if (integerRanges.has(key)) {
            const [min, max] = integerRanges.get(key);
            if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
                throw new Error(`${prefix}: ${key} must be between ${min} and ${max}`);
            if (key === 'LANYWHERE_LANPLAY_PORT' && Number(value) === 11460)
                throw new Error(`${prefix}: optional LAN Play must use a separate port from 11460/UDP`);
        } else if (key === 'LANYWHERE_CAP_GB') {
            const bytes = Math.floor(Number(value) * 1e9);
            if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isSafeInteger(bytes) || bytes < 1)
                throw new Error(`${prefix}: ${key} must be a positive decimal traffic limit`);
        } else if (key === 'LANYWHERE_OPS_TOKEN') {
            if (!/^[A-Za-z0-9_-]{43}$/.test(value) || Buffer.from(value, 'base64url').toString('base64url') !== value)
                throw new Error(`${prefix}: ${key} must be a generated 32-byte base64url token`);
        } else if (key === 'ROOMCIRCUIT_COMMUNITY_KEY') {
            if (!/^[A-Za-z0-9_-]{32,128}$/.test(value))
                throw new Error(`${prefix}: ${key} must contain 32 to 128 base64url characters`);
        } else if (key === 'LANYWHERE_EU_RELAY') {
            try { parseEndpoint(value); } catch (error) { throw new Error(`${prefix}: ${error.message}`); }
        } else if (key === 'ROOMCIRCUIT_CUSTOM_NODES') {
            if (value !== '/var/lib/switch-online/custom-nodes.json')
                throw new Error(`${prefix}: ${key} must be /var/lib/switch-online/custom-nodes.json`);
        } else if (key === 'LANYWHERE_UPDATE_DIR') {
            if (!path.isAbsolute(value) || value.includes('\0'))
                throw new Error(`${prefix}: ${key} must be an absolute directory`);
        } else if (key === 'LANYWHERE_LANPLAY_PROVIDERS') {
            const allowed = new Set(['lanplay-nl','lanplay-br','lanplay-id','lanplay-nl-jaysea-rust','lanplay-nl-r3ps4j-rust','lanplay-nl-r3ps4j-11452','lanplay-de-servegame',
                'lanplay-cn-jax','lanplay-cn-gugu','lanplay-cn-olunira','lanplay-cn-shanghai']);
            const ids = value.split(',');
            if (!ids.length || ids.some(id => !allowed.has(id)) || new Set(ids).size !== ids.length)
                throw new Error(`${prefix}: select unique, built-in LAN Play provider IDs`);
        } else if (key === 'ROOMCIRCUIT_WEB_ORIGIN') {
            if (!validOrigin(value)) throw new Error(`${prefix}: use the exact http or https origin without a path or trailing slash`);
        } else if (key === 'ROOMCIRCUIT_WEB_RELAY_HOST') {
            if (!validRelayHost(value)) throw new Error(`${prefix}: use a relay hostname or IPv4 address without a port`);
        } else if (['LANYWHERE_UDP_BIND_ADDRESS', 'LANYWHERE_LANPLAY_BIND_ADDRESS', 'ROOMCIRCUIT_EMULATOR_BIND', 'ROOMCIRCUIT_WEB_BIND'].includes(key)) {
            if (!net.isIPv4(value)) throw new Error(`${prefix}: ${key} must be a literal IPv4 address`);
            if (value !== '0.0.0.0' && !localAddresses.includes(value))
                throw new Error(`${prefix}: ${key} must be assigned to a local interface (use the local address behind NAT)`);
        } else {
            throw new Error(`${prefix}: ${key} is not a managed setting`);
        }
        settings.set(key, value);
    }
    const total = Number(settings.get('LANYWHERE_MAX_CONNECTIONS') || 1024);
    const perIp = Number(settings.get('LANYWHERE_MAX_CONNECTIONS_PER_IP') || 12);
    if (perIp > total) throw new Error('The per-IP connection limit exceeds the total connection limit');
    const eden = Number(settings.get('ROOMCIRCUIT_EDEN_PORT') || 0);
    const yuzu = Number(settings.get('ROOMCIRCUIT_YUZU_PORT') || 0);
    const lanplay = Number(settings.get('LANYWHERE_LANPLAY_PORT') || 0);
    const ryuldn = Number(settings.get('ROOMCIRCUIT_RYULDN_PORT') || 0);
    const web = Number(settings.get('ROOMCIRCUIT_WEB_PORT') || 0);
    if (eden && [11460, lanplay].includes(eden)) throw new Error('The Eden UDP listener needs its own port');
    if (yuzu && [11460, lanplay, eden].includes(yuzu)) throw new Error('The Yuzu UDP listener needs its own port');
    if ([11460, 11461, 11462].includes(ryuldn)) throw new Error('The RyuLDN TCP listener needs its own port');
    if (web && [11460, 11461, 11462, 11463, ryuldn].includes(web)) throw new Error('The appointments web listener needs its own TCP port');
    if (settings.has('ROOMCIRCUIT_COMMUNITY_KEY') && (settings.get('ROOMCIRCUIT_WEB_BIND') || '127.0.0.1') !== '127.0.0.1')
        throw new Error('ROOMCIRCUIT_COMMUNITY_KEY requires the loopback listener ROOMCIRCUIT_WEB_BIND=127.0.0.1');
    if (web && settings.get('ROOMCIRCUIT_WEB_BIND') === '0.0.0.0' && !settings.get('ROOMCIRCUIT_WEB_ORIGIN'))
        throw new Error('Set ROOMCIRCUIT_WEB_ORIGIN for the all-interface web listener');
    if (Number(settings.get('LANYWHERE_ENABLE_COMMUNITY_DIRECT')) === 1 &&
        Number(settings.get('LANYWHERE_ENABLE_PUBLIC_UPSTREAM')) !== 1)
        throw new Error('Community direct requires LANYWHERE_ENABLE_PUBLIC_UPSTREAM=1');
}

if (require.main === module) {
    try {
        const filename = process.argv[2] || '/etc/switch-online/relay.env';
        const source = fs.readFileSync(filename, 'utf8');
        validateConfig(source);
        if (fs.existsSync(path.join(__dirname, 'server.js')) &&
            [...source.matchAll(/^\s*ROOMCIRCUIT_(?:EDEN|YUZU)_PORT=(\d+)\s*$/gm)].some(match => Number(match[1]) > 0))
            fs.accessSync(path.join(__dirname, 'eden', 'build', 'enet-host'), fs.constants.X_OK);
        console.log('Switch Online configuration valid');
    } catch (error) {
        console.error(`Switch Online configuration: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { validateConfig };
