#!/usr/bin/env python3
"""Preserve flag-gated scan fields and pre-network advertising through actual LDN entrypoints."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--report', type=Path)
args = parser.parse_args()
spec = importlib.util.spec_from_file_location('slices', ROOT / 'app/tests/input_routing_test.py')
slices = importlib.util.module_from_spec(spec)
spec.loader.exec_module(slices)
native = ROOT / 'console/ldn_mitm/source'
source = (native / 'lan_discovery.cpp').read_text()
cache = (native / 'game_identity_cache.cpp').read_text()
relay = (native / 'lanywhere_relay.cpp').read_text()
header = (native / 'lanywhere_relay.hpp').read_text()
functions = '\n'.join(slices.function(source, signature) for signature in [
    'static bool MatchesScanFilter(', 'static bool RefreshPublicRoomCode(', 'Result LANDiscovery::resolveGameLcid(',
    'Result LANDiscovery::scan(', 'void LANDiscovery::onPublicGroup(', 'void LANDiscovery::leaveAutoRoom(',
    'Result LANDiscovery::createNetwork(', 'Result LANDiscovery::connect(', 'Result LANDiscovery::connectRoom(',
    'Result LANDiscovery::openAccessPoint(', 'Result LANDiscovery::setAdvertiseData(',
    'Result LANDiscovery::openStation(', 'Result LANDiscovery::closeStation(', 'Result LANDiscovery::disconnect(',
    'Result LANDiscovery::destroyNetwork(', 'void LANDiscovery::roomCloseStations(',
    'void LANDiscovery::onSyncNetwork(', 'void LANDiscovery::onNetworkInfoChanged(',
    'bool LANDiscovery::isNodeStateChanged(', 'Result LANDiscovery::setStationAcceptPolicy(',
    'Result LANDiscovery::initNetworkInfo(', 'void LANDiscovery::updateNodes(',
])
exact = '\n'.join(slices.function(cache, signature) for signature in [
    'bool ReadAt(', 'GameCacheResult GameIdentityCacheExactRecord(',
])
routes = []
for name in ('DiscoveryRoute', 'GameRoute', 'GroupSummaryV2'):
    start = header.index('struct ' + name + ' {')
    routes.append(header[start:header.index('};', start) + 2])
relay_functions = '\n'.join(slices.function(relay, signature) for signature in [
    'u16 le16(', 'u32 le32(', 'u64 le64(',
    'bool MakeMatchFilter(', 'bool MatchesFilter(', 'void AddCachedIdentity(',
])
template = Path(__file__).with_name('lcid_entry_harness.cpp.in').read_text().split('int main(){', 1)[0]
start = template.index('Result LANDiscovery::connectRoom(')
template = template[:start] + template[template.index('/* ACTUAL_ENTRIES */', start):]
template = template.replace('namespace ams::mitm::lanywhere {', '''
namespace ams::mitm::tcpstream {
struct GameSession {
 struct Owner { u64 process,program; } owner;
 u64 binding_id,transport_epoch,session_nonce;u32 self_ip,capabilities;u8 network_id[32];
};
struct Proxy{void BeginBinding(const GameSession&){}void EndBinding(u64){}};
Proxy& Global(){static Proxy proxy;return proxy;}
}
namespace ams::mitm::lanywhere {''')
template = template.replace('class LANDiscovery {public:', 'enum class DisconnectReason {None};\nclass LANDiscovery {public:')
template = template.replace('#include "node_lobby.h"', '#include "node_lobby.h"\n#include "lanplay_codec.hpp"\n#include "lanplay_direct.hpp"\n#include <functional>')
template = template.replace('std::memset(out,0x45,n);', 'static unsigned seed=1;std::memset(out,seed++,n);')
template = template.replace('enum class LANPacketType {Scan,Connect};', '''
enum class LANPacketType {Scan,Connect,SyncNetwork};
enum class NodeStatus {Disconnected,Connected};''')
template = template.replace('enum class LdnMsg {Scan};', 'enum class LdnMsg {Scan,Connect,Disconnect,Sync};')
template = template.replace('bool SendControl(u8,LdnMsg,const void*,size_t){++effects;return true;}', '''
static int disconnected=-1, notified=0;
static unsigned publications=0,syncs=0;
static unsigned waits=0;
static bool ordered=true;
bool WaitForRosterProcessing(u64 epoch) {
 assert(epoch==current.room_epoch && publications && syncs);
 ++waits;
 return ordered;
}
static bool publish_ok=true;
static int failed_guest=-1;
void Publish(const void*data,size_t size,u64,u64*epoch){
 assert(size==sizeof(published));
 std::memcpy(&published,data,size);++publications;
 *epoch=publish_ok&&current.discovery.node_id<2?current.room_epoch:0;
}
bool SendControl(u8 to,LdnMsg kind,const void*,size_t) {
 if(kind==LdnMsg::Disconnect){disconnected=to;++notified;}
 if(kind==LdnMsg::Sync){++syncs;return failed_guest!=to;}
 ++effects;return true;
}
bool DisconnectManualStation(const GameRoute&r,u8 host,u32 ip,bool confirmed){
 if((!confirmed&&!GameRouteStillCurrent(r))||!r.room_token||r.room_token!=current.room_token||ip!=0x0a0d0001)return false;
 return SendControl(host,LdnMsg::Disconnect,nullptr,0);
}
bool MatchJoinPending(const MatchJoinAttempt&){return true;}
bool CaptureTcpTransport(u64*,u32*,u32*){return false;}
int MemberOfIp(u32 ip){return ip==0x0a0d0001?3:ip==0x0a0d0002?4:-1;}
static u32 fixture_ip=0xc0a80102;static bool fail_connect_send=false;
static ldn::NodeInfo lastGuest{};
bool SendControl(u8 to,LdnMsg kind,const void*data,size_t bytes,const MatchJoinAttempt*){
 if(kind==LdnMsg::Connect&&fail_connect_send)return false;
 if(kind==LdnMsg::Connect&&bytes==sizeof(lastGuest))std::memcpy(&lastGuest,data,bytes);
 return SendControl(to,kind,data,bytes);
}''')
template = template.replace('#include "ldn_types.hpp"', '#include "ldn_types.hpp"\n#include "station_filter.hpp"\n#include "room_admission.hpp"')
template = template.replace('n->ipv4Address=0xc0a80102;', 'n->ipv4Address=lanywhere::fixture_ip;')
template = template.replace('Result initNetworkInfo(){networkInfo={};return 0;}', 'Result initNetworkInfo();')
template = template.replace(' Result resolveGameLcid(', '''
 StationFilter acceptFilter{};
 std::mutex tcpBindingLock;u8 tcpNetworkId[32]{};
 u64 tcpBindingId=1,tcpSessionNonce=0,tcpTransportEpoch=0;
 u32 tcpSelfIp=0;
 Result getFakeMac(MacAddress*mac){*mac={};mac->raw[0]=2;return 0;}
 struct Station {
  int member=-1;
  NodeStatus getStatus()const{return member<0?NodeStatus::Disconnected:NodeStatus::Connected;}
  void overrideInfo(){}
  int sendPacket(LANPacketType,const void*,size_t){return 0;}
 };
 std::array<Station,7>stations{};
 void roomCloseStations();void resetStations(){stations={};}
 Result openStation();Result closeStation();Result disconnect();Result destroyNetwork();
 void onSyncNetwork(NetworkInfo*);void onNetworkInfoChanged(bool contentChanged=false);
 std::array<NodeLatestUpdate,8>nodeChanges{};std::array<u8,8>nodeLastStates{};
 unsigned events=0;
 std::function<void()>lanEvent=[this]{++events;};
 void refreshTcpBinding(){}bool isNodeStateChanged();
 Result setStationAcceptPolicy(u8);
 NetworkId publishedNetwork{};u64 publishedEpoch=0,publishedAtMs=0;
 DisconnectReason disconnect_reason=DisconnectReason::None;
 Result openAccessPoint();Result setAdvertiseData(const u8*,uint16_t);
 Result resolveGameLcid(''')
template = template.replace('void updateNodes(){published=networkInfo;}', 'void updateNodes(bool changed=false,bool newGuest=false);')
template = template.replace('constexpr int ModuleID=0xfd,LdnModuleId=0xcb;', '''
constexpr int ModuleID=0xfd,LdnModuleId=0xcb,LdnAcceptPolicy_AlwaysAccept=0;
int ResultSuccess(){return 0;}
namespace sf{int ResultNotSupported(){return 1;}}''')
direct = slices.function((native / 'lanplay_direct.cpp').read_text(), 'bool MatchesScan(')
template += '\nnamespace ams::mitm::lanplay { struct DirectFilter { bool scan_has_selection=false,scan_has_filter=true;NodeRoomLocator scan_selection{};uint8_t scan_filter[96]{};'+direct+'}; }\n'
harness = template + r'''
// Construct a valid admitted roster, keeping the host in slot zero and allowing
// the guest to occupy a non-contiguous slot after another guest has left.
NetworkInfo admit(NetworkInfo info, u32 guest=0xc0a80102) {
 info.ldn.nodeCountMax=8;info.ldn.nodeCount=2;info.ldn.nodes[0].isConnected=1;
 info.ldn.nodes[4].isConnected=1;info.ldn.nodes[4].nodeId=4;info.ldn.nodes[4].ipv4Address=guest;
 return info;
}
int main(int argc,char**argv){
 assert(argc==2);
 constexpr u64 program=0x01008f6008c5e000ULL,lcid=0x0100a3d008c5c000ULL;
 const auto record=make_record(program,lcid);
 if(!std::strcmp(argv[1],"scan")){
  unsigned cases=0;
  // Every supported combination with SSID disabled must ignore all SSID bytes.
  // Cover self relay, original community, direct LAN Play and physical fallback.
  for(const char *provider:{"self","lanywhere-public","lanplay-cn-jax","physical"}){
   for(u32 flags=0;flags<=0x27;flags++){
    if(flags&~0x27u)continue;
    reset(!std::strcmp(provider,"physical")?"self":provider);encode({record});
    if(!std::strcmp(provider,"physical"))lanywhere::current.discovery.public_enabled=false;
    LANDiscovery game;game.hostProgramId=program;game.state=CommState::Station;
    ScanFilter filter;std::memset(&filter,0xa5,sizeof(filter));
    filter.flag=flags;filter.networkId.intentId.localCommunicationId=lcid;filter.networkType=2;
    filter.ssid.length=255;
    have_offer=true;offered.networkId=filter.networkId;offered.common.networkType=2;
    offered.common.ssid="ordinary-room";offered.ldn.nodeCount=1;
    NetworkInfo result[8]{};u16 count=8;
    const auto rc=game.scan(result,&count,filter);
    if(rc||count!=1){std::printf("FAIL unused SSID provider=%s flags=%u result=%d count=%u network_calls=%d\n",provider,flags,rc,count,page_calls+physical_calls);return 1;}
    assert(result[0].networkId.intentId.localCommunicationId==lcid);
    assert(page_calls+physical_calls==1);++cases;
   }
  }
  // Enabling SSID validation still rejects invalid lengths before discovery.
  for(u8 length:{u8(33),u8(255)}){
   reset();encode({record});LANDiscovery game;game.hostProgramId=program;
   ScanFilter filter{};filter.flag=ScanFilterFlag_Ssid;filter.ssid.length=length;
   NetworkInfo result[8]{};u16 count=8;
   assert(game.scan(result,&count,filter)!=0&&count==0&&!effects);
  }
  std::printf("PASS %u flag-gated scan cases and active SSID validation\n",cases);
 }else if(!std::strcmp(argv[1],"network")){
  for(u32 mask:{u32(0),u32(1),u32(2),u32(3),u32(255),u32(0x80000000),u32(0xffffffff)}){
   for(u8 kind:{u8(1),u8(2)}){
    ScanFilter filter{};filter.flag=ScanFilterFlag_LocalCommunicationId|ScanFilterFlag_NetworkType;
    filter.networkId.intentId.localCommunicationId=lcid;filter.networkType=mask;
    filter.ssid.length=255;
    NetworkInfo info{};info.networkId=filter.networkId;info.common.networkType=kind;
    u8 encoded[96]{};assert(lanywhere::MakeMatchFilter(filter,encoded));
    encoded[42]=255; // Disabled SSID bytes are irrelevant in both wire matchers.
    lanplay::DirectFilter direct;std::memcpy(direct.scan_filter,encoded,sizeof(encoded));
    const bool expected=(mask&kind)!=0;
    const bool public_match=MatchesScanFilter(filter,info);
    const bool reservation_match=lanywhere::MatchesFilter(info,encoded);
    const bool direct_match=direct.MatchesScan(reinterpret_cast<const u8*>(&info),0,NodeFlavorStandard);
    if(public_match!=expected||reservation_match!=expected||direct_match!=expected){
     std::printf("FAIL network mask=%u kind=%u expected=%d public=%d reserved=%d direct=%d\n",mask,kind,expected,public_match,reservation_match,direct_match);return 1;
    }
   }
  }
  ScanFilter filter{};filter.flag=ScanFilterFlag_LocalCommunicationId|ScanFilterFlag_Ssid;
  filter.networkId.intentId.localCommunicationId=lcid;filter.ssid.length=33;
  u8 encoded[96]{};assert(!lanywhere::MakeMatchFilter(filter,encoded));
  filter.ssid.length=32;std::memset(filter.ssid.raw,'x',32);assert(lanywhere::MakeMatchFilter(filter,encoded));
  NetworkInfo info{};info.networkId=filter.networkId;info.common.ssid=filter.ssid;
  assert(lanywhere::MatchesFilter(info,encoded));
  encoded[42]=33;info.common.ssid.length=33;
  assert(!lanywhere::MatchesFilter(info,encoded));
  puts("PASS mask intersections in public/reserved/direct filters and active SSID bounds");
 }else if(!std::strcmp(argv[1],"sync")){
  reset();encode({record});
  LANDiscovery guest;guest.state=CommState::Station;
  NetworkInfo info{};
  info.ldn.nodes[0].isConnected=info.ldn.nodes[1].isConnected=1;
  info.ldn.nodes[1].ipv4Address=0xa0d0001;
  guest.onSyncNetwork(&info);guest.nodeChanges={};const auto before=guest.events;
  info.ldn.advertiseDataSize=132;info.ldn.advertiseData[131]=0x1d;
  guest.onSyncNetwork(&info);
  if(guest.events!=before+1){puts("FAIL advertisement changed but station was not notified");return 1;}
  guest.onSyncNetwork(&info);assert(guest.events==before+1);
  info.ldn.stationAcceptPolicy=LdnAcceptPolicy_AlwaysReject;
  guest.onSyncNetwork(&info);assert(guest.events==before+2);
  assert(!guest.nodeChanges[0].stateChange&&!guest.nodeChanges[1].stateChange);
  ++info.ldn.nodes[1].ipv4Address;guest.onSyncNetwork(&info);
  assert(guest.events==before+3&&guest.nodeChanges[1].stateChange==NodeStateChange_DisconnectAndConnect);
  guest.nodeChanges={};info.ldn.nodes[1].macAddress.raw[5]=0xab;guest.onSyncNetwork(&info);
  assert(guest.events==before+4&&guest.nodeChanges[1].stateChange==NodeStateChange_DisconnectAndConnect);
  LANDiscovery host;host.state=CommState::AccessPointCreated;
  assert(!host.setAdvertiseData(info.ldn.advertiseData,132)&&host.events==1);
  assert(!host.setAdvertiseData(info.ldn.advertiseData,132)&&host.events==1);
  assert(!host.setStationAcceptPolicy(LdnAcceptPolicy_AlwaysReject)&&host.events==2);
  assert(!host.setStationAcceptPolicy(LdnAcceptPolicy_AlwaysReject)&&host.events==2);
  MacAddress peer{};peer.raw[5]=2;
  assert(host.acceptFilter.add(peer));
  assert(!host.destroyNetwork()&&!host.acceptFilter.allows(StationFilter::AllowListed,peer));
  assert(host.acceptFilter.add(peer));
  assert(!host.openAccessPoint()&&!host.acceptFilter.allows(StationFilter::AllowListed,peer));
  puts("PASS same-size party notifications, slot replacement and duplicate suppression");
 }else if(!std::strcmp(argv[1],"refresh")){
  for(int n:{2,3,4,8}){
   reset("self",true);
   LANDiscovery host;host.state=CommState::AccessPointCreated;
   host.autoRoom=host.onlineGame=true;host.ownedGameRoute=lanywhere::current;
   host.networkInfo.networkId.sessionId.low=33;
   for(int i=1;i<n;i++)host.stations[i-1].member=i;
   u8 data[132]={1,2,3};
   auto refresh=[&]{assert(!host.setAdvertiseData(data,sizeof(data)));};
   auto& publications=lanywhere::publications;auto& syncs=lanywhere::syncs;
   publications=syncs=0;
   // 60 identical updates in a second used to exceed the control budget
   // even in a two-player game. Real content changes remain immediate.
   for(unsigned frame=0;frame<60;++frame){ams::os::now_ms=1000+frame*1000/60;refresh();}
   assert(publications==8&&syncs==8u*(n-1)&&host.events==1);
   publications=syncs=0;
   ++data[131];refresh();assert(publications==1&&host.events==2);
   ams::os::now_ms+=124;refresh();assert(publications==1);
   ++ams::os::now_ms;refresh();assert(publications==2);
   // Failures never silence the next repeat or another guest's SYNC.
   lanywhere::publish_ok=false;++data[0];refresh();refresh();assert(publications==4);
   lanywhere::publish_ok=true;refresh();refresh();assert(publications==5);
   lanywhere::failed_guest=1;++data[0];refresh();refresh();assert(publications==7);
   lanywhere::failed_guest=-1;refresh();refresh();assert(publications==8&&syncs==8u*(n-1));
   ++lanywhere::current.room_epoch;refresh();refresh();assert(publications==9);
   ++host.networkInfo.networkId.sessionId.low;refresh();refresh();assert(publications==10);
   assert(!host.setStationAcceptPolicy(LdnAcceptPolicy_AlwaysReject)&&publications==11);
   // Departure and re-admission call updateNodes even with identical data.
   syncs=0;host.stations[0].member=-1;host.updateNodes();
   assert(publications==12&&syncs==unsigned(n-2));
   host.stations[0].member=1;host.updateNodes();host.updateNodes();
   assert(publications==14&&syncs==unsigned(n-2+2*(n-1)));
   host.autoRoom=false;syncs=0;refresh();refresh();
   assert(publications==14&&syncs==2u*(n-1));
   lanywhere::current.discovery.node_id=2;host.autoRoom=true;refresh();refresh();
   assert(publications==16);
  }
  puts("PASS repeated 132-byte advertisements, 2/3/4/8 players, retries, roster changes, policy, resume, manual and direct");
 }else if(!std::strcmp(argv[1],"ssid")){
  reset();encode({record});LANDiscovery game;game.hostProgramId=program;
  SecurityConfig sec{};UserConfig user{};NetworkConfig config{};
  config.intentId.localCommunicationId=lcid;config.nodeCountMax=2;config.localCommunicationVersion=21;
  config.intentId.sceneId=4;
  assert(!game.createNetwork(&sec,&user,&config));
  NetworkInfo first=published;
  assert(first.common.ssid.length==32 && first.common.ssid.raw[32]==0);
  ScanFilter filter{};filter.flag=ScanFilterFlag_IntentId|ScanFilterFlag_Ssid;
  filter.networkId=first.networkId;filter.ssid=first.common.ssid;
  const u8 ad[132]={1,2,3};
  assert(!game.setAdvertiseData(ad,sizeof(ad))&&MatchesScanFilter(filter,published));
  assert(!game.destroyNetwork()&&!game.createNetwork(&sec,&user,&config));
  assert(!(first.networkId.sessionId==published.networkId.sessionId));
  if(MatchesScanFilter(filter,published)){puts("FAIL an SSID-specific search returned a different session");return 1;}
  filter.ssid=published.common.ssid;
  assert(MatchesScanFilter(filter,published));
  puts("PASS repeated pairing creates fresh SSIDs, with a stable SSID across live advertisement changes");
 }else if(!std::strcmp(argv[1],"station")){
  StationFilter filter;
  for(unsigned attempt=0;attempt<3;++attempt){
   reset("lanplay-cn-jax",true);encode({record});LANDiscovery game;game.hostProgramId=program;
   game.state=CommState::Station;game.autoRoom=true;
   lanywhere::current.discovery.node_id=2;
   lanywhere::current.room_epoch=100+attempt;
   UserConfig user{};NetworkInfo info{};
   info.networkId.intentId.localCommunicationId=lcid;
   info.common.bssid.raw[2]=attempt==2?0x39:0x21;
   info.ldn.nodes[0].ipv4Address=0x0a0d0001;info.ldn.nodes[0].localCommunicationVersion=7;
   physical_step=[&]{auto roster=admit(info);game.onSyncNetwork(&roster);};
   assert(!game.connectRoom(&info,&user,7));physical_step={};
   const auto address=lanywhere::lastGuest.macAddress;
   assert(address.raw[2]==info.common.bssid.raw[2]);
   if(!attempt)assert(filter.add(address));
   assert(filter.allows(StationFilter::AllowListed,address)==(attempt!=2));
   assert(filter.allows(StationFilter::DenyListed,address)==(attempt==2));
  }
  puts("PASS direct station address is stable across attempts and scoped to its host");
 }else if(!std::strcmp(argv[1],"admission")){
  for(auto provider:{"self","lanplay-cn-jax"})for(int bad=0;bad<9;++bad)for(bool follows:{false,true}){
   reset(provider,true);encode({record});LANDiscovery game;game.hostProgramId=program;
   game.state=CommState::Station;NetworkInfo scanned{};scanned.networkId.intentId.localCommunicationId=lcid;
   scanned.ldn.nodeCountMax=8;scanned.ldn.nodeCount=1;scanned.ldn.nodes[0].isConnected=1;
   scanned.ldn.nodes[0].ipv4Address=0x0a0d0001;scanned.ldn.nodes[0].localCommunicationVersion=7;
   UserConfig user{};int ticks=0;bool premature=false;const int before=lanywhere::notified;
   physical_step=[&]{
    ++ticks;
    if(ticks==1){
     auto roster=bad==0?scanned:admit(scanned);
     if(bad==1)++roster.ldn.nodes[4].ipv4Address; // another guest was admitted first
     if(bad==2)roster.ldn.nodes[4].isConnected=0;
     if(bad==3)roster.ldn.nodes[0].isConnected=0;
     if(bad==4)roster.ldn.nodeCount=1; // inconsistent count
     if(bad==5)++roster.networkId.sessionId.low;
     if(bad==6)++roster.common.bssid.raw[0];
     if(bad==7)++roster.ldn.nodes[0].ipv4Address;
     if(bad==8)++roster.ldn.nodes[0].localCommunicationVersion;
     game.onSyncNetwork(&roster);
     premature=game.state!=CommState::Station||game.events!=0;
    }
    if(ticks==2&&follows){auto roster=admit(scanned);game.onSyncNetwork(&roster);}
   };
   const auto rc=game.connect(&scanned,&user,7);physical_step={};
   if(premature||(!rc)!=follows||ticks!=(follows?2:30)){
    std::printf("FAIL relay admission: kind=%d later=%d ticks=%d rc=%d premature=%d\n",bad,follows,ticks,rc,premature);return 1;
   }
   assert((game.state==CommState::StationConnected)==follows && bool(game.stationAdmission.guestIp)==follows);
   assert(lanywhere::notified==before+(follows?0:1)&&lanywhere::InRoom());
  }
  puts("PASS 36 room-join cases: only the local connected slot admits; stale and intermediate rosters cannot end the wait");
 }else if(!std::strcmp(argv[1],"retry")){
  for(int failure=0;failure<3;++failure){
   reset("self",true);encode({record});LANDiscovery game;game.hostProgramId=program;
   game.state=CommState::Station;UserConfig user{};NetworkInfo old{};
   lanywhere::fixture_ip=0xc0a80102;old.networkId.intentId.localCommunicationId=lcid;
   old.networkId.sessionId.low=17;old.ldn.nodeCountMax=8;old.ldn.nodeCount=1;
   old.ldn.nodes[0].isConnected=1;old.ldn.nodes[0].ipv4Address=0x0a0d0001;
   old.ldn.nodes[0].localCommunicationVersion=7;
   int ticks=0;physical_step=[&]{
    ++ticks;game.onSyncNetwork(&old);
    if(failure==1)game.hostMember=-1; // worker processed host's explicit rejection
   };
   lanywhere::fail_connect_send=failure==2;
   assert(game.connect(&old,&user,7)!=0);physical_step={};lanywhere::fail_connect_send=false;
   assert(ticks==(failure==2?0:failure==1?1:30)&&game.state==CommState::Station);
   assert(!game.stationAdmission.guestIp&&!game.onlineGame&&game.hostMember==-1);
   lanywhere::current.room_epoch++;lanywhere::current.room_token++;
   lanywhere::fixture_ip=0xc0a80103;NetworkInfo next=old;
   next.networkId.sessionId.low++;next.ldn.nodes[0].ipv4Address=0x0a0d0002;
   ticks=0;physical_step=[&]{
    ++ticks;
    auto roster=ticks==1?admit(old):admit(next,ticks==2?0xc0a80102:lanywhere::fixture_ip);
    game.onSyncNetwork(&roster);game.onSyncNetwork(&roster); // duplicate both old and current updates
    if(ticks<=2)assert(game.state==CommState::Station&&!game.events);
   };
   assert(game.connect(&next,&user,7)==0&&ticks==3);physical_step={};
   assert(game.stationAdmission.guestIp&&game.hostMember==4&&game.state==CommState::StationConnected);
   assert(!game.disconnect()&&game.state==CommState::Station&&game.hostMember==-1&&!game.stationAdmission.guestIp);
   assert(!game.closeStation()&&!game.openStation()&&!game.stationAdmission.guestIp);
  }
  puts("PASS same service retries after timeout, rejection and send failure; old session/guest and duplicates are not admission");
 }else if(!std::strcmp(argv[1],"timeout")){
  for(int kind=0;kind<10;kind++){
   reset("self",true);encode({record});LANDiscovery game;game.hostProgramId=program;
   game.state=CommState::Station;game.autoRoom=kind==3;
   NetworkInfo info{};info.networkId.intentId.localCommunicationId=lcid;
   info.ldn.nodes[0].ipv4Address=0x0a0d0001;info.ldn.nodes[0].localCommunicationVersion=7;
   UserConfig user{};int ticks=0;const auto before=lanywhere::notified;
   physical_step=[&]{
    if(++ticks!=1)return;
    if(kind==1)++lanywhere::current.room_token;
    if(kind==2)game.hostMember=-1; // explicit rejection or host left
    if(kind==4)++lanywhere::current.room_epoch;
    if(kind>=5){auto roster=admit(info);game.onSyncNetwork(&roster);}
   };
   auto rc=game.connectRoom(&info,&user,7);physical_step={};
   if(kind>=5){
    assert(!rc&&game.state==CommState::StationConnected&&ticks==1);
    if(kind>=6)lanywhere::current.room_epoch+=2; // new socket after RESUME
    if(kind>=8)++lanywhere::current.room_token; // different private party
    if(kind==7||kind==9)assert(!game.disconnect());
    assert(!game.closeStation()&&lanywhere::notified==before+(kind<8?1:0));
   }else{
    assert(rc&&game.hostMember==-1&&!game.onlineGame&&ticks==(kind==2?1:30));
    assert(lanywhere::notified==before+(kind==0?1:0));
   }
   assert(!leaves&&lanywhere::InRoom());
  }
  puts("PASS manual timeouts require the original stream, confirmed guests can leave after same-lease RESUME");
 }else if(!std::strcmp(argv[1],"turns")){
  // A paired guest can immediately become a host, using the same service object.
  // Preserve the private relay room, but retire its old game session.
  reset("self",true);encode({record});LANDiscovery game;game.hostProgramId=program;
  game.state=CommState::Initialized;
  assert(!game.openStation()); game.onlineGame=true;game.hostMember=3;
  game.ownedGameRoute=lanywhere::current;
  NetworkInfo other{};other.networkId.intentId.localCommunicationId=lcid;
  other.ldn.nodes[0].ipv4Address=0x0a0d0001;
  other.ldn.advertiseDataSize=132;std::memset(other.ldn.advertiseData,0xca,132);
  other.ldn.nodes[1].ipv4Address=0xa0d0001;
  std::strcpy(other.ldn.nodes[1].userName,"Previous peer");
  other=admit(other);game.onSyncNetwork(&other);
  assert(game.state==CommState::StationConnected);
  assert(!game.closeStation());assert(!game.openAccessPoint());
  SecurityConfig sec{};UserConfig user{};NetworkConfig config{};
  config.intentId.localCommunicationId=lcid;config.nodeCountMax=2;config.localCommunicationVersion=1;
  assert(!game.createNetwork(&sec,&user,&config));
  // Manual rooms keep the local roster and have no public PUBLISH.
  const auto& published=game.networkInfo;
  if(published.ldn.advertiseDataSize || published.ldn.nodes[1].ipv4Address ||
      published.ldn.nodes[1].userName[0] || game.hostMember!=-1 || lanywhere::notified!=1 ||
      lanywhere::disconnected!=3 || !lanywhere::InRoom() || leaves) {
   std::printf("FAIL role change: old data=%u peer=%s host=%d disconnects=%d\n",
    published.ldn.advertiseDataSize,published.ldn.nodes[1].userName,game.hostMember,lanywhere::notified);
   return 1;
  }
  game.networkInfo.ldn.nodes[1]=other.ldn.nodes[1];
  assert(!game.destroyNetwork());
  const u8 next[]={0xca,0xfe};
  assert(!game.setAdvertiseData(next,sizeof(next)));
  assert(!game.createNetwork(&sec,&user,&config));
  assert(published.ldn.advertiseDataSize==sizeof(next)&&!std::memcmp(published.ldn.advertiseData,next,sizeof(next)));
  assert(!published.ldn.nodes[1].ipv4Address&&!published.ldn.nodes[1].userName[0]);
  assert(lanywhere::notified==1);
  puts("PASS guest to host handoff preserves the party, clears peer data and retires the previous slot");
 }else if(!std::strcmp(argv[1],"publish-order")){
  reset("self",true);
  LANDiscovery host;
  host.state=CommState::AccessPointCreated;
  host.autoRoom=host.onlineGame=true;
  host.stations[0].member=1;
  host.lanEvent=[] { assert(lanywhere::waits==1); };
  host.updateNodes(true,true);
  assert(host.publishedEpoch==lanywhere::current.room_epoch && lanywhere::waits==1);
  host.updateNodes(true);
  assert(lanywhere::waits==1);
  host.lanEvent={};
  lanywhere::ordered=false;
  host.updateNodes(false,true);
  assert(!host.publishedEpoch && lanywhere::waits==2);
  lanywhere::failed_guest=1;
  host.updateNodes(false,true);
  assert(!host.publishedEpoch && lanywhere::waits==2);
  lanywhere::current.discovery.node_id=2;
  lanywhere::failed_guest=-1;
  host.updateNodes(false,true);
  assert(lanywhere::waits==2);
  puts("PASS new guest notification follows roster processing, with immediate retry on failure and no direct wait");
 }else if(!std::strcmp(argv[1],"late-join")){
  for (bool direct : {false,true}) {
   for (int replyAt : {1,29,31,36,40,43,0}) {
    reset(direct ? "lanplay-cn-jax" : "self",true);
    encode({record});
    lanywhere::current.discovery.node_id=direct ? 2 : 0;
    LANDiscovery game;
    game.hostProgramId=program;
    game.state=CommState::Station;
    NetworkInfo scanned{};
    scanned.networkId.intentId.localCommunicationId=lcid;
    scanned.ldn.nodes[0].ipv4Address=0x0a0d0001;
    scanned.ldn.nodes[0].localCommunicationVersion=7;
    auto roster=admit(scanned);
    UserConfig user{};
    int ticks=0;
    physical_step=[&] { if (++ticks==replyAt) game.onSyncNetwork(&roster); };
    const auto result=game.connectRoom(&scanned,&user,7);
    physical_step={};
    const int limit=direct ? 42 : 30;
    const bool expected=replyAt && replyAt<=limit;
    assert((result==0)==expected && ticks==(expected ? replyAt : limit));
   }
  }
  puts("PASS direct station waits through the last LAN Play JOIN reply and still ends on timeout");
 }else if(!std::strcmp(argv[1],"late-roster")){
  for (const char *provider : {"self","lanywhere-public","lanplay-cn-jax"}) {
   for (bool early : {false,true}) {
    reset(provider,true);
    encode({record});
    LANDiscovery game;
    game.hostProgramId=program;
    game.state=CommState::Station;
    NetworkInfo scanned{};
    scanned.networkId.intentId.localCommunicationId=lcid;
    scanned.networkId.sessionId.low=25;
    scanned.ldn.nodeCountMax=8;
    scanned.ldn.nodeCount=1;
    scanned.ldn.nodes[0].isConnected=1;
    scanned.ldn.nodes[0].ipv4Address=0x0a0d0001;
    scanned.ldn.nodes[0].localCommunicationVersion=7;
    auto roster=admit(scanned);
    const auto late=[&] {
     const auto before=game.events;
     game.onSyncNetwork(&scanned);
     auto other=roster;
     ++other.ldn.nodes[4].ipv4Address;
     game.onSyncNetwork(&other);
     other=roster;
     ++other.common.bssid.raw[5];
     game.onSyncNetwork(&other);
     other=roster;
     ++other.ldn.nodes[0].localCommunicationVersion;
     game.onSyncNetwork(&other);
     assert(game.events==before && !std::memcmp(&game.networkInfo,&roster,sizeof(roster)));
    };
    UserConfig user{};
    physical_step=[&] { game.onSyncNetwork(&roster); if (early) late(); };
    assert(!game.connect(&scanned,&user,7));
    physical_step={};
    if (!early) late();
    const auto before=game.events;
    roster.ldn.nodes[2]=roster.ldn.nodes[4];
    roster.ldn.nodes[2].nodeId=2;
    roster.ldn.nodes[4]={};
    roster.ldn.advertiseData[0]=82;
    roster.ldn.stationAcceptPolicy=LdnAcceptPolicy_AlwaysReject;
    game.onSyncNetwork(&roster);
    assert(game.events==before+1 && !std::memcmp(&game.networkInfo,&roster,sizeof(roster)));
    assert(!game.disconnect() && game.state==CommState::Station);
   }
  }
  puts("PASS late rosters cannot evict the local station before or after connect; legitimate slot moves and policy updates work");
 }else if(!std::strcmp(argv[1],"handoff")){
  constexpr u64 splatoon=0x0100c2500fc20000ULL;
  enum Scenario { Fresh, Reinitialized, SecondScan, DefaultId, ReservedBytes, FreshAfterCancel, FreshAfterReopen,
                  NewPid, NewTitle, StaleAfterReopen, PhysicalFallback,
                  NewScene, NewSession, ChangedHost, ChangedBssid, ChangedVersion, NewRoute,
                  NewSelection, Expired, Gone, DifferentRoom, NowFull, Denied, QuickStarted, NoOwner, NotReturned };
  unsigned cases=0;
  for (int capacity : {4,8}) for (const char *provider : {"self","lanywhere-public","lanplay-cn-jax"}) {
   for (auto variant : {Fresh, Reinitialized, SecondScan, DefaultId, ReservedBytes, FreshAfterCancel, FreshAfterReopen,
       NewPid, NewTitle, StaleAfterReopen, PhysicalFallback,
       NewScene, NewSession, ChangedHost, ChangedBssid, ChangedVersion, NewRoute, NewSelection,
       Expired, Gone, DifferentRoom, NowFull, Denied, QuickStarted, NoOwner, NotReturned}) {
    const bool direct=!std::strcmp(provider,"lanplay-cn-jax");
    if ((variant==DefaultId || variant==FreshAfterCancel || variant==QuickStarted) &&
        std::strcmp(provider,"self")) continue;
    reset(provider);
    encode({make_record(splatoon,splatoon)});
    auto &route=lanywhere::current.discovery;
    route.node_id=direct ? 2 : 0;
    route.gameplay_generation=7;
    lanywhere::offer_code="ABCDEF";
    ams::os::now_ms=5000;
    auto scanner=std::make_unique<LANDiscovery>();
    scanner->hostProgramId=splatoon;
    scanner->callerProcessId=variant==NoOwner ? 0 : ++cases+100;
    ScanFilter filter{};
    filter.flag=ScanFilterFlag_IntentId;
    filter.networkId.intentId.localCommunicationId=splatoon;
    filter.networkId.intentId.sceneId=5;
    offered.networkId=filter.networkId;
    offered.networkId.sessionId.low=900;
    offered.common.bssid.raw[5]=9;
    offered.ldn.nodeCount=1;
    offered.ldn.nodeCountMax=capacity;
    offered.ldn.nodes[0].isConnected=1;
    offered.ldn.nodes[0].ipv4Address=0x0a0d0001;
    offered.ldn.nodes[0].localCommunicationVersion=3;
    have_offer=true;
    NetworkInfo picked=offered;
    u16 count=variant==NotReturned ? 0 : 1;
    assert(!scanner->scan(&picked,&count,filter) && count==(variant==NotReturned ? 0 : 1));
    LANDiscovery station;
    station.hostProgramId=splatoon;
    station.callerProcessId=scanner->callerProcessId;
    station.state=CommState::Station;
    if (variant==FreshAfterCancel) {
     quick=true;
     NetworkInfo unused{};
     assert(!station.scan(&unused,&count,filter) && !count);
     quick=false;
     UserConfig cancelledUser{};
     assert(station.connect(&picked,&cancelledUser,3)!=0 && !seen_join);
     count=1;
     assert(!scanner->scan(&picked,&count,filter) && count==1);
    }
    if (variant==FreshAfterReopen || variant==StaleAfterReopen) {
     NetworkInfo old{};
     assert(!station.scan(&old,&count,filter) && count==1);
     ++offered.networkId.sessionId.low;
     lanywhere::offer_code="JKL234";
     assert(!scanner->scan(&picked,&count,filter) && count==1);
     if (variant==StaleAfterReopen) picked=old;
    }
    if (variant==Reinitialized) scanner.reset();
    if (variant==SecondScan) {
     NetworkInfo unused{};
     ++filter.networkId.intentId.sceneId;
     assert(!station.scan(&unused,&count,filter) && !count);
    }
    if (variant==DefaultId) picked.networkId.intentId.localCommunicationId=UINT64_MAX;
    if (variant==ReservedBytes) picked.networkId.intentId._unk2[1]=1;
    if (variant==NewPid) ++station.callerProcessId;
    if (variant==NewTitle) ++station.hostProgramId;
    if (variant==NewScene) ++picked.networkId.intentId.sceneId;
    if (variant==NewSession) ++picked.networkId.sessionId.low;
    if (variant==ChangedHost) ++picked.ldn.nodes[0].ipv4Address;
    if (variant==ChangedBssid) ++picked.common.bssid.raw[1];
    if (variant==ChangedVersion) ++picked.ldn.nodes[0].localCommunicationVersion;
    if (variant==NewRoute) ++route.gameplay_generation;
    if (variant==PhysicalFallback) route.public_enabled=false;
    if (variant==NewSelection) ++route.selection_epoch;
    if (variant==Expired) ams::os::now_ms+=180001;
    if (variant==Gone) have_offer=false;
    if (variant==DifferentRoom) ++offered.networkId.sessionId.low;
    if (variant==NowFull) offered.ldn.nodeCount=capacity;
    if (variant==Denied) offered.ldn.stationAcceptPolicy=1;
    const int before=page_calls;
    UserConfig user{};
    lanywhere::quick_during_lookup=variant==QuickStarted;
    physical_step=[&]{auto roster=admit(offered);station.onSyncNetwork(&roster);};
    auto rc=station.connect(&picked,&user,3);
    physical_step={};
    const bool expected=variant<=FreshAfterReopen;
    if (variant==QuickStarted) assert(quick);
    lanywhere::quick_during_lookup=false;
    assert(!physical_connects);
    assert((!rc)==expected && (seen_join!=0)==expected);
    if (expected) {
     assert(page_calls==before+1 && lanywhere::last_filter==ScanFilterFlag_NetworkId);
     assert(station.state==CommState::StationConnected && station.networkInfo.ldn.nodeCount==2);
    } else if (variant<Gone || variant==NoOwner || variant==NotReturned) {
     assert(page_calls==before);
    }
   }
  }
  puts("PASS scan to new LDN service: same caller and fresh public room only, four and eight slots");
 }else if(!std::strcmp(argv[1],"selection")){
  constexpr u64 splatoon = 0x0100c2500fc20000ULL;
  enum Scenario { Empty, DifferentScene, Timeout, Gone, Reopened, OtherHost, VersionChanged,
                  WrongCode, Switched, Unseen, ReplacedDuringLookup, NoReply, Full, RosterUpdated };
  for (const char *provider : {"self","lanywhere-public","lanplay-cn-jax"}) {
   for (auto scenario : {Empty, DifferentScene, Timeout, Gone, Reopened, OtherHost, VersionChanged,
                         WrongCode, Switched, Unseen, ReplacedDuringLookup, NoReply, Full, RosterUpdated}) {
    reset(provider);
    encode({make_record(splatoon,splatoon)});
    LANDiscovery game;
    game.hostProgramId=splatoon;
    game.state=CommState::Station;
    const bool direct=!std::strcmp(provider,"lanplay-cn-jax");
    auto &route=lanywhere::current.discovery;
    route.node_id=direct ? 2 : 0;
    route.selection_epoch=12;
    lanywhere::offer_code="ABCDEF";
    lanywhere::change_during_lookup=false;
    lanywhere::page_error=0;
    ScanFilter filter{};
    filter.flag=ScanFilterFlag_IntentId;
    filter.networkId.intentId.localCommunicationId=splatoon;
    filter.networkId.intentId.sceneId=5;
    offered.networkId=filter.networkId;
    offered.networkId.sessionId.low=73;
    offered.common.bssid.raw[5]=9;
    offered.ldn.nodeCount=1;
    offered.ldn.nodeCountMax=4;
    auto &host=offered.ldn.nodes[0];
    host.isConnected=1;
    host.ipv4Address=0x0a0d0001;
    host.localCommunicationVersion=3;
    have_offer=true;
    NetworkInfo picked{},scratch{};
    u16 count=1;
    assert(!game.scan(&picked,&count,filter) && count==1);
    if (scenario==Switched) ++route.selection_epoch;
    if (scenario==DifferentScene) ++filter.networkId.intentId.sceneId;
    else have_offer=false;
    if (scenario==Timeout) lanywhere::page_error=-1;
    assert((game.scan(&scratch,&count,filter)!=0)==(scenario==Timeout) && count==0);
    have_offer=scenario!=Gone;
    lanywhere::page_error=scenario==NoReply ? -1 : 0;
    lanywhere::change_during_lookup=scenario==ReplacedDuringLookup;
    if (scenario==Reopened) ++offered.networkId.sessionId.low;
    if (scenario==OtherHost) ++host.ipv4Address;
    if (scenario==VersionChanged) ++host.localCommunicationVersion;
    if (scenario==Full) offered.ldn.nodeCount=offered.ldn.nodeCountMax;
    if (scenario==RosterUpdated) offered.ldn.advertiseData[0]=31;
    if (scenario==Unseen) picked.networkId.sessionId.low=978;
    if (direct || scenario==WrongCode) lanywhere::offer_code="GHJKLM";
    const auto before=page_calls;
    UserConfig user{};
    physical_step=[&] { auto roster=admit(offered); game.onSyncNetwork(&roster); };
    const Result result=game.connect(&picked,&user,3);
    physical_step={};
    const bool ok=scenario==Empty || scenario==DifferentScene || scenario==Timeout ||
                  scenario==RosterUpdated || (direct && scenario==WrongCode);
    assert((result==0)==ok && (seen_join!=0)==ok && (game.state==CommState::StationConnected)==ok);
    if (ok) {
     assert(page_calls==before+1 && lanywhere::last_filter==ScanFilterFlag_NetworkId);
     assert(!std::strcmp(lanywhere::joined_code,lanywhere::offer_code));
     assert(seen_join==splatoon && game.networkInfo.networkId.sessionId==picked.networkId.sessionId);
    }
    if (scenario==Unseen || scenario==Switched) assert(page_calls==before);
   }
  }
  puts("PASS previous visible room revalidated after an empty/failed rescan, without switching sessions or nodes");
 }else if(!std::strcmp(argv[1],"rescan")){
  // Other searches can reuse the BSSID. An old result must never connect to a new session.
  for(const char *provider:{"self","lanywhere-public","lanplay-cn-jax"}){
   reset(provider);encode({record});LANDiscovery game;game.hostProgramId=program;
   game.state=CommState::Station;
   ScanFilter filter{};filter.flag=ScanFilterFlag_LocalCommunicationId;
   filter.networkId.intentId.localCommunicationId=lcid;
   have_offer=true;offered.networkId=filter.networkId;offered.common.bssid.raw[5]=9;
   offered.ldn.nodeCount=1;offered.ldn.nodeCountMax=2;offered.ldn.nodes[0].localCommunicationVersion=3;
   offered.ldn.nodes[0].ipv4Address=0xa0d0001;
   NetworkInfo previous{},current{};u16 count=1;
   offered.networkId.sessionId.low=17;
   assert(!game.scan(&previous,&count,filter)&&count==1);
   offered.networkId.sessionId.low=18;count=1;
   assert(!game.scan(&current,&count,filter)&&count==1);
   UserConfig user{};
   const int before=effects;
   if(!game.connect(&previous,&user,3)||effects!=before||seen_join){
    puts("FAIL stale search entered a different session on the same BSSID");return 1;
   }
   NetworkInfo changed=current;
   ++changed.networkId.intentId.sceneId;
   assert(game.connect(&changed,&user,3)&&effects==before);
   changed=current;++changed.ldn.nodes[0].ipv4Address;
   assert(game.connect(&changed,&user,3)&&effects==before);
   physical_step=[&]{auto roster=admit(current);game.onSyncNetwork(&roster);};
   assert(!game.connect(&current,&user,3)&&seen_join==lcid&&game.networkInfo.networkId.sessionId.low==18);
   std::memcpy(&connected_id,game.tcpNetworkId,sizeof(connected_id));
   assert(connected_id.sessionId==current.networkId.sessionId);
   physical_step={};
  }
  puts("PASS rescanning the same BSSID cannot redirect an older game result");
 }else{
  assert(!std::strcmp(argv[1],"advertise"));
  reset();encode({record});LANDiscovery game;game.hostProgramId=program;
  // Initialization is exercised in native_lifecycle_test; start from its actual
  // Initialized state, then invoke the production AP/data/create methods.
  game.state=CommState::Initialized;
  assert(game.openAccessPoint()==0&&game.state==CommState::AccessPoint);
  const u8 data[]={0x44,0x55,0x43,0x4b,0,0x19};
  const auto rc=game.setAdvertiseData(data,sizeof(data));
  if(rc){std::printf("FAIL pre-network advertise state=%u result=%d\n",unsigned(game.state),rc);return 1;}
  assert(lanywhere::publications==0&&game.networkInfo.ldn.advertiseDataSize==sizeof(data));
  SecurityConfig security{};UserConfig user{};NetworkConfig config{};
  config.intentId.localCommunicationId=lcid;config.nodeCountMax=4;config.localCommunicationVersion=1;
  assert(game.createNetwork(&security,&user,&config)==0&&game.state==CommState::AccessPointCreated);
  assert(lanywhere::publications==1&&published.ldn.advertiseDataSize==sizeof(data));
  assert(!std::memcmp(published.ldn.advertiseData,data,sizeof(data)));
  const u8 next[]={0x58,0x59};
  assert(game.setAdvertiseData(next,sizeof(next))==0&&lanywhere::publications==2);
  assert(published.ldn.advertiseDataSize==sizeof(next)&&!std::memcmp(published.ldn.advertiseData,next,sizeof(next)));
  for(size_t i=sizeof(next);i<AdvertiseDataSizeMax;++i)if(published.ldn.advertiseData[i]){
   puts("FAIL shortened advertisement still contains the previous payload");return 1;
  }
  assert(game.setAdvertiseData(nullptr,0)==0&&published.ldn.advertiseDataSize==0);
  for(auto byte:published.ldn.advertiseData)assert(!byte);
  u8 maximum[AdvertiseDataSizeMax];std::memset(maximum,0xa5,sizeof(maximum));
  assert(game.setAdvertiseData(maximum,sizeof(maximum))==0&&published.ldn.advertiseDataSize==sizeof(maximum));
  assert(!std::memcmp(published.ldn.advertiseData,maximum,sizeof(maximum)));
  assert(game.setAdvertiseData(nullptr,1)!=0);
  u8 too_large[AdvertiseDataSizeMax+1]{};assert(game.setAdvertiseData(too_large,sizeof(too_large))!=0);
  for(auto state:{CommState::None,CommState::Initialized,CommState::Station,CommState::StationConnected,CommState::Error}){
   game.state=state;const auto before=lanywhere::publications;
   assert(game.setAdvertiseData(data,sizeof(data))!=0&&lanywhere::publications==before);
  }
  puts("PASS pre-network advertise, exact data after create/publish, live replacement, clear and invalid-state/size rejection");
 }
}
'''
with tempfile.TemporaryDirectory(prefix='ldn-input-contract-') as temp:
    temp = Path(temp)
    (temp/'stratosphere.hpp').write_text('#pragma once\n#include <cstdint>\nusing u8=uint8_t;using u16=uint16_t;using u32=uint32_t;using u64=uint64_t;using s64=int64_t;namespace ams::sf{struct LargeData{};struct PrefersPointerTransferMode{};}\n')
    cpp, binary = temp/'test.cpp', temp/'test'
    cpp.write_text(harness.replace('/* ACTUAL_ROUTES */','\n'.join(routes)).replace('/* ACTUAL_CACHE */',exact)
                   .replace('/* ACTUAL_RELAY */',relay_functions).replace('/* ACTUAL_ENTRIES */',functions))
    subprocess.run(shlex.split(os.environ.get('CXX','c++'))+[
        '-std=c++17','-Wall','-Wextra','-Werror','-pthread','-I'+str(temp),'-I'+str(ROOT/'common'),'-I'+str(native),
        str(cpp),str(native/'ldn_types.cpp'),'-o',str(binary)
    ],check=True,timeout=40)
    results=[]
    for case in ('scan','advertise','network','turns','rescan','selection','handoff','publish-order','late-join','late-roster','sync','refresh','ssid','station','timeout','retry','admission'):
        completed=subprocess.run([str(binary),case],capture_output=True,text=True,timeout=10)
        print(completed.stdout,end='');print(completed.stderr,end='')
        results.append({'case':case,'passed':completed.returncode==0,'exit_code':completed.returncode,'output':completed.stdout+completed.stderr})
inputs = [native / name for name in ('lan_discovery.cpp', 'lanywhere_relay.cpp', 'lanplay_direct.cpp', 'public_scan_pages.hpp', 'recent_public_rooms.hpp', 'station_filter.hpp', 'room_admission.hpp', 'ldn_types.cpp', 'ldn_types.hpp')]
report={'source_sha256':hashlib.sha256(source.encode()).hexdigest(),
        'source_files_sha256':{str(path.relative_to(ROOT)):hashlib.sha256(path.read_bytes()).hexdigest() for path in inputs},
        'scope':'actual native entry/filter functions with controlled filesystem and transport boundaries',
        'hardware_tested':False,'cases':results,'passed':all(item['passed'] for item in results)}
if args.report:
    args.report.parent.mkdir(parents=True,exist_ok=True);args.report.write_text(json.dumps(report,indent=2)+'\n')
assert report['passed'],[item['case'] for item in results if not item['passed']]
