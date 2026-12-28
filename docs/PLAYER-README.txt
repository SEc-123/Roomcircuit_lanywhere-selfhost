RoomCircuit

中文

让支持本地无线的 Switch 游戏跨网联机。跨节点找房、测速选线路，或提前约局。

安装
在电脑解压，把 atmosphere、switch 和存在的 config 合并到 SD 卡根目录。覆盖同名文件，保留原目录和设置。
安装会替换相同模块 ID 的 ldn_mitm。重启进入兼容的 Atmosphère，再从相册打开 RoomCircuit。
   @CONNECTION_ZH@
语言跟随系统。中文系统显示中文，其他语言显示英文。
游戏需要玩家名称时，自动使用 Switch 主机名称。
应用、浮层与设置分别位于 switch/RoomCircuit/、switch/.overlays/ 和 config/RoomCircuit/。
自定义服务器安装包保留已有配置；新旧配置冲突时不会覆盖原文件。若仍有旧入口，请选择新路径中的 RoomCircuit.nro，确认后再手动移除旧入口。
从旧版升级前备份 lanywhere/ 和 switch/RoomCircuit/；不要在在线更新尚未完成时使用其他安装器。
如果游戏启动黑屏，完全关闭游戏，在浮层「控制」中关闭「联机插件」，再启动游戏。恢复联机时重新开启并重开游戏。
若迁移后后台无法加载，请保留并备份旧设置目录和 config/RoomCircuit/ 后再排查。
若降级后提示旧设置已变更，请备份并对比 switch/RoomCircuit/data/ 和 config/RoomCircuit/data/，再决定保留哪些数据。

在线更新
点「更新」查看当前版本、新版本和更新内容。关闭游戏后按 A 安装，完成后重启回原来的大气层模式。
系统版本过新时，RoomCircuit 会暂停联机。打开应用即可检查兼容更新。
安装中断且主图标不见时，在自制软件菜单按 B 到 SD 卡根目录，再打开 lanywhere 文件夹里的 RoomCircuit Recovery。

建房与加入
• 单人建房。在大厅底部「建房线路」旁按 Y 更换节点，按 A 确认。在游戏的「本地无线」里建房。节点页按 R 筛地区，X 重新测速。
• 重启后保留所选建房节点。在 Ultrahand 打开 RoomCircuit，选「建房节点」即可切换；请先退出联机房间。
• 推荐。按你的连接推荐最多三条线路。未分类的节点可在「其他地区」找到。
• 加入。在房间列表按 ZL+ZR 筛选游戏和地区。按 A 选房并查看连接，再打开游戏搜索。
• 游戏内选房。在 Ultrahand 打开 RoomCircuit，选「加入房间」并选房。回到游戏的「本地无线」搜索。
• 游戏版本。公开房显示房主已上报的版本。发现明确不兼容时，请更新游戏后再加入。
• 一起测速。节点页按 L 创建或输入临时码，共同推荐当前覆盖 13 个内置节点。自定义节点可单独测速。
• 对局线路。直连房走房间实际公共节点；旧版「社区 · LANywhere」等房间可能经主服务器兼容转发，连接检查会明确标注。断线只尝试原节点，恢复失败需重新加入。
• 密码与提醒。在游戏内设密码。可从大厅公开或隐藏密码。在 Ultrahand 浮层输入密码后按 +，再按 A 公开或 X 隐藏。第三方直连时在游戏里验密码。约局提醒使用主服务器。
• 兼容范围。标准和 fork 协议不能混房；首个被游戏接受的访客确定协议，重建房间可更换。建议同版 RoomCircuit、同版游戏。节点可达不代表每款游戏已实测，详见项目的节点说明与验证记录。

自定义 LAN Play 节点（Switch）
自建、配置及申请公开收录请参照同一份指南。
https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/blob/main/docs/LAN-PLAY-NODES.md

约局与双人配对
• 在大厅按 − 或点「约局」安排游戏。约局页按 A 参加或退出、L 发起、Y 准备、X 找房，按 B 回大厅。
• 用「主服务器」开房可发出约局提醒。游戏内弹窗需要 Ultrahand 启用 API 通知。
• 宝可梦连接交换无需在大厅建房。双方按 Y 选同一节点，在游戏里选本地通信和连接交换。如需连接码，填相同的码，一起搜索。确认对方名字再交换。

手机大厅（主机配对需要标准版 0.9.26 或更高版本）
1. 打开 https://49.233.147.207/ 即可用访客身份看房、聊天。点「约局 → 发起约局」，选游戏和本地开局时间，可填游戏版本，再点「发布约局」。
2. 要在其他设备登录，可在「设置 → 保存账号或登录」填写用户名和密码，点「保存账号」。
3. 要把房间发到主机，在 RoomCircuit 大厅按下右摇杆（RS）或点「手机」。用手机扫自己主机上的二维码，核对身份后点「开始配对」。
4. 两边的名字和六位数字都一致时，在 Switch 上选「确认绑定」。请勿分享二维码。
5. 在手机上打开可加入的房间，点「发送到 Switch」并选主机。在主机大厅按 RS，依次选「查看房间」「选择房间」。若出现「检查房间线路」，等测速完成后按 A 继续。
6. 回到游戏，用「本地无线」加入。

English

