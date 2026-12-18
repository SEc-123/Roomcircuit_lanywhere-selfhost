# Online updates

Select **Update** in RoomCircuit to see the current version, new version and what's changed. To install, close the game and press **A**. Keep RoomCircuit open until it finishes, then restart Atmosphère. Follow any further restart prompt and open **RoomCircuit** from `switch/RoomCircuit/`. Settings, custom nodes and appointments are preserved.

For a first or manual install, extract the SD ZIP on a computer and merge `atmosphere/`, `switch/` and `config/` if present into the card root. The update screen is available even when the background module is missing or incompatible.

Updates started from the main RoomCircuit app in 0.9.16 or later keep a single app in the Homebrew Menu. If installation is interrupted and the main icon is missing, open the Homebrew Menu, press **B** to reach the SD root, then open **lanywhere → RoomCircuit Recovery**. Follow the recovery screen before restarting.

An update started from 0.9.15 or earlier may show the previous app, the new app and **RoomCircuit Recovery**. After restarting, open **RoomCircuit** with the new version to finish the update.

On restart, recognized settings and appointments are copied from the previous `switch/RoomCircuit/data/` or `lanywhere/` to `config/RoomCircuit/data/`; the originals are retained. Pending recovery or conflicting data can defer this migration. Keep both copies until recovery is complete. Custom node definitions are stored in `config/RoomCircuit/nodes.ini`.

Older versions do not read the new data folder. If an older version changes its retained settings after a downgrade, back up and compare both data folders before deciding which changes to keep; they are not merged automatically.

If **Update** asks you to move a conflicting file, move the exact path shown off the SD card and retry. Keep `lanywhere/.update/` and the recovery app until the update finishes.

**Uninstall can delete settings and appointments.** Back up `config/RoomCircuit/` and any older settings folders before choosing a full removal.

Starting with 0.9.22, the updater applies the same firmware check during installation retries and recovery. If restoring the previous module would be unsafe, keep the transaction backup and use the complete SD package instead.

## Publishing

The client fetches signed metadata and a hash-addressed package from the configured central relay over its existing TCP port. Ed25519 verification uses `common/update_public_key.h`. The private signing key stays with the release operator. The server serves public update artifacts and holds no signing key.

1. Build and verify the version-paired SD ZIP with the pinned toolchain. Run the updater packaging, transport, signature and transaction tests with the full host checks.
2. Run `scripts/sign-entrypoints.py --sd-zip UNSIGNED_ZIP --output SD_ZIP --key PRIVATE_PEM`. Distribute the signed ZIP; its entrypoint proof lets future updates identify the installed files safely. Keep the proof in integration ZIPs.
3. From the same source revision used to build the SD ZIP, run `scripts/make-online-update.py --sd-zip SD_ZIP --key PRIVATE_PEM --output-dir OUTPUT --notes-en TEXT --notes-zh TEXT`. The public key must match the client key. Notes fit one short line per language.
4. Copy both `<sha256>.lup` and `<sha256>.hos.manifest` to `/opt/switch-online/updates`. The second file declares the maximum HOS version supported by this build. Verify both files are complete and readable by the service, then atomically replace `current.manifest`. Configure `LANYWHERE_UPDATE_DIR=/opt/switch-online/updates` and restart the relay when first enabling this service.
5. Read both manifests and the package back through the public relay. Verify the signatures, package hash and file contents against the release SD ZIP. Keep the previous package while existing downloads can still use it.

The preset managed build uses this update feed and the official signing steps above. Configurable builds (`RELAY_PROFILE_FIXED=0`) use their matching SD package; their extra server bootstrap is not part of the official signed updater. The manifest and file-ID map are versioned. Update file IDs must preserve their meaning for installed updaters; the package builder maps the renamed SD paths to the existing IDs. Future format changes require a supported migration release. Actual filesystem behavior during power loss and console reboot requires Switch acceptance testing.

## 中文

点 RoomCircuit 的「更新」，查看当前版本、新版本和更新内容。关闭游戏后按 **A** 安装，完成后重启 Atmosphère。如仍有重启提示，按提示操作，再从 `switch/RoomCircuit/` 打开 RoomCircuit。设置、自定义节点和约局会保留。

首次或手动安装时，在电脑解压 SD 包，把 `atmosphere/`、`switch/` 和存在的 `config/` 合并到卡根目录。后台缺失或版本不匹配时仍可打开更新入口。

从 0.9.16 或更高版本的 RoomCircuit 主程序发起更新后，相册中只保留一个入口。如果更新中断且主图标不见了，在自制软件菜单按 **B** 返回 SD 卡根目录，再进入「lanywhere → RoomCircuit Recovery」，按提示恢复并重启。

从 0.9.15 或更早版本发起的更新可能显示旧版、新版和恢复图标。重启后，打开显示新版本号的 RoomCircuit 完成更新。

重启后，旧的设置和约局会从 `switch/RoomCircuit/data/` 或 `lanywhere/` 校验复制到 `config/RoomCircuit/data/`，原文件保留。更新恢复未完成或数据冲突时迁移可能延后；恢复完成前请保留两处文件。自定义节点保存在 `config/RoomCircuit/nodes.ini`。

旧版无法读取新数据目录。降级后若旧版修改过设置，请备份并对比两个数据目录，再决定保留哪些变更；它们不会自动合并。

如果提示文件冲突，按提示将对应文件移出 SD 卡再重试。更新完成前请保留 `lanywhere/.update/` 和恢复应用。

**卸载可能删除设置和约局。** 完全移除前，请备份 `config/RoomCircuit/` 和旧版设置目录。

从 0.9.22 起，安装重试和恢复时使用同一固件检查。如果不能安全恢复旧后台，请保留事务备份并使用完整 SD 包。
