// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include "ldn_types.hpp"
#include <array>
#include <cstring>

namespace ams::mitm::ldn {
    // Some games start another scan while a player is still choosing from
    // the previous results. Remember identities, never reusable join tickets.
    struct PublicRoomIdentity {
        NetworkId network;
        MacAddress bssid;
        int16_t version;
        u32 host;
        char code[8];

        bool matches(const NetworkInfo &info) const {
            const auto &owner = info.ldn.nodes[0];
            return bssid == info.common.bssid && host == owner.ipv4Address &&
                version == owner.localCommunicationVersion &&
                !std::memcmp(&network, &info.networkId, sizeof(network));
        }
    };

    class RecentPublicRooms {
        // Two full scans, scoped to this discovery socket and selected route.
        std::array<PublicRoomIdentity, 16> rooms{};
        size_t count{};
    public:
        void clear() { count = 0; }

        void remember(const NetworkInfo &info, const char *code) {
            size_t slot = 0;
            while (slot < count && !(rooms[slot].bssid == info.common.bssid)) ++slot;
            if (slot == count && count < rooms.size()) ++count;
            if (slot == rooms.size()) --slot;
            for (; slot > 0; --slot) rooms[slot] = rooms[slot - 1];
            const auto &owner = info.ldn.nodes[0];
            rooms[0] = {info.networkId, info.common.bssid, owner.localCommunicationVersion, owner.ipv4Address, {}};
            std::memcpy(rooms[0].code, code, 6);
        }

        const PublicRoomIdentity *find(const NetworkInfo &info) const {
            for (size_t i = 0; i < count; ++i)
                if (rooms[i].matches(info)) return &rooms[i];
            return nullptr;
        }
    };
}
