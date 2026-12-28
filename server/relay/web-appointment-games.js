'use strict';

const { family } = require('./game-family');

// The original entries use compatibility/title-catalog/lcid-observations.json.
// Shared broadcasts use the same LCID, but each edition keeps its own AppID.
function choice(app, name, zh) {
    const game = family(BigInt('0x' + app)).toString(16).toUpperCase().padStart(16, '0');
    return Object.freeze({ game, app, name, zh });
}

// These additional Switch 1 pairs have independent wire references. Keep
// both IDs explicit and separate from the offline NACP observation set.
const documented = Object.freeze([
    // Local Wireless room scan, corroborated by the LDN IntentId definition.
    // https://github.com/u1f992/ldn-tunneling/blob/640a4916874dde9cf1902b7324dd9b55209a5b17/WORKNOTES.md#L38-L39
    // https://github.com/AstralEmu/RyuLdnNX/blob/88667df99c2cd952bbbc7a65ff9ab121bd49f953/sysmodule/source/protocol/types.hpp
    Object.freeze({ game: '0100152000022000', app: '0100152000022000',
        name: 'Mario Kart 8 Deluxe', zh: '马力欧卡丁车8 豪华版' }),
    // Switch 1 local play scanner checks both the NACP and broadcast LCID.
    // https://github.com/Pyro1992/acnh-local-play-fix/blob/21a0330dca35c3dc955cb8de7153eb3a1b2e2a07/check-tool/source/main.c#L22-L23
    // https://github.com/Pyro1992/acnh-local-play-fix/blob/21a0330dca35c3dc955cb8de7153eb3a1b2e2a07/check-tool/source/main.c#L82-L83
    // https://github.com/huajiaoshu520/acnh-mobile/blob/13f61d9352bc02049802a1fbeffb87e688903286/dm/games/01006F8002326000/network/hle_offline.c#L23
    Object.freeze({ game: '01006F8002326000', app: '01006F8002326000',
        name: 'Animal Crossing: New Horizons', zh: '集合啦！动物森友会' }),
]);

const games = Object.freeze([
    choice('01008C8012920000', 'Dying Light: Platinum Edition', '《消逝的光芒：白金版》'),
    choice('01008F6008C5E000', 'Pokémon Violet', '宝可梦 紫'),
    choice('0100A3D008C5C000', 'Pokémon Scarlet', '宝可梦 朱'),
    choice('0100ABF008968000', 'Pokémon Sword', '宝可梦 剑'),
    choice('01008DB008C2C000', 'Pokémon Shield', '宝可梦 盾'),
    choice('0100000011D90000', 'Pokémon Brilliant Diamond', '宝可梦 晶灿钻石'),
    choice('010018E011D92000', 'Pokémon Shining Pearl', '宝可梦 明亮珍珠'),
    choice('010003F003A34000', 'Pokémon: Let’s Go, Pikachu!', '精灵宝可梦 Let’s Go！皮卡丘'),
    choice('0100187003A36000', 'Pokémon: Let’s Go, Eevee!', '精灵宝可梦 Let’s Go！伊布'),
    choice('01001F5010DFA000', 'Pokémon Legends: Arceus', '宝可梦传说 阿尔宙斯'),
    choice('0100F43008C44000', 'Pokémon Legends: Z-A', '宝可梦传说 Z-A'),
    ...documented,
]);

module.exports = { games, documented };
