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
        uint32_t consumed{}, dropped{}, truncated{};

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

        // A guest can pause reads while the others enter a quest. A busy
        // stream must not flush a sparse peer's only queued transition packet,
        // even if a wildcard socket receives both on the same local port.
        size_t Victim(const udp::Datagram *incoming) {
            if (!incoming || incoming->delivery == udp::Delivery::Legacy) return 0;
            const auto same = [](const auto &a, const auto &b) {
                return a.source == b.source && a.source_port == b.source_port &&
                       a.destination_port == b.destination_port && a.delivery == b.delivery;
            };
            // Keep the search bounded even for many different ports. Count
            // the incoming stream first, then the oldest competing streams.
            struct Load { size_t first, messages, bytes; };
            Load load[8]{};
            size_t n = 1;
            for (size_t i = 0; i < count; ++i) {
                const auto &p = At(i);
                if (p.delivery == udp::Delivery::Legacy) continue;
                size_t index = 0;
                if (!same(p, *incoming)) {
                    index = 1;
                    while (index < n && !same(p, At(load[index].first))) ++index;
                    if (index == 8) continue;
                    if (index == n) ++n;
                }
                auto &flow = load[index];
                if (!flow.messages++) flow.first = i;
                flow.bytes += p.size + p.ExtraBytes();
            }
            for (size_t i = 0; i < n; ++i) {
                const auto &flow = load[i];
                if (flow.messages > 1 && (flow.messages * 8 >= MaxCount || flow.bytes * 8 >= MaxBytes))
                    return flow.first;
            }
            return 0;
        }

        // Old peers can keep sending to a port after a game switches scenes.
        // Keep early packets while space permits. Under pressure, reclaim only
        // deferred entries that still have no listener before evicting live data.
        // If keep is non-null we are growing one existing broadcast in place.
        bool MakeRoom(size_t allocation, const udp::Datagram *incoming, size_t *keep = nullptr) {
            if (allocation > MaxBytes) return false;
            const bool full = !keep && count == MaxCount;
            if (!full && allocation <= MaxBytes - bytes) return true;
            if constexpr (!EvictOldest) return false;
            bool remove[MaxCount]{};
            size_t free = MaxBytes - bytes;
            bool reclaim = false;
            for (size_t i = 0; i < count; ++i) {
                const auto &p = At(i);
                if ((keep && *keep == i) || p.assigned || p.delivery == udp::Delivery::Legacy ||
                    udp::listeners.HasMatch(p.source, p.source_port, p.destination_port, p.delivery, p.local)) continue;
                remove[i] = reclaim = true;
                free += p.size;
                if (free >= allocation) break;
            }
            // A deferred packet must never displace a known receiver. Check
            // feasibility first so a failed admission leaves the queue intact.
            if ((!reclaim || free < allocation) &&
                (keep || (!incoming->assigned && incoming->delivery != udp::Delivery::Legacy))) return false;
            if (reclaim) {
                size_t out = 0;
                for (size_t i = 0; i < count; ++i) {
                    if (remove[i]) {
                        bytes -= At(i).size;
                        std::free(At(i).data);
                        ++dropped;
                    } else {
                        if (keep && *keep == i) *keep = out;
                        if (out != i) At(out) = At(i);
                        ++out;
                    }
                }
                while (count > out) At(--count) = {};
            }
            while (count == MaxCount || allocation > MaxBytes - bytes) {
                ++dropped;
                Remove(Victim(incoming));
            }
            return true;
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
                        udp::listeners.Select(p.source, p.source_port, port, p.delivery, selected, p.local);
                        const size_t extra = selected.ExtraBytes();
                        if (extra) {
                            // Compaction can move this entry. Reacquire it by index.
                            auto *expanded = MakeRoom(extra, nullptr, &i)
                                ? static_cast<uint8_t *>(std::realloc(At(i).data, At(i).size + extra))
                                : nullptr;
                            if (!expanded) {
                                ++dropped;
                                Remove(i);
                                continue;
                            }
                            At(i).data = expanded;
                            bytes += extra;
                        }
                        At(i).Assign(selected);
                    }
                    const auto &current = At(i);
                    if (current.Recipient(key) < current.assigned || (!current.assigned && !key)) return i;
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
        uint32_t Truncated() const { return truncated; }
        void Clear() {
            while (count) Remove(0);
            head = bytes = 0;
            consumed = dropped = truncated = 0;
        }

        bool Push(uint32_t ip, uint16_t src, uint16_t dst, const uint8_t *data, size_t size,
                  udp::Delivery delivery = udp::Delivery::Legacy, uint32_t local = 0) {
            if (size > MaxPayloadBytes || size > MaxBytes || (size && !data)) return false;
            udp::Selection selected;
            if (delivery != udp::Delivery::Legacy) udp::listeners.Select(ip, src, dst, delivery, selected, local);
            const size_t allocation = size + selected.ExtraBytes();
            udp::Datagram incoming{ip, src, dst, size, nullptr, 0, delivery, local};
            incoming.assigned = static_cast<uint8_t>(selected.count);
            if (!MakeRoom(allocation, &incoming)) {
                ++dropped;
                return false;
            }
            auto *copy = static_cast<uint8_t *>(std::malloc(allocation ? allocation : 1));
            if (!copy) { ++dropped; return false; }
            if (size) std::memcpy(copy, data, size);
            auto &p = At(count++);
            p = incoming;
            p.data = copy;
            p.generation = udp::arrival_generation.load(std::memory_order_relaxed);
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
                if (n < p.size) ++truncated;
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
