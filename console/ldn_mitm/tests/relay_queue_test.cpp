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

int main() {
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
