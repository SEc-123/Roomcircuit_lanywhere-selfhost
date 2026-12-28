'use strict';

const { performance } = require('node:perf_hooks');
const catalog = require('./node-catalog');
const locator = require('./node-locator');
const directRoomMetadata = require('./direct-room-metadata');
const customNodes = require('./custom-node-registry');
const roomGameVersion = require('./room-game-version');
const { family } = require('./game-family');
const FAMILY_CAPABILITY = 1 << 22, FAMILY_MASK = 0x80000000;
const UNKNOWN_GAME = 0xffffffffffffffffn;
const CAPABILITY = 32768, CATALOG_REQUEST = 0x32, CATALOG_RESPONSE = 0xb2;
const REQUEST = 0x33, RESPONSE = 0xb3, REALM_REQUEST = 0x35, REALM_RESPONSE = 0xb5;
const ANNOTATED_REQUEST = 0x37, ANNOTATED_RESPONSE = 0xb7;
const PAGE_SIZE = 6, HEADER_BYTES = 16, ROW_BYTES = 408, END = 0xffffffff;
const DIRECT = 1, GATEWAY = 2;

function create({ source, providerIds, communityDirect, nodes = catalog.nodes, hash = catalog.hash,
    now = () => performance.now(), metadata = directRoomMetadata.create({ now }) }) {
    const enabled = new Set(['self', ...providerIds]);
    const allowedMask = nodes.reduce((mask, node) => mask | (1 << node.id), 0) >>> 0;
    const hostMask = nodes.reduce((mask, node) => mask | ((enabled.has(node.provider) &&
        (node.protocol !== 1 || communityDirect)) ? 1 << node.id : 0), 0);
    const directMask = nodes.reduce((mask, node) => mask | (node.protocol === 2 ? (1 << node.id) : 0), 0) & hostMask;
    const snapshots = new Map();
    let generation = 0;

    function status() {
        const sources = source();
        const result = Buffer.alloc(40);
        hash.copy(result);
        result.writeUInt32LE(hostMask, 32);
        result.writeUInt32LE(nodes.reduce((mask, node) =>
            mask | (sources.has(node.provider) ? 1 << node.id : 0), 0), 36);
        return result;
    }

    function room(node, item) {
        const data = Buffer.alloc(ROW_BYTES), summary = item.summary;
        summary.copy(data);
        data.writeUInt32LE(node.id, 336);
        const game = summary.readBigUInt64LE(8), code = summary.toString('ascii', 0, 6);
        let direct = node.protocol === 0;
        if (node.protocol === 1) direct = communityDirect && game !== 0xffffffffffffffffn;
        if (node.protocol === 2) direct = locator.valid(item.locator, game, code, true);
        if (node.id >= customNodes.FIRST && !direct) return null;
        data.writeUInt32LE(direct ? DIRECT : GATEWAY, 340);
        if (direct && item.locator) {
            item.locator.copy(data, 344);
            if (node.id >= customNodes.FIRST) {
                if (!customNodes.publicIPv4(item.upstreamAddress)) return null;
                Buffer.from(item.upstreamAddress.split('.').map(Number)).copy(data, 344 + 52);
            }
        }
        else data.write(code, 344 + 44, 6, 'ascii');
        return data;
    }

    function liveItem(sources, nodeId, hostIp, identity, expectedEndpoint = null) {
        if (!(directMask & (1 << nodeId))) return null;
        const provider = nodes.find(node => node.id === nodeId)?.provider;
        if (!provider) return null;
        let match = null;
        for (const item of sources.get(provider) || []) {
            const { summary, locator: candidate, upstreamAddress } = item;
            if ((expectedEndpoint && upstreamAddress !== expectedEndpoint) || !Buffer.isBuffer(candidate) ||
                candidate.length !== locator.SIZE || candidate.readUInt32LE(40) !== hostIp ||
                !candidate.subarray(0, 38).equals(identity) ||
                !locator.valid(candidate, summary.readBigUInt64LE(8), summary.toString('ascii', 0, 6), true)) continue;
            if (match) return null;
            match = item;
        }
        return match;
    }

    function exchangeMetadata(request, sourceAddress) {
        const sources = source();
        let item;
        const reply = metadata.exchange(request, sourceAddress, directMask, (id, hostIp, identity) => {
            item = liveItem(sources, id, hostIp, identity);
            return Boolean(item);
        });
        // For the sidecar a protected session stays restricted after the
        // 45-second title lease expires, until its verified host clears it.
        if (item?.communityAccess && reply.readUInt32LE() === directRoomMetadata.STATUS.OK &&
            request.readUInt32LE() === 1 && item.communityAccess.restricted !== Boolean(request[50])) {
            item.communityAccess.restricted = Boolean(request[50]);
            item.communityAccess.revision++;
        }
        return reply;
    }

    // A sidecar selection must match the same locator, routing flags and
    // leased declarations that a fresh native room-list request would see.
    // Index a whole live provider once, rejecting ambiguous direct sessions.
    function communityRows(node, items) {
        const rows = [], direct = new Map();
        for (const item of items) {
            const row = room(node, item);
            if (!row) continue;
            if (node.protocol !== 2 || row.readUInt32LE(340) !== DIRECT) {
                rows.push({ item, row, version: item.gameVersion || '' });
                continue;
            }
            const hostIp = row.readUInt32LE(384), identity = row.subarray(344, 382);
            const key = hostIp + ':' + identity.toString('hex');
            direct.set(key, direct.has(key) ? null : { item, row, hostIp, identity });
        }
        for (const entry of direct.values()) {
            if (!entry) continue;
            const { item, row, hostIp, identity } = entry;
            rows.push({ item, row: metadata.decorate(row, node.id, hostIp, identity),
                version: metadata.gameVersion(node.id, hostIp, identity) });
        }
        return rows;
    }

    function page(request, annotated = false, withVersions = false) {
        if (!Buffer.isBuffer(request) || request.length !== 20) return null;
        const offset = request.readUInt32LE(), id = request.readUInt32LE(4), game = request.readBigUInt64LE(8);
        const mask = request.readUInt32LE(16);
        const grouped = Boolean(mask & FAMILY_MASK);
        if (grouped && (!withVersions || !annotated || (game >> 56n) !== 1n || (game & 0xfffn))) return null;
        const nodeMask = (mask & ~FAMILY_MASK) >>> 0;
        if (nodeMask & ~allowedMask || (offset && !id)) return null;
        const time = now(), sources = source();
        function directTitle(row) {
            const node = row.readUInt32LE(336);
            if (node < 2 || row.readUInt32LE(340) !== DIRECT) return false;
            const hostIp = row.readUInt32LE(384), identity = row.subarray(344, 382);
            if (family(metadata.filterTitle(node, hostIp, identity)) !== family(game)) return false;
            const endpoint = node >= customNodes.FIRST ? [...row.subarray(396, 400)].join('.') : null;
            return Boolean(liveItem(sources, node, hostIp, identity, endpoint));
        }
        for (const [key, value] of snapshots)
            if (time - value.at > 30000) snapshots.delete(key);
        let snapshot = id ? snapshots.get(id) : null;
        // Include the edition flag in the snapshot identity, never the
        // advertised room ID, locator, or the list of selected nodes.
        const selectedMask = mask;
        if (!id) {
            const rows = [], selected = nodes.filter(node => nodeMask & (1 << node.id));
            for (const node of selected) {
                for (const item of sources.get(node.provider) || []) {
                    const raw = item.summary.readBigUInt64LE(8);
                    const byTitle = grouped && raw === UNKNOWN_GAME;
                    if (game && raw !== game && !byTitle && !(grouped && family(raw) === family(game))) continue;
                    const row = room(node, item);
                    if (row && (!byTitle || directTitle(row))) rows.push(row);
                }
            }
            rows.sort((a, b) => {
                const ga = a.readBigUInt64LE(8), gb = b.readBigUInt64LE(8);
                return (ga === gb ? 0 : ga < gb ? -1 : 1) || b[32] - a[32] ||
                    a.readUInt32LE(336) - b.readUInt32LE(336) ||
                    Buffer.compare(a.subarray(0, 6), b.subarray(0, 6));
            });
            const available = selected.filter(node => sources.has(node.provider)).length;
            snapshot = [...snapshots.values()].find(value => value.game === game && value.mask === selectedMask &&
                value.available === available && value.rows.length === rows.length &&
                value.rows.every((row, i) => row.equals(rows[i])));
            if (!snapshot) {
                do { generation = (generation + 1) >>> 0; } while (!generation || snapshots.has(generation));
                snapshot = { id: generation, at: time, rows, game, mask: selectedMask, available, total: selected.length };
                snapshots.set(generation, snapshot);
                if (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value);
            }
        }
        const header = Buffer.alloc(HEADER_BYTES);
        header.writeUInt32LE(END, 4);
        if (!snapshot || snapshot.game !== game || snapshot.mask !== selectedMask || offset > snapshot.rows.length) {
            header[11] = 1;
            return header;
        }
        const rows = snapshot.rows.slice(offset, offset + PAGE_SIZE);
        header.writeUInt32LE(snapshot.id);
        header[8] = rows.length;
        header[9] = snapshot.available;
        header[10] = snapshot.total;
        if (offset + rows.length < snapshot.rows.length) header.writeUInt32LE(offset + rows.length, 4);
        if (!annotated) return Buffer.concat([header, ...rows]);
        const annotatedRows = [];
        for (const row of rows) {
            const node = row.readUInt32LE(336), hostIp = row.readUInt32LE(384);
            const identity = row.subarray(344, 382);
            const endpoint = node >= customNodes.FIRST ? [...row.subarray(396, 400)].join('.') : null;
            const direct = row.readUInt32LE(340) === DIRECT && Boolean(liveItem(sources, node, hostIp, identity, endpoint));
            const base = direct ? metadata.decorate(row, node, hostIp, identity) : row;
            // Recheck the lease on cached pages. Never return a closed or
            // reassigned room as a match based on its previous declaration.
            if (grouped && row.readBigUInt64LE(8) === UNKNOWN_GAME &&
                (!direct || base === row || base[34] !== 1 || base.readBigUInt64LE(16) !== base.readBigUInt64LE(24) ||
                    family(metadata.filterTitle(node, hostIp, identity)) !== family(game))) {
                const stale = Buffer.alloc(HEADER_BYTES);
                stale.writeUInt32LE(END, 4);
                stale[11] = 1;
                return stale;
            }
            if (!withVersions) { annotatedRows.push(base); continue; }
            const version = Buffer.alloc(roomGameVersion.SIZE);
            const text = direct ? metadata.gameVersion(node, hostIp, identity) : node === 0 ?
                sources.get('self')?.find(item => item.summary.equals(row.subarray(0, 336)))?.gameVersion : null;
            if (text) version.write(text, 0, roomGameVersion.SIZE - 1, 'ascii');
            annotatedRows.push(Buffer.concat([base, version]));
        }
        return Buffer.concat([header, ...annotatedRows]);
    }
    return { status, page, exchangeMetadata, communityRows, enabledMask: hostMask, shutdown: () => {
        snapshots.clear();
        metadata.shutdown();
    } };
}
module.exports = { create, CAPABILITY, FAMILY_CAPABILITY, FAMILY_MASK, CATALOG_REQUEST, CATALOG_RESPONSE, REQUEST, RESPONSE,
    REALM_REQUEST, REALM_RESPONSE, ANNOTATED_REQUEST, ANNOTATED_RESPONSE, ROW_BYTES, HEADER_BYTES, DIRECT, GATEWAY };
