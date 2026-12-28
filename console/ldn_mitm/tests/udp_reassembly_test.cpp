#include "../source/udp_reassembly.hpp"
#include "../source/udp_fragment_writer.hpp"
#include "../source/udp_send_policy.hpp"
#include <cassert>
#include <vector>

static void testInterleaved(ams::mitm::lanywhere::FragmentAssembly &assembly, unsigned messages) {
    // Up to seven other consoles with messages in flight and the
    // same numeric IDs. Alternate unicast/broadcast and tail-first delivery.
    using namespace ams::mitm::lanywhere;
    for (unsigned peers : {1u, 2u, 3u, 7u}) {
        if (messages > 2 && peers > 3) continue;
        for (unsigned bytes : {1101u, 1472u, 2048u, 4096u, 8192u}) {
            if (messages > 2 && bytes > 2048) continue;
            assembly.Reset();
            unsigned delivered = 0;
            for (unsigned round = 0; round < 8; ++round) {
                const unsigned chunks = (bytes + FragmentChunk - 1) / FragmentChunk;
                for (unsigned part = 0; part < chunks; ++part) {
                    for (unsigned message = 0; message != messages; ++message) {
                        for (unsigned i = 1; i <= peers; ++i) {
                            const uint32_t id = messages * round + message;
                            const uint32_t source = 0x0a0d0000u + i;
                            const unsigned offset = FragmentChunk * ((part + i + message) % chunks);
                            const auto length = std::min<std::size_t>(FragmentChunk, bytes - offset);
                            std::vector<uint8_t> data(bytes);
                            for (unsigned n = 0; n < bytes; ++n) data[n] = uint8_t(n * 31 + id * 7 + i);
                            auto receive = [&](const uint8_t *p, std::size_t size, uint32_t ip, uint16_t src, uint16_t dst) {
                                ++delivered;
                                assert(ip == source && src == 4000 && dst == 5000);
                                assert(part + 1 == chunks && size == bytes && !std::memcmp(data.data(), p, size));
                            };
                            const auto push = [&]() {
                                return assembly.Push(source, 4000, 5000, id, bytes, offset, data.data() + offset,
                                                     length, round * 20 + part, receive, message != 0);
                            };
                            assert(push());
                            if (part == 0) assert(push()); // benign duplicate
                            if (part + 1 == chunks) assert(!push()); // completed ID
                        }
                    }
                }
                assert(delivered == (round + 1) * peers * messages);
            }
        }
    }
}

static void testBurstPressure(ams::mitm::lanywhere::FragmentAssembly &assembly) {
    using namespace ams::mitm::lanywhere;
    assembly.Reset();
    unsigned delivered = 0;
    const auto send = [&](unsigned id, unsigned offset, unsigned now, unsigned bytes = 1472) {
        std::vector<uint8_t> data(bytes, uint8_t(id));
        auto receive = [&](const uint8_t *p, std::size_t n, auto...) {
            assert(n == data.size() && !std::memcmp(p, data.data(), n));
            ++delivered;
        };
        return assembly.Push(1, 2, 3, id, bytes, offset, data.data() + offset,
                             std::min(1100u, bytes - offset), now, receive);
    };
    // Lose two tails, then receive four complete datagrams within 70 ms.
    for (unsigned id : {1u, 2u}) assert(send(id, 0, 0));
    for (unsigned id = 3; id <= 6; ++id) {
        assert(send(id, 1100, id * 10));
        assert(send(id, 0, id * 10 + 1));
    }
    assert(delivered == 4);
    assert(!send(7, 0, 70, 2049));
    assert(send(8, 0, 70) && send(9, 0, 70));
    assert(!send(10, 0, 149));
    assert(!send(10, 1100, 150)); // unrelated tail while 8 and 9 are live
    assert(send(10, 0, 150) && send(10, 1100, 151));
    assert(!send(1, 1100, 152)); // retired ID
    for (unsigned id : {2u, 8u, 9u}) assert(send(id, 1100, 153));
    assert(delivered == 8);

    // A full burst of small packets with lost tails must leave both ordinary
    // reassembly slots usable when larger, interleaved game updates follow.
    assembly.Reset();
    for (unsigned id=1; id<=4; ++id) assert(send(id,0,0));
    for (unsigned offset : {0u,1100u,2200u,3300u})
        for (unsigned id : {5u,6u}) assert(send(id,offset,160,4096));
    assert(delivered == 10);

    // Every member retains its base quota even if other players borrowed
    // the unused slots earlier. Their first two pending packets are intact.
    assembly.Reset();
    std::vector<uint8_t> payload(1472,7);
    unsigned complete = 0;
    auto accept = [&](const uint8_t *p, std::size_t bytes, auto...) {
        assert(bytes == payload.size() && !std::memcmp(p,payload.data(),bytes));
        ++complete;
    };
    for (unsigned peer = 1; peer <= 7; ++peer)
        for (unsigned id = 1; id <= 4; ++id) {
            const bool queued = assembly.Push(peer,2,3,id,1472,0,payload.data(),1100,peer * 5 + id,accept);
            if (id <= 2) assert(queued);
        }
    for (unsigned peer = 1; peer <= 7; ++peer) for (unsigned id : {1u,2u})
        assert(assembly.Push(peer,2,3,id,1472,1100,payload.data()+1100,372,50,accept));
    assert(complete == 14);

    // Replacing stalled small IDs cannot grow a burst of maximum allocations.
    assembly.Reset();
    for (unsigned id = 1; id <= 4; ++id) assert(send(id, 0, 0));
    assert(send(5, 0, 150, MaxUdpPayload));
    assert(!send(6, 0, 151, MaxUdpPayload));
    for (unsigned id : {2u, 3u, 4u}) assert(send(id, 1100, 152));
    assert(send(6, 0, 153, MaxUdpPayload));
    assert(!send(7, 0, 154));
}

