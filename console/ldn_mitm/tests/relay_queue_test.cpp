#include "../source/relay_queue.hpp"
#include <cassert>
#include <vector>

static void testRecipients() {
    using namespace ams::mitm;
    lanywhere::BasicRelayQueue<3, 64, false> queue;
    const uint64_t lobby = udp::ListenerKey(1, 0), quest = udp::ListenerKey(2, 1);
    const uint64_t specific = udp::ListenerKey(3, 2), reopened = udp::ListenerKey(4, 1);
    const uint32_t host = 12;
    const uint16_t sport = 100, port = 200;
    const uint8_t bytes[]{'o','k'};
    uint8_t out[2]{};
    uint32_t ip; uint16_t from;
    auto take = [&](uint64_t key, bool peek = false) {
        return queue.Take(port, out, sizeof(out), &ip, &from, peek, 0, 0, key);
    };
    auto push = [&](udp::Delivery type) {
        return queue.Push(host, sport, port, bytes, sizeof(bytes), type);
    };
    assert(push(udp::Delivery::Unicast)); // Arrived before the first bind.
    udp::listeners.Set(lobby, port, 0, 0, false);
    udp::listeners.Set(quest, port, host, sport, false);
    assert(!queue.Has(port, 0, 0, lobby));
    assert(take(quest, true)==2 && take(quest)==2 && queue.Consumed()==1);
    udp::listeners.Set(specific, port, host, sport, true);
    assert(push(udp::Delivery::Unicast));
    assert(take(lobby)==-1 && take(quest)==-1 && take(specific)==2);
    assert(ip==host && from==sport && out[0]=='o' && out[1]=='k');

    assert(push(udp::Delivery::Broadcast));
    assert(take(lobby,true)==2 && take(lobby)==2 && take(lobby)==-1);
    assert(take(specific)==2 && queue.Consumed()==3);
    // The final pending recipient closes. A new listener using its slot
    // never acquires that older delivery, even before stale cleanup.
    udp::listeners.Set(quest,0,0,0,false);
    udp::listeners.Set(reopened,port,0,0,false);
    assert(take(reopened)==-1);
    queue.DiscardSocket(quest);
    assert(!queue.Has(port));
    // An unrelated slot has a later generation when the new packet arrives.
    // The old descriptor may neither read nor retire its replacement's right.
    const uint64_t future = udp::ListenerKey(30,3);
    udp::listeners.Set(future,444,0,0,false);
    assert(push(udp::Delivery::Broadcast));
    assert(!queue.Has(port,0,0,quest) && take(quest,true)==-1);
    queue.DiscardSocket(quest);
    assert(take(reopened)==2 && take(specific)==2 && take(lobby)==2);
    assert(queue.Consumed()==4);

    assert(push(udp::Delivery::Legacy));
    assert(take(lobby)==2 && take(specific)==-1 && queue.Consumed()==5);
    for (int i=0;i<3;++i) assert(push(udp::Delivery::Unicast));
    assert(!push(udp::Delivery::Unicast) && queue.Dropped()==1);
    for (int i=0;i<3;++i) assert(take(specific)==2);
    for (const auto key : {lobby, specific, reopened, future}) udp::listeners.Set(key,0,0,0,false);
    assert(push(udp::Delivery::Broadcast));
    assert(take(0)==2); // Standalone transport consumer with no BSD listeners.
}
static void testEqualSpecificity() {
    using namespace ams::mitm;
    for (bool connected : {false, true}) {
        lanywhere::RelayQueue queue;
        const uint64_t first = udp::ListenerKey(40, 0), second = udp::ListenerKey(41, 1);
        const uint8_t payload = 42;
        uint8_t out; uint32_t source; uint16_t sport;
        for (auto key : {first, second}) udp::listeners.Set(key, 5000, connected ? 12 : 0, connected ? 6000 : 0, false);
        const auto read = [&](uint64_t key) { return queue.Take(5000, &out, 1, &source, &sport, false, 0, 0, key); };
        // Equal matches have one stable unicast owner. Poll/read order cannot
        // change that owner. A broadcast still belongs to both listeners.
        assert(queue.Push(12, 6000, 5000, &payload, 1, udp::Delivery::Unicast));
        assert(read(second) == -1 && read(first) == 1);
        assert(queue.Push(12, 6000, 5000, &payload, 1, udp::Delivery::Broadcast));
        assert(read(second) == 1 && read(first) == 1);
        assert(read(second) == -1 && read(first) == -1);
        for (auto key : {first, second}) udp::listeners.Set(key, 0, 0, 0, false);
    }
}
static void testRecipientStorageBudget() {
    using namespace ams::mitm;
    lanywhere::BasicRelayQueue<2, 512, false> queue;
    const uint32_t host = 12;
    const uint16_t source = 100, port = 200;
    const uint8_t bytes[]{'o','k'};
    uint8_t out[2]{};
    uint32_t ip;
    uint16_t sport;
    // An early packet is resolved after all listeners bind, including slot 63.
    assert(queue.Push(host, source, port, bytes, 2, udp::Delivery::Broadcast));
    for (size_t i = 0; i < udp::ListenerSlots; ++i)
        udp::listeners.Set(udp::ListenerKey(i + 1, i), port, 0, 0, false);
    assert(queue.NextSize(port, 0, 0, udp::ListenerKey(1, 0)) == 2);
    // The full snapshot needs 504 extra bytes. Payload + metadata stay
    // under the same hard storage cap, even while no reader has consumed.
    assert(!queue.Push(host, source, port, nullptr, 0, udp::Delivery::Broadcast));
    assert(queue.Dropped() == 1);
    for (size_t i = 0; i < udp::ListenerSlots; ++i) {
        const auto key = udp::ListenerKey(i + 1, i);
        assert(queue.Take(port, out, sizeof(out), &ip, &sport, false, 0, 0, key) == 2);
        assert(out[0] == 'o' && out[1] == 'k');
        assert(!queue.Has(port, 0, 0, key));
        udp::listeners.Set(key, 0, 0, 0, false);
    }
    assert(queue.Consumed() == 1);
    assert(queue.Push(host, source, port, nullptr, 0, udp::Delivery::Legacy));
    assert(queue.Take(port, out, sizeof(out), &ip, &sport, false) == 0);
}

