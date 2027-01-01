#pragma once
#include "ldn_types.hpp"
#include <cstring>

namespace ams::mitm::ldn {
    // Retained until the station disconnects, under LANDiscovery::pollMutex.
    // A room membership / a connection to the host is not an LDN guest slot.
    struct RoomAdmission {
        NetworkId network{};
        MacAddress bssid{};
        u32 hostIp{}, guestIp{};
        u16 version{};
        bool sawIntermediate{};

        bool accepts(const NetworkInfo &info) const {
            const auto &ldn = info.ldn;
            if (!guestIp || guestIp == hostIp || !hostIp ||
                std::memcmp(&network, &info.networkId, sizeof(network)) ||
                !(bssid == info.common.bssid) || ldn.nodes[0].isConnected != 1 || ldn.nodes[0].nodeId != 0 ||
                ldn.nodes[0].ipv4Address != hostIp ||
                static_cast<u16>(ldn.nodes[0].localCommunicationVersion) != version ||
                ldn.nodeCount < 2 || ldn.nodeCount > ldn.nodeCountMax || ldn.nodeCountMax > NodeCountMax)
                return false;
            // Slot IDs are sparse after departures; nodeCount is not an array bound.
            for (int i = 1; i < NodeCountMax; ++i)
                if (ldn.nodes[i].isConnected && ldn.nodes[i].ipv4Address == guestIp) return true;
            return false;
        }
    };
}
