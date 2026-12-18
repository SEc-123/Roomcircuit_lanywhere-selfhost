'use strict';

const { family } = require('./game-family');

// Only include known app/LCID pairs from compatibility/title-catalog/lcid-observations.json.
// Shared broadcasts use the same LCID, but each edition keeps its own AppID.
function choice(app, name, zh) {
    const game = family(BigInt('0x' + app)).toString(16).toUpperCase().padStart(16, '0');
    return Object.freeze({ game, app, name, zh });
}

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
]);

module.exports = { games };
