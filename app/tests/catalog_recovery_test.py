#!/usr/bin/env python3
"""Exercise the reported Olunira LCID and stale error through the actual app paths."""
import importlib.util
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'app/source'
spec = importlib.util.spec_from_file_location('routes', ROOT / 'app/tests/input_routing_test.py')
routes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routes)
main = (SOURCE / 'main.c').read_text()
game_type = re.search(r'typedef struct\s*\{[^}]*\}\s*GameInfo;', main).group()
status = main[main.index('typedef struct {\n    u8 state,'):main.index('static Service g_lanywhere;')]
view_at = main.index('typedef struct {\n    LanywhereStatus st;')
view = main[view_at:main.index('} View;', view_at) + len('} View;')]
code = '\n'.join(routes.function(main, 'static ' + name) for name in (
    'const GameInfo *local_game_info(', 'CatalogMatch room_catalog_match(', 'bool game_info_has_lcid(',
    'const char *room_title(', 'const char *room_title_note(', 'void poll_lanywhere(', 'bool show_room_notice(',
    'bool show_matching(', 'bool can_change_provider(',
))

harness = r'''
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "game_catalog.h"
#include "lobby_model.h"
#include "relay_config.h"
#include "ui_text.h"
#include "../../common/game_identity_text.h"
typedef uint8_t u8; typedef uint32_t u32; typedef uint64_t u64; typedef int32_t s32;
typedef int Result;
#define serviceDispatch(...) 1
typedef struct { void *px; int w,h; } Image;
#define TR(es,en) ui_tr((es),(en))
#define R_SUCCEEDED(r) ((r)==0)
#define ROOM_NOTICE_MS 6000
''' + status + '\n' + game_type + '\n' + view + r'''
static GameCatalog g_catalog;
static GameInfo local;
static bool g_zh, have_local, ipc_ok=true;
static u64 queried, clock_ms;
static LanywhereStatus observed;
static u64 now_ms(void) { return clock_ms; }
static const GameInfo *game_info(u64 id) { queried=id; return have_local && id==local.id ? &local : NULL; }
static int lanywhere_status(LanywhereStatus *out) { *out=observed;return !ipc_ok; }
static int lanywhere_match_status(LobbyMatch *out) { *out=(LobbyMatch){0};return 0; }
static u32 lanywhere_host_regions(u32 caps) { (void)caps; return 0; }
static void read_direct_host(View *v) { (void)v; }
''' + code + r'''
int main(int argc, char **argv)
{
    assert(argc==2);
    FILE *f=fopen(argv[1],"rb");assert(f && fseek(f,0,SEEK_END)==0);
    size_t size=(size_t)ftell(f); rewind(f);
    unsigned char *data=malloc(size); assert(data && fread(data,1,size,f)==size); fclose(f);
    assert(!game_catalog_open(&g_catalog,data,size-1));
    assert(game_catalog_open(&g_catalog,data,size));
    assert(g_catalog.title_count > 1000);
    CatalogGameChoice choices[6]; size_t next;
    size_t found=0;
    const char *queries[] = {"sWoRd", "Pokémon Sword", "Pokemon Sword", "ＰＯＫＥＭＯＮ Sword",
                             "Pokémon", "宝可梦剑", "宝可梦 Sword", "寶可夢"};
    for (unsigned q=0;q<sizeof(queries)/sizeof(*queries);q++) {
        size_t search_offset=0;
        bool have_sword=false;
        do {
            found=game_catalog_choices(&g_catalog,queries[q],search_offset,choices,6,&next);
            for(size_t i=0;i<found;i++) if(choices[i].game_id==UINT64_C(0x0100ABF008968000)) have_sword=true;
            search_offset=next;
        } while(search_offset!=SIZE_MAX);
        assert(have_sword);
    }
    assert(game_catalog_choices(&g_catalog,"宝可梦",0,choices,6,&next)>0);
    const struct { const char *query; u64 primary, second; } pairs[] = {
        {"宝可梦朱",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"寶可梦朱紫",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"Pokémon SV",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"寶可夢紫",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"Pokémon Violet",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"Pokemon Scarlet",0x0100A3D008C5C000,0x01008F6008C5E000},
        {"Pokemon Shield",0x0100ABF008968000,0x01008DB008C2C000},
        {"寶可夢劍",0x0100ABF008968000,0x01008DB008C2C000},
        {"宝可夢劍盾",0x0100ABF008968000,0x01008DB008C2C000},
        {"宝可梦盾",0x0100ABF008968000,0x01008DB008C2C000},
        {"宝可梦伊布",0x010003F003A34000,0x0100187003A36000},
        {"LGPE",0x010003F003A34000,0x0100187003A36000},
        {"Pokemon Eevee",0x010003F003A34000,0x0100187003A36000},
        {"寶可夢晶燦鑽石",0x0100000011D90000,0x010018E011D92000},
        {"宝可梦明亮珍珠",0x0100000011D90000,0x010018E011D92000},
        {"BDSP",0x0100000011D90000,0x010018E011D92000},
    };
    for(size_t q=0;q<sizeof(pairs)/sizeof(*pairs);q++){
        size_t search_offset=0,matches=0;
        do {
            found=game_catalog_choices(&g_catalog,pairs[q].query,search_offset,choices,6,&next);
            if(!search_offset)assert(found&&choices[0].game_id==pairs[q].primary);
            for(size_t i=0;i<found;i++){
                if(choices[i].game_id==pairs[q].primary)matches++;
                assert(choices[i].game_id!=pairs[q].second);
            }
            search_offset=next;
        }while(search_offset!=SIZE_MAX);
        assert(matches==1);
    }
    assert(game_catalog_choices(&g_catalog,"no-such-game-000xyz",0,choices,6,&next)==0 && next==SIZE_MAX);
    size_t offset=0,total=0;u64 previous=0;
    do {
        found=game_catalog_choices(&g_catalog,"",offset,choices,6,&next);
        for(size_t i=0;i<found;i++) {
            assert(choices[i].game_id && choices[i].game_id!=UINT64_MAX);
            if(choices[i].title.kind==CatalogEqualId) {assert(choices[i].game_id>previous);previous=choices[i].game_id;}
            assert(choices[i].title.kind==CatalogCommunication || choices[i].title.kind==CatalogShared || choices[i].title.kind==CatalogEqualId);
            total++;
        }
        assert(next==SIZE_MAX || next>offset);offset=next;
    } while(offset!=SIZE_MAX);
    /* One shared choice per pair removes exactly four secondary rows. */
    assert(total+4==g_catalog.title_count);
    const u64 sword=UINT64_C(0x0100ABF008968000);
    LobbyGroup room={.game_id=sword}; char fallback[128];
    CatalogMatch id=room_catalog_match(&room);
    assert(!id.app_id && id.kind==CatalogShared);
    ui_set_language(false,false);
    const char *name=room_title(&room,fallback,sizeof(fallback));
    assert(strstr(name,"Pokémon™ Sword") && strstr(name,"Pokémon™ Shield"));
    assert(!strcmp(room_title_note(&room),"Shared game ID"));
    room.application_id=sword; room.metadata_flags=LOBBY_META_HOST;
    strcpy(room.title_en,"Pokémon™ Sword"); strcpy(room.title_zh,"Pokémon™ Sword");
    g_zh=true; ui_set_language(true,false);
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"宝可梦 剑"));

    const u64 mario=UINT64_C(0x0100152000022000);
    room=(LobbyGroup){.game_id=mario,.application_id=mario,.metadata_flags=LOBBY_META_HOST};
    strcpy(room.title_en,"Mario Kart 8 Deluxe"); strcpy(room.title_zh,"Mario Kart 8 Deluxe");
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"马力欧卡丁车8 豪华版"));
    have_local=true; local.id=mario; local.installed=true; local.name_preferred=true; local.lcids[0]=mario;
    strcpy(local.name,"Mario Kart 8 Deluxe");
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"马力欧卡丁车8 豪华版"));
    have_local=false;
    local=(GameInfo){0};

    const u64 divinity=UINT64_C(0x010027400CDC6000);
    room=(LobbyGroup){.game_id=divinity};
    g_zh=false; ui_set_language(false,false);
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"Divinity: Original Sin 2 - Definitive Edition"));
    assert(!strcmp(room_title_note(&room),"Catalog match")); /* Inventory unavailable is not proof of absence. */
    have_local=true; local.id=divinity;local.install_checked=true;
    assert(!strcmp(room_title_note(&room),"Not installed") && queried==divinity);
    local.installed=true;
    local.name_preferred=true;
    strcpy(local.name,"Divinity from local NS");
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"Divinity: Original Sin 2 - Definitive Edition"));
    local.lcids[0]=divinity;
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"Divinity: Original Sin 2 - Definitive Edition"));
    assert(!room_title_note(&room));
    assert(!local_game_info(&room)); /* Catalog fallback does not confer launch permission. */
    local.installed=false; g_zh=true; ui_set_language(true,false);
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"神界：原罪2 - 终极版"));
    assert(!strcmp(room_title_note(&room),"未安装"));
    room.game_id=UINT64_C(0x0100A3D008C5C000);
    assert(strstr(room_title(&room,fallback,sizeof(fallback)),"宝可梦 紫"));
    assert(!strcmp(room_title_note(&room),"共用游戏 ID"));
    room.game_id=UINT64_MAX;
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"未提供游戏信息"));
    room.game_id=0;
    assert(!strcmp(room_title(&room,fallback,sizeof(fallback)),"未提供游戏信息"));
    room.game_id=UINT64_C(0xDEADBEEFDEADBEEF);
    assert(strstr(room_title(&room,fallback,sizeof(fallback)),"DEADBEEFDEADBEEF"));

    View v={.count=1,.config_state=RelayConfigReady,.discovery=LobbyDiscoveryLegacy};
    observed.state=StateError;
    strcpy(observed.error,"se perdió la conexión con el servidor");
    poll_lanywhere(&v);
    assert(!show_room_notice(&v,clock_ms) && can_change_provider(&v));
    v.count=-1;
    assert(show_room_notice(&v,clock_ms));
    ipc_ok=false;
    poll_lanywhere(&v);
    assert(!show_room_notice(&v,clock_ms) && !can_change_provider(&v));
    ipc_ok=true;
    v.count=1;
    observed.state=StateConnecting;
    strcpy(observed.error,"Reconnecting to the room.");
    poll_lanywhere(&v);
    assert(show_room_notice(&v,12000) && !can_change_provider(&v)); /* Lobby online, game recovering. */
    clock_ms=12000;
    observed.state=StateInRoom;observed.error[0]=0;
    poll_lanywhere(&v);
    assert(!show_room_notice(&v,clock_ms));
    observed.state=StateError;
    strcpy(observed.error,"Room session expired. Rejoin from the game.");
    poll_lanywhere(&v);
    assert(show_room_notice(&v,clock_ms) && !show_room_notice(&v,clock_ms+6000));
    assert(lobby_query_delay_ms(-1,ListStatusNetwork,1)==1250);
    assert(lobby_query_delay_ms(-1,ListStatusTimeout,2)==2500);
    assert(lobby_query_delay_ms(-1,ListStatusBusy,400)==10000);
    assert(lobby_query_delay_ms(0,ListStatusOk,400)==5000);
    free(data);
    puts("Actual app paths: screenshot game, language, absent/unknown/installed distinction, session and lobby recovery, bounded retry");
}
'''

with tempfile.TemporaryDirectory(prefix='lanywhere-catalog-recovery-') as temporary:
    tmp = Path(temporary)
    source, exe, table = tmp / 'fixture.c', tmp / 'fixture', tmp / 'game_catalog.bin'
    source.write_text(harness)
    subprocess.run([sys.executable, str(ROOT / 'scripts/compile-title-catalog.py'), str(table)], check=True)
    cc = shlex.split(os.environ.get('CC', 'cc'))
    subprocess.run(cc + ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I' + str(SOURCE), str(source),
                         str(SOURCE / 'game_catalog.c'), str(SOURCE / 'lobby_model.c'), str(SOURCE / 'ui_text.c'),
                         '-o', str(exe)], check=True)
    subprocess.run([str(exe), str(table)], check=True)
