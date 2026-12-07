// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstdlib>

namespace ams::mitm::udp {
    // Snapshot at room teardown. IPC threads never write individual packets to disk.
    inline std::atomic<uint32_t> message_reads{0}, message_writes{0}, message_failures{0};
    inline std::atomic<uint32_t> size_queries{0}, local_address_queries{0};

    // A close can race a delivery on another thread. Only retire packets
    // already queued at the beginning of that close, never newer traffic.
    inline std::atomic<uint64_t> arrival_generation{1};

    struct Datagram {
        uint32_t source;
        uint16_t source_port, destination_port;
        size_t size;
        uint8_t *data;
        uint64_t generation;
    };

    inline uint64_t BeginClose() {
        return arrival_generation.fetch_add(1, std::memory_order_relaxed);
    }

    // The owning queue holds its lock. Compact in FIFO order, including wraparound.
    inline void DiscardClosedPort(Datagram *packets, size_t capacity, size_t head,
                                  size_t &count, size_t &bytes, uint16_t port, uint64_t through) {
        size_t kept = 0;
        for (size_t i = 0; i < count; ++i) {
            auto &packet = packets[(head + i) % capacity];
            if (packet.destination_port == port && packet.generation <= through) {
                bytes -= packet.size;
                std::free(packet.data);
            } else {
                if (kept != i) packets[(head + kept) % capacity] = packet;
                ++kept;
            }
        }
        for (size_t i = kept; i < count; ++i) packets[(head + i) % capacity] = {};
        count = kept;
    }
}
