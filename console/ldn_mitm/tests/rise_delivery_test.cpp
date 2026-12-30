// SPDX-License-Identifier: GPL-2.0-only
#include "../source/rise_delivery.hpp"
#include <array>
#include <cassert>
#include <vector>
#include <cstdio>
using namespace ams::mitm::lanywhere::rise;
using Packet = std::vector<uint8_t>;

static Packet wire(uint8_t type, uint32_t seq) {
    return {0x4c, 0x41, 0x4e, 0x59, type, uint8_t(seq), uint8_t(seq >> 8), uint8_t(seq >> 16), uint8_t(seq >> 24)};
}
static Packet frame(uint32_t seq, uint8_t kind = 0x82) {
    auto p = wire(TrackedIn, seq);
    p.insert(p.end(), {kind, 1, 2, 3, 4, 20, 30, 40, 50, 10, 11, 12});
    return p;
}
int main() {
    static_assert(Request(Required | Capability, Game, true) == Capability);
    static_assert(!Request(Required | Capability, Game, false));
    static_assert(!Request(Required | Capability, 1, true));
    static_assert(!Request(Required, Game, true));
    static_assert(!Request(Capability, Game, true));
    static Delivery d;
    Packet body{1,2,3,4,20,30,40,50,10,11,12};
    std::vector<Packet> sent;
    auto write = [&](uint8_t type, const uint8_t *p, size_t n) {
        assert(n <= 1121);
        sent.emplace_back(1,type);
        sent.back().insert(sent.back().end(),p,p+n);
        return true;
    };
    auto receive = [&](Packet p) {
        size_t n = d.Inbound(p.data(), p.size(), write);
        if (n) {
            assert(n == 16 && p[4] == 0x82);
            assert(!std::memcmp(p.data()+5,body.data(),body.size()));
        }
        return n;
    };
    // Last datagram, no subsequent sender activity. Stale tick must not expire it.
    assert(d.Send(2, body.data(), body.size(), 1001, write));
    assert(sent[0][0]==Tracked && sent[0][1]==1 && sent[0][5]==2);
    for (unsigned t:{1000,1001,1090}) d.Retry(t,write);
    assert(sent.size()==1 && !d.expired);
    d.Retry(1091,write); d.Retry(1100,write);
    assert(sent.size()==2 && sent[0]==sent[1]);
    receive(wire(AckIn,2));
    d.Retry(1211,write);assert(sent.size()==3 && sent[2]==sent[0]);
    receive(wire(AckIn,1));receive(wire(AckIn,1));
    d.Retry(2000,write);assert(sent.size()==3 && d.acked==1 && !d.expired);
    assert(receive(frame(9)) && !receive(frame(9)) && receive(frame(7)) && !receive(frame(7)));
    assert(d.received==2 && d.duplicates==2 && sent.size()==7 && sent[3]==sent[4] && sent[3][0]==Ack);
    auto bad = frame(10,0x88);
    assert(!receive(bad) && !receive(frame(0)) && !receive(frame(10,0x81)));
    assert(sent.size()==7 && receive(frame(10)));
    d.Reset(); sent.clear();
    for (uint32_t i:{0xfffffffeu,1u,0xffffffffu,2u}) assert(receive(frame(i)));
    assert(!receive(frame(1)) && !receive(frame(0xffffffffu)));
    for (unsigned i=3;i<2049;++i)assert(receive(frame(i)));
    assert(!receive(frame(1)) && !receive(frame(2048)));
    d.Reset(); sent.clear();
    for (int i=0;i<17;++i)assert(d.Send(2,body.data(),body.size(),0,write));
    assert(d.tracked==16 && d.fallback==1 && sent.back()[0]==2);
    d.Retry(92,write);assert(d.retried==4);
    d.Retry(350,write);assert(d.expired==16);
    // Never repeat stale gameplay after a publication or peer change.
    std::array<uint8_t,0x480> ad{};
    ad[0x68+11]=1;ad[0x68]=1;
    for (unsigned offset:{0u,16u,32u,0x68u,0x68u+11u,0x480u}) {
        d.Reset(); sent.clear();
        ad.fill(0); ad[0x68+11]=1; ad[0x68]=1;
        d.ObserveRoom(ad.data(),ad.size());
        assert(d.Send(2,body.data(),body.size(),0,write));
        ad[0x26c]++;ad[0x62]^=1;
        d.ObserveRoom(ad.data(),ad.size());
        d.Retry(100,write);assert(sent.size()==2);
        if(offset<ad.size()){ad[offset]^=1;d.ObserveRoom(ad.data(),ad.size());}
        else d.ObserveRoom(nullptr,0);
        d.Retry(220,write);assert(sent.size()==2);
    }
    std::puts("PASS Rise UDP receipts: bounded retries, duplicate ACK, wrap, ordering, spillover, membership and stale clock");
}
