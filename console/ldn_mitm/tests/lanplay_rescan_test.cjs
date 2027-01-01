'use strict';

const assert = require('node:assert/strict');
const { Native, router, membership, traffic } = require('./lanplay_multi_test.cjs');

async function reselect(driver, flavor) {
    const relay = await router();
    const game = '0x0100c2500fc20000';
    const players = [0, 1].map(i => new Native(relay.port, i, driver));
    const [host, guest] = players;
    try {
        await Promise.all(players.map(p => p.ready()));
        host.cmd(`HOST ${game} 8`);
        await host.wait(() => host.last('host'), 'host');
        guest.cmd(`RESCAN_JOIN ${game} ${host.ip} ${flavor}`);
        await guest.wait(() => guest.last('join'), 'join after a different scene scan');
        assert(guest.last('join').ok);
        await membership(players);
        await traffic(players, 'rescan');
    } finally {
        await Promise.all(players.map(p => p.stop().catch(() => p.p.kill())));
        relay.sock.close();
    }
}

(async () => {
    for (const flavor of [0, 1, 2]) await reselect(process.argv[2], flavor);
    console.log('PASS direct re-selection, pinned standard and fork rooms, two-way UDP, broadcast and TCP');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
