/* Modified by LANywhere Self-host, 2026-11-07 to 2026-11-08. */
#include "lan_discovery.hpp"
#include "lanplay_direct.hpp"
#include <sys/socket.h>
#include <netinet/in.h>
#include <net/if.h>
#include <arpa/inet.h>
#include "ipinfo.hpp"
#include "lanywhere_relay.hpp"
#include "public_scan_pages.hpp"
#include "game_identity_cache.hpp"
#include "lcid_policy.hpp"

namespace ams::mitm::ldn {

    static const int ModuleID = 0xFD;
    static const int LdnModuleId = 0xCB;
    static_assert(StationFilter::Open == LdnAcceptPolicy_AlwaysAccept &&
                  StationFilter::Closed == LdnAcceptPolicy_AlwaysReject &&
                  StationFilter::DenyListed == LdnAcceptPolicy_BlackList &&
                  StationFilter::AllowListed == LdnAcceptPolicy_WhiteList);

    static bool MatchesScanFilter(const ScanFilter &filter, const NetworkInfo &info) {
        return MatchesPublicFilter(filter, info, ScanFilterFlag_LocalCommunicationId, ScanFilterFlag_SessionId,
                                   ScanFilterFlag_NetworkType, ScanFilterFlag_Ssid, ScanFilterFlag_SceneId);
    }

    const LANDiscovery::LanEventFunc LANDiscovery::EmptyFunc = [](){};


    int LanStation::onRead() {
        if (!this->socket) {
            LogFormat("Nullptr %d\n", this->nodeId);
            return -1;
        }
        return this->socket->recvPacket([&](LANPacketType type, const void *data, size_t size, ReplyFunc reply) -> int {
			AMS_UNUSED(reply);
            if (type == LANPacketType::Connect) {
                LogFormat("on connect");
                NodeInfo node{};
                if (size != sizeof(node)) {
                    LogFormat("NodeInfo size is wrong");
                    return -1;
                }
                std::memcpy(&node, data, sizeof(node));
                if (lanywhere::InRoom() || node.localCommunicationVersion !=
                        this->discovery->networkInfo.ldn.nodes[0].localCommunicationVersion) return -1;
                if (this->status == NodeStatus::Connected) {
                    if (node.ipv4Address != this->nodeInfo->ipv4Address ||
                        !(node.macAddress == this->nodeInfo->macAddress)) return -1;
                } else if (!this->discovery->acceptFilter.allows(
                               this->discovery->networkInfo.ldn.stationAcceptPolicy, node.macAddress)) {
                    return -1;
                }
                *this->nodeInfo = node;
                this->status = NodeStatus::Connected;

                this->discovery->updateNodes();
            } else {
                LogFormat("unexpecting type %d", static_cast<int>(type));
            }
            return 0;
        });
    }

    void LanStation::onClose() {
        LogFormat("LanStation::onClose %d", this->nodeId);
        this->reset();
        this->discovery->updateNodes();
    }

    LDUdpSocket::LDUdpSocket(int fd, LANDiscovery *discovery)
        :   UdpLanSocketBase(fd, discovery->getListenPort()),
            discovery(discovery) {
        /* ... */
    }

    int LDUdpSocket::onRead() {
        LogFormat("LDUdpSocket::onRead");
        return this->recvPacket([&](LANPacketType type, const void *data, size_t size, ReplyFunc reply) -> int {
            switch (type) {
                case LANPacketType::Scan: {
                    if (!lanywhere::InRoom() && this->discovery->getState() == CommState::AccessPointCreated &&
                        this->discovery->networkInfo.ldn.stationAcceptPolicy != LdnAcceptPolicy_AlwaysReject) {
                        reply(LANPacketType::ScanResp, &this->discovery->networkInfo, sizeof(NetworkInfo));
                    }
                    break;
                }
                case LANPacketType::ScanResp: {
                    LogFormat("ScanResp");
                    NetworkInfo info;
                    if (size != sizeof(info)) {
                        break;
                    }
                    std::memcpy(&info, data, sizeof(info));
                    std::scoped_lock lock(this->discovery->scanResultsMutex);
                    if (!this->discovery->physicalScanActive || this->scanResults.size() >= LANDiscovery::MaxScanResults ||
                        !MatchesScanFilter(this->discovery->activeScanFilter, info)) break;
                    this->scanResults.try_emplace(info.common.bssid, info);
                    break;
                }
                default: {
                    LogFormat("LDUdpSocket::onRead unhandle type %d", static_cast<int>(type));
                    break;
                }
            }
            return 0;
        });
    }

    void LDUdpSocket::onClose() {
        this->close();
        discovery->disconnect_reason = DisconnectReason::SignalLost;
        discovery->setState(CommState::Error);
    };

    int LDTcpSocket::onRead() {
        LogFormat("LDTcpSocket::onRead");
        const auto state = this->discovery->getState();
        if (state == CommState::Station || state == CommState::StationConnected) {
            return this->recvPacket([&](LANPacketType type, const void *data, size_t size, ReplyFunc reply) -> int {
				AMS_UNUSED(reply);
                if (type == LANPacketType::SyncNetwork) {
                    LogFormat("SyncNetwork");
                    if (size != sizeof(NetworkInfo)) return -1;
                    // The wire header does not guarantee NetworkInfo alignment.
                    NetworkInfo info;
                    std::memcpy(&info, data, sizeof(info));
                    this->discovery->onSyncNetwork(&info);
                } else {
                    LogFormat("LDTcpSocket::onRead unhandle type %d", static_cast<int>(type));
                    return -1;
                }

                return 0;
            });
        } else if (state == CommState::AccessPointCreated) {
            struct sockaddr_in addr{};
            socklen_t addrlen = sizeof(addr);
            int new_fd = accept(this->getFd(), (struct sockaddr *)&addr, &addrlen);
            if (new_fd < 0)
            {
                LogFormat("accept failed");
                return -1;
            }
            this->discovery->onConnect(new_fd);
            return 0;
        } else {
            LogFormat("LDTcpSocket::onRead wrong state %d", static_cast<int>(state));
            return -1;
        }
    }

    void LDTcpSocket::onClose() {
        this->close();
        LogFormat("LDTcpSocket::onClose");
        this->discovery->onDisconnectFromHost();
    }

    u32 LDUdpSocket::getBroadcast() {
        u32 address = 0, netmask = 0, gateway = 0, primary_dns = 0, secondary_dns = 0;
        Result rc = nifmGetCurrentIpConfigInfo(&address, &netmask, &gateway, &primary_dns, &secondary_dns);
        address = ntohl(address);
        netmask = ntohl(netmask);
        if (R_FAILED(rc)) {
            LogFormat("Broadcast failed to get ip");
            return 0xFFFFFFFF;
        }
        u32 ret = address | ~netmask;
        return ret;
    }

    void LANDiscovery::onSyncNetwork(NetworkInfo *info) {
        // A delayed pre-join snapshot can also arrive *after* admission.
        // Never expose a connected station with a different host or no local slot.
        if (this->stationAdmission.guestIp && !this->stationAdmission.accepts(*info)) {
            if (this->state == CommState::Station) this->stationAdmission.sawIntermediate = true;
            return;
        }
        const bool update = this->state == CommState::StationConnected;
        if (update) {
            if (std::memcmp(&this->networkInfo, info, sizeof(NetworkInfo)) == 0) return;
            // A departing peer and its replacement can arrive in a single SYNC.
            // Comparing only isConnected would hide both edges from the game.
            for (int i = 0; i < NodeCountMax; ++i) {
                const auto &old = this->networkInfo.ldn.nodes[i];
                const auto &next = info->ldn.nodes[i];
                if (old.isConnected && next.isConnected &&
                    (old.ipv4Address != next.ipv4Address || !(old.macAddress == next.macAddress))) {
                    this->nodeChanges[i].stateChange |= NodeStateChange_DisconnectAndConnect;
                }
            }
        }
        this->networkInfo = *info;
        if (this->state == CommState::Station) {
            this->setState(CommState::StationConnected);
        }
        this->onNetworkInfoChanged(update);
    }

    void LANDiscovery::onConnect(int new_fd) {
        LogFormat("Accepted %d", new_fd);
        if (lanywhere::InRoom() || this->networkInfo.ldn.nodeCountMax < 1 ||
            this->stationCount() >= this->networkInfo.ldn.nodeCountMax - 1) {
            LogFormat("Close new_fd. stations are full");
            close(new_fd);
            return;
        }

        bool found = false;
        for (auto &i : this->stations) {
            if (i.getStatus() == NodeStatus::Disconnected) {
                i.link(new_fd);
                found = true;
                break;
            }
        }

        if (!found) {
            LogFormat("Close new_fd. no free station found");
            close(new_fd);
        }
    }

    void LANDiscovery::onDisconnectFromHost() {
        LogFormat("onDisconnectFromHost state: %d", static_cast<int>(this->state));
        this->stationAdmission = {};
        if (this->state == CommState::StationConnected) {
            this->setState(CommState::Station);
        }
    }

    void LANDiscovery::onNetworkInfoChanged(bool contentChanged) {
        this->refreshTcpBinding();
        // Update the per-node flags even if the advertisement also changed.
        if (this->isNodeStateChanged() || contentChanged) {
            if (this->lanEvent) this->lanEvent();
        }
        return;
    }

