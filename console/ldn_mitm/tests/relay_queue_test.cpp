#include "../source/relay_queue.hpp"
#include <cassert>
#include <vector>

int main() {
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
