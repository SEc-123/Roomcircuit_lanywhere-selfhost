// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <switch.h>
#include "mobile_protocol.h"
#include "mobile_qr.h"

typedef enum {
    MobileUnpaired, MobileScan, MobileClaimed, MobileLinked, MobileRemove,
    MobileStorageProblem, MobileReview
} MobileMode;
typedef enum {
    MobileOk, MobileNetworkError, MobileRateLimited, MobileCodeExpired, MobileRevoked,
    MobileUnavailable, MobileRoomFull, MobileDirectoryError, MobilePairUncertain
} MobileNotice;

typedef struct {
    MobileMode mode;
    MobileNotice notice;
    enum MobileOp busy;
    bool active, forget_only, looking;
    char name[65], check[7];
    MobileQr qr;
    MobileInvite invite;
    MobileCandidate candidate;
    u64 expires;
} MobilePanel;

typedef struct {
    LobbyGroup groups[LOBBY_PAGE_SIZE];
    LobbySource sources[LOBBY_PAGE_SIZE];
    LobbyNodeRoom rows[LOBBY_PAGE_SIZE];
    LobbyGameVersion versions[LOBBY_PAGE_SIZE];
    UnifiedPage info;
} MobilePage;
typedef bool (*MobileFetchPage)(const MobileInvite *, u32 offset, u32 snapshot, MobilePage *page);

void mobile_initialize(UEvent *list_wake);
void mobile_shutdown(void);
const MobilePanel *mobile_panel(void);
unsigned mobile_input_generation(void);
bool mobile_has_invite(void);
void mobile_open(u64 now);
/* True only on a fresh local Select room action in a verified review. */
bool mobile_input(u64 down, u64 now);
bool mobile_tick(u64 now);
bool mobile_review_valid(u64 now);
void mobile_close_review(void);
/* Called solely by the existing directory thread on its own IPC session. */
bool mobile_directory_exchange(MobileFetchPage fetch);

typedef void (*MobileTouchZone)(int, int, int, int, u64);
void mobile_draw(const MobilePanel *panel, const char *game, const char *node, u64 now, MobileTouchZone zone);
