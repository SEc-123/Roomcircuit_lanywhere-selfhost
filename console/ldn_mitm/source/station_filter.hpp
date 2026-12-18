// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include "ldn_types.hpp"

namespace ams::mitm::ldn {
    // Admission belongs to the active access point. Store the full addresses
    // supplied by the game, never a hash or a reusable relay seat number.
    class StationFilter {
        static constexpr size_t Capacity = 32;
        MacAddress entries[Capacity]{};
        size_t count = 0;

        bool contains(const MacAddress &address) const {
            for (size_t i = 0; i < count; ++i) {
                if (entries[i] == address) return true;
            }
            return false;
        }

    public:
        static constexpr uint8_t Open = 0, Closed = 1, DenyListed = 2, AllowListed = 3;

        void clear() { count = 0; }
        bool add(const MacAddress &address) {
            if (contains(address)) return true;
            if (count == Capacity) return false;
            entries[count++] = address;
            return true;
        }
        bool allows(uint8_t policy, const MacAddress &address) const {
            switch (policy) {
                case Open: return true;
                case DenyListed: return !contains(address);
                case AllowListed: return contains(address);
                default: return false;
            }
        }
    };
}
