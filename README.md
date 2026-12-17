# RoomCircuit boot test for HOS 23.6.0

For Switch V1 running Atmosphère 1.12.3 on emuMMC. This ZIP contains the RoomCircuit 0.9.20 background module with the HOS 23.6.0 startup fix.

1. Power off the Switch. Extract the ZIP to the SD card root and merge the `atmosphere` folder.
2. In `atmosphere/contents/4200000000000010/`, check for `exefs.nsp` and `flags/boot2.flag`.
3. Boot the same emuMMC and report whether HOME appears in [Issue #10](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/issues/10).

If startup fails, power off and move `atmosphere/contents/4200000000000010` off the SD card to boot again.

[Source code](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/tree/83e0d928c2d5f3bde8bc091b45fd7c906d693fd2) · [Build instructions](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/tree/83e0d928c2d5f3bde8bc091b45fd7c906d693fd2/scripts/toolchain) · [SDK sources](https://github.com/SEc-123/Roomcircuit_lanywhere-selfhost/releases/download/v0.9.20/switch-online-0.9.20-sdk-sources.tar)
