'use strict';

// Private projection for the local community service. Only target contains
// selection data. It must be discarded before a room is sent to a browser.
const { hash, randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const { DIRECT } = require('./node-directory');
const { FIRST, publicIPv4 } = require('./custom-node-registry');
const { COMMUNITY_PROVIDER, PROVIDER } = require('./regional-directory');
const { games } = require('./web-appointment-games');

const REGIONS = ['unknown', 'asia', 'europe', 'americas', 'oceania', 'africa'];
const REGIONAL = { id: 24, provider: PROVIDER, region: 2, country: '', name_zh: '欧洲中继', name_en: 'Europe relay' };
const UNKNOWN_GAME = 'ffffffffffffffff';
const hex = (row, offset) => row.readBigUInt64LE(offset).toString(16).padStart(16, '0');
const editions = new Map(), families = new Map();
for (const { app, game, name: en, zh } of games) {
    editions.set(app.toLowerCase(), { en, zh });
    const id = game.toLowerCase(), previous = families.get(id);
    families.set(id, previous ? { en: previous.en + ' / ' + en, zh: previous.zh + ' / ' + zh } : { en, zh });
}

function text(value) {
    return value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim();
}

function readText(row, offset, end) {
    const bytes = row.subarray(offset, end);
    const zero = bytes.indexOf(0);
    return text(bytes.toString('utf8', 0, zero < 0 ? bytes.length : zero));
}

function nodeName(node, language) {
    const name = text(node['name_' + language] || '');
    if (name && !isIP(name) && name !== node.host) return name;
    return (language === 'zh' ? '节点 ' : 'Node ') + node.id;
}

function title(row, game, app) {
    const en = readText(row, 80, 208), zh = readText(row, 208, 336);
    // The host's declared edition is independent of the advertised LCID.
    // A shared communication ID alone cannot identify a single edition.
    const fallback = row.readBigUInt64LE(16) ? editions.get(app) : families.get(game);
    return { zh: zh || fallback?.zh || '', en: en || fallback?.en || '' };
}

function roomIdentity(node, item, flags, game, code, host) {
    // The supervised LAN Play child may be recycled between refreshes. It
    // assigns another local code to the same advertised wireless session.
    // Preserve its conversation, but always rebuild the exact current target.
    if (node.protocol === 2 && flags === DIRECT) {
        const locator = item.locator;
        return JSON.stringify([node.id, locator.toString('hex', 0, 38), locator.readUInt32LE(40),
            item.upstreamAddress, item.communityAccess?.revision]);
    }
    return JSON.stringify([node.id, game, code, item.session || item.locator?.toString('hex') || host]);
}

function create({ nodes, providerIds, regional, lobby, customLobby, directory, selfRows, events }) {
    const generation = randomBytes(16).toString('hex');
    const enabled = new Set(['self', ...providerIds]);
    const selected = nodes.filter(node => enabled.has(node.provider) && node.enabled !== false);
    if (regional) selected.push(REGIONAL);
    // Keep only the current generation. A code seen after a gap must not
    // reopen an earlier room's conversation, even on a legacy relay.
    let identities = new Map();

    return function snapshot(now) {
        const { sources, refreshing } = lobby.communitySources();
        const custom = customLobby.communitySources();
        for (const [provider, rows] of custom.sources) sources.set(provider, rows);
        sources.set('self', selfRows());
        const rooms = [], current = new Map();
        let available = 0;
        for (const node of selected) {
            const items = sources.get(node.provider);
            if (!items || (node !== REGIONAL && node.id >= FIRST && !publicIPv4(items.upstreamAddress))) continue;
            available++;
            const nodeZh = nodeName(node, 'zh'), nodeEn = nodeName(node, 'en');
            const region = text(node.regionLabel || '') || (node.country === 'CN' ? 'China' : REGIONS[node.region]);
            const rows = node === REGIONAL ? items.map(item => ({ item, row: item.summary, version: '' })) :
                directory.communityRows(node, items);
            for (const { item, row, version } of rows) {
                if (item.restricted || item.communityAccess?.restricted || item.summary[35] || row[35]) continue;
                const game = hex(row, 8), app = hex(row, 16), program = hex(row, 24);
                const code = row.toString('latin1', 0, 6), host = readText(row, 40, 80);
                const players = row[32], max = row[33];
                if (!row.readBigUInt64LE(8) || !/^[A-HJ-NP-Z2-9]{6}$/.test(code) ||
                    !players || players > max || max > 8) continue;
                const flags = node === REGIONAL ? DIRECT : row.readUInt32LE(340);
                const provider = node.id === 1 && flags === DIRECT ? COMMUNITY_PROVIDER : node.provider;
                const locatorHash = node === REGIONAL ? '' : hash('sha256', row.subarray(344, 408));
                const key = roomIdentity(node, item, flags, game, code, host);
                const id = identities.get(key) || randomBytes(16).toString('hex');
                current.set(key, id);
                const joinable = players < max && item.joinable !== false &&
                    (game !== UNKNOWN_GAME || (node.protocol === 2 && flags === DIRECT));
                rooms.push({
                    id, game, app, program, ...title(row, game, app), host, players, max, joinable, version,
                    nodeId: node.id, nodeZh, nodeEn, region,
                    country: node.country || '', crossplay: item.crossplay ?? node.protocol === 2,
                    appointmentId: item.appointmentId || null,
                    target: joinable ? { game, code, nodeId: node.id, flags, provider, locatorHash } : null,
                });
            }
        }
        identities = current;
        return { now, generation, rooms, events: events(now), available, total: selected.length,
            refreshing: refreshing || custom.refreshing };
    };
}

module.exports = { create };
