#!/usr/bin/env python3
"""Exercise the game-facing LDN setup contract and event ownership."""
from pathlib import Path
import importlib.util,os,re,shlex,subprocess,tempfile
ROOT=Path(__file__).resolve().parents[3]
spec=importlib.util.spec_from_file_location('extract',Path(__file__).with_name('discovery_route_test.py'))
extract=importlib.util.module_from_spec(spec);spec.loader.exec_module(extract)
source=(ROOT/'console/ldn_mitm/source/ldn_icommunication.cpp').read_text()
header=(ROOT/'console/ldn_mitm/source/ldn_icommunication.hpp').read_text()
interface=(ROOT/'console/ldn_mitm/source/interfaces/icommunication.hpp').read_text()
commands=interface[interface.index('#define AMS_LDN_ICOMMUNICATION'):interface.index('AMS_SF_DEFINE_INTERFACE(')]
assert re.search(r'AMS_SF_METHOD_INFO\(C,\s*H,\s*106\s*,',commands), 'Missing game-facing LDN command 106'
code=r'''
#include <atomic>
#include <cassert>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <new>
#include <thread>
#include <cstdio>
#include <string_view>
using Result=int;
using u32=uint32_t;
using s16=int16_t;
using s32=int32_t;
using u16=uint16_t;
#include "ldn_types.hpp"
#define R_TRY(v) do{auto result=(v);if(result)return result;}while(0)
#define R_FAILED(v) ((v)!=0)
#define MAKERESULT(m,d) ((m)*1000+(d))
#define LogFormat(...) ((void)0)
Result ResultSuccess(){return 0;}
static bool fail_event=false,fail_initialize=false;
static std::atomic<unsigned>live_events{0},signals{0};
namespace ams {
namespace os {
constexpr int EventClearMode_AutoClear=0;
struct SystemEvent {
 bool active=false;
 SystemEvent(){live_events++;}~SystemEvent(){active=false;live_events--;}
 SystemEvent*GetBase(){return this;}
 int GetReadableHandle()const{assert(active);return 17;}
 void Signal(){assert(active);signals++;}
};
Result CreateSystemEvent(SystemEvent*p,int,bool){if(fail_event)return 7;p->active=true;return 0;}
}
namespace sf {
struct CopyHandle{};using ClientProcessId=uint64_t;
template<class T>struct Out {T *out;void SetValue(T value)const{*out=value;}};
template<>struct Out<CopyHandle> {int *out;void SetValue(int value,bool)const{*out=value;}};
}
namespace mitm::ldn {
enum class DisconnectReason {None=0, SignalLost=6};
struct Discovery {
 std::thread thread;std::atomic<bool>stop{false};
 CommState state=CommState::None;
 DisconnectReason reason=DisconnectReason::None;
 int calls=0;
 u16 wire_version=0;
 CommState getState() const{return state;}
 DisconnectReason getDisconnectReason() const{return reason;}
 Result initialize(std::function<void()>callback){
  if(fail_initialize)return 9;
  if(thread.joinable())return 0;
  state=CommState::Initialized;reason=DisconnectReason::None;
  stop=false;thread=std::thread([this,callback]{while(!stop){callback();std::this_thread::yield();}});return 0;
 }
 Result finalize(){stop=true;if(thread.joinable())thread.join();state=CommState::None;return 0;}
 Result openAccessPoint(){if(!thread.joinable())return 13;state=CommState::AccessPoint;return 0;}
 Result openStation(){if(!thread.joinable())return 13;state=CommState::Station;return 0;}
 Result createNetwork(const SecurityConfig *,const UserConfig *,const NetworkConfig *cfg){
  ++calls;wire_version=cfg->localCommunicationVersion;return 0;
 }
 Result connect(const NetworkInfo *,UserConfig *,u16 version){++calls;wire_version=version;return 0;}
};
struct ICommunicationService {
 Discovery lanDiscovery;os::SystemEvent *state_event=nullptr;
 std::mutex lifecycle_mutex,event_mutex;
 /* RADIO */
 Result InitializeWithVersion(s32,const sf::ClientProcessId&);
 Result GetState(sf::Out<u32>);Result GetDisconnectReason(sf::Out<s16>);
 Result SetWirelessControllerRestriction(u32);Result SetWirelessAudioPolicy(u32);
 Result SetOperationMode(u32);
 Result Connect(ConnectNetworkData,const NetworkInfo&);
 Result CreateNetwork(CreateNetworkConfig);
 Result Initialize(const sf::ClientProcessId&);Result Finalize();Result AttachStateChangeEvent(sf::Out<sf::CopyHandle>);
 Result SetProtocol(u32);Result OpenAccessPoint();Result OpenStation();
 void onEventFired();
 /* DESTRUCTOR */
};
/* FUNCTIONS */
}
}
/* COMMANDS */
struct Command {u32 id;std::string_view method;std::string_view arguments;std::string_view minimum;};
#define AMS_SF_METHOD_INFO(C,H,id,result,method,args,forward,...) {id,#method,#args,#__VA_ARGS__},
constexpr Command ldnCommands[]={AMS_LDN_ICOMMUNICATION(0,0)};
#undef AMS_SF_METHOD_INFO
constexpr const Command *lookup(u32 id){
 for(const auto &command:ldnCommands)if(command.id==id)return &command;
 return nullptr;
}
static_assert(lookup(106)->method=="SetProtocol");
static_assert(lookup(106)->arguments=="(u32 protocol)");
static_assert(lookup(104)->arguments=="(u32 restriction)"&&lookup(104)->minimum=="ams::hos::Version_5_0_0");
static_assert(lookup(105)->arguments=="(u32 policy)"&&lookup(105)->minimum=="ams::hos::Version_13_1_0");
static_assert(lookup(402)->method=="InitializeWithVersion"&&lookup(402)->minimum=="ams::hos::Version_7_0_0");
static_assert(lookup(402)->arguments=="(s32 version, const ams::sf::ClientProcessId &client_process_id)");
static_assert(lookup(403)->arguments=="(u32 mode)"&&lookup(403)->minimum=="ams::hos::Version_19_0_0");
static_assert(lookup(3)->arguments=="(ams::sf::Out<s16> reason)");
static_assert(lookup(200)->method=="OpenAccessPoint");
static_assert(lookup(300)->method=="OpenStation");
int main(){
 using ams::mitm::ldn::ICommunicationService;uint64_t pid=1;int handle=-1;
 {
  ICommunicationService service;assert(service.AttachStateChangeEvent({&handle})!=0&&handle==-1);
  fail_event=true;assert(service.Initialize(pid)==7&&!live_events);fail_event=false;
  fail_initialize=true;assert(service.Initialize(pid)==9&&live_events==1);fail_initialize=false;
  assert(service.Finalize()==0&&!live_events);
  assert(service.Initialize(pid)==0&&service.AttachStateChangeEvent({&handle})==0&&handle==17);
  while(!signals)std::this_thread::yield();
 }
 assert(!live_events);
 for(int i=0;i<20;i++){
  ICommunicationService service;assert(service.Initialize(pid)==0);
  std::thread attach([&]{for(int j=0;j<100;j++){int h=-1;auto rc=service.AttachStateChangeEvent({&h});assert(rc!=0||h==17);}});
  assert(service.Finalize()==0);attach.join();assert(!live_events);
  assert(service.Finalize()==0&&service.AttachStateChangeEvent({&handle})!=0);
 }
 puts("PASS actual LDN event API: early failures, callbacks during finalization, repeated finalize, invalid attach and destructor ordering");
 // Check setup in either order and continue on the same service object.
 for(bool host:{true,false}){
  ICommunicationService service;
  assert(service.SetProtocol(1)==0);
  assert((host?service.OpenAccessPoint():service.OpenStation())!=0);
  assert(service.Initialize(pid)==0);
  for(u32 protocol:{0u,1u,3u,0xffffffffu})assert(service.SetProtocol(protocol)==0);
  assert((host?service.OpenAccessPoint():service.OpenStation())==0);
 }
 puts("PASS game-facing LDN command 106 before initialization, hosting, and joining");
 using namespace ams::mitm::ldn;
 for(s32 sdk=0;sdk<=4;++sdk){
  ICommunicationService service,other;
  assert(service.SetOperationMode(1)!=0);
  assert(service.InitializeWithVersion(-1,pid)!=0&&service.lanDiscovery.getState()==CommState::None);
  assert(!service.InitializeWithVersion(sdk,pid));
  for(u32 value:{0u,1u}){
   assert(!service.SetWirelessControllerRestriction(value)&&service.radio.controller==value);
   assert(!service.SetWirelessAudioPolicy(value)&&service.radio.audio==value);
   assert(!service.SetOperationMode(value)&&service.radio.mode==value);
  }
  assert(service.SetWirelessAudioPolicy(2)&&service.SetWirelessControllerRestriction(2)&&service.SetOperationMode(2));
  assert(service.radio.controller&&service.radio.audio&&service.radio.mode);
  assert(!other.radio.controller&&!other.radio.audio&&!other.radio.mode);
  assert(!service.OpenStation());
  assert(service.SetWirelessControllerRestriction(0)&&service.SetWirelessAudioPolicy(0)&&service.SetOperationMode(0));
  service.lanDiscovery.state=CommState::Error;
  service.lanDiscovery.reason=DisconnectReason::SignalLost;
  u32 state=0;s16 reason=0;
  assert(!service.GetState({&state})&&state==u32(CommState::Error));
  assert(!service.GetDisconnectReason({&reason})&&reason==6);
  assert(!service.Finalize()&&!service.radio.controller&&!service.radio.audio&&!service.radio.mode);
  assert(!service.Initialize(pid)&&!service.GetState({&state})&&state==u32(CommState::Initialized));
  assert(!service.GetDisconnectReason({&reason})&&!reason);
 }
 puts("PASS versioned LDN setup, independent radio policies, signal loss and reinitialization");
 {
  ICommunicationService service;
  CreateNetworkConfig host{};ConnectNetworkData guest{};NetworkInfo info{};
  for(u32 version:{0u,1u,32767u}){
   host.networkConfig.localCommunicationVersion=version;
   assert(!service.CreateNetwork(host)&&service.lanDiscovery.wire_version==version);
   guest.localCommunicationVersion=version;
   for(u32 option:{0u,1u}){
    guest.option=option;
    assert(!service.Connect(guest,info)&&service.lanDiscovery.wire_version==version);
   }
  }
  const int calls=service.lanDiscovery.calls;
  for(u32 version:{32768u,65535u}){
   host.networkConfig.localCommunicationVersion=version;assert(service.CreateNetwork(host));
  }
  for(u32 version:{32768u,65535u,65537u,0xffffffffu}){
   guest.localCommunicationVersion=version;assert(service.Connect(guest,info));
  }
  guest.localCommunicationVersion=1;guest.option=2;assert(service.Connect(guest,info));
  assert(service.lanDiscovery.calls==calls);
 }
 puts("PASS LDN communication version bounds and ConnectOption before network side effects");
}
'''
code=code.replace('/* RADIO */',header[header.index('struct RadioPolicy {'):header.index('public:',header.index('struct RadioPolicy {'))])
code=code.replace('/* DESTRUCTOR */',extract.function(header,'~ICommunicationService()')).replace('/* COMMANDS */',commands)
code=code.replace('/* FUNCTIONS */','\n'.join(extract.function(source,signature) for signature in [
 'Result ICommunicationService::Initialize(', 'Result ICommunicationService::Finalize(',
 'Result ICommunicationService::InitializeWithVersion(', 'Result ICommunicationService::GetState(',
 'Result ICommunicationService::GetDisconnectReason(', 'Result ICommunicationService::CreateNetwork(',
 'Result ICommunicationService::Connect(', 'Result ICommunicationService::SetRadioPolicy(',
 'Result ICommunicationService::SetWirelessControllerRestriction(', 'Result ICommunicationService::SetWirelessAudioPolicy(',
 'Result ICommunicationService::SetOperationMode(',
 'Result ICommunicationService::AttachStateChangeEvent(', 'void ICommunicationService::onEventFired(',
 'Result ICommunicationService::SetProtocol(', 'Result ICommunicationService::OpenAccessPoint(',
 'Result ICommunicationService::OpenStation(']))
with tempfile.TemporaryDirectory(prefix='native-event-') as tmp:
 cpp=Path(tmp)/'test.cpp';cpp.write_text(code);binary=Path(tmp)/'test'
 (Path(tmp)/'stratosphere.hpp').write_text('namespace ams::sf { struct LargeData{}; struct PrefersPointerTransferMode{}; }\n')
 subprocess.run(shlex.split(os.environ.get('CXX','c++'))+['-std=c++17','-Wall','-Wextra','-Werror','-Wno-unused-parameter','-pthread',
                '-I'+tmp,'-I'+str(ROOT/'console/ldn_mitm/source'),str(cpp),'-o',str(binary)],check=True)
 subprocess.run([str(binary)],check=True,timeout=10)
