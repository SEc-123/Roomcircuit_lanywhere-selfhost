// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace ams::mitm::lanywhere::rise {
    // Tracked UDP is negotiated independently for each end of a Main room.
    // Only the relay envelope changes. Games still see ordinary datagrams.
    constexpr uint32_t Capability = 1u << 23;
    constexpr uint32_t Required = 4u | 8u | (1u << 21);
    constexpr uint64_t Game = UINT64_C(0x0100559011740000);
    constexpr uint8_t Tracked = 7, Ack = 8, TrackedIn = 0x89, AckIn = 0x8a;
    constexpr size_t MaxChunk = 1100;
    constexpr uint32_t Request(uint32_t caps, uint64_t game, bool main) {
        return main && game == Game && (caps & Required) == Required ? caps & Capability : 0;
    }

    // Accessed under the relay state lock. One small, bounded cache per console.
    // Never delay a game send for an ACK or replay frames across socket changes.
    class Delivery {
        static constexpr unsigned Window = 1024;
        static constexpr uint64_t Lifetime = 350;
        struct Pending {
            uint64_t started;
            uint32_t seq;
            uint16_t size;
            uint8_t attempts;
            uint8_t wire[5 + 16 + MaxChunk];
        };
        Pending pending[16]{};
        uint32_t counter{}, newest{}, seen[Window / 32]{};
        uint8_t network[38]{};
        uint32_t roster[8]{};
        bool published{};

        static uint32_t Read(const uint8_t *p) {
            return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
        }
        static void Put(uint8_t *p, uint32_t value) {
            for (unsigned i = 0; i < 4; ++i) p[i] = uint8_t(value >> (i * 8));
        }
        static bool Valid(uint8_t type, const uint8_t *body, size_t n) {
            const bool small = type == 0x82 || type == 0x87;
            if (small) return n >= 8 && n <= 8 + MaxChunk;
            if ((type != 0x85 && type != 0x88) || n <= 16 || n > 16 + MaxChunk) return false;
            const uint32_t fields = Read(body + 12);
            const unsigned total = fields & 65535u, offset = fields >> 16;
            return total <= 65507 && offset + n - 16 <= total;
        }
        bool First(uint32_t seq) {
            const uint32_t step = seq - newest;
            if (!newest || (step && step < 0x80000000u)) {
                if (!newest || step >= Window) std::memset(seen, 0, sizeof(seen));
                else for (uint32_t i = 1; i <= step; ++i) {
                    const auto bit = (newest + i) % Window;
                    seen[bit / 32] &= ~(1u << (bit % 32));
                }
                newest = seq;
            } else if (newest - seq >= Window) return false;
            const auto bit = seq % Window;
            auto &word = seen[bit / 32];
            const uint32_t mask = 1u << (bit % 32);
            if (word & mask) return false;
            word |= mask;
            return true;
        }
        void Expire(Pending &p) {
            if (p.seq) { ++expired; p.seq = 0; }
        }

    public:
        uint32_t tracked{}, retried{}, acked{}, expired{}, fallback{}, duplicates{}, received{};
        void DiscardPending() {
            for (auto &p : pending) p.seq = 0;
        }
        // Never retransmit a packet into a replacement network or to a
        // changed roster. Repeated advertisements are not roster changes.
        void ObserveRoom(const void *data, size_t size) {
            if (!data || size != 0x480) {
                DiscardPending();
                published = false;
                return;
            }
            const auto *info = static_cast<const uint8_t *>(data);
            uint32_t members[8]{};
            for (unsigned i = 0; i < 8; ++i) {
                const auto *node = info + 0x68 + 64 * i;
                if (node[11]) members[i] = Read(node);
            }
            if (!published || std::memcmp(info, network, sizeof(network)) ||
                std::memcmp(members, roster, sizeof(roster))) {
                DiscardPending();
                std::memcpy(network, info, sizeof(network));
                std::memcpy(roster, members, sizeof(roster));
                published = true;
            }
        }
        void Reset() {
            DiscardPending();
            published = false;
            newest = 0;
            tracked = retried = acked = expired = fallback = duplicates = received = 0;
        }
        template<class Write>
        bool Send(uint8_t type, const uint8_t *body, size_t size, uint64_t now, Write write) {
            if (!body || (type != 2 && type != 5) ||
                (type == 2 ? (size < 8 || size > 8 + MaxChunk) : (size <= 16 || size > 16 + MaxChunk))) return false;
            for (auto &p : pending) {
                if (p.seq && now >= p.started && now - p.started >= Lifetime) Expire(p);
                if (p.seq) continue;
                if (!++counter) ++counter;
                Put(p.wire, counter);
                p.wire[4] = type;
                std::memcpy(p.wire + 5, body, size);
                if (!write(Tracked, p.wire, size + 5)) return false;
                p.seq = counter; p.started = now; p.size = static_cast<uint16_t>(size + 5);
                p.attempts = 0;
                ++tracked;
                return true;
            }
            ++fallback;
            return write(type, body, size);
        }

        template<class Write>
        void Retry(uint64_t now, Write write) {
            unsigned budget = 4;
            for (auto &p : pending) {
                if (!p.seq || now < p.started) continue;
                const auto age = now - p.started;
                if (age >= Lifetime) { Expire(p); continue; }
                if (!budget || p.attempts >= 2 || age < (p.attempts ? 210u : 90u)) continue;
                p.attempts = age >= 210 ? 2 : 1;
                --budget;
                ++retried;
                write(Tracked, p.wire, p.size);
            }
        }

        // Consume a receipt or restore the exact original downlink envelope.
        // Re-ack duplicates so one lost ACK never creates a second game read.
        template<class Write>
        size_t Inbound(uint8_t *wire, size_t n, Write write) {
            if (!wire || n < 5 || Read(wire) != 0x594e414c) return 0;
            if (wire[4] != TrackedIn && wire[4] != AckIn) return n;
            if (n < 9) return 0;
            const auto seq = Read(wire + 5);
            if (!seq) return 0;
            if (wire[4] == AckIn) {
                if (n != 9) return 0;
                for (auto &p : pending) if (p.seq == seq) {
                    p.seq = 0; ++acked;
                    break;
                }
                return 0;
            }
            if (n < 10 || !Valid(wire[9], wire + 10, n - 10)) return 0;
            write(Ack, wire + 5, 4);
            if (!First(seq)) { ++duplicates; return 0; }
            ++received;
            std::memmove(wire + 4, wire + 9, n - 9);
            return n - 5;
        }
    };
    static_assert(sizeof(Delivery) < 19 * 1024, "Keep recovery storage bounded");
}