// Guest 1 is still consuming the lobby/quest socket while a second player
// sends a burst to the port that was just closed. Simulate both directions.
static void testQuestTransitionPressure() {
    using namespace ams::mitm;
    constexpr uint32_t host = 0x0a0d0111, peer = 0x0a0d0122;
    const auto guest = udp::ListenerKey(90, 0), duplicate = udp::ListenerKey(91, 1);
    constexpr auto unicast = udp::Delivery::Unicast, broadcast = udp::Delivery::Broadcast;
    uint32_t source{}; uint16_t sport{}; uint8_t data = 9, out{};
    for (auto live : {4500, 4600}) {
        const auto old = static_cast<uint16_t>(9100 - live);
        lanywhere::RelayQueue q;
        udp::listeners.Set(guest, live, host, 4400, true);
        assert(q.Push(host, 4400, live, &data, 1, unicast));
        for (int i=0; i<256; ++i)
            assert(q.Push(peer, 4400, old, &data, 1, unicast));
        assert(q.Take(live,&out,1,&source,&sport,false,host,4400,guest)==1 && source==host);
        // An early valid packet can still be picked up when a listener binds.
        udp::listeners.Set(guest, old, peer, 4400, true);
        assert(q.Has(old,peer,4400,guest));
        udp::listeners.Set(guest,0,0,0,false);
    }

    lanywhere::BasicRelayQueue<3, 10, true> small;
    uint8_t block[10]{};
    // The late-bound broadcast needs another eight bytes for its second reader.
    // A stale entry in front of it and one behind it must not block that.
    assert(small.Push(peer, 4400, 5000, block, 1, unicast));
    assert(small.Push(host, 4400, 4600, &data, 1, broadcast));
    assert(small.Push(peer, 4400, 5001, block, 2, unicast));
    for (auto key : {guest,duplicate}) udp::listeners.Set(key, 4600, 0, 0, false);
    for (auto key : {guest,duplicate}) {
        assert(small.Take(4600,&out,1,&source,&sport,false,0,0,key)==1);
        assert(out==data && source==host);
    }
    assert(small.Dropped()==2 && small.Consumed()==1);
    small.Clear();
    // Reject an oversized deferred addition without sacrificing any older packet.
    assert(small.Push(peer,4400,5000,block,1,unicast));
    assert(small.Push(host,4400,4600,block,8,unicast));
    assert(!small.Push(peer,4400,5000,block,3,unicast));
    assert(small.Dropped()==1 && small.Has(5000) && small.Has(4600,0,0,guest));
    small.Clear();
    for (auto key : {guest,duplicate}) udp::listeners.Set(key,0,0,0,false);
    assert(small.Push(host,4400,4600,&data,1,unicast));
    udp::listeners.Set(guest,4600,host,4400,true);
    assert(small.Push(peer,4400,4600,block,9,unicast));
    assert(small.Push(peer,4400,4600,block,9,unicast));
    assert(small.Take(4600,&out,1,&source,&sport,false,host,4400,guest)==1 && out==data);
    udp::listeners.Set(guest,0,0,0,false);
}