Play compatible Switch Local Wireless games online. Find rooms across nodes, test your connection, or schedule a session.

Install
Extract on a computer and merge atmosphere, switch and config (if included) into the SD card root.
Overwrite matching files, but do not delete or replace the whole existing atmosphere folder.
This replaces an existing ldn_mitm with the same module ID. Restart into compatible Atmosphère and open RoomCircuit from Album.
   @CONNECTION_EN@
RoomCircuit follows the system language. Chinese systems use Chinese and all others use English.
Games that need a player name use your Switch name automatically.
The app, overlay and settings are in switch/RoomCircuit/, switch/.overlays/ and config/RoomCircuit/.
Custom-server packages preserve existing settings and do not overwrite conflicting configurations. If an old entry remains, use RoomCircuit.nro at the new path and check the old entry before removing it.
Before upgrading an older installation, back up lanywhere/ and switch/RoomCircuit/. Do not run another installer while an online update is pending.
If a game hangs at launch, close it, turn off Plugin under Controls in the overlay and reopen the game. To use RoomCircuit again, turn Plugin back on and reopen the game.
If the module cannot load after migration, keep and back up the old settings folders and config/RoomCircuit/ before troubleshooting.
If older settings changed after a downgrade, back up and compare switch/RoomCircuit/data/ and config/RoomCircuit/data/ before choosing which data to keep.

Online updates
Open Update to see both versions and what's new. Close the game and press A to install, then restart Atmosphère.
On newer, unsupported firmware, RoomCircuit pauses networking. Open the app to check for a compatible update.
If an interrupted update leaves the main icon missing, press B in the Homebrew Menu to reach the SD root, then open RoomCircuit Recovery in lanywhere/.

Host or join
• Host on your own. Press Y next to Hosting line, choose a node and press A. Host in the game’s Local Wireless menu. In the node picker, press R to filter by region or X to test again.
• Your hosting node is remembered after reboot. In Ultrahand, open RoomCircuit and select Hosting node to change it. Leave the local-wireless session first.
• Recommendations. Up to three, based on your connection. Find unclassified nodes under Other regions.
• Join. Press ZL+ZR by the room list to filter by game and region. Press A to select a room and check its connection, then search in Local Wireless.
• In-game room selection. Open RoomCircuit in Ultrahand, choose Join room and select a room. Return to the game's Local Wireless menu and search.
• Game updates. Public rooms show the version shared by the host. If the game updates are known to conflict, match them before joining.
• Test with friends. L in the node picker creates or joins a temporary code. Shared recommendations currently cover the 13 built-in nodes; custom nodes can be measured individually.
• Game route. Direct rooms use their public node. Legacy Community · LANywhere rooms may use Main server gateway; the connection check labels this. Recovery retries the same node. Rejoin if it fails.
• Passwords and alerts. Set the password in the game. Use the lobby to share or hide it. In Ultrahand, enter the password and press +. Press A to share or X to hide it. Games check passwords on direct nodes. Appointment alerts use Main server.
• Compatibility. Standard and fork clients cannot mix in one room. The first accepted guest fixes the protocol until the host recreates the room. Use matching RoomCircuit and game versions. Node reachability does not prove every game works; see Nodes and compatibility and Validation.

Custom LAN Play nodes (Switch)
Use the LAN Play node guide to deploy, configure or request a public listing.
https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/blob/main/docs/LAN-PLAY-NODES.md

Appointments and pairing
• Press − or tap Appointments in the lobby to schedule a game. Press A to join or leave, L to create, Y for Ready, X to find rooms or B to return.
• Rooms on Main server can send appointment alerts. In-game alerts require Ultrahand with API notifications enabled.
• For Pokémon Link Trade, press Y on both consoles to select the same node. Choose local communication and Link Trade in the game. Use the same code if prompted, search together and check your partner’s name.

Phone lobby (pairing requires the standard build, version 0.9.26 or later)
1. Open https://49.233.147.207/ to browse rooms and chat as a guest. To schedule a game, tap Plans → New plan, choose a game and local start time, add your game version if known and tap Create plan.
2. Optional. To sign in on other devices, open Settings → Save account or sign in. Enter a username and password, then tap Save account.
3. To send a room to your Switch, press the right stick (RS) or tap Phone in the RoomCircuit lobby. Scan your own console’s QR code, check your profile and tap Start pairing.
4. Compare the name and all six digits on both screens. If they match, choose Link phone on Switch. Keep the QR code private.
5. On your phone, open a joinable room, tap Send to Switch and choose your console. Press RS in the lobby, choose Review room, then Select room. If Check room connection appears, wait for the test and press A to continue.
6. Return to the game and join via Local Wireless.

游戏候选示例 / Candidate games
Dying Light: Platinum Edition · Mario Kart 8 Deluxe · Monster Hunter Rise · Monster Hunter Generations Ultimate
Animal Crossing: New Horizons · Super Smash Bros. Ultimate · Stardew Valley · Luigi's Mansion 3
Overcooked! 2 · Diablo III: Eternal Collection · Mario Party Superstars · Kirby Fighters 2
Pokémon Scarlet · Pokémon Violet · Borderlands 2: Game of the Year Edition · Dragon Ball FighterZ
本地无线游戏清单见 GAMES.txt。
See GAMES.txt for games with local wireless modes.
