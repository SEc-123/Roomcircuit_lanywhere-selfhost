// SPDX-License-Identifier: GPL-2.0-only
#include "mobile_link.h"
#include "mobile_https.h"
#include "mobile_storage.h"
#include "app_socket.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#define PAIR_PREFIX "https://" MOBILE_HOST "/#pair="
_Static_assert(sizeof(PAIR_PREFIX) - 1 + 32 <= MOBILE_QR_MAX_BYTES, "Mobile pairing hostname too long");

enum { PairPollMs = 3000, InvitePollMs = 10000, ReviewFreshMs = 15000 };
typedef struct {
    enum MobileOp op;
    char argument[65], expected_name[65];
    MobileReply reply;
    int status;
    bool linked, storage_error;
} MobileJob;

/* Never pass credentials into a view, touch target, capture or diagnostic. */
static char token[44], secret[44];
static Thread worker;
static atomic_bool done;
static MobileJob job;
static MobilePanel panel;
static char claim[65];
static unsigned revision;
static u64 next_poll, started, review_started;
static bool cancelling, list_available;

static Mutex lookup_lock = 0;
static UEvent *list_event;
static struct {
    bool queued, ready;
    unsigned serial;
    MobileInvite invite;
    MobileNotice notice;
    MobileCandidate result;
} lookup;

static void exchange(void *argument)
{
    MobileJob *j = argument;
    if (j->op == MobileLoad) {
        j->storage_error = !mobile_storage_load(token);
        j->linked = token[0] != 0;
    } else if (j->op == MobileUnlink && !token[0]) {
        j->storage_error = !mobile_storage_forget();
        j->status = 200;
    } else {
        const char *path;
        const char *bearer = j->op == MobileStart ? NULL : j->op <= MobileCancel ? secret : token;
        char json[80], body[1024] = {0}, next[44] = {0};
        if (mobile_request(j->op, j->argument, &path, json) && app_socket_acquire()) {
            j->status = mobile_https_post(path, bearer, json, body, sizeof(body));
            /* A generic proxy rejection must not erase a valid SD link. */
            if (j->status == 401 && j->op >= MobileInbox &&
                strcmp(body, "error=DEVICE_NOT_FOUND\n") && strcmp(body, "error=DEVICE_NOT_FOUND"))
                j->status = 0;
            if (j->status == 200 && !mobile_parse(j->op, body, &j->reply, next)) j->status = 0;
            if (j->op == MobileStart && j->status == 200) memcpy(secret, next, sizeof(secret));
            if (j->op == MobileConfirm && j->status == 200) {
                if (strcmp(j->expected_name, j->reply.name) || !mobile_storage_save(next)) {
                    /* Best-effort revocation if the SD write failed. */
                    mobile_https_post("/api/switch/unlink", next, "{}", body, sizeof(body));
                    j->storage_error = true;
                } else memcpy(token, next, sizeof(token));
            }
            app_socket_release();
        }
        if (j->op == MobileCancel || j->op == MobileConfirm ||
            (j->op == MobilePoll && (j->status == 401 || j->status == 409 || j->status == 410)))
            mobile_clear(secret, sizeof(secret));
        if (j->op >= MobileInbox && (j->status == 401 || (j->op == MobileUnlink && j->status == 200))) {
            mobile_clear(token, sizeof(token));
            j->storage_error = !mobile_storage_forget();
        }
        mobile_clear(next, sizeof(next));
        mobile_clear(json, sizeof(json));
        mobile_clear(body, sizeof(body));
    }
    atomic_store(&done, true);
}

static void dispatch(enum MobileOp op, u64 now)
{
    if (panel.busy != MobileIdle) return;
    job = (MobileJob){.op = op};
    if (op == MobileConfirm) {
        strcpy(job.argument, claim);
        strcpy(job.expected_name, panel.name);
    } else if (op == MobileAccept || op == MobileDismiss) strcpy(job.argument, panel.invite.id);
    mobile_https_reset();
    atomic_store(&done, false);
    started = now;
    panel.busy = op;
    const bool created = R_SUCCEEDED(threadCreate(&worker, exchange, &job, NULL, 0x10000, 0x2C, -2));
    if (!created || R_FAILED(threadStart(&worker))) {
        if (created) threadClose(&worker);
        panel.busy = MobileIdle;
        panel.notice = MobileNetworkError;
        next_poll = now + InvitePollMs;
        if (op == MobileLoad) panel.mode = MobileStorageProblem;
    }
}

