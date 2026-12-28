// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include "lobby_model.h"

enum MobileOp {
    MobileIdle, MobileLoad, MobileStart, MobilePoll, MobileConfirm, MobileCancel,
    MobileInbox, MobileAccept, MobileDismiss, MobileUnlink
};

typedef struct {
    char id[65];
    LobbyRoomId room;
    uint32_t node, flags;
    uint8_t locator_hash[32];
} MobileInvite;

typedef struct {
    char name[65], nonce[33], claim[65], check[7];
    unsigned ttl;
    MobileInvite invite;
} MobileReply;

typedef struct {
    LobbyGroup group;
    LobbyNodeRoom row;
    LobbyGameVersion version;
} MobileCandidate;

bool mobile_credential_valid(const char *value);
bool mobile_request(enum MobileOp op, const char *argument, const char **path, char json[80]);
/* Parse a complete, NUL-terminated, bounded body in-place. A device token or
 * detached pairing secret can only be returned via the worker-only output. */
bool mobile_parse(enum MobileOp op, char *body, MobileReply *reply, char credential[44]);
bool mobile_same_invite(const MobileInvite *a, const MobileInvite *b);
bool mobile_matches(const MobileInvite *invite, const LobbyGroup *group,
                    const char *provider, const LobbyNodeRoom *row);
void mobile_clear(void *data, size_t bytes);
