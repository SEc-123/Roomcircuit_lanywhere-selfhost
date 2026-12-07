// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>

// Horizon 7+ bsd:u commands 29/30. See libnx socket.c _serializeMmsg.
// The mapped buffer is both input and output. Its length fields are unaligned.
namespace ams::mitm::bsd::mmsg {
    constexpr size_t MaxPayload = 65507;
    constexpr size_t MaxBatchBytes = 0x80000;
    constexpr int WaitForOne = 0x80000;
    constexpr int Truncated = 0x10;

    struct Cursor {
        uint8_t *data;
        size_t left;

        bool Skip(size_t count) {
            if (count > left) return false;
            data += count;
            left -= count;
            return true;
        }

        template<typename T>
        bool Read(T &value) {
            if (sizeof(T) > left) return false;
            std::memcpy(&value, data, sizeof(T));
            return Skip(sizeof(T));
        }
    };

    struct Message {
        uint8_t *name, *vectors, *end_vectors, *length;
        uint32_t name_size, vector_count, control_size;
        size_t capacity;

        bool Parse(Cursor &in) {
            if (!in.Read(name_size)) return false;
            name = in.data;
            if (!in.Skip(name_size) || !in.Read(vector_count) || vector_count > 1024) return false;
            capacity = 0;
            vectors = in.data;
            for (uint32_t i = 0; i < vector_count; ++i) {
                uint64_t n;
                if (!in.Read(n) || n > MaxBatchBytes - capacity || !in.Skip(n)) return false;
                capacity += n;
            }
            end_vectors = in.data;
            if (!in.Read(control_size) || !in.Skip(control_size) || !in.Skip(sizeof(uint32_t))) return false;
            length = in.data;
            return in.Skip(sizeof(uint32_t));
        }

        bool Gather(uint8_t *payload, size_t limit) const {
            Cursor src{vectors, static_cast<size_t>(end_vectors - vectors)};
            size_t written = 0;
            for (uint32_t i = 0; i < vector_count; ++i) {
                uint64_t n;
                if (!src.Read(n) || n > limit - written || n > src.left) return false;
                std::memcpy(payload + written, src.data, n);
                written += n;
                src.Skip(n);
            }
            return written == capacity;
        }

        // Compact into the original mapping. Each output field is no larger
        // than its matching input field, so the next unread vector is intact.
        bool Scatter(uint8_t *&out, const uint8_t *address, uint32_t address_size,
                     const uint8_t *payload, size_t received) const {
            const auto put = [&](const auto &value) {
                std::memcpy(out, &value, sizeof(value));
                out += sizeof(value);
            };
            const uint32_t copied_name = std::min(name_size, address_size);
            put(copied_name);
            std::memcpy(out, address, copied_name);
            out += copied_name;
            put(vector_count);
            Cursor src{vectors, static_cast<size_t>(end_vectors - vectors)};
            uint32_t copied = 0;
            for (uint32_t i = 0; i < vector_count; ++i) {
                uint64_t n;
                if (!src.Read(n) || !src.Skip(n)) return false;
                const uint64_t used = std::min<uint64_t>(n, received - copied);
                put(used);
                std::memcpy(out, payload + copied, used);
                out += used;
                copied += used;
            }
            put(uint32_t{0}); // No ancillary data on a relayed datagram.
            put(uint32_t(copied < received ? Truncated : 0));
            put(copied);
            return true;
        }
    };

    // Validate every record before consuming or sending the first datagram.
    // Allocate one bounded scratch datagram, never a batch on the IPC stack.
    template<typename Inspect>
    bool Validate(Cursor in, int count, size_t &largest, Inspect inspect) {
        if (!in.data || !in.left || *in.data != 8 || count < 1 || count > 32) return false;
        in.Skip(1);
        largest = 0;
        size_t total = 0;
        for (int i = 0; i < count; ++i) {
            Message message;
            if (!message.Parse(in) || message.capacity > MaxBatchBytes - total) return false;
            total += message.capacity;
            largest = std::max(largest, message.capacity);
            inspect(message);
        }
        return true;
    }

    inline auto Scratch(size_t largest) {
        // Read one extra byte to detect a truncated datagram, including empty buffers.
        return std::unique_ptr<uint8_t, decltype(&std::free)>(
            static_cast<uint8_t *>(std::malloc(std::min(largest + 1, MaxPayload))), &std::free);
    }
}