static void invalidate_lookup(void)
{
    mutexLock(&lookup_lock);
    ++lookup.serial;
    lookup.queued = lookup.ready = false;
    mutexUnlock(&lookup_lock);
    panel.looking = false;
    panel.candidate = (MobileCandidate){0};
    review_started = 0;
}

static void begin_lookup(u64 now)
{
    invalidate_lookup();
    if (!list_available) {
        panel.notice = MobileDirectoryError;
        return;
    }
    panel.notice = MobileOk;
    panel.looking = true;
    review_started = now;
    mutexLock(&lookup_lock);
    lookup.invite = panel.invite;
    lookup.queued = true;
    mutexUnlock(&lookup_lock);
    ueventSignal(list_event);
}

bool mobile_directory_exchange(MobileFetchPage fetch)
{
    mutexLock(&lookup_lock);
    const unsigned serial = lookup.serial;
    const bool queued = lookup.queued;
    const MobileInvite invite = lookup.invite;
    lookup.queued = false;
    mutexUnlock(&lookup_lock);
    if (!queued) return false;

    MobileCandidate found = {0};
    MobileNotice notice = MobileDirectoryError;
    u32 offset = 0, snapshot = 0;
    for (unsigned pages = 0; pages < 64; ++pages) {
        MobilePage page = {0};
        if (!fetch(&invite, offset, snapshot, &page) || page.info.count < 0 ||
            page.info.count > LOBBY_PAGE_SIZE || !page.info.snapshot ||
            (snapshot && snapshot != page.info.snapshot)) break;
        for (int i = 0; i < page.info.count; ++i) {
            if (!mobile_matches(&invite, &page.groups[i], page.sources[i],
                                invite.node == NODE_SHARED_CAPACITY ? NULL : &page.rows[i])) continue;
            /* A duplicate exact identity is ambiguous, including across pages. */
            if (found.group.game_id) { notice = MobileUnavailable; goto finish; }
            found.group = page.groups[i];
            found.row = page.rows[i];
            memcpy(found.version, page.versions[i], sizeof(found.version));
        }
        if (page.info.next == LOBBY_PAGE_END) {
            notice = !found.group.game_id ? MobileUnavailable :
                     lobby_room_full(&found.group) ? MobileRoomFull : MobileOk;
            break;
        }
        if (!page.info.count || page.info.next != offset + (u32)page.info.count) break;
        offset = page.info.next;
        snapshot = page.info.snapshot;
        mutexLock(&lookup_lock);
        const bool cancelled = lookup.serial != serial;
        mutexUnlock(&lookup_lock);
        if (cancelled) return true;
    }
finish:
    mutexLock(&lookup_lock);
    if (lookup.serial == serial) {
        lookup.result = notice == MobileOk ? found : (MobileCandidate){0};
        lookup.notice = notice;
        lookup.ready = true;
    }
    mutexUnlock(&lookup_lock);
    return true;
}

static void reset(MobileMode mode, MobileNotice notice)
{
    invalidate_lookup();
    const bool active = panel.active;
    mobile_clear(&panel, sizeof(panel));
    mobile_clear(claim, sizeof(claim));
    panel.active = active;
    panel.mode = mode;
    panel.notice = notice;
    ++revision;
}

static void clear_invite(MobileNotice notice)
{
    invalidate_lookup();
    panel.mode = MobileLinked;
    panel.invite = (MobileInvite){0};
    panel.expires = 0;
    panel.notice = notice;
    ++revision;
}

