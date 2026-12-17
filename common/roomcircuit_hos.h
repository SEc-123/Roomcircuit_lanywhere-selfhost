// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "../console/Atmosphere-libs/libvapours/include/vapours/ams/ams_api_version.h"

// libnx encodes HOS as 0x00MMmmpp. Atmosphère accepts newer micro versions
// of the same major/minor pair. Use its headers as the single source of truth.
#define ROOMCIRCUIT_HOS_MAX ((ATMOSPHERE_SUPPORTED_HOS_VERSION_MAJOR << 16) | \
                             (ATMOSPHERE_SUPPORTED_HOS_VERSION_MINOR << 8) | \
                              ATMOSPHERE_SUPPORTED_HOS_VERSION_MICRO)

static inline bool roomcircuit_hos_valid(uint32_t version) {
    return version >= 0x00010000u && version <= 0x00ffffffu;
}

static inline bool roomcircuit_hos_supported_by(uint32_t current, uint32_t maximum) {
    return roomcircuit_hos_valid(current) && roomcircuit_hos_valid(maximum) &&
           (current >> 8) <= (maximum >> 8);
}

static inline bool roomcircuit_hos_supported(uint32_t current) {
    return roomcircuit_hos_supported_by(current, ROOMCIRCUIT_HOS_MAX);
}
