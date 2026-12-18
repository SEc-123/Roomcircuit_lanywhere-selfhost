'use strict';

// Paired with common/game_family.h. Keep the original room ID for routing.
const pairs = [
    [0x0100ABF008968000n, 0x01008DB008C2C000n],
    [0x0100000011D90000n, 0x010018E011D92000n],
    [0x010003F003A34000n, 0x0100187003A36000n],
    [0x0100A3D008C5C000n, 0x01008F6008C5E000n],
];
const byId = new Map();
for (const pair of pairs) for (const id of pair) byId.set(id, pair);

function family(id) {
    return byId.get(id)?.[0] ?? id;
}

function hasFamily(id) {
    return byId.has(id);
}

function partnerApp(lcid, app) {
    const pair = byId.get(lcid);
    if (!pair || (lcid !== pair[0] && lcid !== 0x01008F6008C5E000n)) return 0n;
    return app === pair[0] ? pair[1] : app === pair[1] ? pair[0] : 0n;
}

function familyPair(lcid, a, b) {
    return Boolean(b && partnerApp(lcid, a) === b);
}

module.exports = { family, hasFamily, familyPair, partnerApp };