    Result LANDiscovery::setAdvertiseData(const u8 *data, uint16_t size) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock lock(this->pollMutex);
        if (!this->initialized ||
            (this->state != CommState::AccessPoint && this->state != CommState::AccessPointCreated) ||
            (size && !data)) return MAKERESULT(LdnModuleId, 32);
        if (size > AdvertiseDataSizeMax) {
            return MAKERESULT(ModuleID, 10);
        }

        const bool changed = size != this->networkInfo.ldn.advertiseDataSize ||
            (size && std::memcmp(this->networkInfo.ldn.advertiseData, data, size));
        // Only coalesce explicit advertisement refreshes. Admission, departure
        // and policy changes call updateNodes directly and always send a roster.
        // Keep periodic repeats since TCP write completion is not a guest ACK.
        if (!changed && this->state == CommState::AccessPointCreated && this->autoRoom && this->onlineGame &&
            this->publishedEpoch && !std::memcmp(&this->publishedNetwork, &this->networkInfo.networkId, sizeof(NetworkId))) {
            constexpr u64 RefreshIntervalMs = 125;
            const u64 now = os::GetSystemTick().ToTimeSpan().GetMilliSeconds();
            lanywhere::GameRoute current{};
            if (now - this->publishedAtMs < RefreshIntervalMs && lanywhere::CaptureGameRoute(&current) &&
                current.room_epoch == this->publishedEpoch && current.room_token == this->ownedGameRoute.room_token)
                return 0;
        }
        if (size > 0 && data != nullptr) {
            std::memcpy(this->networkInfo.ldn.advertiseData, data, size);
        }
        // SYNC and discovery both transfer the full fixed-size NetworkInfo.
        // Never send the previous advertisement beyond a shorter payload.
        if (size < AdvertiseDataSizeMax) {
            std::memset(this->networkInfo.ldn.advertiseData + size, 0, AdvertiseDataSizeMax - size);
        }
        this->networkInfo.ldn.advertiseDataSize = size;

        // Games may set their advertisement after OpenAccessPoint, before
        // CreateNetwork. Keep it for creation and publish only an active network.
        if (this->state == CommState::AccessPointCreated) this->updateNodes(changed);