// The lobby stays bound during loading. Other players may keep sending
// while the receiver pauses. Exercise the byte and packet limits separately.
static void testBoundFlowPressure() {
    using namespace ams::mitm;
    constexpr auto quest = udp::ListenerKey(93, 0), lobby = udp::ListenerKey(94, 1);
    constexpr uint32_t host = 0x0a0d0111;
    constexpr uint16_t source = 4400;
    constexpr uint8_t marker = 109;
    enum Mode { Separate, Reused, Broadcast, Shared };
    for (int players : {2, 3, 4}) for (uint16_t port : {4500, 4600})
    for (auto mode : {Separate, Reused, Broadcast, Shared}) for (int size : {1200, 16384}) {
        const uint16_t other = mode == Separate ? 9100 - port : port;
        const auto kind = mode == Broadcast ? udp::Delivery::Broadcast : udp::Delivery::Unicast;
        lanywhere::RelayQueue q;
        udp::listeners.Set(quest, port, mode == Shared ? 0 : host, mode == Shared ? 0 : source, true);
        if (mode != Shared) udp::listeners.Set(lobby, other, 0, 0, false);
        assert(q.Push(host, source, port, &marker, 1, udp::Delivery::Unicast));
        std::vector<uint8_t> block(size, 0xee);
        for (int i = 0; i < 256; ++i) {
            const auto ip = players == 2 ? host : host + 1 + i % (players - 2);
            assert(q.Push(ip, players == 2 ? source + 1 : source, other, block.data(), size, kind));
        }
        // The same busy sender switches port while the queue is full.
        assert(q.Push(host + 1, source + 2, other, block.data(), size, kind));
        uint8_t out = 0;
        uint32_t ip = 0;
        uint16_t from = 0;
        assert(q.NextSize(port, 0, 0, quest) == 1);
        assert(q.Take(port, &out, 1, &ip, &from, false, 0, 0, quest) == 1);
        assert(out == marker && ip == host && from == source);
        const auto remaining = mode == Shared ? quest : lobby;
        unsigned drained = 0;
        std::vector<uint8_t> data(size);
        while (q.Has(other, 0, 0, remaining)) {
            assert(q.Take(other, data.data(), size, &ip, &from, false, 0, 0, remaining) == size);
            assert(data == block && (ip != host || from != source));
            ++drained;
        }
        assert(drained && drained < 128 && drained + q.Dropped() == 257);
        for (auto key : {quest, lobby}) udp::listeners.Set(key, 0, 0, 0, false);
    }
}

