// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <stdbool.h>
#include <stdint.h>

// QR Model 2, versions 1–8, error correction M, one byte-mode segment.
#define MOBILE_QR_MAX_BYTES 152
#define MOBILE_QR_MAX_SIZE 49

typedef struct {
    int size;  // Modules per side, excluding the four-module white quiet zone.
    uint64_t rows[MOBILE_QR_MAX_SIZE];
} MobileQr;

// A failed encode clears any previous code so an expired link cannot remain visible.
bool mobile_qr_encode(MobileQr *qr, const char *url);
bool mobile_qr_dark(const MobileQr *qr, int x, int y);