static void consume_result(u64 now)
{
    const enum MobileOp op = job.op;
    MobileReply *r = &job.reply;
    panel.busy = MobileIdle;
    next_poll = now + (op == MobilePoll || op == MobileStart ? PairPollMs : InvitePollMs);
    if (cancelling) {
        cancelling = false;
        reset(MobileUnpaired, MobileOk);
        mobile_clear(&job, sizeof(job));
        if (secret[0]) dispatch(MobileCancel, now);
        return;
    }
    if (job.storage_error) {
        reset(MobileStorageProblem, MobileOk);
        return;
    }
    if (op == MobileLoad) {
        reset(job.linked ? MobileLinked : MobileUnpaired, MobileOk);
        next_poll = now;
        if (panel.active && !job.linked) dispatch(MobileStart, now);
        return;
    }
    if (op == MobileCancel) {
        reset(MobileUnpaired, MobileOk);
        return;
    }
    if (job.status == 401 || (op == MobileUnlink && job.status == 200)) {
        reset(MobileUnpaired, op == MobileUnlink ? MobileOk :
              op >= MobileInbox ? MobileRevoked : MobileCodeExpired);
        return;
    }
    if (job.status == 409 || job.status == 410) {
        if (op <= MobileConfirm) reset(MobileUnpaired, MobileCodeExpired);
        else clear_invite(MobileUnavailable);
        return;
    }
    if (job.status != 200) {
        if (op == MobileConfirm) reset(MobileUnpaired, MobilePairUncertain);
        else panel.notice = job.status == 429 ? MobileRateLimited : MobileNetworkError;
        next_poll = now + (job.status == 429 ? 30000 : InvitePollMs);
        return;
    }
    const u64 expiry = started + r->ttl * 1000ULL;
    panel.notice = MobileOk;
    if (op == MobileStart) {
        char url[MOBILE_QR_MAX_BYTES + 1];
        snprintf(url, sizeof(url), PAIR_PREFIX "%s", r->nonce);
        if (mobile_qr_encode(&panel.qr, url)) {
            panel.mode = MobileScan;
            panel.expires = expiry;
        } else panel.notice = MobileNetworkError;
        mobile_clear(url, sizeof(url));
        ++revision;
    } else if (op == MobilePoll) {
        if (expiry < panel.expires) panel.expires = expiry;
        if (r->claim[0]) {
            mobile_clear(&panel.qr, sizeof(panel.qr));
            panel.mode = MobileClaimed;
            strcpy(claim, r->claim);
            strcpy(panel.check, r->check);
            strcpy(panel.name, r->name);
            ++revision;
        }
    } else if (op == MobileConfirm) {
        reset(MobileLinked, MobileOk);
        strcpy(panel.name, r->name);
        next_poll = now;
    } else if (op == MobileInbox) {
        if (panel.mode == MobileRemove) return;
        if (strcmp(panel.name, r->name) || strcmp(panel.invite.id, r->invite.id) ||
            (r->invite.id[0] && !mobile_same_invite(&panel.invite, &r->invite))) ++revision;
        strcpy(panel.name, r->name);
        panel.invite = r->invite;
        panel.expires = r->invite.id[0] ? expiry : 0;
    } else if (op == MobileDismiss) clear_invite(MobileOk);
    else if (op == MobileAccept) {
        if (!panel.active || !mobile_same_invite(&panel.invite, &r->invite) || now >= panel.expires || now >= expiry)
            clear_invite(MobileUnavailable);
        else {
            if (expiry < panel.expires) panel.expires = expiry;
            panel.mode = MobileReview;
            ++revision;
            begin_lookup(now);
        }
    }
}

void mobile_initialize(UEvent *wake)
{
    list_event = wake;
    list_available = wake != NULL;
    dispatch(MobileLoad, 0);
}

void mobile_shutdown(void)
{
    invalidate_lookup();
    if (panel.busy != MobileIdle) {
        while (!atomic_load(&done)) {
            mobile_https_poll(true);
            svcSleepThread(10000000);
        }
        threadWaitForExit(&worker);
        threadClose(&worker);
    }
    mobile_clear(token, sizeof(token));
    mobile_clear(secret, sizeof(secret));
    mobile_clear(claim, sizeof(claim));
    mobile_clear(&job, sizeof(job));
    mobile_clear(&panel, sizeof(panel));
}

const MobilePanel *mobile_panel(void) { return &panel; }
unsigned mobile_input_generation(void) { return revision; }
bool mobile_has_invite(void) { return panel.mode == MobileLinked && panel.invite.id[0]; }

void mobile_open(u64 now)
{
    panel.active = true;
    ++revision;
    if (panel.busy != MobileIdle) return;
    if (panel.mode == MobileUnpaired && panel.notice == MobileOk) dispatch(MobileStart, now);
    else if (panel.mode == MobileLinked && !panel.invite.id[0]) next_poll = now;
}

