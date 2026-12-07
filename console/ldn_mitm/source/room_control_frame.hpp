// SPDX-License-Identifier: GPL-2.0-only
#pragma once

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdint>

namespace ams::mitm::lanywhere {
    // The room worker shares a poll loop with UDP. A partial TCP frame must
    // retain its bytes and deadline without occupying the worker between reads.
    template<std::size_t MaxBody>
    class RoomControlFrame {
        static constexpr std::size_t Header = 3;
        static constexpr uint64_t TimeoutMs = 2000;
        uint8_t bytes[Header + MaxBody];
        std::size_t used{};
        uint64_t started{};

    public:
        enum class Status { Pending, Complete, Failed };

        void Reset() { used = 0; }
        bool Expired(uint64_t now) const { return used && now - started >= TimeoutMs; }
        int PollTimeout(int limit, uint64_t now) const {
            if (!used) return limit;
            if (Expired(now)) return 0;
            return std::min(limit, static_cast<int>(TimeoutMs - (now - started)));
        }
        uint8_t Type() const { return bytes[2]; }
        std::size_t BodySize() const { return (bytes[0] | (std::size_t{bytes[1]} << 8)) - 1; }
        const uint8_t *Body() const { return bytes + Header; }

        template<typename Receive>
        Status Read(uint64_t now, Receive receive) {
            if (Expired(now)) return Status::Failed;
            auto fill = [&](std::size_t target) {
                const auto n = receive(bytes + used, target - used);
                if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return Status::Pending;
                if (n <= 0 || static_cast<std::size_t>(n) > target - used) return Status::Failed;
                if (!used) started = now;
                used += static_cast<std::size_t>(n);
                return used == target ? Status::Complete : Status::Pending;
            };
            if (used < Header) {
                const Status status = fill(Header);
                if (status != Status::Complete) return status;
                if ((!bytes[0] && !bytes[1]) || BodySize() > MaxBody) return Status::Failed;
            }
            const std::size_t total = Header + BodySize();
            if (used < total) {
                const Status status = fill(total);
                if (status != Status::Complete) return status;
            }
            // Keep the completed bytes available until the next call.
            Reset();
            return Status::Complete;
        }
    };
}
