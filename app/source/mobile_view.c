// SPDX-License-Identifier: GPL-2.0-only
#include "mobile_link.h"
#include "gfx.h"
#include "ui_text.h"
#include <stdio.h>

static const u32 text = 0xfff0f1f2, muted = 0xffacb1b7, accent = 0xff89e4c0;
static const u32 background = 0xff111314, line = 0xff2a2d2f, warning = 0xffedbf79;

static void qr_panel(const MobileQr *qr)
{
    if (qr->size < 21 || qr->size > MOBILE_QR_MAX_SIZE) return;
    const int scale = 402 / (qr->size + 8);
    const int width = scale * (qr->size + 8);
    const int left = 972 - width / 2, top = 353 - width / 2;
    gfx_round_rect(left - 8, top - 8, width + 16, width + 16, 14, 0xffffffff);
    for (int y = 0; y < qr->size; ++y)
        for (int x = 0; x < qr->size; ++x)
            if (mobile_qr_dark(qr, x, y))
                gfx_rect(left + (x + 4) * scale, top + (y + 4) * scale, scale, scale, 0xff000000);
}

static const char *notice_text(MobileNotice notice)
{
    switch (notice) {
    case MobileNetworkError: return ui_text("Cannot reach the phone service. Check your connection and clock.");
    case MobileRateLimited: return ui_text("Too many requests. Try again shortly.");
    case MobileCodeExpired: return ui_text("Pairing expired. Get a new code.");
    case MobileRevoked: return ui_text("This Switch was unlinked. Pair again to receive rooms.");
    case MobileUnavailable: return ui_text("Room changed or expired. Send it again from your phone.");
    case MobileRoomFull: return ui_text("This room is full.");
    case MobileDirectoryError: return ui_text("Could not check the room list. Try again.");
    case MobilePairUncertain: return ui_text("Pairing interrupted. Check linked devices on your phone.");
    default: return "";
    }
}

static void action(int *right, const char *glyph, const char *label, u64 key, MobileTouchZone zone)
{
    const int width = gfx_button_width(glyph, label);
    *right -= width;
    if (key == HidNpadButton_A) gfx_round_rect(*right - 14, 661, width + 28, 46, 12, 0xff263c34);
    gfx_button(*right, 669, glyph, label);
    zone(*right - 14, 652, width + 28, 64, key);
    *right -= 46;
}

static void subtitle(int y, const char *message)
{
    gfx_text_fit(100, y, 24, muted, message, 1080);
}

static void room(const MobilePanel *p, const char *game, const char *node)
{
    const LobbyGroup *group = &p->candidate.group;
    gfx_text_fit(100, 189, 22, accent, p->name, 750);
    gfx_text_fit(100, 240, 39, text, game, 1060);
    gfx_rect(100, 314, 1078, 1, line);
    gfx_text(100, 351, 20, muted, ui_text("Room code"));
    gfx_text(100, 391, 34, text, p->invite.room.code);
    gfx_text(397, 351, 20, muted, ui_text("Node"));
    gfx_text_fit(397, 391, 31, text, node, 489);
    if (group->game_id) {
        char capacity[24];
        snprintf(capacity, sizeof(capacity), "%u / %u", group->players, group->max_players);
        gfx_text(928, 351, 20, muted, ui_text("Players"));
        gfx_text(928, 391, 31, text, capacity);
        const char *access = group->room_access == RoomAccessHidden ? ui_text("Password required") :
            group->room_access == RoomAccessShared ? ui_text("Shared") : "";
        char detail[200];
        snprintf(detail, sizeof(detail), "%s%s%s%s%s", group->host,
            group->host[0] && p->candidate.version[0] ? "    " : "", p->candidate.version,
            access[0] ? "    " : "", access);
        subtitle(494, detail);
    } else if (p->looking || p->busy == MobileAccept) subtitle(494, ui_text("Checking the live room…"));
    else if (p->mode == MobileLinked) subtitle(494, ui_text("Review the room here before selecting it."));
}

