// Explicitly synthetic preview data; no service or commercial game is exercised.
int main(int argc, char **argv)
{
    if (argc != 3 || !gfx_init()) return 2;
    FILE *table = fopen(argv[2], "rb");
    if (!table || fseek(table, 0, SEEK_END) != 0) return 2;
    const size_t bytes = (size_t)ftell(table);
    rewind(table);
    void *catalog = malloc(bytes);
    if (!catalog || fread(catalog, 1, bytes, table) != bytes || !game_catalog_open(&g_catalog, catalog, bytes))
        return 2;
    fclose(table);
    const char *scenes[] = { "empty-public", "empty-local", "populated", "selected", "friends-menu",
                             "friends-room", "public-room", "match-wait", "match-error", "offline",
                             "match-expired", "legacy-room-owner", "six-rooms-message", "no-service", "wrong-version",
                             "connection-error-list-ready", "language-unsaved", "guide-unsaved", "no-service-unsaved",
                             "network-choice", "unknown-game", "external-confirm", "lanplay-main", "lanplay-private-guard",
                             "network-config-unreadable", "network-config-invalid", "local-match", "inventory-error", "external-offline",
                             "olunira-catalog-restored", "game-password", "share-password",
                              "protected-and-full-rooms", "protected-room", "unlocked-room", "password-visibility", "unified-mixed", "regional-lobby", "regional-locked",
                              "community-lobby", "community-room","roomcircuit-lobby","roomcircuit-filtered","roomcircuit-rail-focus","roomcircuit-empty",
                              "direct-owned-room", "direct-guest-shared-password", "roomcircuit-update-available",
                              "mobile-scan", "mobile-confirm", "mobile-linked", "mobile-invite", "mobile-review",
                              "mobile-unlink", "mobile-expired", "mobile-storage", "mobile-badge" };
    for (int zh = 0; zh < 2; zh++) {
        g_zh = zh != 0; ui_set_language(g_zh, false);
        snprintf(sample_games[0].name, sizeof(sample_games[0].name), "%s", zh ? "示例游戏：多人冒险与合作挑战" : "Sample game: multiplayer adventure");
        snprintf(sample_games[1].name, sizeof(sample_games[1].name), "%s", zh ? "示例竞速游戏：特别纪念版" : "Sample racing game: special edition");
        sample_games[0].installed = sample_games[1].installed = true;
        static u32 sample_icon[16 * 16];
        for (unsigned pixel = 0; pixel < 16 * 16; pixel++) sample_icon[pixel] = 0xFF529FD1;
        sample_games[0].icon = (Image){ .px = sample_icon, .w = 16, .h = 16 };
        if (gfx_text_width(20, network_offline_hint("lanplay-de-servegame")) > LIST_W - 56) {
            fprintf(stderr, "External offline hint exceeds visible width (language %d)\n", zh); failures++;
        }
        for (unsigned scene = 0; scene < sizeof(scenes) / sizeof(scenes[0]); scene++) {
            g_guide_open = false;
            sample_phone = (MobilePanel){0};
            sample_update_available = scene == 47;
            View v = {0};
            v.sel = -1; v.next_page = LOBBY_PAGE_END; v.config_state = RelayConfigReady;
            v.discovery = LobbyDiscoveryLegacy;
            strcpy(v.config.provider, "self"); v.capabilities = LOBBY_CAP_RESERVED_MATCH;
            v.config.public_groups = true; v.match_available = true; v.status_valid = true; v.response_ms = 86;
            if (scene == 1) v.config.public_groups = false;
            if (scene == 2 || scene == 3 || scene == 11 || scene == 12) {
                v.count = LOBBY_PAGE_SIZE; v.next_page = LOBBY_PAGE_SIZE;
                for (int i = 0; i < LOBBY_PAGE_SIZE; i++) {
                    snprintf(v.groups[i].code, sizeof(v.groups[i].code), "ABCD%02d", i);
                    v.groups[i].game_id = 100 + i; v.groups[i].players = i + 1; v.groups[i].max_players = 8;
                    v.groups[i].application_id = 200 + i; v.groups[i].metadata_flags = LOBBY_META_HOST;
                    snprintf(v.groups[i].host, sizeof(v.groups[i].host), "%s", zh ? "这是一位房主的显示昵称" : "A longer host nickname");
                }
            }
            if (scene == 3) { v.sel = 2; v.selection = lobby_room_id(&v.groups[2]); }
            if (scene == 4) v.private_panel = true;
            if (scene == 5) {
                v.private_room = v.private_panel = true; v.st.state = StateInRoom;
                v.st.member_count = 8; snprintf(v.st.code, sizeof(v.st.code), "ABC234");
            }
            if (scene == 6) { v.st.state = StateInRoom; v.st.game_id = 100; v.st.member_count = 3; }
            if (scene == 7 || scene == 8) {
                v.match.mode = LobbyQuick; v.match.state = scene == 7 ? MatchWaitScan : MatchError;
                v.match.ttl_seconds = 90;
                if (scene == 8) snprintf(v.match.error, sizeof(v.match.error), "UDP offline; reconnect failed");
            }
            if (scene == 9) v.count = ListOffline;
            if (scene == 10) { v.match.mode = LobbyQuick; v.match.state = MatchExpired; }
            if (scene == 12) snprintf(v.message, sizeof(v.message), "%s", zh ? "选择的房间已关闭，请重新选择。" : "The selected room closed. Choose another room.");
            if (scene == 15) { v.st.state = StateError; v.room_notice_visible = true; snprintf(v.st.error, sizeof(v.st.error), "UDP offline; reconnect failed"); }
            if (scene == 17) { g_guide_open = true; g_guide_page = 0; }
            if (scene == 19) { v.provider_panel = true; v.provider_choice = 1; }
            if (scene == 20) {
                v.count = 1; strcpy(v.groups[0].code,"ABC234"); v.groups[0].game_id = 0x1122334455667788ULL;
            }
            if (scene == 21) {
                v.capabilities = 0; v.external_confirm = true; v.pinned.game_id = 100;
                v.pinned_group.game_id = 100; v.pinned_group.application_id = 200; v.pinned_group.metadata_flags = LOBBY_META_HOST;
                strcpy(v.message, "Room not reserved. Press A to open the game and search.");
            }
            if (scene == 22) strcpy(v.config.provider, "lanplay-nl");
            if (scene == 23) { strcpy(v.config.provider, "lanplay-br"); v.private_panel = true; }
            if (scene == 24) { v.config_state = RelayConfigFileError; v.count = ListOffline; }
            if (scene == 25) { v.config_state = RelayConfigInvalid; v.count = ListOffline; }
            if (scene == 26) {
                v.count = 1; strcpy(v.groups[0].code,"ABC234"); v.groups[0].game_id = 100;
                v.groups[0].application_id = 200; v.groups[0].metadata_flags = LOBBY_META_LOCAL;
                v.groups[0].players = 1; v.groups[0].max_players = 4;
                strcpy(v.groups[0].title_en,"Example local game"); strcpy(v.groups[0].title_zh,"示例本机游戏");
            }
            if (scene == 27) v.inventory_error = true;
            if (scene == 28) { v.count = ListOffline; strcpy(v.config.provider, "lanplay-de-servegame"); }
            if (scene == 29) {
                v.count = 1; v.sel = 0; v.capabilities = 0; v.st.state = StateError;
                strcpy(v.config.provider, "lanplay-cn-olunira");
                strcpy(v.st.error, "se perdió la conexión con el servidor");
                v.groups[0] = (LobbyGroup){.code="ABC234",.game_id=0x0100ABF008968000ULL,.players=1,.max_players=2,.host="Sample host"};
            }
            if (scene == 30) {
                v.match.mode = LobbyExact; v.match.state = MatchAssigned;
                v.pinned = (LobbyRoomId){.code="ABC234",.game_id=100};
                v.pinned_group = (LobbyGroup){.game_id=100,.application_id=200,.metadata_flags=LOBBY_META_HOST};
                strcpy(v.password.value, "00Ab-Cd 7");
            }
            if (scene == 31) {
                v.st = (LanywhereStatus){.state=StateInRoom,.game_id=100,.code="ABC234"};
                v.capabilities |= ROOM_PASSCODE_CAPABILITY;
            }
            if (scene == 32) {
                v.capabilities |= ROOM_ACCESS_CAPABILITY;
                v.count = 2;
                v.groups[0] = (LobbyGroup){.code="ABC234",.game_id=100,.application_id=200,.metadata_flags=LOBBY_META_HOST,
                    .room_access=RoomAccessHidden,.players=2,.max_players=4,.host="Sample host"};
                v.groups[1] = (LobbyGroup){.code="ABC235",.game_id=100,.application_id=200,.metadata_flags=LOBBY_META_HOST,
                    .room_access=RoomAccessHidden,.players=4,.max_players=4,.host="Sample host"};
            }
            if (scene == 33 || scene == 34) {
                v.capabilities |= ROOM_ACCESS_CAPABILITY;
                v.match.mode = LobbyExact;
                v.match.state = scene == 33 ? MatchExpired : MatchWaitScan;
                v.pinned = (LobbyRoomId){.code="ABC234",.game_id=100};
                v.pinned_group = (LobbyGroup){.game_id=100,.application_id=200,.metadata_flags=LOBBY_META_HOST,
                    .room_access=RoomAccessHidden};
                v.password = (RoomPasswordView){.room=v.pinned,.locked=true,.unlocked=scene == 34};
            }
            if (scene == 35) v.password_edit.active = true;
            if (scene == 36) {
                v.discovery = LobbyDiscoveryUnified;
                v.unified = (UnifiedPage){.count=3,.snapshot=91,.available=4,.total=13,.next=UNIFIED_LOBBY_END};
                v.count = 3;
                strcpy(v.config.provider, "lanplay-nl");
                for (int i = 0; i < v.count; ++i) {
                    v.groups[i] = (LobbyGroup){.code="ABC234",.game_id=100,.application_id=200,
                        .metadata_flags=LOBBY_META_HOST,.players=2,.max_players=4,.host="Sample host"};
                }
                strcpy(v.sources[0], "self");
                strcpy(v.sources[1], "lanywhere-public");
                strcpy(v.sources[2], "lanplay-nl");
            }
            if (scene >= 37 && scene <= 40) {
                v.discovery = LobbyDiscoveryUnified;
                v.capabilities |= REGIONAL_LOBBY_CAPABILITY | ROOM_ACCESS_CAPABILITY;
                v.unified = (UnifiedPage){.count=2,.snapshot=91,.available=14,.total=14,.next=UNIFIED_LOBBY_END};
                v.host_region_available = true;
                v.host_regions = 1u << (scene >= 39 ? RelayRegionCommunity : RelayRegionEurope);
                v.host_region = scene == 37 ? RelayRegionEurope : scene == 39 ? RelayRegionCommunity : RelayRegionDefault;
                v.count = 2;
                for (int row = 0; row < v.count; ++row) {
                    v.groups[row] = (LobbyGroup){.code="ABC234",.game_id=100,.application_id=200,
                        .metadata_flags=LOBBY_META_HOST,.players=2,.max_players=4,.host="Sample host"};
                }
                v.groups[1].room_access = scene >= 39 ? RoomAccessNone : RoomAccessHidden;
                strcpy(v.sources[0], "self");
                strcpy(v.sources[1], scene >= 39 ? REGION_PROVIDER_COMMUNITY : REGION_PROVIDER_EU);
                if (scene == 38) {
                    v.pinned = lobby_room_id_on(&v.groups[1],v.sources[1]);
                    v.pinned_group = v.groups[1];
                    v.match = (LobbyMatch){.mode=LobbyExact,.state=MatchAssigned,.game_id=100,.room="ABC234",.players=2,.target=4};
                    v.password = (RoomPasswordView){.room=v.pinned,.locked=true};
                }
                if (scene == 40) {
                    v.external_confirm = true;
                    v.pinned = lobby_room_id_on(&v.groups[1], v.sources[1]);
                    v.pinned_group = v.groups[1];
                    snprintf(v.message, sizeof(v.message), "%s", ui_text("Press A to open the game, then search in Local Wireless."));
                    v.match = (LobbyMatch){.mode=LobbyExact,.state=MatchWaitScan,.game_id=100,.room="ABC234"};
                }
            }
            if (scene >= 41) {
                v.discovery = LobbyDiscoveryUnified;
                v.node_directory = v.node_picker_available = true;
                v.host_info_valid = true;
                v.host_info.status = NodeHostReady;
                snprintf(v.host_info.name, sizeof(v.host_info.name), "%s", "Main server");
                v.region_filter = 255;
                if (scene == 41) {
                    v.page_index = 1;
                    v.next_page = 2 * LOBBY_PAGE_SIZE;
                }
                v.count = scene == 44 ? 0 : scene == 42 ? 3 : 6;
                v.game_filter = scene == 42 ? 100 : 0;
                for (int i = 0; i < v.count; ++i) {
                    v.groups[i] = (LobbyGroup){.game_id=i < 3 ? 100 : 101+i,.application_id=i < 3 ? 200 : 201+i,
                        .metadata_flags=LOBBY_META_HOST,.players=(unsigned)i%4+1,.max_players=4};
                    snprintf(v.groups[i].code,sizeof(v.groups[i].code),"ABCD%02d",i);
                    unsigned node = i==0 ? 0 : i==1 ? 2 : i==2 ? 7 : (unsigned)i;
                    snprintf(v.sources[i], sizeof(v.sources[i]), "%s", LanywhereNodes[node].provider);
                    v.node_rows[i].node_id = node;
                }
                if (v.count > 2) {
                    v.groups[1].room_access=RoomAccessHidden;
                    v.groups[2].players=4;
                    snprintf(v.room_versions[0], sizeof(v.room_versions[0]), "%s", "3.0.5");
                    snprintf(v.room_versions[1], sizeof(v.room_versions[1]), "%s", "v1.12.4");
                }
                if (v.count == LOBBY_PAGE_SIZE)
                    snprintf(v.room_versions[5], sizeof(v.room_versions[5]), "%s", "4.0.1-hotfix.12");
                if (v.count) { v.sel=0; v.selection=lobby_room_id_on(&v.groups[0],v.sources[0]); }
            }
            if (scene == 45 || scene == 46) {
                v.count = 2;
                v.sel = -1;
                v.host_node = 7;
                snprintf(v.host_info.name, sizeof(v.host_info.name), "%s", LanywhereNodes[7].name_en);
                const char *game = zh ? "宝可梦 紫" : "Pokémon Violet";
                for (int i = 0; i < v.count; ++i) {
                    const char *room_code = i ? "ABC235" : "ABC234";
                    v.groups[i] = (LobbyGroup){.game_id=UINT64_MAX,.players=1,.max_players=4};
                    memcpy(v.groups[i].code,room_code,7);
                    snprintf(v.sources[i],sizeof(v.sources[i]),"%s",LanywhereNodes[7].provider);
                    v.node_rows[i] = (LobbyNodeRoom){.group=v.groups[i],.node_id=7,.flags=NodeRoomDirect,
                        .locator={.network_id={0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff},.bssid={2,3,4,5,6,7},.host_ip=0x0a0d0101}};
                    v.node_rows[i].locator.network_id[16] = i + 1;
                    memcpy(v.node_rows[i].locator.code,room_code,7);
                }
                if (scene == 45) {
                    v.st = (LanywhereStatus){.state=StateInRoom,.my_index=0,.game_id=UINT64_MAX,.code="ABC456"};
                    v.host_regions = RELAY_REGION_COMMUNITY_ACTIVE;
                    v.direct_host = (DirectRoomHost){.epoch=1,.node_id=7,.host_ip=v.node_rows[0].locator.host_ip,
                        .flags=DirectRoomHostActive | DirectRoomHostCanEdit};
                    memcpy(v.direct_host.network_id,v.node_rows[0].locator.network_id,sizeof(v.direct_host.network_id));
                    memcpy(v.direct_host.bssid,v.node_rows[0].locator.bssid,sizeof(v.direct_host.bssid));
                    snprintf(v.direct_host.title_en,sizeof(v.direct_host.title_en),"%s",game);
                } else {
                    v.external_confirm = true;
                    v.pinned_group = v.groups[0];
                    v.pinned_group.metadata_flags = LOBBY_META_HOST;
                    v.pinned_group.room_access = RoomAccessShared;
                    snprintf(v.pinned_group.title_en,sizeof(v.pinned_group.title_en),"%s",game);
                    v.pinned = lobby_room_id_on(&v.pinned_group,v.sources[0]);
                    v.pinned_node = (LobbyNodeSelection){.game_id=UINT64_MAX,.node_id=7,.locator=v.node_rows[0].locator};
                    v.password = (RoomPasswordView){.room=v.pinned,.direct=v.pinned_node,.value="SAMPLE-42"};
                    snprintf(v.message,sizeof(v.message),"%s",ui_text("Open the game from HOME, then search in Local Wireless."));
                }
            }
            if (scene >= 48) {
                const MobileMode modes[] = {MobileScan, MobileClaimed, MobileLinked, MobileLinked,
                    MobileReview, MobileRemove, MobileUnpaired, MobileStorageProblem, MobileLinked};
                sample_phone.mode = modes[scene - 48];
                sample_phone.active = scene != 56;
                if (scene == 56) {
                    v.node_picker_available = v.node_directory = true;
                    v.discovery = LobbyDiscoveryUnified;
                }
                strcpy(sample_phone.name, zh ? "北岛星光" : "Evening Tide");
                if (scene == 48 || scene == 49 || scene == 51 || scene == 52)
                    sample_phone.expires = preview_now_ms + 183000;
                if (scene == 48 && !mobile_qr_encode(&sample_phone.qr,
                     "https://192.0.2.80/#pair=5zVo2M2jSo5aG2Qyp5kbaUx7zCQ_52-l")) ++failures;
                if (scene == 49) strcpy(sample_phone.check, "031573");
                if (scene == 51 || scene == 52 || scene == 56) {
                    strcpy(sample_phone.invite.id, "preview-invite-01");
                    sample_phone.invite.node = 7;
                    sample_phone.invite.room.game_id = 0x0100ABF008968000ULL;
                    strcpy(sample_phone.invite.room.code, "AKD726");
                }
                if (scene == 52) {
                    sample_phone.candidate.group = (LobbyGroup){.game_id=sample_phone.invite.room.game_id,
                        .players=2, .max_players=4, .room_access=RoomAccessHidden, .host="Rowan"};
                    strcpy(sample_phone.candidate.version, "1.3.2");
                }
                if (scene == 54) sample_phone.notice = MobileCodeExpired;
            }
            char path[1024];
            snprintf(path, sizeof(path), "%s/main-%s-%s.png", argv[1], zh ? "zh" : "en", scenes[scene]);
            output_path = path;
            if (scene == 13 || scene == 14 || scene == 18) {
                g_guide_open = true; // Actual startup state before service checks.
                draw_no_service(scene == 14); save_capture_if_requested();
                if (touch_action_at(GFX_W - 100, FOOTER_Y + 30) != 0) {
                    fprintf(stderr, "No-service screen exposes an exit button\n"); failures++;
                }
                if (touch_action_at(360, 58) != TOUCH_UPDATE) {
                    fprintf(stderr, "No-service manual update action is not touchable in %s\n",path); failures++;
                }
            }
            else {
                draw(&v);
                // Real debug captures intentionally skip the password view.
                if ((scene == 30 || scene == 46 || sample_phone.active) && !gfx_save_png(path)) failures++;
                if (sample_phone.active) {
                    if (scene != 48 && touch_action_at(1200, 684) != HidNpadButton_A) ++failures;
                    if (scene == 48 && touch_action_at(1200, 684) != HidNpadButton_B) ++failures;
                    for (int i = 0; i < g_zone_count; ++i)
                        for (int j = i + 1; j < g_zone_count; ++j) {
                            TouchZone a = g_zones[i], b = g_zones[j];
                            if (a.x < b.x+b.w && a.x+a.w > b.x && a.y < b.y+b.h && a.y+a.h > b.y)
                                ++failures;
                        }
                }
                if (scene == 41 || scene == 56) {
                    const int x = GFX_W - MARGIN - gfx_button_width("-", ui_text("Appointments")) - 56;
                    if (touch_action_at(x, 42) != HidNpadButton_StickR) ++failures;
                }
                if (scene == 43) {
                    if (gfx_text_width(23, v.groups[0].title_en) > 600 && !g_board_title_animates) {
                        fprintf(stderr, "Focused long title did not enable scrolling in %s\n", path);
                        failures++;
                    }
                    char moved[1024];
                    snprintf(moved, sizeof(moved), "%s/main-%s-roomcircuit-title-scrolled.png", argv[1], zh ? "zh" : "en");
                    output_path = moved;
                    preview_now_ms += 1600;
                    draw(&v);
                }
            }
            if (scene == 19) {
                const int col_width = (LIST_W - 60) / 2;
                for (int i = 0; i < LOBBY_PROVIDER_COUNT; ++i) {
                    const int tx = MARGIN + 22 + (i % 2) * (col_width + 16) + 8;
                    const int ty = 174 + NETWORK_ROW_TOP + (i / 2) * NETWORK_ROW_STEP + 8;
                    if (174 + NETWORK_ROW_TOP + (i / 2) * NETWORK_ROW_STEP + NETWORK_ROW_HEIGHT > FOOTER_Y ||
                        gfx_text_width(18, provider_label(i)) > col_width - 100) {
                        fprintf(stderr, "Network option %d clips its label or footer in %s\n", i, path); failures++;
                    }
                    if (touch_action_at(tx, ty) != (TOUCH_NETWORK_CHOICE | (u64)i)) {
                        fprintf(stderr, "Network option %d is not touchable in %s\n", i, path); failures++;
                    }
                }
            }
            if (touch_action_at(1120, 62) == HidNpadButton_StickR) {
                fprintf(stderr, "Manual language touch remains in %s\n", path); failures++;
            }
            if ((scene == 0 || scene == 22) && touch_action_at(1180, 682) == HidNpadButton_Right) {
                fprintf(stderr, "Unnecessary guide shortcut remains in %s\n", path); failures++;
            }
            if ((scene == 0 || scene == 36) && touch_action_at(SIDE_X + 10, 105) != HidNpadButton_Minus) {
                fprintf(stderr, "Top Appointments link is not touchable in %s\n", path); failures++;
            }
            if (scene == 35 &&
                (touch_action_at(100, 310) != HidNpadButton_A || touch_action_at(100, 380) != HidNpadButton_X ||
                 touch_action_at(100, 450) != HidNpadButton_B)) {
                fprintf(stderr, "Password visibility buttons not touchable in %s\n", path); failures++;
            }
            if ((scene == 37 || scene == 39) && touch_action_at(SIDE_X + 20, 153) != HidNpadButton_Y) {
                fprintf(stderr, "Hosting line button is missing in %s\n", path); failures++;
            }
            if (scene == 45 &&
                (!owns_direct_room(&v, &v.node_rows[0]) || owns_direct_room(&v, &v.node_rows[1]) ||
                 touch_action_at(MARGIN + 8, FOOTER_Y + 30) != HidNpadButton_Y ||
                 touch_action_at(700,124) == HidNpadButton_Y)) {
                fprintf(stderr,"Hosted direct room controls failed in %s\n",path); failures++;
            }
            if (((scene >= 41 && scene <= 44) || scene == 47) &&
                ((touch_action_at(335, 42) == TOUCH_UPDATE) != (scene == 47) ||
                 touch_action_at(1200, 42) != HidNpadButton_Minus ||
                 touch_action_at(MARGIN + 8, FOOTER_Y + 30) != HidNpadButton_Y ||
                 (v.count && touch_action_at(60, 210) != TOUCH_CARD))) {
                fprintf(stderr,"RoomCircuit board controls not touchable in %s\n",path); failures++;
            }
            if (scene == 41) {
                const int next_x = 1222 - gfx_button_width("ZR", ui_text("Next"));
                const int prev_x = next_x - 24 - gfx_button_width("ZL", ui_text("Prev"));
                if (touch_action_at(prev_x + 6, 112) != HidNpadButton_ZL ||
                    touch_action_at(next_x + 6, 112) != HidNpadButton_ZR) {
                    fprintf(stderr, "Room list pagination is not touchable in %s\n", path); failures++;
                }
            }
            for (int i = 0; i < g_zone_count; i++) {
                TouchZone z = g_zones[i];
                if (z.x < 0 || z.y < 0 || z.x + z.w > GFX_W || z.y + z.h > GFX_H) {
                    fprintf(stderr, "Offscreen touch zone in %s: %d,%d %dx%d\n", path, z.x,z.y,z.w,z.h); failures++;
                }
                if ((scene == 4 || scene == 5 || scene == 7 || scene == 8 || scene == 10) &&
                    z.x >= SIDE_X && z.y >= 128 && z.y < FOOTER_Y && z.button != HidNpadButton_R) {
                    fprintf(stderr, "Unrelated sidebar action remains in %s\n", path); failures++;
                }
                if (scene == 36 && (z.button == HidNpadButton_StickL || z.button == HidNpadButton_Y ||
                                    z.button == HidNpadButton_X)) {
                    fprintf(stderr, "Unified lobby exposed the old network selection in %s\n", path); failures++;
                }
                if ((scene == 22 || scene == 40) && (z.button == HidNpadButton_Y || z.button == HidNpadButton_L)) {
                    fprintf(stderr, "LAN Play exposed private/quick action in %s\n", path); failures++;
                }
                if (scene == 23 && (z.button == HidNpadButton_A || z.button == HidNpadButton_X)) {
                    fprintf(stderr, "LAN Play stale private panel exposed create/join in %s\n", path); failures++;
                }
                if ((scene == 24 || scene == 25) && (z.button == HidNpadButton_StickL || z.button == HidNpadButton_Y || z.button == HidNpadButton_X)) {
                    fprintf(stderr, "Invalid network config exposed provider/private controls in %s\n", path); failures++;
                }
            }
        }
    }
    gfx_exit();
    printf("Host main UI: %zu sample-state images; %u touch/capture failures. Not a full-app or Switch runtime test.\n", 2 * sizeof(scenes)/sizeof(*scenes), failures);
    return failures ? 1 : 0;
}
