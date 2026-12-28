#!/usr/bin/env python3
"""Compile unchanged drawing functions extracted from main.c with explicit sample data.

The extraction avoids emulating console services. It is not a full-app runtime test.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent.parent / 'source'
FUNCTIONS = ['tr_error', 'button_mask', 'add_zone', 'touch_action_at', 'hosting_node_label', 'storage_health_text', 'show_matching', 'external_room_expired', 'supports_reserved', 'is_self_network', 'can_enter_game_password', 'room_password_allows_launch', 'match_state_text', 'list_error_title', 'status_pill', 'seats',
             'local_game_info', 'room_catalog_match', 'game_info_has_lcid', 'room_title', 'direct_host_title', 'display_game_icon', 'room_title_note', 'provider_label', 'region_label', 'group_card', 'draw_room_password_panel', 'matching_column', 'network_offline_hint', 'list_error_hint', 'groups_column', 'can_change_visibility', 'can_change_provider', 'can_change_host_region', 'current_host_line_available', 'is_self_room_context', 'can_share_game_password', 'provider_column', 'private_column',
             'appointment_entry_available', 'side_column', 'room_board_available',
             'draw_brand', 'draw_update_action', 'board_game_title', 'board_room_node', 'board_room_region', 'draw_room_board', 'draw_phone_link', 'draw_board_header', 'draw_password_visibility', 'draw_update_entry', 'draw_appointments_link', 'draw_board_route', 'draw', 'draw_no_service']


def block_end(source, start):
    depth, quote, comment, escaped = 0, '', '', False
    i = start
    while i < len(source):
        c, pair = source[i], source[i:i + 2]
        if comment:
            if comment == '//' and c == '\n': comment = ''
            elif comment == '/*' and pair == '*/': comment = ''; i += 1
        elif quote:
            if escaped: escaped = False
            elif c == '\\': escaped = True
            elif c == quote: quote = ''
        elif pair in ('//', '/*'): comment = pair; i += 1
        elif c in ('"', "'"): quote = c
        elif c == '{': depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0: return i + 1
        i += 1
    raise ValueError('Unclosed source block')


def function(source, name):
    found = re.search(r'^(?:static )?[^\n ]+[^\n]*\b' + name + r'\s*\(', source, re.M)
    if not found: raise ValueError('Missing rendering function: ' + name)
    opening = source.index('{', found.start())
    return source[found.start():block_end(source, opening)]


def typedef(source, name):
    found = re.search(r'typedef struct\s*\{[^}]*\}\s*' + name + r';', source)
    if not found: raise ValueError('Missing type: ' + name)
    return found.group()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    output = args.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    main_source = (SOURCE / 'main.c').read_text()
    node_source = (SOURCE / 'nodes_ui.c').read_text()
    prefixes = ('C_', 'MARGIN', 'LIST_W', 'SIDE_X', 'SIDE_W', 'FOOTER_Y', 'TOUCH_', 'NETWORK_ROW_')
    defines = '\n'.join(line for line in main_source.splitlines()
                        if line.startswith('#define ') and line.split()[1].startswith(prefixes))
    host_predicates = ['has_direct_host', 'owns_direct_room', 'has_pinned_direct_room']
    extracted = '\n\n'.join(function(main_source, name) for name in host_predicates + FUNCTIONS)
    node_labels = """static bool nodes_ui_valid(uint32_t id) { return id < NODE_CATALOG_COUNT || id == 13; }
