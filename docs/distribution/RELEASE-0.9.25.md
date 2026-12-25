# RoomCircuit 0.9.25

- Prevent premature Local Wireless join success when the host's room roster does not yet contain the visiting console.
- Add optional diagnostics for unconfirmed guest admission and join results.

The fix is on the Switch visitor path and does not change the relay protocol, firmware support or the existing join timeout. Automated regression tests reproduce an early room roster and verify normal admission, rejection, timeout and subsequent retries. The reported Animal Crossing: New Horizons date-change scenario still requires a two-console retest.

Install the full SD ZIP for the first installation or manual update; keep existing settings, and restart Atmosphère. Existing supported installations can use the in-app updater when the signed version is offered. If a rollback is necessary, retain the backup and safety checks described in [Online updates](ONLINE-UPDATES.md); do not restore an old module on unsupported firmware.
