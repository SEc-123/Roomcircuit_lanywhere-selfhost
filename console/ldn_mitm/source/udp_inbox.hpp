// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <mutex>

namespace ams::mitm::udp {
    // Snapshot at room teardown. IPC threads never write individual packets to disk.
    inline std::atomic<uint32_t> message_reads{0}, message_writes{0}, message_failures{0};
    inline std::atomic<uint32_t> size_queries{0}, local_address_queries{0};

    // A close can race a delivery on another thread. Only retire packets
    // already queued at the beginning of that close, never newer traffic.
    inline std::atomic<uint64_t> arrival_generation{1};

    enum class Delivery : uint8_t { Legacy, Unicast, Broadcast };

    // An explicit bind and the source selected by UDP connect() both scope
    // reception to a local address. Only a bind adds to listener priority.
    inline bool MatchesLocalAddress(uint32_t address, uint32_t local, Delivery kind) {
        if (!address || !local || address == local) return true;
        if (kind != Delivery::Broadcast) return false;
        return address == UINT32_MAX || address == (local | 255u) ||
               ((local >> 16) == 0x0a0d && address == (local | 65535u));
    }

    // Independent receive queues refer to a logical socket, including all its
    // duplicated descriptors. A new socket can reuse a slot but not its generation.
    constexpr size_t ListenerSlots = 64;
    constexpr uint64_t ListenerBit(uint64_t key) { return uint64_t{1} << (key % ListenerSlots); }
    constexpr uint64_t ListenerKey(uint64_t generation, size_t index) {
        return generation * ListenerSlots + index;
    }

    struct Selection {
        uint64_t keys[ListenerSlots];
        size_t count{};
        size_t ExtraBytes() const { return count > 1 ? (count - 1) * sizeof(uint64_t) : 0; }
    };

    class ListenerTable {
        struct Listener {
            uint64_t key{};
            uint32_t peer_ip{};
            uint16_t port{}, peer_port{};
            bool local_bind{};
            uint32_t bound_ip{};
            bool Matches(uint32_t ip, uint16_t src, uint16_t dst, Delivery kind, uint32_t local) const {
                if (!key || port != dst || (peer_ip && (peer_ip != ip || peer_port != src))) return false;
                return MatchesLocalAddress(bound_ip, local, kind);
            }
        };
        Listener slots[ListenerSlots]{};
        std::mutex mutex;
    public:
        // This lock never calls into a descriptor or transport. The receive
        // worker can take a snapshot while holding its queue lock.
        bool Set(uint64_t key, uint16_t port, uint32_t peer_ip, uint16_t peer_port, bool local_bind, uint32_t bound_ip = 0) {
            if (!key) return false;
            std::scoped_lock lock(mutex);
            auto &slot = slots[key % ListenerSlots];
            if (port) {
                slot = {key, peer_ip, port, peer_port, local_bind, bound_ip};
            } else if (slot.key == key) {
                slot = {};
                return true; // No longer eligible: retire outstanding receive rights.
            }
            return false;
        }

        bool HasMatch(uint32_t ip, uint16_t src, uint16_t dst, Delivery kind, uint32_t local) {
            std::scoped_lock lock(mutex);
            for (const auto &slot : slots) if (slot.Matches(ip, src, dst, kind, local)) return true;
            return false;
        }

        void Select(uint32_t ip, uint16_t source_port, uint16_t destination_port, Delivery kind, Selection &selected, uint32_t local = 0) {
            std::scoped_lock lock(mutex);
            selected.count = 0;
            unsigned best_score = 0;
            uint64_t best_key = 0;
            for (const auto &slot : slots) {
                if (!slot.Matches(ip, source_port, destination_port, kind, local)) continue;
                if (kind == Delivery::Broadcast) {
                    selected.keys[selected.count++] = slot.key;
                    continue;
                }
                const unsigned score = 1u + (slot.peer_ip ? 2u : 0u) + (slot.local_bind ? 1u : 0u);
                // Equal-specificity reuseport sockets retain one stable owner.
                if (score > best_score || (score == best_score && slot.key < best_key)) {
                    best_key = slot.key;
                    best_score = score;
                }
            }
            if (best_key) selected.keys[selected.count++] = best_key;
        }
    };
    inline ListenerTable listeners;

    struct Datagram {
        uint32_t source;
        uint16_t source_port, destination_port;
        size_t size;
        uint8_t *data;
        uint64_t generation;
        Delivery delivery{};
        uint32_t local{};
        // Store one exact logical socket ID inline. Additional IDs share the
        // payload allocation and are charged to the queue's byte budget.
        uint64_t first{};
        uint8_t assigned{}, remaining{};

        size_t ExtraBytes() const { return assigned > 1 ? (assigned - 1) * sizeof(uint64_t) : 0; }
        void Assign(const Selection &s) {
            assigned = remaining = static_cast<uint8_t>(s.count);
            if (!assigned) return;
            first = s.keys[0];
            if (assigned > 1) std::memcpy(data + size, s.keys + 1, s.ExtraBytes());
        }
        // The tail may be unaligned. Access the stored IDs as bytes.
        size_t Recipient(uint64_t key) const {
            if (!key) return assigned;
            if (first == key) return 0;
            for (size_t i = 1; i < assigned; ++i) {
                uint64_t stored;
                std::memcpy(&stored, data + size + (i - 1) * sizeof(stored), sizeof(stored));
                if (stored == key) return i;
            }
            return assigned;
        }
        bool ConsumeRight(uint64_t key) {
            const size_t i = Recipient(key);
            if (i == assigned) return false;
            if (i == 0) first = 0;
            else std::memset(data + size + (i - 1) * sizeof(key), 0, sizeof(key));
            --remaining;
            return true;
        }

        bool consumed{};
    };

    inline uint64_t BeginClose() {
        return arrival_generation.fetch_add(1, std::memory_order_relaxed);
    }
}