static const char *nodes_ui_provider(uint32_t id) { return id == 13 ? "custom-13" : LanywhereNodes[id].provider; }
static const char *nodes_ui_location(uint32_t id);
static const char *nodes_ui_name(uint32_t id) { if (id == 13) return "Russia"; if (id == 0) return ui_text("Main server"); return id < NODE_CATALOG_COUNT ? (ui_chinese() ? LanywhereNodes[id].name_zh : LanywhereNodes[id].name_en) : ui_text("Unknown node"); }
""" + '\n\n'.join(function(node_source, name) for name in ('nodes_ui_region', 'nodes_ui_country')) + """
static const char *nodes_ui_location(uint32_t id) {
    if (id == 13) return "Moscow";
    if (id >= NODE_CATALOG_COUNT) return nodes_ui_region(NodeRegionUnknown);
    const LanywhereNode *node = &LanywhereNodes[id];
    return node->country[0] ? nodes_ui_country(node->country) : nodes_ui_region(node->region);
}
"""
    source = '''#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "gfx.h"
#include "guide.h"
#include "lobby_model.h"
#include "mobile_link.h"
#include "game_catalog.h"
static GameCatalog g_catalog;
#include "relay_config.h"
#include "ui_text.h"
#include "../../common/game_identity_text.h"
static bool g_es, g_zh, g_guide_open;
static int g_guide_page;
#define TR(es,en) ui_tr((es),(en))
enum { StateIdle, StateConnecting, StateInRoom, StateError };
enum { ListUnavailable = -3, ListConnecting = -2, ListOffline = -1 };
''' + '\n'.join(typedef(main_source, name) for name in ['LanywhereStatus', 'GameInfo', 'TouchZone', 'View']) + '\n' + defines + '''
static TouchZone g_zones[48];
static int g_zone_count;
static LobbyRoomId g_rendered_rooms[LOBBY_PAGE_SIZE];
static LobbyNodeRoom g_rendered_node_rows[LOBBY_PAGE_SIZE];
static bool g_board_title_animates, g_board_title_chinese;
static unsigned g_board_title_pane;
static u64 g_board_title_id, g_board_title_started;
static u64 preview_now_ms;
static u64 now_ms(void) { return preview_now_ms; }
''' + node_labels + '''
static GameInfo sample_games[2];
static const char *output_path;
static unsigned failures;
static bool sample_update_available;
static MobilePanel sample_phone;
const MobilePanel *mobile_panel(void) { return &sample_phone; }
bool mobile_has_invite(void) { return sample_phone.mode == MobileLinked && sample_phone.invite.id[0]; }
bool roomcircuit_storage_available(void) { return true; }
static bool update_ui_available(void) { return sample_update_available; }
static const char *update_ui_app_version(void) { return PREVIEW_APP_VERSION; }
static const char *update_ui_button_label(bool available) { return ui_text(available ? "Update available" : "Check updates"); }
static bool appointments_active(void) { return false; }
static void appointments_draw(const GameCatalog *catalog, void (*touch)(int,int,int,int,u64)) { (void)catalog; (void)touch; }
static const GameInfo *game_info(u64 id) {
    if (!id) return NULL;
    if (id == 0x0100ABF008968000ULL) {
        static GameInfo sword = { .id = 0x0100ABF008968000ULL, .install_checked = true };
        return &sword;
    }
    GameInfo *g = &sample_games[id % 2]; g->id = id; g->lcids[0] = id - 100;
    return g;
}
static void save_capture_if_requested(void) { if (sample_phone.active || !gfx_save_png(output_path)) failures++; }
''' + extracted + '\n' + (HERE / 'main_fixture.inc').read_text()
    version = json.loads((SOURCE.parents[1] / 'package.json').read_text())['version']
    source = source.replace('PREVIEW_APP_VERSION', json.dumps(version))
    flags = shlex.split(subprocess.check_output(['pkg-config', '--cflags', '--libs', 'freetype2', 'libpng'], text=True))
    with tempfile.TemporaryDirectory(prefix='main-preview-') as temporary:
        build = Path(temporary); generated = build / 'main_render.c'; generated.write_text(source)
        command = [os.environ.get('CC', 'cc'), '-std=c11', '-Wall', '-Wextra', '-Werror', '-DRELAY_PROFILE_FIXED=1', '-DUEvent=int',
                   '-I' + str(HERE), '-I' + str(SOURCE), str(generated), str(SOURCE / 'gfx.c'), str(SOURCE / 'guide.c'),
                   str(SOURCE / 'mobile_view.c'), str(SOURCE / 'mobile_qr.c'),
                   str(SOURCE / 'ui_text.c'), str(SOURCE / 'lobby_model.c'), str(SOURCE / 'game_catalog.c'), str(HERE / 'host_switch.c'),
                   '-o', str(build / 'main-preview')] + flags + ['-lm']
        subprocess.run(command, check=True)
        catalog = build / 'game-catalog.bin'
        subprocess.run([sys.executable, str(SOURCE.parents[1] / 'scripts/compile-title-catalog.py'), str(catalog)], check=True)
        result = subprocess.run([str(build / 'main-preview'), str(output), str(catalog)], capture_output=True, text=True)
        if result.returncode:
            print(result.stdout, end="")
            print(result.stderr, end="", file=sys.stderr)
            result.check_returncode()
        (output / 'extracted-main-render.c').write_text(source)
    print(result.stdout, end='')
    paths = [SOURCE / name for name in ['main.c', 'gfx.c', 'gfx.h', 'ui_text.c', 'ui_text.h', 'guide.c', 'guide.h',
                                       'lobby_model.c', 'lobby_model.h', 'game_catalog.c', 'game_catalog.h', 'relay_config.h',
                                       'nodes_ui.c', 'mobile_view.c', 'mobile_link.h', 'mobile_qr.c', 'mobile_qr.h']]
    paths += [SOURCE.parent.parent / 'common' / name for name in ['relay_profile.h', 'regional_relay.h']]
    paths += [HERE / 'main_fixture.inc', HERE / 'render_main.py', HERE / 'host_switch.c', HERE / 'switch.h']
    report = {
        'scope': 'Unchanged main.c drawing functions plus actual gfx.c/ui_text.c, with declared sample rooms and game metadata',
        'switch_hardware_capture': False, 'full_app_runtime_test': False,
        'functions': FUNCTIONS, 'checks': result.stdout.strip(),
        'source_sha256': {os.path.relpath(path, SOURCE.parent): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths},
        'extracted_render_sha256': hashlib.sha256(source.encode()).hexdigest(),
        'images': [path.name for path in sorted(output.glob('main-*.png'))],
        'image_sha256': {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in sorted(output.glob('main-*.png'))},
    }
    (output / 'preview-report.json').write_text(json.dumps(report, indent=2) + '\n')


if __name__ == '__main__': main()
