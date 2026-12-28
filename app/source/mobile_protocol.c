// SPDX-License-Identifier: GPL-2.0-only
#include "mobile_protocol.h"
#include "../../common/game_identity_sha256.h"
#include "../../common/game_identity_text.h"

#include <stdio.h>
#include <string.h>

void mobile_clear(void *data, size_t bytes)
{
    volatile unsigned char *p = data;
    while (bytes--) *p++ = 0;
}

static bool identifier(const char *s, size_t low, size_t high)
{
    if (!s) return false;
    size_t n = strlen(s);
    return n >= low && n <= high &&
        strspn(s, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == n;
}

bool mobile_credential_valid(const char *value) { return identifier(value, 43, 43); }

bool mobile_request(enum MobileOp op, const char *argument, const char **path, char json[80])
{
    static const char *const paths[] = {
        [MobileStart] = "/api/switch/pair/start", [MobilePoll] = "/api/switch/pair/poll",
        [MobileConfirm] = "/api/switch/pair/confirm", [MobileCancel] = "/api/switch/pair/cancel",
        [MobileInbox] = "/api/switch/inbox", [MobileAccept] = "/api/switch/accept",
        [MobileDismiss] = "/api/switch/dismiss", [MobileUnlink] = "/api/switch/unlink"
    };
    if (op < MobileStart || op > MobileUnlink) return false;
    *path = paths[op];
    if (op == MobileConfirm || op == MobileAccept || op == MobileDismiss) {
        if (!identifier(argument, op == MobileConfirm ? 22 : 16, 64)) return false;
        snprintf(json, 80, "{\"%s\":\"%s\"}", op == MobileConfirm ? "claim" : "id", argument);
    } else strcpy(json, "{}");
    return true;
}

enum Field {
    State, Name, Nonce, Secret, Token, Ttl, Claim, Check, Id, Game, Code,
    Node, Flags, Provider, Hash, FieldCount
};
#define BIT(field) (1u << (field))

static unsigned split(char *body, char *values[FieldCount])
{
    static const char *const keys[FieldCount] = {
        "state", "name", "nonce", "secret", "token", "ttl", "claim", "check",
        "id", "game", "code", "node", "flags", "provider", "hash"
    };
    unsigned mask = 0;
    while (*body) {
        char *line = body;
        while (*body && *body != '\n') {
            if ((unsigned char)*body < 0x20 || *body == 0x7f) return 0;
            ++body;
        }
        if (*body) *body++ = 0;
        char *separator = strchr(line, '=');
        if (!separator) return 0;
        *separator++ = 0;
        unsigned i = 0;
        while (i < FieldCount && strcmp(keys[i], line)) i++;
        if (i == FieldCount || (mask & BIT(i))) return 0;
        values[i] = separator;
        mask |= BIT(i);
    }
    return mask;
}

static bool decimal(const char *s, unsigned limit, unsigned *out)
{
    if (!s[0] || (s[0] == '0' && s[1])) return false;
    unsigned value = 0;
    while (*s) {
        if (*s < '0' || *s > '9') return false;
        value = value * 10 + (*s++ - '0');
        if (value > limit) return false;
    }
    *out = value;
    return true;
}

static bool unhex(const char *s, uint8_t *out, size_t bytes)
{
    static const char digits[] = "0123456789abcdef";
    if (strlen(s) != bytes * 2) return false;
    for (size_t i = 0; i < bytes; ++i) {
        const char *hi = strchr(digits, s[i*2]), *lo = strchr(digits, s[i*2 + 1]);
        if (!hi || !lo) return false;
        out[i] = (uint8_t)((hi - digits) * 16 + (lo - digits));
    }
    return true;
}

static bool parse_invite(char **v, MobileInvite *invite)
{
    uint8_t game[8];
    unsigned node, flags;
    if (!identifier(v[Id], 16, 64) || !unhex(v[Game], game, sizeof(game)) ||
        strlen(v[Code]) != 6 || !decimal(v[Node], NODE_SHARED_CAPACITY, &node) ||
        !decimal(v[Flags], NodeRoomGateway, &flags) || !flags) return false;
    LobbyGroup group = {0};
    memcpy(group.code, v[Code], 6);
    for (unsigned i = 0; i < sizeof(game); ++i) group.game_id = (group.game_id << 8) | game[i];
    if (group.game_id == UINT64_MAX &&
        (node < 2 || node >= NODE_SHARED_CAPACITY || flags != NodeRoomDirect)) return false;
    char provider[33];
    if (node == NODE_SHARED_CAPACITY) {
        if (flags != NodeRoomDirect || v[Hash][0]) return false;
        strcpy(provider, REGION_PROVIDER_EU);
    } else {
        if (!unhex(v[Hash], invite->locator_hash, sizeof(invite->locator_hash))) return false;
        if ((node == 0 || node >= NODE_CATALOG_COUNT) && flags != NodeRoomDirect) return false;
        if (node >= NODE_CATALOG_COUNT) snprintf(provider, sizeof(provider), "custom-%u", node);
        else strcpy(provider, node == 1 && flags == NodeRoomDirect ?
                    REGION_PROVIDER_COMMUNITY : LanywhereNodes[node].provider);
    }
    if (strcmp(provider, v[Provider])) return false;
    invite->room = lobby_room_id_on(&group, provider);
    invite->node = node;
    invite->flags = flags;
    strcpy(invite->id, v[Id]);
    return invite->room.game_id != 0;
}

bool mobile_parse(enum MobileOp op, char *body, MobileReply *reply, char credential[44])
{
    *reply = (MobileReply){0};
    mobile_clear(credential, 44);
    char *v[FieldCount] = {0};
    const unsigned fields = split(body, v);
    if (!(fields & BIT(State))) return false;
    if ((fields & BIT(Name)) &&
        (!game_identity_safe_title((const uint8_t *)v[Name], strlen(v[Name]), reply->name, sizeof(reply->name)) ||
         strcmp(v[Name], reply->name))) return false;
    if ((fields & BIT(Ttl)) &&
        (!decimal(v[Ttl], op == MobileStart || op == MobilePoll ? 600 : 86400, &reply->ttl) || !reply->ttl))
        return false;
    switch (op) {
    case MobileStart:
        if (fields != (BIT(State)|BIT(Ttl)|BIT(Nonce)|BIT(Secret)) || strcmp(v[State], "waiting") ||
            !identifier(v[Nonce], 32, 32) || !mobile_credential_valid(v[Secret])) return false;
        strcpy(reply->nonce, v[Nonce]);
        strcpy(credential, v[Secret]);
        return true;
    case MobilePoll:
        if (fields == (BIT(State)|BIT(Ttl))) return !strcmp(v[State], "waiting");
        if (fields != (BIT(State)|BIT(Ttl)|BIT(Claim)|BIT(Check)|BIT(Name)) || strcmp(v[State], "claimed") ||
            !identifier(v[Claim], 22, 64) || strlen(v[Check]) != 6 || strspn(v[Check], "0123456789") != 6) return false;
        strcpy(reply->claim, v[Claim]);
        strcpy(reply->check, v[Check]);
        return true;
    case MobileConfirm:
        if (fields != (BIT(State)|BIT(Name)|BIT(Token)) || strcmp(v[State], "linked") ||
            !mobile_credential_valid(v[Token])) return false;
        strcpy(credential, v[Token]);
        return true;
    case MobileCancel: return fields == BIT(State) && !strcmp(v[State], "cancelled");
    case MobileUnlink: return fields == BIT(State) && !strcmp(v[State], "unlinked");
    case MobileDismiss: return fields == BIT(State) && !strcmp(v[State], "dismissed");
    case MobileInbox:
        if (fields == (BIT(State)|BIT(Name))) return !strcmp(v[State], "empty");
        /* fall through */
    case MobileAccept:
        return fields == (BIT(State)|BIT(Name)|BIT(Ttl)|BIT(Id)|BIT(Game)|BIT(Code)|BIT(Node)|BIT(Flags)|BIT(Provider)|BIT(Hash)) &&
            !strcmp(v[State], op == MobileInbox ? "invite" : "accepted") && parse_invite(v, &reply->invite);
    default: return false;
    }
}

bool mobile_same_invite(const MobileInvite *a, const MobileInvite *b)
{
    return a->id[0] && !strcmp(a->id, b->id) && lobby_room_equal(a->room, b->room) &&
        a->node == b->node && a->flags == b->flags &&
        !memcmp(a->locator_hash, b->locator_hash, sizeof(a->locator_hash));
}

bool mobile_matches(const MobileInvite *invite, const LobbyGroup *group,
                    const char *provider, const LobbyNodeRoom *row)
{
    if (!invite->room.game_id || !lobby_room_equal(invite->room, lobby_room_id_on(group, provider))) return false;
    if (invite->node == NODE_SHARED_CAPACITY)
        return !row && !strcmp(provider, REGION_PROVIDER_EU);
    if (!row || invite->node != row->node_id || invite->flags != row->flags ||
        !lobby_room_equal(invite->room, lobby_room_id_on(&row->group, provider)) ||
        memcmp(invite->room.code, row->locator.code, sizeof(row->locator.code))) return false;
    uint8_t hash[32];
    GameIdentitySha256 sha;
    gi_sha256_init(&sha);
    gi_sha256_update(&sha, &row->locator, sizeof(row->locator));
    gi_sha256_final(&sha, hash);
    return !memcmp(hash, invite->locator_hash, sizeof(hash));
}
