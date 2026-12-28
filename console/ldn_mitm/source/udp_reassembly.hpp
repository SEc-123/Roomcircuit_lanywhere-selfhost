#pragma once
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace ams::mitm::lanywhere {
    constexpr std::size_t MaxUdpPayload = 65507, FragmentChunk = 1100;
    // Fixed bounded storage avoids allocating on untrusted UDP input.
    class FragmentAssembly {
        static constexpr uint64_t StalledMs = 150;
        static constexpr unsigned PerSource = 2, MaxPending = 7 * PerSource;
        // Charge every incomplete datagram for at least 2 KiB so even two
        // maximum-sized payloads leave room for all other stations' MTU traffic.
        static constexpr std::size_t Reserved = 2048;
        static constexpr std::size_t Capacity = 2 * MaxUdpPayload + (MaxPending - 2) * Reserved;
        static constexpr std::size_t Extra(uint16_t n) { return n <= Reserved ? 0 : n - Reserved; }
        static constexpr bool Small(uint16_t n) { return n > FragmentChunk && n <= Reserved; }
        struct Slot {
            uint64_t started{}, progress{};
            uint32_t source{}, id{}, base{};
            uint16_t src_port{}, dst_port{}, total{}, count{};
            uint8_t ranges{};
            bool broadcast{};
            struct Range { uint16_t offset, size; } fragments[128]{};
        } slots[MaxPending];
        struct Replay { uint64_t expires{}; uint32_t source{}, id{}; } replay[2048];
        uint8_t arena[Capacity]{};
        std::size_t tail{};

        // The receive worker owns this pool. Move payloads only when the
        // unused suffix is too short, in ascending order to avoid overwrites.
        void Compact() {
            tail = 0;
            for (;;) {
                Slot *next = nullptr;
                for (auto &s : slots) {
                    if (s.total && s.base >= tail && (!next || s.base < next->base)) next = &s;
                }
                if (!next) return;
                if (next->base != tail) std::memmove(arena + tail, arena + next->base, next->total);
                next->base = static_cast<uint32_t>(tail);
                tail += next->total;
            }
        }

        static void Retire(Slot &slot, Replay &marker, uint64_t now) {
            marker = {now + 2000, slot.source, slot.id};
            slot.total = 0;
        }

        Slot *Open(uint32_t source, uint16_t total, uint16_t offset, uint64_t now, Replay *&marker) {
            Slot *empty = nullptr;
            unsigned same = 0, regular = Small(total) ? 0 : 1;
            bool all_stalled = true, own_stalled = true;
            std::size_t ownBytes = total;
            std::size_t needed = MaxPending * Reserved + Extra(total);
            for (auto &s : slots) {
                if (!s.total) { if (!empty) empty = &s; continue; }
                needed += Extra(s.total);
                if (s.source == source) {
                    ++same;
                    ownBytes += s.total;
                    if (!Small(s.total)) ++regular;
                }
                if (now - s.progress < StalledMs) {
                    all_stalled = false;
                    if (s.source == source) own_stalled = false;
                }
            }
            // Only a burst of small fragmented datagrams can grow past two.
            // Borrow free slots from the same 14-slot arena, never evict a
            // different source to extend a burst.
            const unsigned limit = regular ? PerSource : 4;
            if (same >= limit || !empty || needed > Capacity) {
                // Prefer retiring our own stalled ID. A reordered tail may
                // only replace an ID if that source has no active transfers.
                Slot *own = nullptr, *other = nullptr;
                for (auto &s : slots) {
                    if (!s.total || now - s.progress < StalledMs || needed > Capacity + Extra(s.total)) continue;
                    if (s.source == source) {
                        // Restore both ordinary slots after a small burst,
                        // without increasing the per-source byte ceiling.
                        if (same > PerSource && (regular - !Small(s.total) > PerSource ||
                            ownBytes - s.total > PerSource * MaxUdpPayload)) continue;
                        if ((!offset || own_stalled) && (!own || s.progress < own->progress)) own = &s;
                    } else if (same < PerSource && all_stalled && (!other || s.progress < other->progress)) {
                        other = &s;
                    }
                }
                // A burst may borrow unused slots, not another console's
                // base quota. Reclaim the newest borrowed small slot first.
                Slot *borrowed = nullptr;
                if (!empty && same < PerSource && needed <= Capacity) {
                    for (auto &s : slots) {
                        if (!Small(s.total) || s.source == source) continue;
                        unsigned owned = 0;
                        for (const auto &candidate : slots)
                            if (candidate.total && candidate.source == s.source) ++owned;
                        if (owned > PerSource && (!borrowed || s.started >= borrowed->started)) borrowed = &s;
                    }
                }
                Slot *victim = borrowed ? borrowed : (own ? own : other);
                if (!victim) return nullptr;
                Retire(*victim, *marker, now);
                empty = victim;
                marker = nullptr;
                for (auto &r : replay) if (r.expires <= now) { marker = &r; break; }
                if (!marker) return nullptr;
            }
            if (tail + total > Capacity) Compact();
            if (tail + total > Capacity) return nullptr;
            empty->base = static_cast<uint32_t>(tail);
            tail += total;
            return empty;
        }
    public:
        void Reset() {
            for (auto &s : slots) s.total = 0;
            for (auto &r : replay) r.expires = 0;
            tail = 0;
        }
        template<class Deliver>
        bool Push(uint32_t source, uint16_t src_port, uint16_t dst_port, uint32_t id,
                  uint16_t total, uint16_t offset, const uint8_t *data, std::size_t size,
                  uint64_t now_ms, Deliver deliver, bool broadcast = false) {
            Slot *slot = nullptr;
            unsigned pending = 0;
            for (auto &s : slots) {
                if (!s.total) continue;
                if (now_ms - s.started >= 2000) { s.total = 0; continue; }
                ++pending;
                if (s.source == source && s.id == id) slot = &s;
            }
            const bool valid = data && total && total <= MaxUdpPayload && size && size <= FragmentChunk &&
                               offset < total && size <= static_cast<std::size_t>(total - offset);
            if (!valid && !slot) return false;
            Replay *free_replay = nullptr;
            unsigned available = 0;
            for (auto &r : replay) {
                if (r.expires > now_ms) {
                    if (r.source == source && r.id == id) return false;
                } else {
                    ++available;
                    if (!free_replay) free_replay = &r;
                }
            }
            // One replay marker per pending ID, even if a stalled transfer
            // must be retired to make space for the new datagram.
            if (!free_replay) return false;
            if (!slot) {
                if (available <= pending) return false;
                if (!pending) tail = 0;
                slot = Open(source, total, offset, now_ms, free_replay);
                if (!slot) return false;
                slot->broadcast = broadcast; slot->source = source; slot->id = id;
                slot->src_port = src_port; slot->dst_port = dst_port; slot->total = total;
                slot->started = now_ms; slot->count = 0; slot->ranges = 0;
            } else if (!valid || slot->broadcast != broadcast || slot->src_port != src_port ||
                       slot->dst_port != dst_port || slot->total != total) {
                Retire(*slot, *free_replay, now_ms);
                return false;
            }
            // Ranges are in bounds and disjoint. Their sum equals total only
            // when every byte is present. Exact duplicates do not renew the TTL.
            uint8_t *payload = arena + slot->base;
            for (unsigned i = 0; i < slot->ranges; ++i) {
                const auto &part = slot->fragments[i];
                if (offset + size <= part.offset || part.offset + part.size <= offset) continue;
                if (part.offset == offset && part.size == size && !std::memcmp(payload + offset, data, size)) return true;
                Retire(*slot, *free_replay, now_ms);
                return false;
            }
            if (slot->ranges >= 128) { Retire(*slot, *free_replay, now_ms); return false; }
            slot->fragments[slot->ranges++] = {offset, static_cast<uint16_t>(size)};
            std::memcpy(payload + offset, data, size);
            slot->count += static_cast<uint16_t>(size);
            slot->progress = now_ms;
            if (slot->count == slot->total) {
                deliver(payload, slot->total, source, src_port, dst_port);
                Retire(*slot, *free_replay, now_ms);
            }
            return true;
        }
    };
}
