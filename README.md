# RoomCircuit (formerly LANywhere Self-host)

RoomCircuit brings **Local Wireless multiplayer** for compatible Nintendo Switch games online. Its main client runs on **Atmosphère** in both **emuMMC** and **sysMMC** modes. Players can find rooms across different servers, choose a faster route, and schedule a game before anyone needs to open a room.

[Download the latest release](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/releases/latest) · [Open the phone lobby](https://49.233.147.207/) · [Install](#install) · [Play](#play) · [Update](#update)

## [Phone lobby](https://49.233.147.207/)

See who’s playing, chat as a guest and schedule games in your time zone. Add your game version to a plan to find compatible rooms. Save a username and password if you want to keep your chats and friends across devices.

To [send a room to your Switch](#send-a-room-from-your-phone), use **Update** in RoomCircuit to install **0.9.26 or later**, restart Atmosphère and press **RS** in the lobby. Browsing, chat and plans work without a linked console.

## Supported clients

| Platform | Client |
| --- | --- |
| Nintendo Switch | RoomCircuit on Atmosphère (emuMMC or sysMMC) |
| Desktop | Eden, compatible Yuzu builds, and supported Ryujinx-family builds such as Ryubing and Kenji-NX |
| Android | Eden and supported Kenji-NX builds |
| iPhone | NX Pocket and patched MeloNX with the LAN Play gateway setup |
| Mac | NX Pocket with the LAN Play gateway setup |

Emulator crossplay is a preview. Use the same compatible game and update on each device, and follow the [crossplay setup](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/blob/main/docs/CROSSPLAY.md) for your client.

## What you can do

- **Browse and join rooms.** See public rooms across available nodes and filter by game or region.
- **Choose where to host.** Measure latency to available nodes, or compare routes with friends before you host. Use the **China** filter to find Chinese nodes.
- **Manage room passwords.** Share your in-game password in the lobby or keep it private.
- **Schedule a session.** Agree on a time with other players so nobody has to leave a game room open while waiting. Players can mark themselves ready and find the room when it opens.

## Install

You need a Switch running Atmosphère, an internet connection, and a game with a compatible Local Wireless mode. See the [game list](compatibility/PLAYER-GAMES.txt) and [game update requirements](docs/GAME-VERSION-COMPATIBILITY.md).

1. Download the **full SD ZIP** (`switch-online-*-sd.zip`) from the [latest release](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/releases/latest).
2. Extract it on a computer. Merge the ZIP's `atmosphere/` and `switch/` folders, and `config/` if present, into the root of your SD card. This installs RoomCircuit's version of the `ldn_mitm` module.
3. Safely eject the SD card and restart Atmosphère. Open **RoomCircuit** from **Album** or its overlay. The app is in `switch/RoomCircuit/`, the overlay in `switch/.overlays/`, and settings in `config/RoomCircuit/`.

**Sphaira** — Save [roomcircuit.json](https://raw.githubusercontent.com/SEc-123/Roomcircuit_lanywhere-selfhost/main/docs/distribution/sphaira/roomcircuit.json) in `/config/sphaira/github/`. Reopen Sphaira, choose **GitHub → RoomCircuit**, then restart Atmosphère. This replaces any existing `ldn_mitm` module.

## Play

### Host a room

1. Press **Y** next to **Hosting line** at the bottom of the lobby. Choose a node and press **A**. In the picker, press **R** to filter by region, **X** to retest, or **L** to test with friends.
2. Create a room in **Local Wireless** from the game.
3. Set the room password in the game, then reopen RoomCircuit. Press **Y** next to **My room** and choose **Share in lobby** or **Keep password hidden**.

You can also choose the hosting node from the RoomCircuit overlay in Ultrahand. Leave the current local-wireless session before switching nodes. The overlay follows Ultrahand's theme, side and sound settings. It needs Ultrahand and its loader; the Album app works separately.

### Join a room

1. Press **ZL + ZR** by the room list to filter by game and region. Select a room and press **A**. RoomCircuit checks your connection and selects the room's node.
2. Open or return to the game, choose **Local Wireless**, and search for the room. Enter the game's password when prompted.

While in a game, open **RoomCircuit → Join room** in Ultrahand and choose a public room. Return to the game's **Local Wireless** menu and search.

### Send a room from your phone

Open the [phone lobby](https://49.233.147.207/) to browse public rooms, chat and plan games as a guest. To send a room to your Switch, link it using the standard RoomCircuit build, version 0.9.26 or later.

1. In the RoomCircuit lobby on Switch, press the right stick (**RS**) or tap **Phone**.
2. Scan the QR code with your phone. Check your profile and tap **Start pairing**. If the name and all six digits match on both screens, choose **Link phone** on Switch.
3. On your phone, open a room with a free seat, tap **Send to Switch** and choose your console.
4. Press **RS** in the lobby. Choose **Review room**, check the game and host, then choose **Select room**. If **Check room connection** appears, wait for the test and press **A** to continue.
5. Return to the game and join through **Local Wireless**.

See the [phone guide](docs/WEB-APPOINTMENTS.md) to save your guest profile, set up notifications or unlink a console.

### Pair in a game

1. On both consoles, press **Y** in RoomCircuit and choose the same node. Skip room selection.
2. In the game, choose local communication and the same activity. For [Pokémon Scarlet and Violet](https://en-americas-support.nintendo.com/app/answers/detail/a_id/60279/), use **Offline Mode → Poké Portal → Link Trade**.
3. Enter the same link code if prompted, then start searching together. Check your partner’s name before confirming a trade.

### LAN Play nodes

<a name="running-your-own-node"></a>
<a name="one-click-self-host-setup"></a>

To run a LAN Play node and offer it as a shared hosting option, follow the [LAN Play node guide](docs/LAN-PLAY-NODES.md).

### Schedule a session

The [phone lobby](https://49.233.147.207/) and **Appointments** on Switch share the same schedule. On your phone, choose **Plans → New plan**, select the game and local start time, then tap **Create plan**. To join an existing plan, open it and tap **Join**.

1. On Switch, press **−** in the lobby to open **Appointments**. Press **A** to join or leave a session, or **L** to create one.
2. From 30 minutes before the start, press **Y** to mark yourself ready. Press **X** to find rooms. In-game alerts require **Main server** and Ultrahand with API notifications enabled.

Supported emulator builds can open the same appointments inside the app. See [native emulator integrations](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/blob/main/docs/NATIVE-INTEGRATIONS.md).

Press **→** from the room list to open the in-app guide. See [node routing and game compatibility](docs/REGIONS.md) for details.

## Update

### In-app update (v0.8.8 or later)

**v0.8.8** is the recommended starting version for in-app updates with the standard RoomCircuit build. The installed version appears beside the app name.

1. Open RoomCircuit and press **LS** (click the left stick) to check for updates. **Update available** is highlighted when a newer version is detected.
2. Open **Update available** to review both versions and what's changed.
3. Close the game, select **Download and install**, then restart into the same Atmosphère mode when prompted.

If your system is newer than RoomCircuit supports, open RoomCircuit to check for a compatible update. Networking stays off until you install it and restart Atmosphère.

### Manual update (any version)

Use the [full SD ZIP](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/releases/latest) for a first install, to upgrade from a version before **v0.8.8**, or if the in-app update fails. Follow the [installation steps](#install) and overwrite matching files. Keep the existing `lanywhere/` and `switch/RoomCircuit/` data until migration to `config/RoomCircuit/` completes. For a custom server build, use its matching SD ZIP.

## Build and self-host

- Build with `bash scripts/build-container.sh --embedded` using the [pinned toolchain](scripts/toolchain/README.md).
- Start the relay with `npm start` on Node.js 22 or later. See the [deployment guide](docs/DEPLOY.zh-CN.md) and [connection profile](common/relay_profile.h).
- You can also offer the [optional appointments panel](docs/WEB-APPOINTMENTS.md#self-hosted-appointments-panel) on your own relay.
- See [update publishing](docs/distribution/ONLINE-UPDATES.md#publishing) and [pack and store integration](docs/distribution/INTEGRATORS.md).

## Credits

Based on [LANywhere by augustocco](https://github.com/augustocco/lanywhere) and [ldn_mitm](https://github.com/spacemeowx2/ldn_mitm). [Third-party notices](third_party/README.md) · [GPL-2.0-only](LICENSE).