bool mobile_review_valid(u64 now)
{
    return panel.active && panel.mode == MobileReview && !panel.looking &&
        panel.candidate.group.game_id && now < panel.expires && now - review_started < ReviewFreshMs;
}

void mobile_close_review(void)
{
    clear_invite(MobileOk);
    panel.active = false;
}

bool mobile_input(u64 down, u64 now)
{
    if (!panel.active) return false;
    if (down & HidNpadButton_B) {
        ++revision;
        if (panel.mode == MobileRemove && panel.busy != MobileUnlink) {
            panel.mode = panel.forget_only ? MobileStorageProblem : MobileLinked;
            panel.forget_only = false;
        } else if (panel.mode == MobileReview) clear_invite(MobileOk);
        else {
            panel.active = false;
            if (panel.busy == MobileStart || panel.busy == MobilePoll) {
                cancelling = true;
                mobile_https_poll(true);
            } else if (panel.busy == MobileIdle && (panel.mode == MobileScan || panel.mode == MobileClaimed)) {
                reset(MobileUnpaired, MobileOk);
                dispatch(MobileCancel, now);
            }
        }
        return false;
    }
    if (panel.busy != MobileIdle || (panel.mode != MobileRemove && panel.expires && now >= panel.expires)) return false;
    if ((down & HidNpadButton_Y) && (panel.mode == MobileLinked || panel.mode == MobileStorageProblem)) {
        panel.forget_only = panel.mode == MobileStorageProblem;
        panel.mode = MobileRemove;
        ++revision;
    } else if ((down & HidNpadButton_X) && mobile_has_invite()) dispatch(MobileDismiss, now);
    else if (down & HidNpadButton_A) {
        switch (panel.mode) {
        case MobileUnpaired: dispatch(MobileStart, now); break;
        case MobileClaimed: dispatch(MobileConfirm, now); break;
        case MobileLinked: dispatch(mobile_has_invite() ? MobileAccept : MobileInbox, now); break;
        case MobileRemove: dispatch(MobileUnlink, now); break;
        case MobileStorageProblem: dispatch(MobileLoad, now); break;
        case MobileReview:
            if (mobile_review_valid(now)) return true;
            if (!panel.looking) begin_lookup(now);
            break;
        default: break;
        }
    }
    return false;
}

bool mobile_tick(u64 now)
{
    bool changed = false;
    if (panel.busy != MobileIdle) {
        mobile_https_poll(cancelling);
        if (!atomic_load(&done)) return false;
        threadWaitForExit(&worker);
        threadClose(&worker);
        consume_result(now);
        if (panel.busy == MobileIdle) mobile_clear(&job, sizeof(job));
        changed = true;
    }
    if (panel.busy != MobileIdle) return changed;
    if (panel.expires && now >= panel.expires && panel.mode != MobileRemove) {
        if (panel.mode == MobileScan || panel.mode == MobileClaimed) {
            reset(MobileUnpaired, MobileCodeExpired);
            mobile_clear(secret, sizeof(secret));
        } else clear_invite(MobileUnavailable);
        return true;
    }
    if (panel.looking) {
        mutexLock(&lookup_lock);
        if (lookup.ready) {
            panel.candidate = lookup.result;
            panel.notice = lookup.notice;
            panel.looking = lookup.ready = false;
            /* Count time spent queued, paginating and suspended against the
             * age of the snapshot, not just time since the UI received it. */
            if (now - review_started >= ReviewFreshMs) {
                panel.candidate = (MobileCandidate){0};
                panel.notice = MobileDirectoryError;
            }
            ++revision;
            changed = true;
        }
        mutexUnlock(&lookup_lock);
    } else if (panel.mode == MobileReview && panel.candidate.group.game_id && now - review_started >= ReviewFreshMs) {
        begin_lookup(now);
        ++revision;
        changed = true;
    }
    if (now >= next_poll) {
        if (panel.mode == MobileScan && panel.active) dispatch(MobilePoll, now);
        else if (panel.mode == MobileLinked) dispatch(MobileInbox, now);
        else return changed;
        changed = true;
    }
    return changed;
}
