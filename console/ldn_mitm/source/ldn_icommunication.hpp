/* Modified by LANywhere Self-host, 2026-11-07 to 2026-11-08. */
/*
 * Copyright (c) 2018 Atmosphère-NX
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms and conditions of the GNU General Public License,
 * version 2, as published by the Free Software Foundation.
 *
 * This program is distributed in the hope it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License for
 * more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
 
#pragma once
#include <switch.h>
#include <stratosphere.hpp>
#include "debug.hpp"
#include "lan_discovery.hpp"
#include "ldn_types.hpp"
#include "ipinfo.hpp"
#include "interfaces/icommunication.hpp"

namespace ams::mitm::ldn {
    class ICommunicationService {
        private:
            LANDiscovery lanDiscovery;
            std::atomic<bool> tracedScan{false};
            // Local diagnostic sequence only. Never log a room code or an address.
            inline static std::atomic<u32> nextTraceId{};
            const u32 traceId = ++nextTraceId;
            os::SystemEvent *state_event;
            os::Mutex lifecycle_mutex{false};
            os::Mutex event_mutex{false};
            // Radio preferences are scoped to this virtual service. Horizon
            // continues to own the physical radio and Bluetooth devices.
            struct RadioPolicy {
                u32 controller, audio, mode;
            } radio{};
            Result SetRadioPolicy(u32 &field, u32 value);
        public:
            explicit ICommunicationService(u64 caller_program_id,u64 caller_process_id=0) :
                lanDiscovery(LANDiscovery::DefaultPort, caller_program_id,caller_process_id), state_event(nullptr) {
                LogFormat("ICommunicationService");
                /* ... */
            };
            
            ~ICommunicationService() {
                // Stop callbacks before releasing their event target.
                static_cast<void>(this->Finalize());
            };
        private:
            void onEventFired();
        // private:
        public:
            Result Initialize(const sf::ClientProcessId &client_process_id);
            Result Finalize();
            Result GetState(sf::Out<u32> state);
            Result GetNetworkInfo(sf::Out<NetworkInfo> buffer);
            Result GetIpv4Address(sf::Out<u32> address, sf::Out<u32> mask);
            Result GetDisconnectReason(sf::Out<s16> reason);
            Result GetSecurityParameter(sf::Out<SecurityParameter> out);
            Result GetNetworkConfig(sf::Out<NetworkConfig> out);
            Result OpenAccessPoint();
            Result CloseAccessPoint();
            Result DestroyNetwork();
            Result CreateNetwork(CreateNetworkConfig data);
            Result OpenStation();
            Result CloseStation();
            Result Disconnect();
            Result SetAdvertiseData(sf::InAutoSelectBuffer data);
            Result InitializeWithVersion(s32 version, const sf::ClientProcessId &client_process_id);
            Result SetWirelessControllerRestriction(u32 restriction);
            Result SetWirelessAudioPolicy(u32 policy);
            Result SetOperationMode(u32 mode);
            Result SetProtocol(u32 protocol);
            Result AttachStateChangeEvent(sf::Out<sf::CopyHandle> handle);
            Result Scan(sf::Out<u32> count, sf::OutAutoSelectArray<NetworkInfo> buffer, u16 channel, ScanFilter filter);
            Result Connect(ConnectNetworkData dat, const NetworkInfo &data);
            Result GetNetworkInfoLatestUpdate(sf::Out<NetworkInfo> buffer, sf::OutArray<NodeLatestUpdate> pUpdates);

            /*nyi----------------------------------------------------------------------------*/
            Result ScanPrivate();
            Result CreateNetworkPrivate();
            Result Reject(u32 address);
            Result AddAcceptFilterEntry(MacAddress address);
            Result ClearAcceptFilter();
            Result ConnectPrivate();
            Result SetStationAcceptPolicy(u8 policy);
            /*-------------------------------------------------------------------------------*/
    };
    static_assert(ams::mitm::ldn::IsICommunicationInterface<ICommunicationService>);
}
