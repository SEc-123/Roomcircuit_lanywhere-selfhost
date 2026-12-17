# RoomCircuit compatibility build for HOS 23.6.0

This build includes the app, overlay and background module. On newer unsupported firmware, RoomCircuit pauses networking and checks for updates when you open the app.

1. Power off the Switch. Extract the ZIP to the SD card root. Merge the `atmosphere` and `switch` folders and replace matching files.
2. Boot Atmosphère 1.12.3 on the same HOS 23.6.0 emuMMC.
3. Open RoomCircuit from the Homebrew Menu. Let me know in [Issue #10](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/issues/10) whether HOME and the RoomCircuit lobby both load.

If startup fails, power off and move `atmosphere/contents/4200000000000010` off the SD card before booting again.

[Source code](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/tree/e8a9f22f811bd45250e295b3d955c012a304f58c) · [Build instructions](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/tree/e8a9f22f811bd45250e295b3d955c012a304f58c/scripts/toolchain) · [SDK sources](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/releases/download/v0.9.20/switch-online-0.9.20-sdk-sources.tar)
