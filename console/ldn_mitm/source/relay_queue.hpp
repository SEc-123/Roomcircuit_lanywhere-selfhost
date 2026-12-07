#pragma once
#include "udp_inbox.hpp"
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace ams::mitm::lanywhere {
    // Caller owns the queue lock. A broadcast shares one allocation across all
    // recipients and retains it until their last independent read or close.
    template<size_t MaxCount, size_t MaxBytes, bool EvictOldest>
    class BasicRelayQueue {
        static constexpr size_t MaxPayloadBytes = 65507;
        udp::Datagram packets[MaxCount]{};
        size_t head{}, count{}, bytes{};
        uint32_t consumed{}, dropped{};

        udp::Datagram &At(size_t i) { return packets[(head + i) % MaxCount]; }
        void Remove(size_t i) {
            bytes -= At(i).size + At(i).ExtraBytes();
            std::free(At(i).data);
            if (!i) {
                At(0) = {};
                head = (head + 1) % MaxCount;
            } else {
                for (size_t j = i; j + 1 < count; ++j) At(j) = At(j + 1);
                At(count - 1) = {};
            }
            --count;
        }

        size_t Find(uint16_t port, uint32_t peer, uint16_t source_port, uint64_t key) {
            for (size_t i = 0; i < count;) {
                auto &p = At(i);
                if (p.destination_port == port &&
                    (!peer || (p.source == peer && p.source_port == source_port))) {
                    if (p.delivery == udp::Delivery::Legacy) return i;
                    // A packet received before bind may acquire recipients on
                    // the first readiness check. Keep its payload and exact IDs
                    // together even on this less common deferred path.
                    if (!p.assigned) {
                        udp::Selection selected;
                        udp::listeners.Select(p.source, p.source_port, port, p.delivery, selected);
                        const size_t extra = selected.ExtraBytes();
                        if (extra) {
                            auto *expanded = extra <= MaxBytes - bytes
                                ? static_cast<uint8_t *>(std::realloc(p.data, p.size + extra))
                                : nullptr;
                            if (!expanded) {
                                ++dropped;
                                Remove(i);
                                continue;
                            }
                            p.data = expanded;
                            bytes += extra;
                        }
                        p.Assign(selected);
                    }
                    if (p.Recipient(key) < p.assigned || (!p.assigned && !key)) return i;
                }
                ++i;
            }
            return count;
        }
    public:
        BasicRelayQueue(const BasicRelayQueue &) = delete;
        BasicRelayQueue &operator=(const BasicRelayQueue &) = delete;
        BasicRelayQueue() = default;
        ~BasicRelayQueue() { Clear(); }
        uint32_t Consumed() const { return consumed; }
        uint32_t Dropped() const { return dropped; }
        void Clear() {
            while (count) Remove(0);
            head = bytes = 0;
            consumed = dropped = 0;
        }

        bool Push(uint32_t ip, uint16_t src, uint16_t dst, const uint8_t *data, size_t size,
                  udp::Delivery delivery = udp::Delivery::Legacy) {
            if (size > MaxPayloadBytes || size > MaxBytes || (size && !data)) return false;
            udp::Selection selected;
            if (delivery != udp::Delivery::Legacy) udp::listeners.Select(ip, src, dst, delivery, selected);
            const size_t allocation = size + selected.ExtraBytes();
            if (allocation > MaxBytes) { ++dropped; return false; }
            while (count == MaxCount || bytes + allocation > MaxBytes) {
                ++dropped;
                if constexpr (!EvictOldest) return false;
                Remove(0);
            }
            auto *copy = static_cast<uint8_t *>(std::malloc(allocation ? allocation : 1));
            if (!copy) { ++dropped; return false; }
            if (size) std::memcpy(copy, data, size);
            auto &p = At(count++);
            p = {ip, src, dst, size, copy, udp::arrival_generation.load(std::memory_order_relaxed), delivery};
            p.Assign(selected);
            bytes += allocation;
            return true;
        }

        void DiscardSocket(uint64_t key) {
            for (size_t i = 0; i < count;) {
                auto &p = At(i);
                if (p.ConsumeRight(key) && !p.remaining) Remove(i);
                else ++i;
            }
        }

        void DiscardPort(uint16_t port, uint64_t through) {
            for (size_t i = 0; i < count;) {
                const auto &p = At(i);
                if (!p.assigned && p.destination_port == port && p.generation <= through) Remove(i);
                else ++i;
            }
        }

        long Take(uint16_t port, void *buffer, size_t size, uint32_t *ip, uint16_t *src, bool peek,
                  uint32_t peer_ip = 0, uint16_t peer_port = 0, uint64_t key = 0) {
            const size_t i = Find(port, peer_ip, peer_port, key);
            if (i == count) return -1;
            auto &p = At(i);
            const size_t n = std::min(p.size, size);
            if (n) std::memcpy(buffer, p.data, n);
            *ip = p.source; *src = p.source_port;
            if (!peek) {
                if (!p.consumed) { ++consumed; p.consumed = true; }
                p.ConsumeRight(key);
                if (!p.remaining) Remove(i);
            }
            return static_cast<long>(n);
        }

        long NextSize(uint16_t port, uint32_t peer_ip = 0, uint16_t peer_port = 0, uint64_t key = 0) {
            const size_t i = Find(port, peer_ip, peer_port, key);
            return i == count ? -1 : static_cast<long>(At(i).size);
        }
        bool Has(uint16_t port, uint32_t peer_ip = 0, uint16_t peer_port = 0, uint64_t key = 0) {
            return NextSize(port, peer_ip, peer_port, key) >= 0;
        }
    };
    using RelayQueue = BasicRelayQueue<128, 256 * 1024, true>;
}
