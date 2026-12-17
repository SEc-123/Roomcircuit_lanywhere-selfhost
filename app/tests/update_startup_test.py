#!/usr/bin/env python3
"""Actual updater boot acknowledgement and game-running guards with service boundaries mocked."""
from pathlib import Path
import os
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / 'source/update_ui.c').read_text()
main_source = (ROOT / 'source/main.c').read_text()
# Exercise the real startup path until it either exits the standalone updater
# or reaches the normal lobby service and storage checks.
entry = main_source.index('int main(int argc, char **argv)')
lobby = main_source.index('if (!roomcircuit_storage_available())', entry)
startup = main_source[entry:lobby].replace('int main(', 'static int app_start(') + 'return 42; }'
view = source[source.index('typedef enum {'):source.index('static Mutex lock;')]
socket_source = (ROOT / 'source/app_socket.c').read_text().replace('#include <switch.h>', '')

def function(signature, source=source):
    start = source.index(signature)
    depth = 0
    for position in range(source.index('{', start), len(source)):
        if source[position] == '{': depth += 1
        elif source[position] == '}':
            depth -= 1
            if not depth: return source[start:position + 1]
    raise ValueError(signature)

harness = r'''
#include "update_core.h"
#include "../../common/roomcircuit_hos.h"
#include <assert.h>
#include <stdbool.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
typedef uint32_t u32;
typedef unsigned Result;
typedef unsigned long long u64;
typedef int Service;
typedef int Thread;
typedef int Mutex;
#define R_FAILED(x) ((x)!=0)
#define R_SUCCEEDED(x) ((x)==0)
#define MAKERESULT(m,d) ((m)|((d)<<9))
#define CUR_PROCESS_HANDLE 1
'''+re.search(r'^#define UpdateRoot .+$',source,re.M).group()+r'''
#define LANYWHERE_APP_VERSION "0.7.0"
#define UpdateBuildVersionIpc 34
#define RELAY_PROFILE_FIXED 1
static unsigned recover_result,pending_result,ack_result,pm_init_result,pm_result,svc_result,inspect_result,bridge_result;
static unsigned bridge_calls; static bool bridge_allow_existing;
static u64 application_pid,current_pid=100;
static const char *pending_version="0.7.0",*module_version="0.7.0";
static bool malformed,initialized,canonical_path,canonical_install,socket_ready;
static atomic_bool rollback_pending,must_exit;
static bool storage_available = true,update_only;
static uint32_t current_hos,boot_version,reported_version;
static unsigned setsys_init_result,setsys_result,setsys_opens,setsys_reads,setsys_closes;
typedef enum {
 RoomCircuitModuleUnknown, RoomCircuitModuleAbsent, RoomCircuitModulePresent
} RoomCircuitModuleStatus;
static RoomCircuitModuleStatus module_status=RoomCircuitModulePresent;
static unsigned module_calls,status_calls,storage_calls,modal_calls,exit_calls;
static RoomCircuitModuleStatus roomcircuit_module_status(void){status_calls++;return module_status;}
static unsigned storage_generation = 3;
static bool roomcircuit_storage_available(void){return storage_available;}
static unsigned roomcircuit_storage_generation(void){return storage_generation;}
static bool thread_created, socket_registered, socket_error;
static atomic_bool cancel_requested,worker_done;
static Thread worker;
static int lock,ack_calls,start_calls,recover_calls,inspect_calls,open_calls,close_calls,wait_calls;
/* VIEW */
static UpdateView state;
static void mutexInit(int *unused){(void)unused;}
static void mutexLock(int *unused){(void)unused;}
static void mutexUnlock(int *unused){(void)unused;}
static const char *core_error(UpdateResult result){(void)result;return "bridge error";}

static Result socketInitializeDefault(void){
 open_calls++;
 if(socket_registered||socket_error)return 1;
 socket_registered=true;return 0;
}
static void socketExit(void){assert(socket_registered);socket_registered=false;close_calls++;}
static void collect_worker(void){}
static void install_worker(void *unused){(void)unused;}
static void check_worker(void *unused){(void)unused;}
static Result threadCreate(Thread *t,void (*func)(void *),void *arg,void *stack,
 size_t size,int priority,int core){
 assert(t==&worker&&func==check_worker&&!arg&&!stack&&size==0x20000&&priority==0x2c&&core==-2);
 assert(socket_registered);return 0;
}
static Result threadStart(Thread *t){assert(t==&worker&&socket_registered);start_calls++;return 0;}
static void threadWaitForExit(Thread *t){assert(t==&worker&&socket_registered);wait_calls++;}
static void threadClose(Thread *t){assert(t==&worker);}
UpdateResult update_recover_for_hos(const char *root,uint32_t hos){
 assert(!strcmp(root,UpdateRoot)&&hos==current_hos);
 recover_calls++;return recover_result;
}
UpdateResult update_transaction_pending(const char *root){assert(!strcmp(root,UpdateRoot));inspect_calls++;return inspect_result;}
UpdateResult update_pending_version(const char *root,char out[32]){assert(!strcmp(root,UpdateRoot));snprintf(out,32,"%s",pending_version);return pending_result;}
void update_finish_legacy_cleanup(const char *root){assert(!strcmp(root,UpdateRoot));}
void update_record_renamed_ownership(const char *root,const char *version){assert(!strcmp(root,UpdateRoot));(void)version;}
void update_cleanup_known_legacy(const char *root,const char *version){assert(!strcmp(root,UpdateRoot));(void)version;}
UpdateResult update_promote_renamed(const char *root,bool allow_existing){assert(!strcmp(root,UpdateRoot));bridge_calls++;bridge_allow_existing=allow_existing;return bridge_result;}
UpdateResult update_acknowledge(const char *root){assert(!strcmp(root,UpdateRoot));ack_calls++;return ack_result;}
static bool roomcircuit_open_module(Service *out){module_calls++;*out=1;return svc_result==0;}
static void serviceClose(Service *unused){(void)unused;}
static Result dispatch(char *buffer,size_t size,int command){assert(command==34);if(malformed)memset(buffer,'x',size);else snprintf(buffer,size,"%s",module_version);return 0;}
#define serviceDispatch(s,c,...) dispatch(runtime,sizeof(runtime),c)
static Result pmdmntInitialize(void){return pm_init_result;}
static Result pmdmntGetApplicationProcessId(u64 *out){*out=application_pid;return pm_result;}
static void pmdmntExit(void){}
static Result svcGetProcessId(u64 *out,int handle){assert(handle==CUR_PROCESS_HANDLE);*out=current_pid;return 0;}
/* FUNCTIONS */
static bool supported_init(const char *path){
 return update_ui_initialize(path,ROOMCIRCUIT_HOS_MAX);
}
typedef int PadState;
enum { HidNpadStyleSet_NpadStandard = 1 };
static void padConfigureInput(int count,int style){assert(count==1&&style==HidNpadStyleSet_NpadStandard);}
static void padInitializeDefault(PadState *pad){*pad=1;}
static void hidInitializeTouchScreen(void){}
static void roomcircuit_storage_init(void){}
static u32 hosversionGet(void){return reported_version;}
typedef struct {uint8_t major,minor,micro;} SetSysFirmwareVersion;
#define MAKEHOSVERSION(major,minor,micro) (((major)<<16)|((minor)<<8)|(micro))
static Result setsysInitialize(void){setsys_opens++;return setsys_init_result;}
static Result setsysGetFirmwareVersion(SetSysFirmwareVersion *version){
 assert(setsys_opens==1&&!setsys_init_result);
 setsys_reads++;
 const uint32_t value=setsys_result ? ROOMCIRCUIT_HOS_MAX : boot_version;
 *version=(SetSysFirmwareVersion){(uint8_t)(value>>16),(uint8_t)(value>>8),(uint8_t)value};
 return setsys_result;
}
static void setsysExit(void){setsys_closes++;}
/* READ_HOS */
static Result storage_dispatch(Service *service,unsigned command,u32 *selection){
 assert(*service==1&&command==46);
 storage_calls++;*selection=3;return 0;
}
#define serviceDispatchOut(s,c,out) storage_dispatch(s,c,&(out))
static void roomcircuit_storage_set_generation(unsigned generation){
 storage_available=true;storage_generation=generation;
}
/* STORAGE */
static void detect_language(void){}
static bool gfx_init(void){return true;}
static void gfx_exit(void){exit_calls++;}
static bool update_ui_open(PadState *pad,bool (*can_install)(void *),void *context){
 assert(*pad==1&&initialized&&!can_install&&!context);
 modal_calls++;
 return false; /* Back must exit the app, even when the modal returns false. */
}
/* STARTUP */
static void reset(void){
 update_ui_shutdown();assert(!socket_registered);
 rollback_pending=must_exit=false;initialized=canonical_path=canonical_install=socket_ready=socket_error=false;
 ack_calls=start_calls=recover_calls=inspect_calls=open_calls=close_calls=wait_calls=bridge_calls=0;bridge_result=UPDATE_OK;bridge_allow_existing=false;
 storage_available=true;storage_generation=3;
 module_status=RoomCircuitModulePresent;
 module_calls=status_calls=storage_calls=modal_calls=exit_calls=0;
 setsys_init_result=setsys_result=setsys_opens=setsys_reads=setsys_closes=0;
 reported_version=boot_version;
 state=(UpdateView){.screen=UpdateFailed};inspect_result=UPDATE_OK;pm_init_result=pm_result=0;application_pid=0;recover_result=UPDATE_OK;
 pending_result=UPDATE_INSTALLED;ack_result=UPDATE_OK;pending_version=module_version="0.7.0";svc_result=0;malformed=false;
}
static void boot_update_only(const char *path,UpdateScreen expected){
 char *argv[]={(char *)path};
 assert(app_start(1,argv)==0);
 assert(update_only&&current_hos==boot_version&&!storage_calls&&!module_calls&&!status_calls);
 assert(modal_calls==1&&exit_calls==1&&state.screen==expected&&!initialized&&!socket_registered);
 assert(!rollback_pending&&!must_exit);
 if(expected==UpdateChecking)assert(start_calls==1&&open_calls==1&&close_calls==1&&wait_calls==1);
 else assert(!start_calls);
}
static void test_hos_startup(void){
 const char *app="sdmc:/switch/RoomCircuit/RoomCircuit.nro";
 char *argv[]={(char *)app};
 boot_version=ROOMCIRCUIT_HOS_MAX;reset();
 assert(app_start(1,argv)==42&&storage_calls==1&&module_calls==2&&!update_only&&!modal_calls);
 assert(start_calls==1&&open_calls==1&&!setsys_opens);
 reset();reported_version=0;
 assert(app_start(1,argv)==42&&current_hos==boot_version&&storage_calls==1&&!update_only);
 assert(setsys_opens==1&&setsys_reads==1&&setsys_closes==1);
 reset();storage_available=false;svc_result=1;
 assert(app_start(1,argv)==42&&!storage_calls&&module_calls==1&&!update_only&&!modal_calls&&start_calls==1);

 boot_version=0;reset();setsys_init_result=1;
 boot_update_only(app,UpdateChecking);assert(setsys_opens==1&&!setsys_reads&&!setsys_closes);
 reset();setsys_result=1;
 boot_update_only(app,UpdateChecking);assert(setsys_opens==1&&setsys_reads==1&&setsys_closes==1);
 reset();boot_update_only(app,UpdateChecking);
 boot_version=(ROOMCIRCUIT_HOS_MAX&~0xffffu)+0x10000u;reset();reported_version=0;
 boot_update_only(app,UpdateChecking);assert(setsys_opens==1&&setsys_reads==1&&setsys_closes==1);
 boot_version=(ROOMCIRCUIT_HOS_MAX&~0xffu)+0x100u;
 reset();boot_update_only(app,UpdateChecking);
 assert(!running_version_matches(LANYWHERE_APP_VERSION)&&!module_calls);
 reset();storage_available=false;svc_result=1;boot_update_only(app,UpdateChecking);
 reset();socket_error=true;boot_update_only(app,UpdateFailed);assert(open_calls==1&&!close_calls);
 reset();application_pid=200;boot_update_only(app,UpdateChecking);
 assert(inspect_calls==1&&!recover_calls&&!ack_calls);
 reset();application_pid=200;inspect_result=UPDATE_RECOVERY_REQUIRED;
 boot_update_only(app,UpdateRecoveryBlocked);assert(inspect_calls==1&&!recover_calls&&!ack_calls);

 reset();recover_result=UPDATE_UNSAFE_ROLLBACK;
 boot_update_only(app,UpdateRecoveryBlocked);
 assert(recover_calls==1&&!ack_calls&&!bridge_calls&&state.error);

 const UpdateResult phases[]={UPDATE_INSTALLED,UPDATE_RECOVERED};
 for(size_t i=0;i<2;i++){
  reset();recover_result=pending_result=phases[i];storage_available=false;storage_generation=2;
  boot_update_only(app,UpdateChecking);
  assert(ack_calls==1&&bridge_calls==(phases[i]==UPDATE_INSTALLED));
  reset();recover_result=pending_result=phases[i];pending_version="0.6.2";
  boot_update_only(app,UpdateRecoveryBlocked);assert(!ack_calls);
  reset();recover_result=pending_result=phases[i];
  boot_update_only("sdmc:/switch/lanywhere-recovery.nro",UpdateRecoveryBlocked);assert(!ack_calls);
  reset();recover_result=pending_result=phases[i];ack_result=UPDATE_IO;
  boot_update_only(app,UpdateRecoveryBlocked);assert(ack_calls==1);
 }
 reset();recover_result=UPDATE_INSTALLED;pending_result=UPDATE_RECOVERED;
 boot_update_only(app,UpdateRecoveryBlocked);assert(!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;bridge_result=UPDATE_RENAMED_APP_CONFLICT;
 boot_update_only(app,UpdateRecoveryBlocked);assert(!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;
 boot_update_only("sdmc:/switch/lanywhere.nro",UpdateRecoveryBlocked);
 assert(ack_calls==1&&state.error&&strstr(state.error,"RoomCircuit.nro"));
 puts("PASS: newer HOS opens the standalone updater without module IPC, including pending transaction recovery");
}
static void test_inactive_module(void){
 const char *app="sdmc:/switch/RoomCircuit/RoomCircuit.nro";
 /* A supported HOS can still have no service after a guarded module exit.
  * Never substitute a transient lookup failure or an old service for absence. */
 reset();storage_available=false;storage_generation=2;module_status=RoomCircuitModuleAbsent;
 recover_result=UPDATE_INSTALLED;
 assert(!supported_init(app)&&!update_only&&!must_exit&&state.screen==UpdateChecking);
 assert(status_calls&&!module_calls&&ack_calls==1&&start_calls==1);
 reset();storage_available=false;module_status=RoomCircuitModuleUnknown;recover_result=UPDATE_INSTALLED;
 assert(supported_init(app)&&status_calls&&!module_calls&&!ack_calls&&!start_calls);
 reset();storage_available=false;module_status=RoomCircuitModulePresent;recover_result=UPDATE_INSTALLED;
 assert(supported_init(app)&&status_calls&&!module_calls&&!ack_calls&&!start_calls);
 reset();module_version="0.6.2";recover_result=UPDATE_INSTALLED;
 assert(supported_init(app)&&module_calls&&!ack_calls&&!start_calls);
 reset();storage_available=false;module_status=RoomCircuitModuleAbsent;
 pending_version="0.6.2";recover_result=UPDATE_INSTALLED;
 assert(supported_init(app)&&!module_calls&&!ack_calls&&!start_calls);
 reset();storage_available=false;module_status=RoomCircuitModuleAbsent;recover_result=UPDATE_INSTALLED;
 assert(supported_init("sdmc:/switch/lanywhere-recovery.nro")&&!module_calls&&!ack_calls&&!start_calls);
 reset();recover_result=UPDATE_UNSAFE_ROLLBACK;
 assert(supported_init(app)&&state.screen==UpdateRecoveryBlocked&&state.error);
 assert(!ack_calls&&!start_calls&&!must_exit&&!rollback_pending);
 puts("PASS: confirmed inactive module permits checked recovery, unsafe rollback and ambiguous module status do not");
}
int main(void){
 assert(!strcmp(UpdateRoot,"sdmc:/"));
 test_hos_startup();
 test_inactive_module();
 reset();assert(!supported_init("sdmc:/switch/lanywhere.nro")&&canonical_path&&!canonical_install&&start_calls==1&&!ack_calls);
 reset();assert(!supported_init("sdmc:/switch/RoomCircuit/RoomCircuit.nro")&&canonical_path&&canonical_install&&start_calls==1&&!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;assert(supported_init("sdmc:/switch/lanywhere.nro")&&ack_calls==1&&!start_calls&&state.screen==UpdateRestart);
 reset();recover_result=pending_result=UPDATE_RECOVERED;assert(!supported_init("sdmc:/switch/lanywhere.nro")&&ack_calls==1);
 reset();recover_result=UPDATE_INSTALLED;pending_version="0.8.0";assert(supported_init("sdmc:/switch/lanywhere.nro")&&!ack_calls&&state.screen==UpdateRestart);
 reset();recover_result=UPDATE_INSTALLED;pending_version="0.8.0";
 assert(supported_init("sdmc:/switch/RoomCircuit/RoomCircuit.nro")&&bridge_calls==1&&bridge_allow_existing&&!ack_calls&&state.screen==UpdateRestart);
 reset();recover_result=UPDATE_INSTALLED;bridge_result=UPDATE_RENAMED_OVERLAY_CONFLICT;
 assert(supported_init("sdmc:/switch/RoomCircuit/RoomCircuit.nro")&&bridge_calls==1&&!ack_calls&&state.screen==UpdateRecoveryBlocked);
 reset();recover_result=UPDATE_INSTALLED;
 assert(!supported_init("sdmc:/switch/RoomCircuit/RoomCircuit.nro")&&bridge_calls==1&&bridge_allow_existing&&ack_calls==1&&start_calls==1);
 reset();recover_result=UPDATE_INSTALLED;storage_generation=1;
 assert(supported_init("sdmc:/switch/RoomCircuit/RoomCircuit.nro")&&ack_calls==1&&state.screen==UpdateRestart&&!start_calls);storage_generation=3;
 reset();recover_result=UPDATE_INSTALLED;module_version="0.6.2";assert(supported_init("sdmc:/switch/lanywhere.nro")&&!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;pending_result=UPDATE_IO;assert(supported_init("sdmc:/switch/lanywhere.nro")&&!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;svc_result=1;assert(supported_init("sdmc:/switch/lanywhere.nro")&&!ack_calls);
 reset();recover_result=UPDATE_INSTALLED;malformed=true;assert(supported_init("sdmc:/switch/lanywhere.nro")&&!ack_calls);
 reset();recover_result=pending_result=UPDATE_RECOVERED;module_version="0.6.2";assert(supported_init("sdmc:/switch/lanywhere.nro")&&rollback_pending);
 reset();recover_result=pending_result=UPDATE_RECOVERED;pending_version="0.6.2";assert(supported_init("sdmc:/switch/lanywhere.nro")&&!rollback_pending);
 reset();recover_result=pending_result=UPDATE_RECOVERED;module_version="0.6.2";assert(supported_init("sdmc:/switch/lanywhere-recovery.nro")&&!rollback_pending);
 reset();recover_result=UPDATE_RECOVERY_REQUIRED;assert(supported_init("sdmc:/switch/lanywhere.nro")&&!start_calls&&state.screen==UpdateRecoveryBlocked);
 assert(state.error && strstr(state.error, "lanywhere/.update"));
 reset();assert(!supported_init("sdmc:/switch/old.nro")&&!canonical_path);assert(!game_closed() || !canonical_path);
 reset();application_pid=200;inspect_result=UPDATE_RECOVERY_REQUIRED;recover_result=UPDATE_RECOVERED;
 assert(supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==0&&inspect_calls==1&&!ack_calls&&!start_calls);
 reset();pm_init_result=1;inspect_result=UPDATE_RECOVERY_REQUIRED;
 assert(supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==0&&inspect_calls==1&&!ack_calls);
 reset();pm_result=MAKERESULT(15,7);inspect_result=UPDATE_RECOVERY_REQUIRED;
 assert(supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==0&&inspect_calls==1);
 reset();application_pid=200;inspect_result=UPDATE_OK;
 assert(!supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==0&&inspect_calls==1&&start_calls==1);
 reset();pm_init_result=1;inspect_result=UPDATE_OK;
 assert(!supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==0&&inspect_calls==1&&start_calls==1);
 reset();application_pid=current_pid;recover_result=UPDATE_INSTALLED;
 assert(supported_init("sdmc:/switch/lanywhere.nro")&&recover_calls==1&&!inspect_calls&&ack_calls==1);
 storage_available=false;assert(!running_version_matches("0.7.0"));storage_available=true;
 pm_init_result=0;pm_result=MAKERESULT(15,1);assert(game_closed());
 pm_result=0;application_pid=current_pid;assert(game_closed());
 application_pid=200;assert(!game_closed());
 pm_result=MAKERESULT(15,7);assert(!game_closed());
 pm_init_result=1;assert(!game_closed());
 puts("PASS: updater recovery ownership, app/runtime match, active/unknown application and staging guards");

 reset();socket_error=true;
 assert(!supported_init("sdmc:/switch/lanywhere.nro")&&state.screen==UpdateFailed&&!start_calls&&open_calls==1);
 socket_error=false;
 assert(app_socket_acquire()&&socket_registered&&open_calls==2); /* Nodes recover first. */
 assert(start_worker(false)&&state.screen==UpdateChecking&&start_calls==1&&open_calls==2);
 app_socket_release();
 assert(socket_registered&&!close_calls); /* An updater worker still holds a reference. */
 update_ui_shutdown();
 assert(!socket_registered&&close_calls==1&&wait_calls==1);

 reset();
 assert(!supported_init("sdmc:/switch/lanywhere.nro")&&start_calls==1&&open_calls==1);
 assert(app_socket_acquire()&&open_calls==1); /* Nodes join the already-running updater. */
 update_ui_shutdown();
 assert(socket_registered&&!close_calls&&wait_calls==1);
 app_socket_release();
 assert(!socket_registered&&close_calls==1);
 puts("PASS: updater retry acquires an existing node socket and shutdown waits before releasing it");
}
'''
harness = harness.replace('/* READ_HOS */', function('static u32 read_hos_version(', main_source))
harness = harness.replace('/* STORAGE */', function('static void select_module_storage(', main_source))
harness = harness.replace('/* STARTUP */', startup).replace('/* VIEW */', view)
harness = harness.replace('/* FUNCTIONS */', socket_source+'\n'+'\n'.join(function(signature) for signature in [
    'static void set_state(', 'static bool start_worker(', 'static bool game_closed(', 'static bool running_version_matches(',
    'bool update_ui_initialize(', 'void update_ui_shutdown(',
]))
with tempfile.TemporaryDirectory(prefix='updater-startup-') as temporary:
    directory=Path(temporary);(directory/'test.c').write_text(harness)
    subprocess.run([os.environ.get('CC','cc'),'-std=c11','-Wall','-Wextra','-Werror','-I'+str(ROOT/'source'),str(directory/'test.c'),'-o',str(directory/'test')],check=True)
    subprocess.run([str(directory/'test')],check=True)
