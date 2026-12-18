// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* Only for discovery and reminders. See compatibility/title-catalog/lcid-observations.json.
 * A room selection, game scan and connection always keep the advertised ID. */
typedef struct {
    uint64_t shared, alternate;
} RoomGameFamily;

static inline RoomGameFamily room_game_editions(uint64_t id)
{
    static const RoomGameFamily pairs[] = {
        {UINT64_C(0x0100ABF008968000), UINT64_C(0x01008DB008C2C000)}, /* Sword / Shield */
        {UINT64_C(0x0100000011D90000), UINT64_C(0x010018E011D92000)}, /* Brilliant Diamond / Shining Pearl */
        {UINT64_C(0x010003F003A34000), UINT64_C(0x0100187003A36000)}, /* Let's Go Pikachu / Eevee */
        {UINT64_C(0x0100A3D008C5C000), UINT64_C(0x01008F6008C5E000)}, /* Scarlet / Violet */
    };
    for (unsigned i = 0; i < sizeof(pairs) / sizeof(pairs[0]); ++i)
        if (id == pairs[i].shared || id == pairs[i].alternate) return pairs[i];
    const RoomGameFamily other = {id, 0};
    return other;
}

static inline uint64_t room_game_family(uint64_t id)
{
    return room_game_editions(id).shared;
}

static inline bool room_game_filter_id(uint64_t id)
{
    return (id >> 56) == 1 && !(id & UINT64_C(0xfff));
}

/* A direct host can declare its display title even if its game sends the
 * unsigned sentinel in place of an LCID. Keep that sentinel in the locator.
 * This predicate is never used for selecting, connecting, or launching. */
static inline bool room_game_filter_accepts(uint64_t filter, uint64_t raw, bool grouped,
                                           bool direct, uint8_t flags, uint64_t app, uint64_t program)
{
    if (!filter || raw == filter) return true;
    if (!grouped || !room_game_filter_id(filter)) return false;
    if (raw == UINT64_MAX) {
        if (!direct || flags != 1 || !room_game_filter_id(app) || app != program) return false;
        raw = app;
    }
    return room_game_family(raw) == room_game_family(filter);
}

/* Both editions must be documented for this exact LCID. Only Scarlet /
 * Violet list both IDs as shared. Equal or unknown AppIDs are handled by
 * the caller's normal exact-match / missing-metadata rules. */
static inline bool room_game_family_pair(uint64_t lcid, uint64_t a, uint64_t b)
{
    const RoomGameFamily pair = room_game_editions(lcid);
    return pair.alternate && (lcid == pair.shared || lcid == UINT64_C(0x01008F6008C5E000)) &&
        ((a == pair.shared && b == pair.alternate) || (a == pair.alternate && b == pair.shared));
}
