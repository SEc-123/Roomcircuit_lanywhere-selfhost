#pragma once
#include "udp_inbox.hpp"
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace ams::mitm::lanywhere {
    // Caller serializes access. Both message count and allocated bytes are bounded.
    class RelayQueue {
        static constexpr std::size_t MaxCount = 128, MaxBytes = 256 * 1024, MaxPayloadBytes = 65507;
        udp::Datagram packets[MaxCount]{};
        std::size_t head{}, count{}, bytes{};
        uint32_t consumed{}, dropped{};
    public:
        RelayQueue(const RelayQueue &) = delete;
        RelayQueue &operator=(const RelayQueue &) = delete;
        RelayQueue() = default;
        uint32_t Consumed() const { return consumed; }
        uint32_t Dropped() const { return dropped; }
        void Clear() {
            while (count) {
                auto &p = packets[head]; std::free(p.data); p.data = nullptr;
                head = (head + 1) % MaxCount; --count;
            }
            head = bytes = 0;
            consumed = dropped = 0;
        }
        bool Push(uint32_t ip, uint16_t src, uint16_t dst, const uint8_t *data, std::size_t size) {
            if (size > MaxPayloadBytes || (size && !data)) return false;
            while (count && (count == MaxCount || bytes + size > MaxBytes)) {
                ++dropped;
                auto &old = packets[head]; bytes -= old.size; std::free(old.data); old.data = nullptr;
                head = (head + 1) % MaxCount; --count;
            }
            auto *copy = static_cast<uint8_t *>(std::malloc(size ? size : 1));
            if (!copy) {
                ++dropped;
                return false;
            }
            if (size) std::memcpy(copy, data, size);
            packets[(head + count) % MaxCount] = {ip, src, dst, size, copy, udp::arrival_generation.load(std::memory_order_relaxed)};
            bytes += size; ++count;
            return true;
        }
        void DiscardPort(uint16_t port, uint64_t through) {
            udp::DiscardClosedPort(packets, MaxCount, head, count, bytes, port, through);
        }
        // Returns -1 when empty, otherwise copied byte count. Peek does not consume.
        long Take(uint16_t port, void *buffer, std::size_t size, uint32_t *ip, uint16_t *src, bool peek, uint32_t peer_ip = 0, uint16_t peer_port = 0) {
            for (std::size_t i = 0; i < count; ++i) {
                auto &p = packets[(head + i) % MaxCount];
                if (p.destination_port != port || (peer_ip && (p.source != peer_ip || p.source_port != peer_port))) continue;
                const std::size_t n = std::min<std::size_t>(p.size, size);
                if (n) std::memcpy(buffer, p.data, n);
                *ip = p.source; *src = p.source_port;
                if (peek) return static_cast<long>(n);
                ++consumed;
                bytes -= p.size; std::free(p.data);
                for (std::size_t j = i; j + 1 < count; ++j)
                    packets[(head + j) % MaxCount] = packets[(head + j + 1) % MaxCount];
                --count; packets[(head + count) % MaxCount].data = nullptr;
                return static_cast<long>(n);
            }
            return -1;
        }
        long NextSize(uint16_t port, uint32_t peer_ip = 0, uint16_t peer_port = 0) const {
            for (std::size_t i = 0; i < count; ++i) {
                const auto &packet = packets[(head + i) % MaxCount];
                if (packet.destination_port == port && (!peer_ip || (packet.source == peer_ip && packet.source_port == peer_port))) return static_cast<long>(packet.size);
            }
            return -1;
        }
        bool Has(uint16_t port, uint32_t peer_ip = 0, uint16_t peer_port = 0) const {
            return NextSize(port, peer_ip, peer_port) >= 0;
        }
    };
}
