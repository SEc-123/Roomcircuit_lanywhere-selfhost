#ifndef ROOMCIRCUIT_GAME_UPDATE_COMPATIBILITY_H
#define ROOMCIRCUIT_GAME_UPDATE_COMPATIBILITY_H

#include <stdbool.h>
#include <stdint.h>
#include "game_family.h"

static inline uint32_t room_game_update_number(const char *text)
{
    if (!text) return 0;
    if (*text == 'v' || *text == 'V') ++text;
    uint32_t version = 0;
    for (unsigned i = 0; i < 3; ++i) {
        uint32_t part = 0;
        if (*text < '0' || *text > '9') return 0;
        do {
            part = part * 10 + (uint32_t)(*text++ - '0');
            if (part > 1023) return 0;
        } while (*text >= '0' && *text <= '9');
        version = (version << 10) | part;
        if (i < 2 && *text++ != '.') return 0;
    }
    return *text ? 0 : version;
}

#define ROOM_KNOWN_UPDATE(major, minor, patch) (((major) << 20) | ((minor) << 10) | (patch))

/* Nintendo's Splatoon 3 update notes document a Local Wireless break at
 * every listed update. Keep unlisted builds eligible for the in-game check. */
static inline bool room_splatoon3_known_update(uint32_t version)
{
    static const uint32_t releases[] = {
        ROOM_KNOWN_UPDATE(1, 0, 0), ROOM_KNOWN_UPDATE(1, 1, 0), ROOM_KNOWN_UPDATE(1, 1, 1),
        ROOM_KNOWN_UPDATE(1, 1, 2), ROOM_KNOWN_UPDATE(1, 2, 0), ROOM_KNOWN_UPDATE(1, 2, 1),
        ROOM_KNOWN_UPDATE(2, 0, 0), ROOM_KNOWN_UPDATE(2, 0, 1), ROOM_KNOWN_UPDATE(2, 1, 0),
        ROOM_KNOWN_UPDATE(2, 1, 1), ROOM_KNOWN_UPDATE(3, 0, 0), ROOM_KNOWN_UPDATE(3, 0, 1),
        ROOM_KNOWN_UPDATE(3, 1, 0), ROOM_KNOWN_UPDATE(3, 1, 1), ROOM_KNOWN_UPDATE(4, 0, 0),
        ROOM_KNOWN_UPDATE(4, 0, 1), ROOM_KNOWN_UPDATE(4, 0, 2), ROOM_KNOWN_UPDATE(4, 1, 0),
        ROOM_KNOWN_UPDATE(5, 0, 0), ROOM_KNOWN_UPDATE(5, 0, 1), ROOM_KNOWN_UPDATE(5, 1, 0),
        ROOM_KNOWN_UPDATE(5, 2, 0), ROOM_KNOWN_UPDATE(6, 0, 0), ROOM_KNOWN_UPDATE(6, 0, 1),
        ROOM_KNOWN_UPDATE(6, 0, 2), ROOM_KNOWN_UPDATE(6, 1, 0), ROOM_KNOWN_UPDATE(7, 0, 0),
        ROOM_KNOWN_UPDATE(7, 1, 0), ROOM_KNOWN_UPDATE(7, 2, 0), ROOM_KNOWN_UPDATE(8, 0, 0),
        ROOM_KNOWN_UPDATE(8, 1, 0), ROOM_KNOWN_UPDATE(9, 0, 0), ROOM_KNOWN_UPDATE(9, 1, 0),
        ROOM_KNOWN_UPDATE(9, 2, 0), ROOM_KNOWN_UPDATE(9, 3, 0), ROOM_KNOWN_UPDATE(10, 0, 0),
        ROOM_KNOWN_UPDATE(10, 0, 1), ROOM_KNOWN_UPDATE(10, 1, 0), ROOM_KNOWN_UPDATE(11, 0, 0),
        ROOM_KNOWN_UPDATE(11, 0, 1), ROOM_KNOWN_UPDATE(11, 1, 0), ROOM_KNOWN_UPDATE(11, 2, 0),
        ROOM_KNOWN_UPDATE(11, 3, 0), ROOM_KNOWN_UPDATE(12, 0, 0), ROOM_KNOWN_UPDATE(12, 0, 1),
    };
    for (unsigned i = 0; i < sizeof(releases) / sizeof(releases[0]); ++i)
        if (version == releases[i]) return true;
    return false;
}

/* These editions share a Local Wireless identity. Installed title metadata
 * alone cannot choose which edition the player will use. */
static inline uint64_t room_game_update_alternate(uint64_t app_id)
{
    const RoomGameFamily pair = room_game_editions(app_id);
    if (pair.shared != UINT64_C(0x0100000011D90000) && pair.shared != UINT64_C(0x0100A3D008C5C000))
        return 0;
    return app_id == pair.shared ? pair.alternate : pair.shared;
}

/* A guest must have exactly one known edition installed and its NACP
 * must still advertise the room LCID. Never infer the host's own edition. */
static inline uint64_t room_game_update_local_id(uint64_t app_id, uint64_t lcid, bool installed, bool other_installed)
{
    if (installed) return other_installed ? 0 : app_id;
    const uint64_t other = room_game_update_alternate(app_id);
    return other_installed && room_game_family_pair(lcid, app_id, other) ? other : 0;
}

/* A true result requires a documented incompatibility. The game still
 * decides admission using its local communication protocol. */
static inline bool room_game_updates_incompatible(uint64_t app_id, const char *host, const char *local)
{
    const uint32_t a = room_game_update_number(host), b = room_game_update_number(local);
    if (!a || !b || a == b) return false;
    const uint32_t newer = a > b ? a : b, older = a > b ? b : a;

    switch (app_id) {
    case UINT64_C(0x0100152000022000): /* Mario Kart 8 Deluxe */
        return newer == ROOM_KNOWN_UPDATE(4, 0, 1) ||
            (newer == ROOM_KNOWN_UPDATE(1, 4, 0) && older <= ROOM_KNOWN_UPDATE(1, 2, 1));
    case UINT64_C(0x01006A800016E000): /* Super Smash Bros. Ultimate */
    case UINT64_C(0x0100000011D90000): /* Pokémon Brilliant Diamond */
    case UINT64_C(0x010018E011D92000): /* Pokémon Shining Pearl */
    case UINT64_C(0x01001F5010DFA000): /* Pokémon Legends: Arceus */
    case UINT64_C(0x0100F43008C44000): /* Pokémon Legends: Z-A */
    case UINT64_C(0x0100A3D008C5C000): /* Pokémon Scarlet */
    case UINT64_C(0x01008F6008C5E000): /* Pokémon Violet */
        return true;
    case UINT64_C(0x0100C2500FC20000): /* Splatoon 3 */
        return room_splatoon3_known_update(a) && room_splatoon3_known_update(b);
    case UINT64_C(0x010028600EBDA000): /* Super Mario 3D World + Bowser's Fury */
        return newer == ROOM_KNOWN_UPDATE(1, 2, 2) && older == ROOM_KNOWN_UPDATE(1, 0, 0);
    case UINT64_C(0x01007960049A0000): /* Bayonetta 2 */
        return newer == ROOM_KNOWN_UPDATE(1, 2, 0) && older == ROOM_KNOWN_UPDATE(1, 0, 0);
    default:
        return false;
    }
}

#undef ROOM_KNOWN_UPDATE
#endif
