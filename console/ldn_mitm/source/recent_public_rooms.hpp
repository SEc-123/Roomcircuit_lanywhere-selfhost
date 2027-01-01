// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include "ldn_types.hpp"
#include <array>
#include <cstring>
#include <mutex>

namespace ams::mitm::ldn {
    // IntentId contains six reserved bytes. Use only the defined fields
    // when matching the game's selection, then restore the host's wire ID.
    inline bool SameRoomNetwork(const NetworkId &a, const NetworkId &b) {
        return a.intentId.localCommunicationId == b.intentId.localCommunicationId &&
               a.intentId.sceneId == b.intentId.sceneId && a.sessionId == b.sessionId;
    }

    // Some games start another scan while a player is still choosing from
    // the previous results. Remember identities, never reusable join tickets.
    struct PublicRoomIdentity {
        NetworkId network;
        MacAddress bssid;
        int16_t version;
        u32 host;
        char code[8];
        u64 observedAt;

        bool matches(const NetworkInfo &info) const {
            const auto &owner = info.ldn.nodes[0];
            return bssid == info.common.bssid && host == owner.ipv4Address &&
                version == owner.localCommunicationVersion &&
                SameRoomNetwork(network, info.networkId);
        }
    };

    class RecentPublicRooms {
        // Two full scans, scoped to this discovery socket and selected route.
        std::array<PublicRoomIdentity, 16> rooms{};
        size_t count{};
    public:
        void clear() { count = 0; }

        void remember(const NetworkInfo &info, const char *code, u64 now = 0) {
            size_t slot = 0;
            while (slot < count && !(rooms[slot].bssid == info.common.bssid)) ++slot;
            if (slot == count && count < rooms.size()) ++count;
            if (slot == rooms.size()) --slot;
            for (; slot > 0; --slot) rooms[slot] = rooms[slot - 1];
            const auto &owner = info.ldn.nodes[0];
            rooms[0] = {info.networkId, info.common.bssid, owner.localCommunicationVersion, owner.ipv4Address, {}, now};
            std::memcpy(rooms[0].code, code, 6);
        }

        const PublicRoomIdentity *host(const MacAddress &bssid) const {
            for (size_t i = 0; i < count; ++i)
                if (rooms[i].bssid == bssid) return &rooms[i];
            return nullptr;
        }

        const PublicRoomIdentity *find(const NetworkInfo &info) const {
            const auto *room = host(info.common.bssid);
            return room && room->matches(info) ? room : nullptr;
        }
    };

    // Scan and Connect can run on separate service objects. Keep only public
    // results returned to the current game, never credentials or reservations.
    // Recovery always requires a fresh lookup on the original route.
    template<class Route>
    class PublicScanHandoff {
        std::mutex lock;
        u64 process{}, program{};
        Route source{};
        RecentPublicRooms results;

        bool sameOwner(u64 pid, u64 title, const Route &route) const {
            return pid && title && process == pid && program == title &&
                source.ipv4 == route.ipv4 && source.port == route.port &&
                source.node_id == route.node_id && !std::strcmp(source.provider, route.provider) &&
                source.selection_epoch == route.selection_epoch &&
                source.gameplay_generation == route.gameplay_generation &&
                source.selected_game_id == route.selected_game_id &&
                !std::memcmp(source.selected_code, route.selected_code, sizeof(source.selected_code)) &&
                !std::memcmp(&source.node_locator, &route.node_locator, sizeof(source.node_locator));
        }

    public:
        void remember(u64 pid, u64 title, const Route &route, const NetworkInfo &info, const char *code, u64 now) {
            if (!pid || !title || !route.public_enabled || !code[0]) return;
            std::scoped_lock guard(lock);
            if (!sameOwner(pid, title, route)) {
                results.clear();
                process = pid;
                program = title;
                source = route;
            }
            results.remember(info, code, now);
        }

        bool latest(u64 pid, u64 title, const Route &route, const MacAddress &bssid,
                    u64 now, PublicRoomIdentity &out) {
            std::scoped_lock guard(lock);
            if (!route.public_enabled || !sameOwner(pid, title, route)) return false;
            const auto *room = results.host(bssid);
            constexpr u64 LifetimeMs = 90000;
            if (!room || now < room->observedAt || now - room->observedAt >= LifetimeMs) return false;
            out = *room;
            return true;
        }

        bool wasPublic(u64 pid, u64 title, const NetworkInfo &info) {
            std::scoped_lock guard(lock);
            return pid && title && pid == process && title == program && results.find(info);
        }

        void clear(u64 pid, u64 title) {
            std::scoped_lock guard(lock);
            if (process == pid && program == title) results.clear();
        }
    };

    template<class Route> inline PublicScanHandoff<Route> publicScanHandoff;
}