static void testBytePressure(ams::mitm::lanywhere::FragmentAssembly &assembly) {
    using namespace ams::mitm::lanywhere;
    assembly.Reset();
    std::vector<uint8_t> data(MaxUdpPayload);
    for (unsigned i = 0; i < data.size(); ++i) data[i] = uint8_t(i * 37 + 1);
    auto discard = [](auto...) {};
    // Two maximum datagrams cannot consume the space reserved for all
    // twelve ordinary transfers. Repeated smaller transfers force compaction.
    for (unsigned id : {1u, 2u})
        assert(assembly.Push(1, 2, 3, id, MaxUdpPayload, 0, data.data(), FragmentChunk, 0, discard));
    assert(!assembly.Push(2, 2, 3, 10, 2049, 0, data.data(), FragmentChunk, 0, discard));
    unsigned delivered = 0;
    auto receive = [&](const uint8_t *p, std::size_t n, uint32_t source, uint16_t, uint16_t) {
        assert((n == MaxUdpPayload && source == 1) || (n == 2048 && source >= 2 && source <= 7));
        assert(!std::memcmp(p, data.data(), n));
        ++delivered;
    };
    for (unsigned part : {0u, 1100u}) {
        for (unsigned peer = 2; peer <= 7; ++peer) {
            for (unsigned id : {3u, 4u})
                assert(assembly.Push(peer, 2, 3, id, 2048, part, data.data() + part,
                                     part ? 948 : 1100, part ? 1 : 0, receive));
        }
    }
    assert(delivered == 12);
    for (unsigned offset = FragmentChunk; offset < MaxUdpPayload; offset += FragmentChunk)
        assert(assembly.Push(1, 2, 3, 1, MaxUdpPayload, offset, data.data() + offset,
                             std::min(FragmentChunk, MaxUdpPayload - offset), 2, receive));
    // The second maximum message must survive relocation.
    assert(assembly.Push(3, 2, 3, 9, 2048, 0, data.data(), FragmentChunk, 3, receive));
    for (unsigned offset = FragmentChunk; offset < MaxUdpPayload; offset += FragmentChunk)
        assert(assembly.Push(1, 2, 3, 2, MaxUdpPayload, offset, data.data() + offset,
                             std::min(FragmentChunk, MaxUdpPayload - offset), 4, receive));
    assert(assembly.Push(3, 2, 3, 9, 2048, 1100, data.data() + 1100, 948, 5, receive));
    assert(delivered == 15);

    // Do not steal another station's active reservation. An old duplicate
    // does not advance the stall clock, but genuinely new bytes do.
    assembly.Reset();
    for (unsigned peer : {1u, 2u})
        assert(assembly.Push(peer, 2, 3, 11, MaxUdpPayload, 0, data.data(), FragmentChunk, 0, discard));
    assert(assembly.Push(2, 2, 3, 11, MaxUdpPayload, 1100, data.data() + 1100, FragmentChunk, 140, discard));
    assert(!assembly.Push(3, 2, 3, 12, MaxUdpPayload, 0, data.data(), FragmentChunk, 160, discard));
    assert(assembly.Push(3, 2, 3, 12, MaxUdpPayload, 0, data.data(), FragmentChunk, 291, discard));
    assert(!assembly.Push(1, 2, 3, 11, MaxUdpPayload, 1100, data.data() + 1100, FragmentChunk, 292, discard));
}

