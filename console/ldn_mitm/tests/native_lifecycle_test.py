#!/usr/bin/env python3
"""Execute production initialization/finalization through faulting service boundaries."""
from pathlib import Path
import importlib.util
import os
import shlex
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('extract', Path(__file__).with_name('discovery_route_test.py'))
extract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extract)
source = (ROOT / 'console/ldn_mitm/source/lan_discovery.cpp').read_text()
protocol = (ROOT / 'console/ldn_mitm/source/ldn_types.cpp').read_text()
header = (ROOT / 'console/ldn_mitm/source/lan_discovery.hpp').read_text()
assert 'nifmSetNetworkProfile(' not in source and 'originalMtu' not in source
assert 'this->stop = false' not in extract.function(source, 'void LANDiscovery::worker(')
assert 'std::scoped_lock lock(this->pollMutex)' in extract.function(source, 'Result LANDiscovery::getNetworkInfo(NetworkInfo *pOutNetwork,')
assert 'this->roomScanActive && this->udp->scanResults.size() < MaxScanResults' in source
assert 'this->scanResults.size() >= LANDiscovery::MaxScanResults' in source
entry=(ROOT/'console/ldn_mitm/source/ldnmitm_main.cpp').read_text()
assert 'nifmInitialize(' not in extract.function(entry, 'void InitializeSystemModule()'), 'LDN must not reserve a NIFM session at boot'
communication=(ROOT/'console/ldn_mitm/source/ldn_icommunication.cpp').read_text()
harness = r'''
#include <arpa/inet.h>
#include <array>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>
#include <utility>
#include <cstdio>
using Result=int;using u8=uint8_t;using u32=uint32_t;
Result ResultSuccess(){return 0;}
#define R_SUCCEEDED(v) ((v)==0)
#define R_FAILED(v) ((v)!=0)
#define R_TRY(v) do{auto rc=(v);if(rc)return rc;}while(0)
#define MAKERESULT(m,d) ((m)*1000+(d))
#define LogFormat(...) ((void)0)
template<class F>struct ScopeExit {F function;~ScopeExit(){function();}};
struct ExitMaker{};template<class F>ScopeExit<F>operator+(ExitMaker,F f){return{f};}
#define ON_SCOPE_EXIT auto scoped_exit=ExitMaker{}+[&]()
static int fault,live_requests,created,closed,cancelled,sockets,threads;
static std::atomic<bool>permit_thread{true};
static std::atomic<unsigned>loops{0};
struct TimeSpan {long long ns;static TimeSpan FromSeconds(int n){return {n*1000000000LL};}};
bool operator>=(TimeSpan a,TimeSpan b){return a.ns>=b.ns;}
static std::atomic<long long>clock_ns{0};
namespace os {
using Mutex=std::recursive_mutex;
constexpr size_t ThreadStackAlignment=4096;
struct Tick {long long ns;TimeSpan ToTimeSpan()const{return{ns};}};
Tick GetSystemTick(){return{clock_ns.load()};}Tick operator-(Tick a,Tick b){return{a.ns-b.ns};}
struct ThreadType {std::thread thread;void(*function)(void*);void*argument;};
Result CreateThread(ThreadType *t,void(*f)(void*),void*a,void*,size_t,int,int){
 if(fault==5)return 5;
 t->function=f;t->argument=a;threads++;return 0;
}
void StartThread(ThreadType*t){t->thread=std::thread([t]{while(!permit_thread.load())std::this_thread::yield();t->function(t->argument);});}
void WaitThread(ThreadType*t){t->thread.join();}void DestroyThread(ThreadType*){threads--;}
}
namespace util {uintptr_t AlignUp(uintptr_t value,size_t alignment){return(value+alignment-1)&~(alignment-1);}}
void svcSleepThread(long long ns){clock_ns+=ns;std::this_thread::yield();}
enum NifmServiceType {NifmServiceType_Admin};
namespace lanywhere { extern bool room; }
static bool enter_room_during_query=false;
static int admin_refs, admin_opens, admin_closes, physical_queries, last_query_refs;
Result nifmInitialize(NifmServiceType type) {
 assert(type==NifmServiceType_Admin);
 if(fault==9&&!admin_refs)return 9;
 if(!admin_refs)++admin_opens;
 ++admin_refs;
 return 0;
}
void nifmExit() {
 assert(admin_refs>0);
 if(--admin_refs==0){assert(!live_requests);++admin_closes;}
}
Result nifmGetCurrentIpConfigInfo(u32 *ip,u32 *mask,u32*,u32*,u32*) {
 assert(admin_refs>0);last_query_refs=admin_refs;++physical_queries;
 if(enter_room_during_query)lanywhere::room=true;
 if(fault==10)return 10;
 *ip=htonl(0xc0a80102);*mask=htonl(0xffffff00);return 0;
}
namespace sf {
 template<class T>struct Out{T*p;void SetValue(T v)const{*p=v;}T GetValue()const{return *p;}T*GetPointer()const{return p;}};
}
struct NifmRequest {bool live=false;};
enum NifmRequestState {NifmRequestState_Available,NifmRequestState_OnHold};
Result nifmCreateRequest(NifmRequest*r,bool){assert(admin_refs>0);if(fault==1)return 1;r->live=true;live_requests++;created++;return 0;}
Result nifmSetLocalNetworkMode(NifmRequest*r,bool){assert(r->live);return fault==2?2:0;}
Result nifmRequestSubmit(NifmRequest*r){assert(r->live);return fault==3?3:0;}
Result nifmGetRequestState(NifmRequest*r,NifmRequestState*s){assert(r->live);*s=fault==6?NifmRequestState_OnHold:NifmRequestState_Available;return fault==7?7:0;}
Result nifmGetResult(NifmRequest*r){assert(r->live);return fault==8?8:0;}
Result nifmRequestCancel(NifmRequest*r){assert(r->live);cancelled++;return 0;}
void nifmRequestClose(NifmRequest*r){assert(r->live);r->live=false;closed++;live_requests--;}
namespace tcpstream {struct Proxy{void EndBinding(uint64_t){}};Proxy&Global(){static Proxy p;return p;}}
namespace lanywhere {void PollMatch(){} bool room=false;bool InRoom(){return room;}u32 MyIp(){return 0x0a0d0102;}u32 Netmask(){return 0xffff0000;}}
namespace ams::mitm::ldn {
constexpr int ModuleID=253,StackSize=0x8000,StationCountMax=7;
enum class CommState{None,Initialized,Error};enum class DisconnectReason{None,SignalLost};
std::atomic<bool> fail_poll{false}, hold_poll{false}, poll_entered{false}, worker_exited{false};
struct Pollable {
 static int Poll(Pollable **,size_t) {
  ++loops;
  poll_entered=true;
  while(hold_poll.load())std::this_thread::yield();
  return fail_poll.load()?-1:0;
 }
};
struct Socket : Pollable {Socket(){sockets++;}~Socket(){sockets--;}};
struct NodeInfo{};struct Network{struct{NodeInfo nodes[8];}ldn;};
struct Station : Pollable {NodeInfo *nodeInfo=nullptr;int nodeId=1;void reset(){}};
class LANDiscovery {public:
 using LanEventFunc=std::function<void()>;
 static inline const LanEventFunc EmptyFunc=[]{};
 std::recursive_mutex lifecycleMutex,pollMutex,scanResultsMutex;
 std::atomic<bool>initialized{false},stop{false};
 bool nifmAcquired=false,threadCreated=false,requestCreated=false,physicalScanActive=false,roomScanActive=false,haveScanRoute=false;
 size_t publicGroupCount=0;uint64_t tcpBindingId=1;
 NifmRequest request{};os::ThreadType workerThread{};
 std::unique_ptr<Socket>udp,tcp;
 std::unique_ptr<u8[]>stack{new u8[StackSize+os::ThreadStackAlignment]};
 std::array<Station,7> stations{};Network networkInfo{};LanEventFunc lanEvent=EmptyFunc;
 DisconnectReason disconnect_reason=DisconnectReason::None;CommState state=CommState::None;
 static void Worker(void*p){static_cast<LANDiscovery*>(p)->worker();worker_exited=true;}
 Result initialize(LanEventFunc,bool listening=true);Result finalize();Result restoreNetworkResources();void worker();
 Result initUdp(bool){if(fault==4)return 4;udp=std::make_unique<Socket>();return 0;}
 void setState(CommState v){std::scoped_lock l(pollMutex);state=v;if(lanEvent)lanEvent();}
 bool owns_room=false,onlineGame=false;
 void roomCloseStations(){}void leaveAutoRoom(){owns_room=false;}void resetStations(){}
 int loopPoll();
 void pollRoom(){}
 ~LANDiscovery(){finalize();}
};
struct ICommunicationService {Result GetIpv4Address(sf::Out<u32>,sf::Out<u32>);};
/* FUNCTIONS */
}
int main(){
 using namespace ams::mitm::ldn;
 {LANDiscovery game;assert(game.finalize()==0&&game.state==CommState::None);}
 for(int failure=1;failure<=9;failure++){
  fault=failure;clock_ns=0;LANDiscovery game;unsigned signals=0;
  assert(game.initialize([&]{signals++;})!=0);assert(game.state==CommState::None);
  assert(!game.initialized&&!game.requestCreated&&!game.threadCreated&&!game.udp&&live_requests==0&&sockets==0);
  assert(!admin_refs&&!game.nifmAcquired);assert(game.finalize()==0);fault=0;assert(game.initialize([&]{signals++;})==0);
  assert(game.finalize()==0&&signals>=2&&live_requests==0&&sockets==0&&threads==0);
 }
 // A physical IPv4 query can arrive before Initialize. It must release its
 // temporary reference on success and failure. Virtual addresses do not need NIFM.
 ICommunicationService api;
 u32 ip=123,mask=123;fault=9;
 assert(api.GetIpv4Address({&ip},{&mask})==9&&!ip&&!mask&&!admin_refs&&!physical_queries);
 fault=10;
 assert(api.GetIpv4Address({&ip},{&mask})==10&&!ip&&!mask&&!admin_refs&&physical_queries==1);
 fault=0;
 assert(api.GetIpv4Address({&ip},{&mask})==0&&ip==0xc0a80102&&mask==0xffffff00&&!admin_refs);
 lanywhere::room=true;fault=9;
 assert(api.GetIpv4Address({&ip},{&mask})==0&&ip==lanywhere::MyIp()&&mask==lanywhere::Netmask());
 assert(physical_queries==2&&!admin_refs);
 enter_room_during_query=true;
 for (int physical_fault : {0,10}) {
  lanywhere::room=false;fault=physical_fault;
  assert(api.GetIpv4Address({&ip},{&mask})==0&&ip==lanywhere::MyIp()&&mask==lanywhere::Netmask());
  assert(!admin_refs);
 }
 enter_room_during_query=false;lanywhere::room=false;fault=0;
 {
  LANDiscovery first,second;const int initial_opens=admin_opens;
  assert(first.initialize([]{})==0&&first.initialize([]{})==0&&admin_refs==1);
  assert(second.initialize([]{})==0&&admin_refs==2&&admin_opens==initial_opens+1);
  assert(api.GetIpv4Address({&ip},{&mask})==0&&last_query_refs==3&&admin_refs==2);
  assert(first.finalize()==0&&admin_refs==1&&live_requests==1);
  assert(second.finalize()==0&&!admin_refs&&!live_requests);
 }
 // Worker may be scheduled only after Finalize has already requested stop.
 permit_thread=false;fault=0;LANDiscovery delayed;loops=0;
 assert(delayed.initialize([]{})==0);
 std::thread exit([&]{assert(delayed.finalize()==0);});
 while(!delayed.stop.load())std::this_thread::yield();
 permit_thread=true;exit.join();
 assert(loops==0&&live_requests==0&&sockets==0&&threads==0);
 // A permanent polling error ends the session, wakes waiters once, and permits a clean retry.
 permit_thread=true;
 for (const bool retry : {false, true}) {
  LANDiscovery failing;
  std::atomic<unsigned> error_events{0};
  fail_poll=true;worker_exited=false;loops=0;
  failing.owns_room=true;
  const auto observe=[&]{if(failing.state==CommState::Error)++error_events;};
  assert(failing.initialize(observe)==0);
  while(!worker_exited.load())std::this_thread::yield();
  assert(error_events==1&&loops==1&&!failing.initialized);
  assert(failing.state==CommState::Error&&failing.disconnect_reason==DisconnectReason::SignalLost);
  fail_poll=false;
  if(retry) {
   assert(failing.initialize(observe)==0);
   assert(failing.initialized&&!failing.owns_room&&failing.state==CommState::Initialized);
  }
  assert(failing.finalize()==0&&!failing.owns_room&&error_events==1);
  assert(!threads&&!sockets&&!live_requests);
 }
 // Finalize may request a stop while poll is outstanding.
 {
  LANDiscovery ending;
  std::atomic<unsigned> error_events{0};
  poll_entered=false;fail_poll=true;hold_poll=true;
  assert(ending.initialize([&]{if(ending.state==CommState::Error)++error_events;})==0);
  while(!poll_entered.load())std::this_thread::yield();
  std::thread finish([&]{assert(ending.finalize()==0);});
  while(!ending.stop.load())std::this_thread::yield();
  hold_poll=false;finish.join();fail_poll=false;
  assert(!error_events&&!ending.initialized&&!threads&&!sockets&&!live_requests);
 }
 puts("PASS terminal discovery error wakes the game once, reinitializes cleanly and ignores requested stop");
 assert(created==closed&&created==cancelled);
 assert(!admin_refs&&admin_opens==admin_closes);
 puts("PASS NIFM releases on faults and last session, overlapping sessions share one service, pre-init IPv4 and virtual route");
 puts("PASS actual LDN initialize/finalize: all service failures unwind, request handles close, bounded hold and delayed-start stop survives");
}
'''
functions='\n'.join(extract.function(source,s) for s in ['Result LANDiscovery::restoreNetworkResources(', 'Result LANDiscovery::finalize(', 'Result LANDiscovery::initialize(', 'void LANDiscovery::worker(', 'int LANDiscovery::loopPoll('])
functions += '\n' + extract.function(communication, 'Result ICommunicationService::GetIpv4Address(')
with tempfile.TemporaryDirectory(prefix='native-lifecycle-') as tmp:
    cpp=Path(tmp)/'test.cpp';cpp.write_text(harness.replace('/* FUNCTIONS */',functions));binary=Path(tmp)/'test'
    subprocess.run(shlex.split(os.environ.get('CXX','c++'))+['-std=c++17','-Wall','-Wextra','-Werror','-pthread',str(cpp),'-o',str(binary)],check=True)
    subprocess.run([str(binary)],check=True,timeout=15)