        return 0;
    }

    Result LANDiscovery::addAcceptFilterEntry(MacAddress address) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock lock(this->pollMutex);
        if (!this->initialized || (this->state != CommState::AccessPoint && this->state != CommState::AccessPointCreated))
            return MAKERESULT(LdnModuleId, 32);
        if (!this->acceptFilter.add(address)) return MAKERESULT(LdnModuleId, 32);
        return ResultSuccess();
    }

    Result LANDiscovery::clearAcceptFilter() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock lock(this->pollMutex);
        if (!this->initialized || (this->state != CommState::AccessPoint && this->state != CommState::AccessPointCreated))
            return MAKERESULT(LdnModuleId, 32);
        this->acceptFilter.clear();
        return ResultSuccess();
    }

    Result LANDiscovery::rejectStation(u32 address) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock lock(this->pollMutex);
        if (!this->initialized || this->state != CommState::AccessPointCreated || !address ||
            address == this->networkInfo.ldn.nodes[0].ipv4Address) return MAKERESULT(LdnModuleId, 32);
        LanStation *target = nullptr;
        for (auto &station : this->stations) {
            if (station.getStatus() != NodeStatus::Connected || station.nodeInfo->ipv4Address != address) continue;
            if (target) return MAKERESULT(LdnModuleId, 32);
            target = &station;
        }
        if (!target) return MAKERESULT(LdnModuleId, 32);
        // Notify the exact relay member before publishing the vacant seat.
        // Local stations own their TCP connection and reset closes it.
        if (target->member >= 0 &&
            (lanywhere::MemberOfIp(address) != target->member ||
             !lanywhere::SendControl(target->member, lanywhere::LdnMsg::Disconnect, nullptr, 0)))
            return MAKERESULT(LdnModuleId, 32);
        target->reset();
        this->updateNodes();
        return ResultSuccess();
    }

    Result LANDiscovery::setStationAcceptPolicy(u8 policy) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock lock(this->pollMutex);
        if (!this->initialized || (this->state != CommState::AccessPoint && this->state != CommState::AccessPointCreated)) {
            return MAKERESULT(LdnModuleId, 32);
        }
        if (policy > StationFilter::AllowListed) {
            return sf::ResultNotSupported();
        }
        if (this->networkInfo.ldn.stationAcceptPolicy != policy) {
            this->networkInfo.ldn.stationAcceptPolicy = policy;
            if (this->state == CommState::AccessPointCreated) {
                this->updateNodes(true);
            }
        }
        return ResultSuccess();
    }

    Result LANDiscovery::initNetworkInfo() {
        Result rc = getFakeMac(&this->networkInfo.common.bssid);
        if (R_FAILED(rc)) {
            return rc;
        }
        this->networkInfo.common.channel = 6;
        this->networkInfo.common.linkLevel = 3;
        this->networkInfo.common.networkType = 2;

        auto nodes = this->networkInfo.ldn.nodes;
        for (int i = 0; i < NodeCountMax; i++) {
            nodes[i] = {};
            nodes[i].nodeId = i;
        }

        return 0;
    }

    Result LANDiscovery::getFakeMac(MacAddress *mac) {
        mac->raw[0] = 0x02;
        mac->raw[1] = 0x00;

        u32 ip;
        Result rc = 0;
        if (lanywhere::InRoom()) {
            // 02:xx:xx:xx:ip:ip, con xx de la sala: cada grupo abierto tiene un BSSID distinto.
            const u32 tag = lanywhere::RoomTag();
            memcpy(mac->raw + 1, &tag, sizeof(tag));
            const u32 my_ip = lanywhere::MyIp();
            mac->raw[4] = (my_ip >> 8) & 0xFF;
            mac->raw[5] = my_ip & 0xFF;
            return 0;
        } else if (R_SUCCEEDED(rc = nifmGetCurrentIpAddress(&ip))) {
            ip = ntohl(ip);
        }
        if (R_SUCCEEDED(rc)) {
            memcpy(mac->raw + 2, &ip, sizeof(ip));
        }

        return rc;
    }

    Result LANDiscovery::setSocketOpts(int fd) {
        int rc;

        {
            int b = 1;
            rc = setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &b, sizeof(b));
            if (rc != 0) {
                return MAKERESULT(ModuleID, 4);
            }
        }
        {
            int yes = 1;
            rc = setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
            if (rc != 0) {
                // return MAKERESULT(ModuleID, 5);
                LogFormat("SO_REUSEADDR failed");
            }
        }

        return 0;
    }

    Result LANDiscovery::initTcp(bool listening) {
        int fd;
        Result rc;
        struct sockaddr_in addr{};
        std::scoped_lock lock(this->pollMutex);

        if (this->tcp) {
            this->tcp->close();
        }
        fd = ::socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) {
            return MAKERESULT(ModuleID, 6);
        }
        auto tcpSocket = std::make_unique<LDTcpSocket>(fd, this);

        if (listening) {
            addr.sin_family = AF_INET;
            addr.sin_addr.s_addr = htonl(lanywhere::InRoom() ? INADDR_LOOPBACK : INADDR_ANY);
            addr.sin_port = htons(listenPort);
            if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
                return MAKERESULT(ModuleID, 7);
            }
            if (listen(fd, 10) != 0) {
                return MAKERESULT(ModuleID, 8);
            }
        }
        rc = setSocketOpts(fd);
        if (R_FAILED(rc)) {
            return rc;
        }

        this->tcp = std::move(tcpSocket);

        return 0;
    }

    Result LANDiscovery::initUdp(bool listening) {
        int fd;
        Result rc;
        struct sockaddr_in addr{};
        std::scoped_lock lock(this->pollMutex);

        if (this->udp) {
            this->udp->close();
        }
        fd = ::socket(AF_INET, SOCK_DGRAM, 0);
        if (fd < 0) {
            return MAKERESULT(ModuleID, 1);
        }
        auto udpSocket = std::make_unique<LDUdpSocket>(fd, this);

        if (listening) {
            addr.sin_family = AF_INET;
            addr.sin_addr.s_addr = htonl(INADDR_ANY);
            addr.sin_port = htons(listenPort);
            if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
                return MAKERESULT(ModuleID, 2);
            }
        }
        rc = setSocketOpts(fd);
        if (R_FAILED(rc)) {
            return rc;
        }

        this->udp = std::move(udpSocket);

        return 0;
    }

    void LANDiscovery::initNodeStateChange() {
        for (auto &i : this->nodeChanges) {
            i.stateChange = NodeStateChange_None;
        }
        for (auto &i : this->nodeLastStates) {
            i = 0;
        }
    }

    bool LANDiscovery::isNodeStateChanged() {
        bool changed = false;
        const auto &nodes = this->networkInfo.ldn.nodes;
        for (int i = 0; i < NodeCountMax; i++) {
            if (nodes[i].isConnected != this->nodeLastStates[i]) {
                if (nodes[i].isConnected) {
                    this->nodeChanges[i].stateChange |= NodeStateChange_Connect;
                } else {
                    this->nodeChanges[i].stateChange |= NodeStateChange_Disconnect;
                }
                this->nodeLastStates[i] = nodes[i].isConnected;
                changed = true;
            }
        }
        return changed;
    }

    void LANDiscovery::Worker(void* args) {
        LANDiscovery* self = (LANDiscovery*)args;

        self->worker();
    }

    Result LANDiscovery::resolveGameLcid(u64 *id, const lanywhere::GameRoute &route) {
        if (!lanywhere::GameRouteStillCurrent(route)) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        // Pure physical LAN remains the original ldn_mitm wire protocol.
        // Only an online operation interprets IDs as relay game identity.
        if (!route.room_epoch && !route.discovery.public_enabled) return 0;
        GameCacheRecord record{};
        const auto status = lanywhere::GameIdentityCacheExactRecord(this->hostProgramId, &record);
        const auto resolved = ResolveGameLcid(*id, !std::strcmp(route.discovery.provider, "self"), status, record);
        if (resolved.error != LcidPolicyError::None) {
            lanywhere::ReportGameNetworkError(resolved.error == LcidPolicyError::Unavailable);
            return lanywhere::ResultRelayFailed();
        }
        if (!lanywhere::GameRouteStillCurrent(route)) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        if (!this->loggedLcid || this->loggedWireLcid != resolved.wire || this->loggedCanonicalLcid != resolved.canonical) {
            lanywhere::Log("ldn identity: program=%016llx provider=%s wire=%016llx canonical=%016llx",
                static_cast<unsigned long long>(this->hostProgramId), route.discovery.provider,
                static_cast<unsigned long long>(resolved.wire), static_cast<unsigned long long>(resolved.canonical));
            this->loggedLcid = true;
            this->loggedWireLcid = resolved.wire;
            this->loggedCanonicalLcid = resolved.canonical;
        }
        *id = resolved.wire;
        return 0;
    }

    Result LANDiscovery::scan(NetworkInfo *pOutNetwork, u16 *count, ScanFilter filter) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        if (!count || (*count && !pOutNetwork)) return MAKERESULT(LdnModuleId, 32);
        {
            std::scoped_lock lock(this->pollMutex);
            if (!this->initialized || !this->udp ||
                ((filter.flag & ScanFilterFlag_Ssid) && filter.ssid.length > SsidLengthMax)) {
                *count = 0;
                return MAKERESULT(LdnModuleId, 32);
            }
        }
        lanywhere::GameRoute gameRoute{};
        if (!lanywhere::CaptureGameRoute(&gameRoute)) {
            *count = 0;
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        if (filter.flag & ScanFilterFlag_LocalCommunicationId) {
            const Result rc = this->resolveGameLcid(&filter.networkId.intentId.localCommunicationId, gameRoute);
            if (R_FAILED(rc)) { *count = 0; return rc; }
        }
        const bool wrong_selection = gameRoute.discovery.selected_game_id &&
            (!(filter.flag & ScanFilterFlag_LocalCommunicationId) ||
             filter.networkId.intentId.localCommunicationId != gameRoute.discovery.selected_game_id);
        NetworkInfo selected;
        // Legacy external communities use an unresolved wire sentinel; it is
        // never an identity on which to enable our reserved auto-matching.
        const auto match = wrong_selection || gameRoute.room_epoch || !gameRoute.discovery.public_enabled || std::strcmp(gameRoute.discovery.provider, "self") ?
            lanywhere::MatchScanResult::Manual : lanywhere::ScanMatch(filter, &selected, &gameRoute.discovery);
        const bool samePublicRoute = this->haveScanRoute && !this->lastScanWasMatch &&
            !gameRoute.room_epoch && gameRoute.discovery.public_enabled &&
            match == lanywhere::MatchScanResult::Manual && lanywhere::GameRouteStillCurrent(this->lastScanRoute);
        {
            std::scoped_lock lock(this->scanResultsMutex);
            if (!samePublicRoute) this->udp->recentRooms.clear();
            this->udp->scanResults.clear();
            this->publicGroupCount = 0;
            this->lastScanWasMatch = match != lanywhere::MatchScanResult::Manual;
            this->lastScanRoute = gameRoute;
            this->haveScanRoute = true;
            this->physicalScanActive = !gameRoute.room_epoch && !gameRoute.discovery.public_enabled;
            this->roomScanActive = gameRoute.room_epoch != 0;
            this->activeScanFilter = filter;
        }
        if (wrong_selection) {
            *count = 0;
            return 0;
        }
        if (match != lanywhere::MatchScanResult::Manual) {
            publicScanHandoff<lanywhere::DiscoveryRoute>.clear(this->callerProcessId, this->hostProgramId);
            if (*count && match == lanywhere::MatchScanResult::Assigned) {
                pOutNetwork[0] = selected;
                *count = 1;
            } else {
                *count = 0;
            }
            return 0;
        }

        bool waitForReplies = true;
        if (!lanywhere::GameRouteStillCurrent(gameRoute)) {
            std::scoped_lock lock(this->scanResultsMutex);
            this->physicalScanActive = this->roomScanActive = false;
            *count = 0;
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        if (gameRoute.room_epoch) {
            if (!lanywhere::SendControl(lanywhere::AllMembers, lanywhere::LdnMsg::Scan, nullptr, 0)) {
                *count = 0;
                lanywhere::ReportGameRouteChanged();
                return lanywhere::ResultRelayFailed();
            }
        } else if (gameRoute.discovery.public_enabled) {
            // Public discovery is relay-only. Mixing a canonical self filter
            // with raw physical LAN replies would silently lose or misroute rooms.
            waitForReplies = false;
            int publicGroups = -1;
            const auto &route = gameRoute.discovery;
            if (route.public_enabled) {
                PublicScanContext context{this, &filter, route};
                // A bounded scan protects the game's IPC call and relay rate limits.
                // Filter each page before consuming the eight stored result slots.
                publicGroups = CollectPublicPages(
                    [&](u32 offset, u32 *next) {
                        if (!lanywhere::GameRouteStillCurrent(gameRoute)) return -1;
                        return lanywhere::FindGroupsFilteredPage(filter, offset, next, &LANDiscovery::onPublicGroup, &context, &route);
                    },
                    [&]() { return route.selected_game_id ? this->publicGroupCount > 0 :
                        this->publicGroupCount >= this->publicGroups.size(); },
                    lanywhere::GroupPageEnd, 16);
            }
            if (!waitForReplies && publicGroups < 0) {
                *count = 0;
                return MAKERESULT(ModuleID, 20);
            }
        } else {
            waitForReplies = this->udp->sendBroadcast(LANPacketType::Scan) >= 0;
            if (!waitForReplies) {
                std::scoped_lock lock(this->scanResultsMutex);
                this->physicalScanActive = this->roomScanActive = false;
                *count = 0;
                return MAKERESULT(ModuleID, 20);
            }
        }

        if (waitForReplies) {
            svcSleepThread(1000000000L); // 1sec
        }

        if (!lanywhere::GameRouteStillCurrent(gameRoute)) {
            std::scoped_lock lock(this->scanResultsMutex);
            this->physicalScanActive = this->roomScanActive = false;
            *count = 0;
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }

        std::scoped_lock lock(this->scanResultsMutex);
        this->physicalScanActive = this->roomScanActive = false;
        int i = 0;
        for (auto& item : this->udp->scanResults) {
            if (i >= *count) {
                break;
            }
            auto &info = item.second;

            if (MatchesScanFilter(filter, info)) {
                for (size_t n = 0; n < this->publicGroupCount; ++n) {
                    const auto &group = this->publicGroups[n];
                    if (group.bssid == info.common.bssid) {
                        this->udp->recentRooms.remember(info, group.code);
                        publicScanHandoff<lanywhere::DiscoveryRoute>.remember(
                            this->callerProcessId, this->hostProgramId, group.route, info, group.code,
                            os::GetSystemTick().ToTimeSpan().GetMilliSeconds());
                        break;
                    }
                }
                pOutNetwork[i++] = info;
            }
        }
        *count = i;

        return 0;
    }

    void LANDiscovery::resetStations() {
        for (auto &i : this->stations) {
            i.reset();
        }
    }

    int LANDiscovery::stationCount() {
        int count = 0;

        for (auto const &i : this->stations) {
            if (i.getStatus() != NodeStatus::Disconnected) {
                count++;
            }
        }

        return count;
    }

    void LANDiscovery::updateNodes(bool contentChanged, bool newGuest) {
        int count = 0;
        for (auto &i : this->stations) {
            bool connected = i.getStatus() == NodeStatus::Connected;
            if (connected) {
                count++;
            }
            i.overrideInfo();
        }
        this->networkInfo.ldn.nodeCount = count + 1;

        u64 epoch = 0;
        if (this->autoRoom && this->state == CommState::AccessPointCreated) {
            lanywhere::Publish(&this->networkInfo, sizeof(this->networkInfo), this->hostProgramId, &epoch);
        }
        for (auto &i : stations) {
            if (i.getStatus() == NodeStatus::Connected && i.member >= 0) {
                if (!lanywhere::SendControl(i.member, lanywhere::LdnMsg::Sync, &this->networkInfo, sizeof(this->networkInfo)))
                    epoch = 0;
            } else if (i.getStatus() == NodeStatus::Connected) {
                epoch = 0;
                int ret = i.sendPacket(LANPacketType::SyncNetwork, &this->networkInfo, sizeof(this->networkInfo));
                if (ret < 0) {
                    LogFormat("Failed to sendTcp");
                }
            }
        }

        // Otherwise a game's first UDP datagram can overtake the roster on
        // TCP and reach the relay before the guest is eligible to receive it.
        if (newGuest && epoch && !lanywhere::WaitForRosterProcessing(epoch)) epoch = 0;

        // A failed PUBLISH or any failed SYNC must allow an immediate retry.
        this->publishedEpoch = epoch;
        if (epoch) {
            this->publishedNetwork = this->networkInfo.networkId;
            this->publishedAtMs = os::GetSystemTick().ToTimeSpan().GetMilliSeconds();
        }
        this->onNetworkInfoChanged(contentChanged);
    }

    int LANDiscovery::loopPoll() {
        int rc;
        std::scoped_lock lock(this->pollMutex);
        if (!initialized) {
            return 0;
        }
        // Relay control travels on the room worker. Physical LAN descriptors
        // cannot wake it, and a local discovery fault must not end a live room.
        if (this->onlineGame) {
            this->pollRoom();
            return 0;
        }
        constexpr size_t nfds = 2 + StationCountMax;
        Pollable *fds[nfds];
        fds[0] = this->udp.get();
        fds[1] = this->tcp.get();
        for (int i = 0; i < StationCountMax; i++) {
            fds[2 + i] = this->stations.data() + i;
        }
        rc = Pollable::Poll(fds, nfds);
        if (rc < 0) {
            if (!this->stop) {
                this->initialized = false;
                this->disconnect_reason = DisconnectReason::SignalLost;
                if (this->state != CommState::Error) this->setState(CommState::Error);
            }
            return rc;
        }
        this->pollRoom();

        return rc;
    }

    struct ControlRequest {
        bool online, scanning;
        CommState state;
        int host;
        NetworkId network;
        ScanFilter filter;
    };

    static bool SelectControl(u8 from, u8 kind, const void *data, size_t size, const void *context) {
        const auto &request = *static_cast<const ControlRequest *>(context);
        const bool host = request.online && request.state == CommState::AccessPointCreated;
        const bool visitor = request.online && request.host >= 0 && from == request.host &&
            (request.state == CommState::Station || request.state == CommState::StationConnected);
        switch (static_cast<lanywhere::LdnMsg>(kind)) {
            case lanywhere::LdnMsg::ScanResp: {
                if (!request.scanning) return false;
                if (size != sizeof(NetworkInfo)) return true;
                NetworkInfo info;
                std::memcpy(&info, data, sizeof(info));
                return MatchesScanFilter(request.filter, info);
            }
            case lanywhere::LdnMsg::Scan:
            case lanywhere::LdnMsg::Connect:
                return host;
            case lanywhere::LdnMsg::Sync:
                return visitor && (size != sizeof(NetworkInfo) ||
                    std::memcmp(&request.network, data, sizeof(NetworkId)) == 0);
            case lanywhere::LdnMsg::Disconnect:
            case lanywhere::LdnMsg::MemberLeft:
                return host || visitor;
        }
        return false;
    }

    // LANywhere: con una sala activa, la búsqueda, la unión y la sincronización del grupo van entre miembros
    // de la sala por el servidor en lugar de por broadcast UDP y TCP en la red local.
    void LANDiscovery::pollRoom() {
        u8 *buffer = this->controlBuffer;
        if (this->onlineGame && !lanywhere::InRoom()) {
            lanywhere::Status status{};
            lanywhere::GetStatus(&status);
            // Retain LDN state while the transport is recovering. A final
            // error or explicit leave must also disconnect the game's view.
            if (status.state != lanywhere::RelayState::Connecting) {
                this->disconnect_reason = DisconnectReason::SignalLost;
                this->hostMember = -1;
                this->resetStations();
                this->leaveAutoRoom();
                for (auto &node : this->networkInfo.ldn.nodes) node.isConnected = 0;
                this->networkInfo.ldn.nodeCount = 0;
                this->onNetworkInfoChanged();
                this->setState(CommState::Error);
                return;
            }
        }
        // One worker must not consume another service object's control traffic.
        // Bound each pass even if the relay continuously refills its queue.
        bool newGuests = false;
        for (unsigned processed = 0; processed < 24; ++processed) {
            ControlRequest request{};
            request.online = this->onlineGame;
            request.state = this->state;
            request.host = this->hostMember;
            {
                std::scoped_lock binding_lock(this->tcpBindingLock);
                std::memcpy(&request.network, this->tcpNetworkId, sizeof(request.network));
            }
            {
                std::scoped_lock scan_lock(this->scanResultsMutex);
                request.scanning = this->roomScanActive;
                request.filter = this->activeScanFilter;
            }
            u8 from;
            lanywhere::LdnMsg msg;
            const ssize_t size = lanywhere::TakeControl(&from, &msg, buffer,
                sizeof(this->controlBuffer), &SelectControl, &request);
            if (size < 0) break;
            if (static_cast<size_t>(size) <= sizeof(this->controlBuffer)) {
                // Publish consecutive admissions together. Never spend one
                // network round trip per player while the later guests wait.
                const bool endBatch = newGuests && msg != lanywhere::LdnMsg::Connect;
                if (endBatch) {
                    this->updateNodes(false, true);
                    newGuests = false;
                }
                this->onRoomMessage(from, static_cast<u8>(msg), buffer, size, newGuests);
                if (endBatch) break;
            }
        }
        if (newGuests) this->updateNodes(false, true);
        this->refreshTcpBinding();
    }

    void LANDiscovery::refreshTcpBinding() {
        std::scoped_lock lock(this->tcpBindingLock);
        tcpstream::GameSession session{};
        session.owner={this->callerProcessId,this->hostProgramId};session.binding_id=this->tcpBindingId;
        session.transport_epoch=this->tcpTransportEpoch;session.session_nonce=this->tcpSessionNonce;session.self_ip=this->tcpSelfIp;
        std::memcpy(session.network_id,&this->networkInfo.networkId,sizeof(session.network_id));
        const bool connected=this->state==CommState::AccessPointCreated||this->state==CommState::StationConnected;
        u64 epoch=0;u32 capabilities=0,self_ip=0;
        if(connected&&session.owner.process&&session.owner.program&&lanywhere::CaptureTcpTransport(&epoch,&capabilities,&self_ip)) {
            if(epoch!=this->tcpTransportEpoch||std::memcmp(this->tcpNetworkId,session.network_id,32)||!this->tcpSessionNonce) {
                do {os::GenerateRandomBytes(&this->tcpSessionNonce,sizeof(this->tcpSessionNonce));}while(!this->tcpSessionNonce);
                this->tcpTransportEpoch=epoch;std::memcpy(this->tcpNetworkId,session.network_id,32);
            }
            this->tcpSelfIp=self_ip;session.transport_epoch=epoch;session.session_nonce=this->tcpSessionNonce;
            session.capabilities=capabilities;session.self_ip=self_ip;session.active=true;
            for(size_t i=0;i<8;i++)if(this->networkInfo.ldn.nodes[i].isConnected)
                session.peers[i]=this->networkInfo.ldn.nodes[i].ipv4Address;
        }
        tcpstream::UpdateGameSession(session);
    }

    void LANDiscovery::onRoomMessage(u8 from, u8 msg, const void *data, size_t size, bool &newGuests) {
        // Avoid a synchronous SD write under pollMutex on each roster refresh.
        if (msg != static_cast<u8>(lanywhere::LdnMsg::Sync))
            lanywhere::Log("ldn: mensaje %u de %u (%zu bytes), estado %d", msg, from, size, static_cast<int>(this->state));
        switch (static_cast<lanywhere::LdnMsg>(msg)) {
            case lanywhere::LdnMsg::Scan: {
                if (this->state == CommState::AccessPointCreated &&
                    this->networkInfo.ldn.stationAcceptPolicy != LdnAcceptPolicy_AlwaysReject) {
                    lanywhere::SendControl(from, lanywhere::LdnMsg::ScanResp, &this->networkInfo, sizeof(NetworkInfo));
                }
                break;
            }
            case lanywhere::LdnMsg::ScanResp: {
                if (size == sizeof(NetworkInfo) && this->udp) {
                    NetworkInfo info;
                    std::memcpy(&info, data, sizeof(info));
                    std::scoped_lock lock(this->scanResultsMutex);
                    if (this->roomScanActive && this->udp->scanResults.size() < MaxScanResults &&
                        MatchesScanFilter(this->activeScanFilter, info))
                        this->udp->scanResults.try_emplace(info.common.bssid, info);
                }
                break;
            }
            case lanywhere::LdnMsg::Connect: {
                if (this->state != CommState::AccessPointCreated || size != sizeof(NodeInfo)) {
                    break;
                }
                NodeInfo node;
                std::memcpy(&node, data, sizeof(node));
                if (lanywhere::MemberOfIp(node.ipv4Address) != from ||
                    node.localCommunicationVersion != this->networkInfo.ldn.nodes[0].localCommunicationVersion) {
                    lanywhere::SendControl(from, lanywhere::LdnMsg::Disconnect, nullptr, 0);
                    break;
                }
                LanStation *slot = nullptr;
                for (auto &i : this->stations) {
                    if (i.member == from) { slot = &i; break; }
                }
                const bool rejoin = slot != nullptr;
                if (rejoin ? (slot->nodeInfo->ipv4Address != node.ipv4Address ||
                              !(slot->nodeInfo->macAddress == node.macAddress))
                           : !this->acceptFilter.allows(this->networkInfo.ldn.stationAcceptPolicy, node.macAddress)) {
                    lanywhere::SendControl(from, lanywhere::LdnMsg::Disconnect, nullptr, 0);
                    break;
                }
                for (auto &i : this->stations) {
                    if (slot == nullptr && i.getStatus() == NodeStatus::Disconnected) { slot = &i; }
                }
                if (slot == nullptr || (!rejoin && this->stationCount() >= this->networkInfo.ldn.nodeCountMax - 1)) {
                    lanywhere::SendControl(from, lanywhere::LdnMsg::Disconnect, nullptr, 0);
                    break;
                }
                slot->member = from;
                *slot->nodeInfo = node;
                slot->status = NodeStatus::Connected;
                if (!rejoin) newGuests = true;
                else if (!newGuests) this->updateNodes();
                break;
            }
            case lanywhere::LdnMsg::Sync: {
                if ((this->state == CommState::Station || this->state == CommState::StationConnected) &&
                    from == this->hostMember && size == sizeof(NetworkInfo)) {
                    NetworkInfo info;
                    std::memcpy(&info, data, sizeof(info));
                    this->onSyncNetwork(&info);
                }
                break;
            }
            case lanywhere::LdnMsg::Disconnect:
            case lanywhere::LdnMsg::MemberLeft: {
                if (this->state == CommState::AccessPointCreated) {
                    for (auto &i : this->stations) {
                        if (i.member == from) {
                            i.reset();
                            this->updateNodes();
                        }
                    }
                } else if (from == this->hostMember) {
                    this->hostMember = -1;
                    this->onDisconnectFromHost();
                }
                break;
            }
        }
    }

    void LANDiscovery::onPublicGroup(const char *code, const void *data, void *user) {
        const auto &context = *static_cast<PublicScanContext *>(user);
        LANDiscovery *self = context.self;
        NetworkInfo info;
        std::memcpy(&info, data, sizeof(info));
        if (!MatchesScanFilter(*context.filter, info) ||
            (context.route.selected_game_id && (info.networkId.intentId.localCommunicationId != context.route.selected_game_id ||
             std::strcmp(code, context.route.selected_code) != 0))) return;
        std::scoped_lock lock(self->scanResultsMutex);
        if (self->publicGroupCount >= self->publicGroups.size() || !self->udp) {
            return;
        }
        if (!self->udp->scanResults.try_emplace(info.common.bssid, info).second) {
            return;
        }
        auto &g = self->publicGroups[self->publicGroupCount++];
        g.bssid = info.common.bssid;
        util::Strlcpy(g.code, code, sizeof(g.code));
        g.route = context.route;
    }

    void LANDiscovery::leaveAutoRoom() {
        this->stationAdmission = {};
        this->onlineGame = false;
        if (this->autoRoom) {
            this->autoRoom = false;
            this->hostMember = -1;
            if (this->ownsMatchRoom) {
                this->ownsMatchRoom = false;
                lanywhere::LeaveMatchRoom(this->matchRoom);
            } else {
                if (this->ownedGameRoute.room_token) lanywhere::LeaveGameRoom(this->ownedGameRoute);
                else lanywhere::LeaveRoom();
            }
            lanywhere::Log("ldn: fuera del grupo abierto");
        }
        this->ownedGameRoute = {};
    }

    // El anfitrión cierra el grupo: las estaciones de la sala tienen que enterarse (en LAN lo hace el cierre del TCP).
    void LANDiscovery::roomCloseStations() {
        // A game can close its station without calling Disconnect first.
        // A manually joined relay room stays open, so free the host's LDN slot.
        if (this->onlineGame && !this->autoRoom && this->state == CommState::StationConnected && this->hostMember >= 0) {
            lanywhere::DisconnectManualStation(this->ownedGameRoute, this->hostMember,
                                                this->networkInfo.ldn.nodes[0].ipv4Address, true);
        }
        this->hostMember = -1;
        if (this->state != CommState::AccessPointCreated) {
            return;
        }
        for (auto &i : this->stations) {
            if (i.member >= 0) {
                lanywhere::SendControl(i.member, lanywhere::LdnMsg::Disconnect, nullptr, 0);
            }
        }
    }

    LANDiscovery::~LANDiscovery() {
        LogFormat("~LANDiscovery");
        static_cast<void>(this->finalize());
    }

    void LANDiscovery::worker() {
        while (!this->stop) {

            int rc = loopPoll();
            if (rc < 0) {
                break;
            }
            lanywhere::PollMatch();
            svcSleepThread(10000000L); // 10ms
        }
        LogFormat("Worker exit");
    }

    Result LANDiscovery::getNetworkInfo(NetworkInfo *pOutNetwork) {
        std::scoped_lock lock(this->pollMutex);
        Result rc = 0;

        if (this->state == CommState::AccessPointCreated || this->state == CommState::StationConnected) {
            std::memcpy(pOutNetwork, &networkInfo, sizeof(networkInfo));
        } else {
            rc = MAKERESULT(LdnModuleId, 32);
        }

        return rc;
    }

    Result LANDiscovery::getNetworkInfo(NetworkInfo *pOutNetwork, NodeLatestUpdate *pOutUpdates, int bufferCount) {
        std::scoped_lock lock(this->pollMutex);
        Result rc = 0;

        if (bufferCount < 0 || bufferCount > NodeCountMax) {
            return MAKERESULT(ModuleID, 50);
        }

        if (this->state == CommState::AccessPointCreated || this->state == CommState::StationConnected) {
            std::memcpy(pOutNetwork, &networkInfo, sizeof(networkInfo));

            for (int i = 0; i < bufferCount; i++) {
                pOutUpdates[i] = {};
                pOutUpdates[i].stateChange = nodeChanges[i].stateChange;
                nodeChanges[i].stateChange = NodeStateChange_None;
            }
        } else {
            rc = MAKERESULT(LdnModuleId, 32);
        }

        return rc;
    }

    Result LANDiscovery::getNodeInfo(NodeInfo *node, const UserConfig *userConfig, u16 localCommunicationVersion) {
        u32 ipAddress;
        Result rc = 0;
        if (lanywhere::InRoom()) {
            ipAddress = lanywhere::MyIp();
        } else {
            rc = nifmGetCurrentIpAddress(&ipAddress);
            if (R_FAILED(rc))
            {
                return rc;
            }
            ipAddress = ntohl(ipAddress);
        }
        rc = getFakeMac(&node->macAddress);
        if (R_FAILED(rc)) {
            return rc;
        }

        node->isConnected = 1;
        // LANywhere uses the Switch name for the game-facing field.
        if (lanywhere::InRoom()) {
            memset(node->userName, 0, sizeof(node->userName));
            lanywhere::Nickname(node->userName, sizeof(node->userName));
        } else {
            const char *end = static_cast<const char *>(std::memchr(userConfig->userName, 0, sizeof(userConfig->userName)));
            if (!end) return MAKERESULT(LdnModuleId, 32);
            std::memcpy(node->userName, userConfig->userName, end - userConfig->userName + 1);
        }
        node->localCommunicationVersion = localCommunicationVersion;
        node->ipv4Address = ipAddress;

        return 0;
    }

    Result LANDiscovery::createNetwork(const SecurityConfig *securityConfig, const UserConfig *userConfig, const NetworkConfig *networkConfig) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        Result rc = 0;

        if (!securityConfig || !userConfig || !networkConfig || networkConfig->nodeCountMax < 1 ||
            networkConfig->nodeCountMax > NodeCountMax || this->state != CommState::AccessPoint) {
            return MAKERESULT(LdnModuleId, 32);
        }
        lanywhere::GameRoute gameRoute{};
        if (!lanywhere::CaptureHostGameRoute(&gameRoute)) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        NetworkConfig normalized = *networkConfig;
        R_TRY(this->resolveGameLcid(&normalized.intentId.localCommunicationId, gameRoute));
        networkConfig = &normalized;
        if (lanywhere::MatchArmed()) lanywhere::CancelMatch();

        // When public mode is enabled, never report a local-only group as an online room.
        // Players can explicitly disable public mode to create a local-only group.
        if (!gameRoute.room_epoch && gameRoute.discovery.public_enabled) {
            rc = lanywhere::CreateRoom(networkConfig->intentId.localCommunicationId, &gameRoute.discovery, &this->ownedGameRoute);
            if (R_FAILED(rc)) {
                this->autoRoom = false;
                lanywhere::Log("ldn: no se pudo crear el grupo publico; no se creo un grupo local");
                return rc;
            }
            this->autoRoom = true;
            lanywhere::Log("ldn: sala publica creada; anuncio pendiente");
            // The successful enter installs this exact captured provider. Pin
            // its active epoch for the remaining network setup.
            gameRoute = this->ownedGameRoute;
        }

        if (!lanywhere::GameRouteStillCurrent(gameRoute)) {
            if (this->autoRoom) this->leaveAutoRoom();
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }

        rc = this->initTcp(true);
        if (R_FAILED(rc)) {
            this->leaveAutoRoom();
            return rc;
        }
        rc = this->initNetworkInfo();
        if (R_FAILED(rc)) {
            this->leaveAutoRoom();
            return rc;
        }
        this->networkInfo.ldn.nodeCountMax = networkConfig->nodeCountMax;
        this->networkInfo.ldn.securityMode = securityConfig->securityMode;

        if (networkConfig->channel == 0) {
            this->networkInfo.common.channel = 6;
        } else {
            this->networkInfo.common.channel = networkConfig->channel;
        }

        if (!lanywhere::PrepareDirectHostIdentity(gameRoute, &this->networkInfo.networkId.sessionId, sizeof(SessionId)))
            ams::os::GenerateRandomBytes(&this->networkInfo.networkId.sessionId, sizeof(SessionId));
        this->networkInfo.networkId.intentId = networkConfig->intentId;
        // Games can alternate hosting and searching, then filter by SSID.
        // Keep it stable for this session only, including on direct routes.
        static_assert(2 * sizeof(SessionId) == SsidLengthMax);
        constexpr char hex[] = "0123456789abcdef";
        const auto *session = reinterpret_cast<const u8 *>(&this->networkInfo.networkId.sessionId);
        auto &ssid = this->networkInfo.common.ssid;
        ssid.length = SsidLengthMax;
        for (size_t i = 0; i < sizeof(SessionId); ++i) {
            ssid.raw[2 * i] = hex[session[i] >> 4];
            ssid.raw[2 * i + 1] = hex[session[i] & 15];
        }
        ssid.raw[SsidLengthMax] = 0;

        NodeInfo *node0 = &this->networkInfo.ldn.nodes[0];
        rc = this->getNodeInfo(node0, userConfig, networkConfig->localCommunicationVersion);
        if (R_FAILED(rc)) {
            this->leaveAutoRoom();
            return rc;
        }

        if (!lanywhere::GameRouteStillCurrent(gameRoute)) {
            if (this->autoRoom) this->leaveAutoRoom();
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }

        this->onlineGame = gameRoute.room_epoch != 0;
        publicScanHandoff<lanywhere::DiscoveryRoute>.clear(this->callerProcessId, this->hostProgramId);
        this->setState(CommState::AccessPointCreated);

        this->initNodeStateChange();
        node0->isConnected = 1;
        this->updateNodes();

        return rc;
    }

    Result LANDiscovery::destroyNetwork() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        this->roomCloseStations();
        this->leaveAutoRoom();
        if (this->tcp) {
            this->tcp->close();
        }
        this->resetStations();

        {
            this->acceptFilter.clear();
            this->networkInfo.ldn.stationAcceptPolicy = LdnAcceptPolicy_AlwaysAccept;
        }
        this->setState(CommState::AccessPoint);

        return 0;
    }

    Result LANDiscovery::disconnect() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        if (this->hostMember >= 0) {
            if (this->autoRoom) {
                lanywhere::SendControl(this->hostMember, lanywhere::LdnMsg::Disconnect, nullptr, 0);
            } else {
                lanywhere::DisconnectManualStation(this->ownedGameRoute, this->hostMember,
                                                    this->networkInfo.ldn.nodes[0].ipv4Address,
                                                    this->state == CommState::StationConnected);
            }
            this->hostMember = -1;
        }
        this->leaveAutoRoom();
        if (this->tcp) {
            this->tcp->close();
        }
        this->setState(CommState::Station);

        return 0;
    }

    Result LANDiscovery::openAccessPoint() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        this->disconnect_reason = DisconnectReason::None;
        if (this->state == CommState::None) {
            return MAKERESULT(LdnModuleId, 32);
        }
        this->roomCloseStations();
        this->leaveAutoRoom();

        if (this->tcp) {
            this->tcp->close();
        }
        this->resetStations();

        // A previous station session may have copied another host's complete
        // SYNC. Start clean here so data supplied before CreateNetwork survives.
        this->networkInfo = {};
        this->acceptFilter.clear();
        this->networkInfo.ldn.stationAcceptPolicy = LdnAcceptPolicy_AlwaysAccept;
        this->setState(CommState::AccessPoint);

        return 0;
    }

    Result LANDiscovery::closeAccessPoint() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        if (this->state == CommState::None) {
            return MAKERESULT(LdnModuleId, 32);
        }
        this->roomCloseStations();
        this->leaveAutoRoom();

        if (this->tcp) {
            this->tcp->close();
        }
        this->resetStations();

        this->setState(CommState::Initialized);

        return 0;
    }

    Result LANDiscovery::openStation() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        this->disconnect_reason = DisconnectReason::None;
        if (this->state == CommState::None) {
            return MAKERESULT(LdnModuleId, 32);
        }
        this->roomCloseStations();
        this->leaveAutoRoom();

        if (this->tcp) {
            this->tcp->close();
        }
        this->resetStations();

        this->setState(CommState::Station);

        return 0;
    }

    Result LANDiscovery::closeStation() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->initialized) return MAKERESULT(LdnModuleId, 32);
        if (this->state == CommState::None) {
            return MAKERESULT(LdnModuleId, 32);
        }
        this->roomCloseStations();
        this->leaveAutoRoom();

        if (this->tcp) {
            this->tcp->close();
        }
        this->resetStations();

        this->setState(CommState::Initialized);

        return 0;
    }

    static bool RefreshPublicRoomCode(const lanywhere::GameRoute &route, const PublicRoomIdentity &target,
                                      char (&code)[lanywhere::CodeLength + 1]) {
        ScanFilter filter{};
        filter.flag = ScanFilterFlag_NetworkId;
        filter.networkId = target.network;
        struct Lookup {
            const PublicRoomIdentity &target;
            bool transientCode;
            char *code;
        } lookup{target, route.discovery.node_id >= 2 && !route.discovery.selected_game_id, code};
        const auto found = [](const char *candidate, const void *data, void *context) {
            const auto &search = *static_cast<const Lookup *>(context);
            if (search.code[0] || (!search.transientCode && std::strcmp(candidate, search.target.code))) return;
            NetworkInfo info;
            std::memcpy(&info, data, sizeof(info));
            if (!search.target.matches(info) || std::memcmp(&search.target.network, &info.networkId, sizeof(NetworkId)) ||
                info.ldn.nodes[0].isConnected != 1 || info.ldn.nodes[0].nodeId != 0 ||
                !info.ldn.nodeCount || info.ldn.nodeCount >= info.ldn.nodeCountMax ||
                info.ldn.nodeCountMax > NodeCountMax || info.ldn.stationAcceptPolicy == LdnAcceptPolicy_AlwaysReject)
                return;
            util::Strlcpy(search.code, candidate, lanywhere::CodeLength + 1);
        };
        const int result = CollectPublicPages(
            [&](u32 offset, u32 *next) {
                if (!lanywhere::GameRouteStillCurrent(route)) return -1;
                return lanywhere::FindGroupsFilteredPage(filter, offset, next, found, &lookup, &route.discovery);
            },
            [&]() { return code[0] != 0; }, lanywhere::GroupPageEnd, 16);
        return result > 0 && code[0] && lanywhere::GameRouteStillCurrent(route);
    }

    Result LANDiscovery::connect(const NetworkInfo *networkInfo, UserConfig *userConfig, u16 localCommunicationVersion) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::unique_lock state_lock(this->pollMutex);
        if (!this->initialized || this->state != CommState::Station || !networkInfo || !userConfig ||
            networkInfo->ldn.nodeCountMax < 1 || networkInfo->ldn.nodeCountMax > NodeCountMax ||
            networkInfo->ldn.nodeCount > networkInfo->ldn.nodeCountMax) return MAKERESULT(LdnModuleId, 32);
        if (networkInfo->ldn.nodeCount == 0) {
            return MAKERESULT(ModuleID, 30);
        }

        lanywhere::GameRoute gameRoute{};
        if (!lanywhere::CaptureGameRoute(&gameRoute)) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        char code[lanywhere::CodeLength + 1] = {};
        // The lifecycle mutex serializes Scan and Connect. Resolve the
        // default LCID on the route that returned the row before comparing it.
        const bool previousScan = !gameRoute.room_epoch && this->haveScanRoute;
        const bool localScan = previousScan && lanywhere::GameRouteStillCurrent(this->lastScanRoute);
        if (localScan) gameRoute = this->lastScanRoute;
        if (previousScan && !localScan && !gameRoute.discovery.public_enabled) {
            // A change of route must never turn an online selection into a physical LAN request.
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        NetworkInfo normalized = *networkInfo;
        R_TRY(this->resolveGameLcid(&normalized.networkId.intentId.localCommunicationId, gameRoute));
        networkInfo = &normalized;
        auto &history = publicScanHandoff<lanywhere::DiscoveryRoute>;
        const bool publicSearch = !gameRoute.room_epoch && gameRoute.discovery.public_enabled;
        const bool reserved = publicSearch && !std::strcmp(gameRoute.discovery.provider, "self") &&
                              lanywhere::MatchArmed();
        PublicRoomIdentity previous{};
        const bool shared = !reserved && publicSearch && history.latest(
            this->callerProcessId, this->hostProgramId, gameRoute.discovery, networkInfo->common.bssid,
            os::GetSystemTick().ToTimeSpan().GetMilliSeconds(), previous);
        if (shared && !previous.matches(*networkInfo)) {
            LogFormat("ldn station.recheck source=handoff changed=1");
            return MAKERESULT(ModuleID, 31);
        }
        if (localScan && publicSearch && !reserved) {
            std::scoped_lock lock(this->scanResultsMutex);
            for (size_t i = 0; i < this->publicGroupCount; ++i) {
                if (!(this->publicGroups[i].bssid == networkInfo->common.bssid)) continue;
                const auto found = this->udp->scanResults.find(networkInfo->common.bssid);
                if (found == this->udp->scanResults.end() ||
                    !SameRoomNetwork(found->second.networkId, networkInfo->networkId) ||
                    found->second.ldn.nodes[0].localCommunicationVersion != networkInfo->ldn.nodes[0].localCommunicationVersion ||
                    found->second.ldn.nodes[0].ipv4Address != networkInfo->ldn.nodes[0].ipv4Address) {
                    // Another service may have seen a newer session on this host.
                    // Require a fresh lookup before using that session.
                    if (shared) break;
                    LogFormat("ldn station.recheck source=current changed=1");
                    return MAKERESULT(ModuleID, 31);
                }
                if (shared && (std::strcmp(previous.code, this->publicGroups[i].code) ||
                    std::memcmp(&previous.network, &found->second.networkId, sizeof(NetworkId)))) break;
                normalized.networkId = found->second.networkId;
                util::Strlcpy(code, this->publicGroups[i].code, sizeof(code));
                gameRoute.discovery = this->publicGroups[i].route;
                break;
            }
        }
        if (!gameRoute.room_epoch) {
            if (reserved) {
                lanywhere::MatchJoinAttempt attempt;
                if (R_FAILED(lanywhere::JoinMatch(normalized, localCommunicationVersion, &attempt))) {
                    LogFormat("ldn station.join.failed path=reservation");
                    return MAKERESULT(ModuleID, 31);
                }
                history.clear(this->callerProcessId, this->hostProgramId);
                this->autoRoom = true;
                this->ownsMatchRoom = true;
                this->matchRoom = attempt;
                state_lock.unlock();
                const Result rc = this->connectRoom(networkInfo, userConfig, localCommunicationVersion, &attempt, &gameRoute);
                state_lock.lock();
                if (!lanywhere::FinishMatch(attempt, R_SUCCEEDED(rc))) {
                    this->autoRoom = this->ownsMatchRoom = false;
                    this->hostMember = -1;
                    this->onDisconnectFromHost();
                    return R_FAILED(rc) ? rc : MAKERESULT(ModuleID, 31);
                }
                return rc;
            }
            if (!code[0] && gameRoute.discovery.public_enabled && this->udp) {
                // A rescan may have replaced the list while the game still
                // displays the old row. Only retry a row returned on this route.
                const auto *local = localScan ? this->udp->recentRooms.find(*networkInfo) : nullptr;
                const auto *target = shared ? &previous : local;
                if (target) {
                    if (static_cast<u16>(target->version) != localCommunicationVersion)
                        return MAKERESULT(ModuleID, 31);
                    // A direct scan replaces every LAN Play code. The lifecycle
                    // mutex pins the socket and history while the network runs.
                    if (gameRoute.discovery.node_id >= 2) this->publicGroupCount = 0;
                    state_lock.unlock();
                    const bool found = RefreshPublicRoomCode(gameRoute, *target, code);
                    LogFormat("ldn station.recheck source=%s found=%u",
                              local ? "rescan" : "handoff", static_cast<unsigned>(found));
                    state_lock.lock();
                    if (!found || !this->initialized || this->state != CommState::Station ||
                        lanywhere::MatchArmed())
                        return MAKERESULT(ModuleID, 31);
                    normalized.networkId = target->network;
                }
            }
            if (code[0]) {
                if (R_FAILED(lanywhere::JoinRoom(code, networkInfo->networkId.intentId.localCommunicationId,
                                                &gameRoute.discovery, &this->ownedGameRoute, networkInfo))) {
                    LogFormat("ldn station.join.failed path=public");
                    return MAKERESULT(ModuleID, 31);
                }
                history.clear(this->callerProcessId, this->hostProgramId);
                this->autoRoom = true;
                state_lock.unlock();
                Result rc = this->connectRoom(networkInfo, userConfig, localCommunicationVersion, nullptr, &this->ownedGameRoute);
                state_lock.lock();
                if (R_FAILED(rc)) {
                    this->leaveAutoRoom();
                }
                return rc;
            }
        }
        if (gameRoute.room_epoch) {
            state_lock.unlock();
            return this->connectRoom(networkInfo, userConfig, localCommunicationVersion, nullptr, &gameRoute);
        }
        if (gameRoute.discovery.public_enabled) {
            // An online scan must resolve to its captured relay room. Never
            // fall back to a physical host address from an unbound result.
            LogFormat("ldn station.recheck source=missing found=0");
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        if (history.wasPublic(this->callerProcessId, this->hostProgramId, *networkInfo)) {
            // Switching off the relay must not dial a virtual address on the
            // physical LAN. An actual physical scan can establish a new route.
            std::scoped_lock lock(this->scanResultsMutex);
            if (!localScan || !this->udp) return lanywhere::ResultRelayFailed();
            const auto row = this->udp->scanResults.find(networkInfo->common.bssid);
            if (row == this->udp->scanResults.end() || !SameRoomNetwork(row->second.networkId, networkInfo->networkId) ||
                row->second.ldn.nodes[0].ipv4Address != networkInfo->ldn.nodes[0].ipv4Address)
                return lanywhere::ResultRelayFailed();
        }
        u32 hostIp = networkInfo->ldn.nodes[0].ipv4Address;
        struct sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(hostIp);
        addr.sin_port = htons(listenPort);
        LogFormat("connect hostIp %x", hostIp);

        Result rc = this->initTcp(false);
        if (R_FAILED(rc)) {
            return rc;
        }

        int ret = ::connect(this->tcp->getFd(), (struct sockaddr *)&addr, sizeof(addr));
        if (ret != 0) {
            LogFormat("connect failed");
            this->tcp->close();
            return MAKERESULT(ModuleID, 31);
        }

        NodeInfo myNode{};
        rc = this->getNodeInfo(&myNode, userConfig, localCommunicationVersion);
        if (R_FAILED(rc)) {
            this->tcp->close();
            return rc;
        }
        ret = this->tcp->sendPacket(LANPacketType::Connect, &myNode, sizeof(myNode));
        if (ret < 0) {
            LogFormat("sendPacket failed");
            this->tcp->close();
            return MAKERESULT(ModuleID, 32);
        }
        this->initNodeStateChange();

        // A TCP connection alone does not mean the host admitted this guest.
        // Keep the original one-second SYNC budget, ending early on close.
        for (int i = 0; i < 10 && this->state == CommState::Station && !this->tcp->isClosed(); ++i) {
            state_lock.unlock();
            svcSleepThread(100000000L);
            state_lock.lock();
        }
        if (this->state != CommState::StationConnected) {
            this->tcp->close();
            return MAKERESULT(ModuleID, 31);
        }
        const auto &actual = this->networkInfo;
        // The host can send a roster update for a different guest while we
        // are joining. Verify actual membership, including non-contiguous slots.
        bool admitted = false;
        for (int i = 1; i < NodeCountMax; ++i) {
            const auto &slot = actual.ldn.nodes[i];
            if (slot.isConnected && slot.ipv4Address == myNode.ipv4Address) admitted = true;
        }
        if (this->tcp->isClosed() || !admitted || !myNode.ipv4Address || !hostIp || myNode.ipv4Address == hostIp ||
            !actual.ldn.nodes[0].isConnected || actual.ldn.nodeCount < 2 ||
            actual.ldn.nodeCount > actual.ldn.nodeCountMax || actual.ldn.nodeCountMax > NodeCountMax ||
            std::memcmp(&actual.networkId, &networkInfo->networkId, sizeof(NetworkId)) ||
            !(actual.common.bssid == networkInfo->common.bssid) ||
            actual.ldn.nodes[0].ipv4Address != hostIp ||
            static_cast<u16>(actual.ldn.nodes[0].localCommunicationVersion) != localCommunicationVersion) {
            this->tcp->close();
            this->setState(CommState::Station);
            return MAKERESULT(ModuleID, 31);
        }
        return 0;
    }

    // LANywhere: unirse al grupo de otro miembro de la sala. Espera su Sync como mucho 3 s.
    Result LANDiscovery::connectRoom(const NetworkInfo *networkInfo, UserConfig *userConfig, u16 localCommunicationVersion,
                                     const lanywhere::MatchJoinAttempt *match, const lanywhere::GameRoute *expectedRoute) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        std::unique_lock state_lock(this->pollMutex);
        if (!this->initialized || this->state != CommState::Station) return MAKERESULT(LdnModuleId, 32);
        if (match && !lanywhere::MatchJoinPending(*match)) return MAKERESULT(ModuleID, 31);
        lanywhere::GameRoute route{};
        if (!lanywhere::CaptureGameRoute(&route) || !route.room_epoch) return lanywhere::ResultRelayFailed();
        if (expectedRoute && (route.discovery.ipv4 != expectedRoute->discovery.ipv4 ||
            route.discovery.port != expectedRoute->discovery.port ||
            std::strcmp(route.discovery.provider, expectedRoute->discovery.provider) ||
            (expectedRoute->room_epoch && (route.room_epoch != expectedRoute->room_epoch ||
                route.room_token != expectedRoute->room_token ||
                std::memcmp(route.room_code, expectedRoute->room_code, lanywhere::CodeLength))))) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        u64 checked = networkInfo->networkId.intentId.localCommunicationId;
        R_TRY(this->resolveGameLcid(&checked, route));
        if (checked != networkInfo->networkId.intentId.localCommunicationId) {
            lanywhere::ReportGameRouteChanged();
            return lanywhere::ResultRelayFailed();
        }
        if (static_cast<u16>(networkInfo->ldn.nodes[0].localCommunicationVersion) != localCommunicationVersion) {
            return MAKERESULT(ModuleID, 31);
        }
        const int host = lanywhere::MemberOfIp(networkInfo->ldn.nodes[0].ipv4Address);
        lanywhere::Log("ldn: unirse al grupo del miembro %d", host);
        if (host < 0) {
            return MAKERESULT(ModuleID, 31);
        }
        NodeInfo myNode{};
        Result rc = this->getNodeInfo(&myNode, userConfig, localCommunicationVersion);
        if (R_FAILED(rc)) {
            return rc;
        }
        if (!myNode.ipv4Address || myNode.ipv4Address == networkInfo->ldn.nodes[0].ipv4Address)
            return MAKERESULT(ModuleID, 31);
        if (route.discovery.node_id >= 2) {
            // A direct transport gets a new local epoch on each join. A station
            // returning to this host with the same virtual address must still
            // match its guest list. Keep the local bit and the two address bytes.
            std::memcpy(myNode.macAddress.raw + 1, networkInfo->common.bssid.raw + 1, 3);
        }
        this->initNodeStateChange();
        this->onlineGame = true;
        this->hostMember = host;
        {
            std::scoped_lock lock(this->tcpBindingLock);
            tcpstream::GameSession pending{};pending.owner={this->callerProcessId,this->hostProgramId};pending.binding_id=this->tcpBindingId;
            // The pending LDN session identity also filters synchronization packets.
            std::memcpy(this->tcpNetworkId, &networkInfo->networkId, sizeof(NetworkId));
            u64 epoch=0;u32 capabilities=0,self_ip=0;
            if(lanywhere::CaptureTcpTransport(&epoch,&capabilities,&self_ip)){
                do {os::GenerateRandomBytes(&this->tcpSessionNonce,sizeof(this->tcpSessionNonce));}while(!this->tcpSessionNonce);
                this->tcpTransportEpoch=epoch;this->tcpSelfIp=self_ip;
                pending.transport_epoch=epoch;pending.capabilities=capabilities;pending.self_ip=self_ip;pending.session_nonce=this->tcpSessionNonce;
                std::memcpy(pending.network_id,&networkInfo->networkId,32);
            }
            // Claim the trusted local owner before sending LDN CONNECT: the
            // host can publish admission and send TCP OPEN before we consume
            // its SYNC. A scanner alone never makes this ownership claim.
            tcpstream::Global().BeginBinding(pending);
        }
        this->stationAdmission = {networkInfo->networkId, networkInfo->common.bssid,
            networkInfo->ldn.nodes[0].ipv4Address, myNode.ipv4Address, localCommunicationVersion};
        if (!lanywhere::SendControl(host, lanywhere::LdnMsg::Connect, &myNode, sizeof(myNode), match)) {
            this->stationAdmission = {};
            tcpstream::Global().EndBinding(this->tcpBindingId);
            this->hostMember = -1;
            this->onlineGame = false;
            return MAKERESULT(ModuleID, 32);
        }
        state_lock.unlock();
        // Direct LAN Play can still be waiting for one of its last JOIN
        // replies when the normal station wait ends. Allow two worker ticks.
        constexpr unsigned pollMs = 100;
        const unsigned timeoutMs = route.discovery.node_id >= 2 ?
            lanplay::JoinAttempts * lanplay::JoinIntervalMs + 2 * pollMs : 3000;
        for (unsigned elapsed = 0; elapsed < timeoutMs; elapsed += pollMs) {
            {
                std::scoped_lock lock(this->pollMutex);
                if (this->state != CommState::Station || this->hostMember != host) break;
            }
            if (match && !lanywhere::MatchJoinPending(*match)) break;
            svcSleepThread(pollMs * 1000000LL);
        }
        state_lock.lock();
        const bool sawIntermediate = this->stationAdmission.sawIntermediate;
        if (this->state != CommState::StationConnected) {
            this->stationAdmission = {};
            tcpstream::Global().EndBinding(this->tcpBindingId);
            if (!this->autoRoom && !match && this->state == CommState::Station && this->hostMember == host) {
                lanywhere::DisconnectManualStation(route, host, networkInfo->ldn.nodes[0].ipv4Address, false);
            }
            this->hostMember = -1;
            this->onlineGame = false;
            state_lock.unlock();
            if (sawIntermediate) LogFormat("ldn station.connect.unconfirmed_roster admitted=0");
            return MAKERESULT(ModuleID, 31);
        }
        if (!this->autoRoom && !match) this->ownedGameRoute = route;
        state_lock.unlock();
        if (sawIntermediate) LogFormat("ldn station.connect.unconfirmed_roster admitted=1");
        return 0;
    }

    Result LANDiscovery::restoreNetworkResources() {
        Result result = 0;
        if (this->requestCreated) {
            result = nifmRequestCancel(&this->request);
            nifmRequestClose(&this->request);
            this->requestCreated = false;
            this->request = {};
        }
        if (this->nifmAcquired) {
            nifmExit();
            this->nifmAcquired = false;
        }
        return result;
    }

    Result LANDiscovery::finalize() {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        this->stop = true;
        const bool had_worker = this->threadCreated;
        if (had_worker) {
            // Never wait with pollMutex held: the worker may be leaving a callback.
            os::WaitThread(&this->workerThread);
            os::DestroyThread(&this->workerThread);
            this->threadCreated = false;
        }
        std::scoped_lock state_lock(this->pollMutex);
        tcpstream::Global().EndBinding(this->tcpBindingId);
        if (had_worker) {
            this->roomCloseStations();
            this->leaveAutoRoom();
        }
        this->udp.reset();
        this->tcp.reset();
        this->resetStations();
        this->initialized = false;
        {
            std::scoped_lock scan_lock(this->scanResultsMutex);
            this->physicalScanActive = this->roomScanActive = false;
            this->publicGroupCount = 0;
            this->haveScanRoute = false;
        }
        const Result result = this->restoreNetworkResources();
        this->setState(CommState::None);
        this->lanEvent = EmptyFunc;
        return result;
    }

    Result LANDiscovery::initialize(LanEventFunc lanEvent, bool listening) {
        std::scoped_lock lifecycle(this->lifecycleMutex);
        if (this->initialized) return 0;
        // Reap a failed worker and release its room before reusing the session.
        if (this->threadCreated) R_TRY(this->finalize());
        std::scoped_lock state_lock(this->pollMutex);
        if (!this->stack) return MAKERESULT(ModuleID, 10);
        bool complete = false;
        ON_SCOPE_EXIT { if (!complete) static_cast<void>(this->finalize()); };
        this->lanEvent = lanEvent ? std::move(lanEvent) : EmptyFunc;
        this->disconnect_reason = DisconnectReason::None;

        // The virtual transports fragment their own datagrams and TCP uses
        // the kernel path MTU. Keep the existing shared Wi-Fi profile.
        // libnx shares the admin service across active users and closes it on the last exit.
        LogFormat("ldn init.nifm.acquire.begin");
        const Result acquire = nifmInitialize(NifmServiceType_Admin);
        LogFormat("ldn init.nifm.acquire.done rc=%#x", acquire.GetValue());
        R_TRY(acquire);
        this->nifmAcquired = true;
        LogFormat("ldn init.nifm.create");
        R_TRY(nifmCreateRequest(&this->request, true));
        this->requestCreated = true;
        LogFormat("ldn init.nifm.local_mode");
        R_TRY(nifmSetLocalNetworkMode(&this->request, true));
        LogFormat("ldn init.nifm.submit");
        R_TRY(nifmRequestSubmit(&this->request));
        LogFormat("ldn init.nifm.wait");
        const auto began = os::GetSystemTick();
        for (;;) {
            NifmRequestState state{};
            R_TRY(nifmGetRequestState(&this->request, &state));
            if (state != NifmRequestState_OnHold) break;
            if ((os::GetSystemTick() - began).ToTimeSpan() >= TimeSpan::FromSeconds(10))
                return MAKERESULT(ModuleID, 20);
            svcSleepThread(10000000L);
        }
        LogFormat("ldn init.nifm.result");
        R_TRY(nifmGetResult(&this->request));
        for (auto &station : this->stations) {
            station.nodeInfo = &this->networkInfo.ldn.nodes[station.nodeId];
            station.reset();
        }
        LogFormat("ldn init.udp.open");
        R_TRY(this->initUdp(listening));
        this->stop = false;
        LogFormat("ldn init.worker.create");
        R_TRY(os::CreateThread(&this->workerThread, &Worker, this,
            reinterpret_cast<void *>(util::AlignUp(reinterpret_cast<uintptr_t>(this->stack.get()), os::ThreadStackAlignment)),
            StackSize, 0x15, 2));
        this->threadCreated = true;
        this->initialized = true;
        this->setState(CommState::Initialized);
        os::StartThread(&this->workerThread);
        complete = true;
        return 0;
    }
}