static void testCurrentRoomAndBroadcastBinds() {
    using namespace ams::mitm;
    const uint32_t host=0x0a0d4321, mine=0x0a0d0102;
    constexpr auto stale=udp::ListenerKey(1,0), current=udp::ListenerKey(2,1);
    uint8_t payload[4]{5,6,7,8}, out[4]{};
    uint32_t source{}; uint16_t sport{};
    for (const auto previous : {0x0a0d0101u, 0x0a0dffffu, 0x0a0d01ffu, 0xffffffffu}) {
        lanywhere::RelayQueue q;
        udp::listeners.Set(stale,4600,0,0,true,previous);
        // A pending arrival may be read only by a listener for this room.
        assert(q.Push(host,4100,4600,payload,4,udp::Delivery::Unicast,mine));
        assert(!q.Has(4600,0,0,stale));
        udp::listeners.Set(current,4600,0,0,previous == 0x0a0d0101u,previous == 0x0a0d0101u ? mine : 0);
        for (int i=0;i<571;i++) {
            if (i) assert(q.Push(host,4100,4600,payload,4,udp::Delivery::Unicast,mine));
            assert(!q.Has(4600,0,0,stale) && q.Has(4600,0,0,current));
            assert(q.Take(4600,out,1,&source,&sport,true,0,0,current)==1);
            assert(q.Take(4600,out,4,&source,&sport,false,0,0,current)==4);
            assert(source==host && sport==4100 && !std::memcmp(payload,out,4));
        }
        assert(q.Consumed()==571 && !q.Dropped() && !q.Truncated());
        assert(q.Push(host,4100,4600,payload,4,udp::Delivery::Broadcast,mine));
        assert(q.Has(4600,0,0,stale)==(previous!=0x0a0d0101u));
        assert(q.Take(4600,out,2,&source,&sport,false,0,0,current)==2);
        assert(q.Truncated()==1);
        q.Clear();
        assert(!q.Truncated());
        for (const auto key:{current,stale}) udp::listeners.Set(key,0,0,0,false);
    }
}

int main() {
    testCurrentRoomAndBroadcastBinds();
    testBoundFlowPressure();
    testQuestTransitionPressure();
    testRecipients();
    testRecipientStorageBudget();
    testEqualSpecificity();
    using ams::mitm::lanywhere::RelayQueue;
    RelayQueue q;
    const uint8_t data[] = {1,2,3,4};
    uint8_t out[4]{}; uint32_t ip{}; uint16_t port{};
    assert(q.Push(42, 7, 8, data, sizeof(data)));
    assert(q.Has(8, 42, 7) && !q.Has(8, 43, 7) && !q.Has(8, 42, 9));
    assert(q.Take(8, out, sizeof(out), &ip, &port, false, 43, 7) == -1 && q.Has(8));
    assert(q.Take(8, out, 2, &ip, &port, true) == 2 && ip == 42 && port == 7 && out[1] == 2);
    assert(q.Has(8));
    assert(q.NextSize(8,42,7)==4 && q.NextSize(8,43,7)==-1 && q.Consumed()==0);
    assert(q.Take(8, out, sizeof(out), &ip, &port, false) == 4 && out[3] == 4);
    assert(!q.Has(8) && q.Consumed()==1);
    assert(q.Push(42,7,8,nullptr,0));
    assert(q.NextSize(8,42,7)==0 && q.Has(8));
    assert(q.Take(8,out,sizeof(out),&ip,&port,false)==0 && q.Consumed()==2);
    std::vector<uint8_t> large(65507, 0x5a);
    for (int i=0;i<5;i++) assert(q.Push(i, 7, 8, large.data(), large.size()));
    // 5 * 65507 exceeds the byte budget: the oldest datagram is evicted.
    assert(q.Take(8, out, sizeof(out), &ip, &port, false) == 4 && ip == 1);
    assert(q.Dropped()==1);
    q.Clear();
    assert(!q.Has(8) && !q.Consumed() && !q.Dropped());
    for (int i=0;i<129;i++) assert(q.Push(i, 7, 8, data, sizeof(data)));
    assert(q.Take(8, out, sizeof(out), &ip, &port, false) == 4 && ip == 1);
    // The ring is wrapped. A later packet on the same port must survive
    // retirement along with the other destination's existing packet.
    assert(q.Push(987, 7, 9, data, sizeof(data)));
    const auto through = ams::mitm::udp::BeginClose();
    assert(q.Push(321, 7, 8, data, sizeof(data)));
    q.DiscardPort(8, through);
    assert(q.Take(8, out, sizeof(out), &ip, &port, false) == 4 && ip == 321);
    assert(!q.Has(8));
    assert(q.Take(9, out, sizeof(out), &ip, &port, false) == 4 && ip == 987);
    q.Clear();
}