void mobile_draw(const MobilePanel *p, const char *game, const char *node, u64 now, MobileTouchZone zone)
{
    const bool ready = p->busy == MobileIdle;
    const bool invite = p->mode == MobileReview || (p->mode == MobileLinked && p->invite.id[0]);
    const char *heading = invite ? ui_text("Room invitation") :
        p->mode == MobileRemove ? ui_text("Unlink Switch") : ui_text("Phone");
    gfx_text(335, 31, 26, text, heading);
    gfx_rect(0, 82, GFX_W, 1, line);
    gfx_round_rect(46, 119, 1188, 466, 22, background);
    if (p->expires && p->mode != MobileRemove) {
        unsigned seconds = p->expires > now ? (unsigned)((p->expires - now + 999) / 1000) : 0;
        char time[64];
        snprintf(time, sizeof(time), ui_text("Expires in %u:%02u"), seconds / 60, seconds % 60);
        gfx_text(1230 - gfx_text_width(22, time), 32, 22, seconds <= 30 ? warning : muted, time);
    }
    const char *primary = NULL, *secondary = NULL;
    bool remove = false;
    if (p->mode == MobileScan) {
        gfx_text(100, 231, 38, text, ui_text("Scan with your phone"));
        gfx_text_fit(100, 322, 24, muted, ui_text("Open the link and request pairing."), 632);
        gfx_text_fit(100, 368, 24, muted, ui_text("Then compare the codes on both screens."), 632);
        gfx_text_fit(100, 462, 20, accent, ui_text("Keep this QR code private."), 632);
        if (now < p->expires) qr_panel(&p->qr);
    } else if (p->mode == MobileClaimed) {
        gfx_text_fit(100, 188, 36, text, p->name, 1050);
        subtitle(261, ui_text("Only link if the code matches your phone."));
        char code[10];
        snprintf(code, sizeof(code), "%.3s %.3s", p->check, p->check + 3);
        gfx_text(100, 346, 72, accent, code);
        subtitle(492, ui_text("Your phone can send rooms. You choose each one here."));
        primary = ui_text("Link phone");
    } else if (p->mode == MobileRemove) {
        gfx_text_fit(100, 234, 36, text, p->forget_only ? ui_text("Clear the saved link?") :
                     ui_text("Stop receiving rooms on this Switch?"), 1070);
        subtitle(343, p->forget_only ? ui_text("Also unlink this Switch on your phone.") :
                 ui_text("Pair again anytime with a new QR code."));
        primary = p->forget_only ? ui_text("Clear link") : ui_text("Unlink");
    } else if (p->mode == MobileStorageProblem) {
        gfx_text(100, 234, 36, warning, ui_text("Cannot save or read the link"));
        subtitle(343, ui_text("Check the SD card and linked devices on your phone."));
        primary = ui_text("Try again");
        remove = true;
    } else if (invite) {
        room(p, game, node);
        if (p->mode == MobileLinked) {
            primary = ui_text("Review room");
            secondary = ui_text("Dismiss");
            remove = true;
        } else if (!p->looking) primary = p->candidate.group.game_id ? ui_text("Select room") : ui_text("Try again");
    } else if (p->mode == MobileLinked) {
        gfx_text_fit(100, 205, 23, accent, ui_text("Linked phone"), 1050);
        gfx_text_fit(100, 266, 40, text, p->name[0] ? p->name : ui_text("Checking…"), 1050);
        subtitle(378, ui_text("Choose a room on your phone and send it to this Switch."));
        subtitle(429, ui_text("Open RoomCircuit here to see invitations."));
        primary = ui_text("Refresh");
        remove = true;
    } else {
        gfx_text(100, 234, 36, text, ready ? ui_text("Link your phone") : ui_text("Getting a QR code…"));
        subtitle(343, ui_text("Choose rooms on your phone and review them here."));
        primary = ui_text("Get QR code");
    }
    if (p->notice != MobileOk) gfx_text_fit(54, 604, 21, warning, notice_text(p->notice), 1172);
    else if (!ready && p->busy != MobilePoll && p->busy != MobileStart)
        gfx_text(54, 604, 21, muted, ui_text("Checking…"));
    gfx_rect(0, 648, GFX_W, 1, line);
    int right = 1220;
    if (ready && primary) action(&right, "A", primary, HidNpadButton_A, zone);
    action(&right, "B", p->mode == MobileScan || (p->mode == MobileClaimed && ready) ? ui_text("Cancel") : ui_text("Back"),
        HidNpadButton_B, zone);
    if (ready && secondary) action(&right, "X", secondary, HidNpadButton_X, zone);
    if (ready && remove) {
        int width = gfx_button(54, 669, "Y", p->mode == MobileStorageProblem ? ui_text("Clear link") : ui_text("Unlink"));
        zone(40, 652, width + 28, 64, HidNpadButton_Y);
    }
}
