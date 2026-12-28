# RoomCircuit on your phone

Open the [phone lobby](https://49.233.147.207/) on a phone or computer. You can browse **Rooms**, join the public **Chat** and make **Plans** as a guest. The standard Switch app shares the same public lobby and schedule.

To keep your guest profile across devices, open **Settings → Save account or sign in**, enter a username and password, then tap **Save account**. Signing in to an existing account keeps its data separate from this guest profile.

## Plan a game

1. Tap **Plans → New plan**. Pick a game and local start time. Enter your game version if you know it, then tap **Create plan**. Switch players can see it under **Appointments**.
2. To join an existing plan, open it and tap **Join**. Compare versions in the plan. Use **Chat** to agree on a host.
3. From 30 minutes before the start, tap **I’m ready**. Your ready status lasts five minutes. Tap **Unready** to clear it early.
4. Check **Available rooms** for a matching host and an open seat. Someone still needs to create the room in the game.

## Link a Switch and send a room

Use the standard RoomCircuit build, version 0.9.26 or later. On older versions, choose **Update** and restart Atmosphère. Keep the QR code private.

1. In the RoomCircuit lobby on Switch, press the right stick (**RS**) or tap **Phone**. Scan the QR code with your phone camera.
2. Check the profile shown on your phone and tap **Start pairing**. Compare the name and all six digits on both screens. If they match, choose **Link phone** on Switch. Otherwise, press **B** to cancel.
3. On the phone, open a joinable room in **Rooms**, tap **Send to Switch** and choose your console.
4. Press **RS** in the Switch lobby and choose **Review room**. Check the game, host and node. Choose **Select room** to confirm. If **Check room connection** appears, wait for the test and press **A**. If you go back, send the room again.
5. Return to the game, choose **Local Wireless** and join the host. Enter the game's password if prompted.

To stop receiving invitations, open **Settings → My consoles** on your phone and tap **Unlink**. You can also press **Y** on the Switch **Phone** screen and confirm.

## Optional notifications

1. On iPhone or iPad, open the site in Safari and choose **Share → Add to Home Screen**. Open RoomCircuit from the Home Screen.
2. In a supported browser or the installed web app, go to **Settings → Push on this device**, tap **Turn on** and allow notifications. Keep **Account alerts** on.
3. Open **Settings → Notifications** to read alerts even if push is unavailable. In-game Switch alerts use Ultrahand separately.

## Self-hosted appointments panel

A relay operator can offer a separate scheduling page at `/appointments/`. It shares appointments and ready counts with Switch players on that relay. This optional panel works independently of the phone lobby.

1. Open the operator’s `/appointments/` link. Choose **New appointment**, pick a game and local start time, then select **Create**. For an unlisted game, enter its verified local communication ID (LCID). An application ID alone cannot identify a local wireless group.
2. Select **Share appointment** to copy the link or **Follow** to watch for rooms in this browser. Browser alerts require permission, a secure context and an open page.
3. From 30 minutes before the start, select **Mark ready**. Select **Clear ready** to cancel or wait five minutes for it to expire.
4. Check **Open rooms** for the host and seats. **For this appointment** identifies a linked room. For an **LCID match**, check the game with the host. Use **Connect a device** for the address, port and emulator settings, then join through **Local Wireless** in the game.

### Local preview

1. Start the [crossplay test relay](CROSSPLAY.md). It prints the panel URL on TCP 11464 and uses a temporary state directory.
2. Connect your devices to the relay host’s Wi-Fi. Open the printed URL in a browser and point the Switch test build at the same relay on port 11470.

### Self-hosted HTTPS

1. Add these settings to the relay environment. Replace the example hostnames with your own. Keep the game listeners on their existing ports.

```ini
ROOMCIRCUIT_WEB_PORT=11464
ROOMCIRCUIT_WEB_BIND=127.0.0.1
ROOMCIRCUIT_WEB_ORIGIN=https://rooms.example.net
ROOMCIRCUIT_WEB_RELAY_HOST=relay.example.net
```

2. In the HTTPS virtual host, route the page and its public API to the same loopback listener. Preserve the public Host and overwrite the client IP header at the proxy.

```nginx
location /appointments {
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_pass http://127.0.0.1:11464;
}
location ~ ^/api/appointments(/options|/native)?$ {
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_pass http://127.0.0.1:11464;
}
```

3. Keep the game's TCP and UDP ports reachable separately from HTTPS. Open `https://rooms.example.net/appointments/` with your hostname and check the connection options under **Connect a device**.

### Native emulator clients

Emulator menus can use a [native RoomCircuit screen](NATIVE-INTEGRATIONS.md) and the same relay. A browser appointment may still be shared with `/appointments/?event=<id>`.