int main() {
    using namespace ams::mitm::lanywhere;
    for (std::size_t n : {1101u, 1200u, 1400u, 1455u}) {
        assert(ChooseSendMode(n,false) == SendMode::Legacy);
        assert(ChooseSendMode(n,true) == SendMode::Fragment);
    }
    assert(ChooseSendMode(1100,false) == SendMode::Legacy);
    assert(ChooseSendMode(1456,false) == SendMode::TooLarge);
    assert(ChooseSendMode(65507,true) == SendMode::Fragment);
    assert(ChooseSendMode(65508,true) == SendMode::TooLarge);
    static_assert(sizeof(FragmentAssembly) <= 196096, "Keep within the 14-slot memory budget");
    static FragmentAssembly assembly;
    for (unsigned messages : {2u, 3u, 4u}) testInterleaved(assembly, messages);
    testBurstPressure(assembly);
    testBytePressure(assembly);
    assembly.Reset();
    std::vector<uint8_t> original(65507), actual;
    for (std::size_t i=0;i<original.size();++i) original[i]=static_cast<uint8_t>(i * 37);
    unsigned delivered=0;
    auto deliver = [&](const uint8_t *p, std::size_t n, uint32_t ip, uint16_t sp, uint16_t dp) {
        ++delivered; actual.assign(p,p+n); assert(ip==1 && sp==2 && dp==3);
    };
    // Reordered chunks and a duplicate never cause early delivery.
    assert(assembly.Push(1,2,3,9,original.size(),1100,original.data()+1100,1100,0,deliver));
    assert(assembly.Push(1,2,3,9,original.size(),1100,original.data()+1100,1100,1,deliver));
    for (std::size_t i=0;i<original.size();i+=1100) {
        if (i==1100) continue;
        const auto n=std::min<std::size_t>(1100,original.size()-i);
        assert(assembly.Push(1,2,3,9,original.size(),i,original.data()+i,n,2,deliver));
    }
    assert(delivered==1 && actual==original);
    assert(!assembly.Push(1,2,3,9,original.size(),0,original.data(),1,3,deliver));
    // A conflicting overlap discards the whole incomplete assembly.
    assert(assembly.Push(1,2,3,10,8,0,original.data(),4,4,deliver));
    assert(!assembly.Push(1,2,3,10,8,2,original.data()+2,4,5,deliver));
    assert(!assembly.Push(1,2,3,10,8,4,original.data()+4,4,6,deliver));
    assert(!assembly.Push(1,2,3,10,8,0,original.data(),4,7,deliver));
    assert(assembly.Push(1,2,3,99,8,0,original.data(),6,5,deliver));
    assert(!assembly.Push(1,2,3,99,8,2,original.data()+2,2,5,deliver));
    assert(assembly.Push(1,2,3,100,8,0,original.data(),4,6,deliver));
    assert(!assembly.Push(1,2,3,100,8,7,original.data()+4,4,7,deliver));
    assert(!assembly.Push(1,2,3,100,8,4,original.data()+4,4,8,deliver));
    assert(assembly.Push(1,2,3,100,8,0,original.data(),4,2007,deliver)); // quarantine expired
    assembly.Reset();
    assert(assembly.Push(1,2,3,11,8,0,original.data(),4,10,deliver));
    assert(assembly.Push(1,2,3,12,8,0,original.data(),4,10,deliver));
    assert(!assembly.Push(1,2,3,13,8,0,original.data(),4,10,deliver));
    assert(assembly.Push(1,2,3,13,8,0,original.data(),4,2010,deliver));
    assert(!assembly.Push(1,2,3,14,8,7,original.data(),2,2010,deliver));
    assembly.Reset(); delivered = 0; actual.clear();
    const auto u16 = [](const uint8_t *p) { return static_cast<uint16_t>(p[0] | p[1] << 8); };
    const auto u32 = [](const uint8_t *p) { return uint32_t(p[0]) | uint32_t(p[1])<<8 | uint32_t(p[2])<<16 | uint32_t(p[3])<<24; };
    assert(WriteFragments(0x0a0d0001,2,3,50,original.data(),original.size(), [&](const uint8_t *p, std::size_t n) {
        assert(n > 16 && n <= 1116 && u32(p) == 0x0a0d0001);
        return assembly.Push(1,u16(p+4),u16(p+6),u32(p+8),u16(p+12),u16(p+14),p+16,n-16,3000,deliver);
    }));
    assert(delivered == 1 && actual == original);
    assert(!WriteFragments(1,2,3,51,original.data(),1101,[](const uint8_t *, std::size_t) { return false; }));
    assembly.Reset();
    for (unsigned i=0;i<128;i++) assert(assembly.Push(1,2,3,60,130,i,original.data()+i,1,1,deliver));
    assert(!assembly.Push(1,2,3,60,130,128,original.data()+128,1,1,deliver));
    assembly.Reset();
    auto discard = [](const uint8_t *, std::size_t, uint32_t, uint16_t, uint16_t) {};
    for (unsigned i=0;i<2048;i++) assert(assembly.Push(1,2,3,100+i,1,0,original.data(),1,1,discard));
    assert(!assembly.Push(1,2,3,99999,1,0,original.data(),1,1,discard));
    assert(assembly.Push(1,2,3,99999,1,0,original.data(),1,2001,discard));

    // A full burst of missing tails must not block later datagrams until expiry.
    for (uint32_t stalled : {1u, 7u}) {
        assembly.Reset(); delivered = 0;
        for (unsigned id : {1u, 2u, 5u, 6u})
            assert(assembly.Push(stalled,2,3,id,1472,0,original.data(),1100,0,deliver));
        const bool independent = stalled != 1;
        assert(assembly.Push(1,2,3,3,1472,0,original.data(),1100,149,discard) == independent);
        assert(assembly.Push(1,2,3,3,1472,1100,original.data()+1100,372,149,discard) == independent);
        for (unsigned n : {1472u,4096u}) {
            for (unsigned off=0; off<n; off+=1100)
                assert(assembly.Push(1,2,3,n,n,off,original.data()+off,std::min(1100u,n-off),151,deliver));
            assert(actual.size()==n && !std::memcmp(original.data(),actual.data(),n));
        }
        assert(delivered==2);
        assert(assembly.Push(stalled,2,3,1,1472,1100,original.data()+1100,372,152,discard) == independent);
        assert(!assembly.Push(stalled,2,3,1,1472,0,original.data(),1100,153,deliver));
    }

    // The first chunk after loss can be a tail. Protect the new message
    // against an unrelated tail while it is making progress.
    for (uint32_t stalled : {1u, 7u}) {
        assembly.Reset(); delivered = 0;
        for (unsigned id : {1u, 2u, 5u, 6u})
            assert(assembly.Push(stalled,2,3,id,1472,0,original.data(),1100,0,discard));
        assert(assembly.Push(1,2,3,3,2205,2200,original.data()+2200,5,150,deliver));
        assert(assembly.Push(stalled,2,3,4,1472,1100,original.data()+1100,372,151,discard) == (stalled != 1));
        assert(assembly.Push(1,2,3,3,2205,1100,original.data()+1100,1100,152,deliver));
        assert(assembly.Push(1,2,3,3,2205,0,original.data(),1100,153,deliver));
        assert(delivered==1 && actual.size()==2205 && !std::memcmp(original.data(),actual.data(),2205));
        assert(!assembly.Push(stalled,2,3,1,1472,1100,original.data()+1100,372,154,discard));
        assert(assembly.Push(stalled,2,3,2,1472,1100,original.data()+1100,372,155,discard));
    }

    // Fragments cannot change from unicast to broadcast mid-message.
    assembly.Reset(); delivered = 0;
    assert(assembly.Push(1,2,3,7,1472,0,original.data(),1100,0,deliver,false));
    assert(!assembly.Push(1,2,3,7,1472,1100,original.data()+1100,372,1,deliver,true));
    assert(delivered==0);
    assert(assembly.Push(1,2,3,8,1472,1100,original.data()+1100,372,2,deliver,true));
    assert(assembly.Push(1,2,3,8,1472,0,original.data(),1100,3,deliver,true));
    assert(delivered==1 && actual.size()==1472 && !std::memcmp(original.data(),actual.data(),1472));

    // Stalling is measured from new progress, not first arrival or duplicates.
    assembly.Reset();
    assert(assembly.Push(1,2,3,1,2205,1100,original.data()+1100,1100,0,deliver));
    assert(assembly.Push(2,2,3,2,1472,0,original.data(),1100,0,discard));
    assert(assembly.Push(1,2,3,1,2205,2200,original.data()+2200,5,140,deliver));
    assert(assembly.Push(2,2,3,2,1472,0,original.data(),1100,140,discard));
    assert(assembly.Push(3,2,3,3,1,0,original.data(),1,160,discard));
    assert(assembly.Push(2,2,3,4,1472,0,original.data(),1100,160,discard));
    assert(assembly.Push(2,2,3,3,1,0,original.data(),1,160,discard));
    assert(assembly.Push(1,2,3,1,2205,0,original.data(),1100,170,deliver));
    assert(actual.size()==2205 && !std::memcmp(original.data(),actual.data(),2205));
    assert(!assembly.Push(2,2,3,2,1472,1100,original.data()+1100,372,180,discard));

    // An evicted message and its replacement each need a replay marker.
    assembly.Reset();
    for (unsigned i=0;i<2046;i++) assert(assembly.Push(1,2,3,100+i,1,0,original.data(),1,0,discard));
    for (unsigned id : {1u, 2u}) assert(assembly.Push(1,2,3,id,2,0,original.data(),1,0,discard));
    assert(!assembly.Push(1,2,3,3,1,0,original.data(),1,200,discard));
    for (unsigned id : {1u, 2u}) assert(assembly.Push(1,2,3,id,2,1,original.data()+1,1,201,discard));
}
