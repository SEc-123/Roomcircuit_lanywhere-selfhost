#!/usr/bin/env python3
"""Exercise the actual install worker's download, validation and mandatory-exit transitions."""
from pathlib import Path
import os
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
source=(ROOT/'source/update_ui.c').read_text()
def function(signature):
    start=source.index(signature);depth=0
    for position in range(source.index('{',start),len(source)):
        if source[position]=='{':depth+=1
        elif source[position]=='}':
            depth-=1
            if not depth:return source[start:position+1]
    raise ValueError(signature)

types=re.search(r'typedef enum \{.*?\} UpdateScreen;',source,re.S).group()+'\n'+re.search(r'typedef struct \{.*?\} UpdateView;',source,re.S).group()
harness=r'''
#include "update_core.h"
#include "update_network.h"
#include "ui_text.h"
#include "gfx.h"
#include "../../common/roomcircuit_hos.h"
#include <assert.h>
#include <errno.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#define LANYWHERE_APP_VERSION "0.7.0"
/* UPDATE_ROOT */
#define UpdateDownload "sdmc:/lanywhere/update-download.bin"
#define RELAY_PROFILE_IPV4 "49.233.147.207"
#define RELAY_PROFILE_PORT 11460
/* TYPES */
static UpdateView state;
static int lock;
static bool canonical_path=true, canonical_install=true, initialized=true;
static atomic_bool cancel_requested,rollback_pending,must_exit;
static unsigned safe_calls,download_calls,install_calls,canonical_calls,finish_calls,unlinks,lock_calls;
static bool safe_before=true,safe_after=true,cancel_after_download,cancel_at_commit;
static UpdateResult install_result=UPDATE_INSTALLED,recovery_result=UPDATE_OK, check_result=UPDATE_OK;
static UpdateNetworkResult network_result=UpdateNetworkOk;
static bool update_only;
static uint32_t current_hos;
static unsigned base_calls,hos_calls;
static UpdateNetworkResult hos_network_result=UpdateNetworkOk;
static UpdateResult hos_result=UPDATE_OK;
static UpdateView snapshot(void){return state;}
static bool installation_safe(void){return ++safe_calls==1?safe_before:safe_after;}
static void set_state(UpdateScreen screen,const char *error){state.screen=screen;state.error=error;}
static void finish_worker(void){finish_calls++;}
static void set_progress(unsigned current,unsigned total,void *context){(void)context;state.completed=current;state.total=total;}
static void mutexLock(int *value){assert(value==&lock);lock_calls++;if(cancel_at_commit)atomic_store(&cancel_requested,true);}
static void mutexUnlock(int *value){assert(value==&lock);}
static int fake_mkdir(const char *path,unsigned mode){(void)mode;assert(!strcmp(path,"sdmc:/lanywhere"));return 0;}
static int fake_lstat(const char *path,struct stat *st){assert(!strcmp(path,"sdmc:/lanywhere"));memset(st,0,sizeof(*st));st->st_mode=S_IFDIR|0700;return 0;}
static int fake_unlink(const char *path){assert(!strcmp(path,UpdateDownload));unlinks++;return 0;}
UpdateNetworkResult update_network_manifest(const char *host,uint16_t port,uint8_t raw[512],const atomic_bool *cancel){
 assert(!strcmp(host,RELAY_PROFILE_IPV4)&&port==RELAY_PROFILE_PORT&&cancel==&cancel_requested);
 base_calls++;memset(raw,0,512);
 return network_result;
}
UpdateNetworkResult update_network_hos_manifest(const char *host,uint16_t port,uint8_t raw[512],const atomic_bool *cancel){
 assert(update_only&&check_result==UPDATE_OK&&!strcmp(host,RELAY_PROFILE_IPV4)&&port==RELAY_PROFILE_PORT&&cancel==&cancel_requested);
 hos_calls++;memset(raw,0x5a,512);
 return hos_network_result;
}
UpdateResult update_manifest_check_hos(const uint8_t raw[UPDATE_MANIFEST_SIZE],const UpdateManifest *offer,uint32_t hos){
 assert(hos==current_hos&&raw[0]==0x5a&&!strcmp(offer->version,"0.7.1")&&offer->bundle_sha256[0]==0x42);
 return hos_result;
}
UpdateResult update_manifest_parse(const uint8_t raw[UPDATE_MANIFEST_SIZE],const char *current,UpdateManifest *manifest){
 (void)raw;assert(!strcmp(current,LANYWHERE_APP_VERSION));
 *manifest=(UpdateManifest){0};
 manifest->bundle_sha256[0]=0x42;manifest->compressed_size=100;
 strcpy(manifest->version,check_result==UPDATE_OK?"0.7.1":check_result==UPDATE_NO_UPDATE?"0.7.0":"0.6.9");
 return check_result;
}
UpdateNetworkResult update_network_download(const char *host,uint16_t port,const uint8_t hash[32],uint32_t size,
 const char *destination,const atomic_bool *cancel,UpdateNetworkProgress progress,void *context){
 assert(!strcmp(host,RELAY_PROFILE_IPV4)&&port==RELAY_PROFILE_PORT&&hash[0]==0x42&&size==100&&!strcmp(destination,UpdateDownload));
 assert(cancel==&cancel_requested);download_calls++;progress(100,100,context);
 if(cancel_after_download)atomic_store(&cancel_requested,true);
 return network_result;
}
UpdateResult update_install(const char *root,const UpdateManifest *manifest,const char *path,UpdateProgress progress,void *context,uint32_t hos){
 assert(hos==current_hos&&!strcmp(root,UpdateRoot)&&!strcmp(path,UpdateDownload)&&manifest->bundle_sha256[0]==0x42);
 assert(state.screen==UpdateInstalling&&!atomic_load(&cancel_requested));
 assert(state.completed==0 && state.total==UPDATE_FILE_COUNT);
 install_calls++;progress(UPDATE_FILE_COUNT,UPDATE_FILE_COUNT,context);return install_result;
}
UpdateResult update_install_canonical(const char *root,const UpdateManifest *manifest,const char *path,UpdateProgress progress,void *context,uint32_t hos){
 canonical_calls++;
 return update_install(root,manifest,path,progress,context,hos);
}
UpdateResult update_recover_for_hos(const char *root,uint32_t hos){assert(hos==current_hos&&!strcmp(root,UpdateRoot));return recovery_result;}
UpdateResult update_acknowledge(const char *root){assert(!strcmp(root,UpdateRoot));return UPDATE_OK;}
#define mkdir fake_mkdir
#define lstat fake_lstat
#define unlink fake_unlink
/* FUNCTIONS */

/* Run the real modal input loop and drawing code with synchronous workers. */
typedef int PadState;
static bool (*installation_allowed)(void *);
static void *installation_context;
static bool thread_created;
static int worker;
static const char *buttons;
static char rendered[4096];
static void collect_worker(void){}
static void threadWaitForExit(int *unused){(void)unused;assert(false);}
static void threadClose(int *unused){(void)unused;assert(false);}
static void update_ui_shutdown(void){assert(false);}
static bool appletMainLoop(void){return buttons && *buttons;}
static void padUpdate(PadState *pad){assert(pad);}
static u64 padGetButtonsDown(PadState *pad){
 (void)pad;const char button=*buttons++;
 return button=='A'?HidNpadButton_A:button=='B'?HidNpadButton_B:0;
}
static u64 modal_touch(void){return 0;}
static void svcSleepThread(u64 duration){(void)duration;}
static bool start_worker(bool install){
 if(install)install_worker(NULL);else check_worker(NULL);
 return true;
}
void gfx_begin(void){rendered[0]=0;}
void gfx_end(void){}
void gfx_clear_gradient(u32 a,u32 b){(void)a;(void)b;}
void gfx_rect(int x,int y,int w,int h,u32 c){(void)x;(void)y;(void)w;(void)h;(void)c;}
void gfx_round_rect(int x,int y,int w,int h,int radius,u32 c){gfx_rect(x,y,w,h,c);(void)radius;}
int gfx_text_width(int size,const char *s){(void)size;return (int)strlen(s);}
int gfx_text(int x,int y,int size,u32 color,const char *s){
 (void)x;(void)y;(void)size;(void)color;
 assert(strlen(rendered)+strlen(s)+2<=sizeof(rendered));
 strcat(rendered,s);strcat(rendered,"\n");return 0;
}
void gfx_text_fit(int x,int y,int size,u32 c,const char *s,int width){gfx_text(x,y,size,c,s);(void)width;}
int gfx_button(int x,int y,const char *button,const char *s){(void)button;return gfx_text(x,y,0,0,s);}
/* MODAL */
static bool run_modal(const char *keys){
 PadState pad=0;
 buttons=keys;
 return update_ui_open(&pad,NULL,NULL);
}
static void reset(const char *version){
 state=(UpdateView){0};snprintf(state.manifest.version,sizeof(state.manifest.version),"%s",version);
 state.manifest.bundle_sha256[0]=0x42;state.manifest.compressed_size=100;
 safe_calls=download_calls=install_calls=canonical_calls=finish_calls=unlinks=lock_calls=0;
 safe_before=safe_after=canonical_path=canonical_install=true;cancel_after_download=cancel_at_commit=false;
 atomic_store(&cancel_requested,false);atomic_store(&rollback_pending,false);atomic_store(&must_exit,false);
 install_result=UPDATE_INSTALLED;recovery_result=UPDATE_OK;network_result=UpdateNetworkOk;
 update_only=false;current_hos=ROOMCIRCUIT_HOS_MAX;hos_calls=base_calls=0;
 hos_result=UPDATE_OK;hos_network_result=UpdateNetworkOk;
}
int main(void){
 reset("0.7.0");check_result=UPDATE_OK;check_worker(NULL);assert(update_ui_available()&&!strcmp(state.manifest.version,"0.7.1"));
 check_result=UPDATE_OLDER;check_worker(NULL);assert(!update_ui_available()&&state.screen==UpdateCurrent&&!state.manifest.version[0]);
 check_result=UPDATE_NO_UPDATE;check_worker(NULL);assert(!update_ui_available()&&state.screen==UpdateCurrent&&!strcmp(state.manifest.version,LANYWHERE_APP_VERSION));
 check_result=UPDATE_SIGNATURE;check_worker(NULL);assert(!update_ui_available()&&state.screen==UpdateFailed);
 reset("0.7.0");network_result=UpdateNetworkCancelled;install_worker(NULL);
 assert(state.screen==UpdateCurrent&&!install_calls&&finish_calls==1);
 reset("0.7.1");network_result=UpdateNetworkCancelled;install_worker(NULL);
 assert(state.screen==UpdateOffered&&!install_calls&&finish_calls==1);
 reset("0.7.1");safe_after=false;install_worker(NULL);
 assert(state.screen==UpdateOffered&&!install_calls&&unlinks==1&&!strcmp(state.error,"Close the game from HOME, then try again."));
 reset("0.7.1");install_worker(NULL);
 assert(state.screen==UpdateRestart&&must_exit&&install_calls==1&&canonical_calls==1&&finish_calls==1&&unlinks==1);
 reset("0.7.1");canonical_install=false;install_worker(NULL);
 assert(state.screen==UpdateRestart&&must_exit&&install_calls==1&&canonical_calls==0);
 reset("0.7.1");install_result=UPDATE_IO;recovery_result=UPDATE_RECOVERED;install_worker(NULL);
 assert(state.screen==UpdateRestart&&must_exit&&rollback_pending&&install_calls==1);
 reset("0.7.1");install_result=UPDATE_RECOVERY_REQUIRED;recovery_result=UPDATE_INSTALLED;install_worker(NULL);
 assert(state.screen==UpdateRestart&&must_exit&&!rollback_pending&&!state.error);
 reset("0.7.1");current_hos=24u<<16;update_only=true;install_result=UPDATE_RECOVERY_REQUIRED;recovery_result=UPDATE_UNSAFE_ROLLBACK;install_worker(NULL);
 assert(state.screen==UpdateRecoveryBlocked&&!must_exit&&!rollback_pending);
 assert(!strcmp(state.error,"Move lanywhere/.update off the SD card, then install the complete SD package."));
 reset("0.7.1");install_result=UPDATE_IO;recovery_result=UPDATE_RECOVERY_REQUIRED;install_worker(NULL);
 assert(state.screen==UpdateRecoveryBlocked&&install_calls==1);
 reset("0.7.1");network_result=UpdateNetworkUnavailable;install_worker(NULL);
 assert(state.screen==UpdateFailed&&download_calls==1&&!install_calls);
 reset("0.7.1");network_result=UpdateNetworkIo;install_worker(NULL);
 assert(state.screen==UpdateFailed&&state.error&&download_calls==1&&!install_calls&&!must_exit);
 assert(!strcmp(state.error,"Could not save the download to the SD card."));
 reset("0.7.1");install_result=UPDATE_IO;install_worker(NULL);
 assert(state.screen==UpdateFailed&&state.error&&install_calls==1&&!must_exit);
 assert(!strcmp(state.error,"Could not prepare the installation files on the SD card."));
 reset("0.7.1");install_result=UPDATE_SIGNATURE;install_worker(NULL);
 assert(state.screen==UpdateFailed&&install_calls==1&&!must_exit);
 reset("0.7.1");install_result=UPDATE_RECOVERY_CONFLICT;install_worker(NULL);
 assert(state.screen==UpdateFailed&&install_calls==1&&!must_exit);
 assert(!strcmp(state.error,"Move switch/lanywhere-recovery.nro off the SD card, then retry."));
 reset("0.7.1");safe_before=false;canonical_path=false;install_worker(NULL);
 assert(state.screen==UpdateFailed&&!download_calls&&!install_calls);
 reset("0.7.0");cancel_after_download=true;install_worker(NULL);
 assert(state.screen==UpdateCurrent&&!install_calls&&unlinks==1);
 reset("0.7.1");cancel_at_commit=true;install_worker(NULL);
 assert(state.screen==UpdateOffered&&!install_calls&&unlinks==1&&lock_calls==1);
 puts("PASS: 14 actual install-worker transitions, plus 4 check results, including older and invalid offers");
 reset("0.7.0");update_only=true;current_hos+=0x100u;
 check_result=UPDATE_OLDER;check_worker(NULL);assert(state.screen==UpdateNoCompatible&&!state.manifest.version[0]&&!hos_calls);
 run_modal("AB");assert(base_calls==2&&!download_calls&&!install_calls&&strstr(rendered,"No compatible update yet"));
 assert(strstr(rendered,"Contact the maintainers")&&strstr(rendered,"/issues")&&strstr(rendered,"Exit"));
 assert(strstr(rendered,"does not support HOS")&&!strstr(rendered,"Repair installation"));
 ui_set_language(true,false);check_result=UPDATE_NO_UPDATE;check_worker(NULL);
 run_modal("AB");assert(state.screen==UpdateNoCompatible&&!state.manifest.version[0]&&!hos_calls&&!install_calls);
 assert(strstr(rendered,"暂无兼容更新")&&strstr(rendered,"联系维护者")&&strstr(rendered,"暂不支持系统")&&strstr(rendered,"检查更新"));
 ui_set_language(false,false);check_result=UPDATE_UNSUPPORTED;check_worker(NULL);
 assert(state.screen==UpdateFailed&&!state.manifest.version[0]&&!hos_calls);
 check_result=UPDATE_OK;hos_result=UPDATE_UNSUPPORTED;check_worker(NULL);
 assert(state.screen==UpdateNoCompatible&&!state.manifest.version[0]&&hos_calls==1);
 hos_result=UPDATE_SIGNATURE;check_worker(NULL);assert(state.screen==UpdateFailed&&!state.manifest.version[0]);
 hos_result=UPDATE_INVALID;check_worker(NULL);assert(state.screen==UpdateFailed&&!state.manifest.version[0]);
 hos_result=UPDATE_OK;hos_network_result=UpdateNetworkUnavailable;check_worker(NULL);
 assert(state.screen==UpdateFailed&&!state.manifest.version[0]);run_modal(".B");
 assert(hos_calls==4&&strstr(rendered,"Try again")&&!strstr(rendered,"No compatible update"));
 hos_network_result=UpdateNetworkOk;run_modal("AB");
 assert(UPDATE_OK==hos_result&&hos_calls==5&&state.screen==UpdateOffered&&!download_calls&&!install_calls);
 assert(strstr(rendered,"Download and install")&&strstr(rendered,"0.7.1"));
 run_modal("AB");assert(!install_calls); /* First frame cannot consent to unseen offers. */
 assert(run_modal(".AB")&&install_calls==1&&canonical_calls==1&&state.screen==UpdateRestart);
 reset("0.7.0");update_only=true;current_hos=0;check_worker(NULL);
 run_modal(".B");assert(state.screen==UpdateFailed&&!state.manifest.version[0]&&!download_calls&&strstr(rendered,"Could not read the system"));
 reset("0.7.0");check_result=UPDATE_NO_UPDATE;check_worker(NULL);
 assert(!hos_calls&&state.screen==UpdateCurrent&&run_modal(".AB")&&install_calls==1);
 puts("PASS: unsupported HOS, bilingual status and contact, retry, no downgrade or forced update, compatible install and normal repair");
}
'''.replace('/* UPDATE_ROOT */',re.search(r'^#define UpdateRoot .+$',source,re.M).group()).replace('/* TYPES */',types)
harness = harness.replace('/* FUNCTIONS */','\n'.join(function(signature) for signature in [
    'static const char *network_error(', 'static const char *core_error(', 'static void install_worker(',
    'static void check_worker(', 'bool update_ui_available(']))
colors = '\n'.join(line for line in source.splitlines() if line.startswith('static const u32'))
harness = harness.replace('/* MODAL */',colors+'\n'+'\n'.join(function(signature) for signature in [
    'static const char *screen_title(', 'static void draw_release_note(', 'static void draw_update(',
    'bool update_ui_changed(', 'bool update_ui_open(']))
with tempfile.TemporaryDirectory(prefix='update-install-ui-') as temporary:
    directory=Path(temporary);(directory/'test.c').write_text(harness)
    subprocess.run([os.environ.get('CC','cc'),'-std=c11','-D_DEFAULT_SOURCE','-Wall','-Wextra','-Werror',
                    '-I'+str(ROOT/'source'),'-I'+str(ROOT/'tests/preview'),str(ROOT/'source/ui_text.c'),
                    str(directory/'test.c'),'-o',str(directory/'test')],check=True)
    subprocess.run([str(directory/'test')],check=True)
