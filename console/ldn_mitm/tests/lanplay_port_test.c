// SPDX-License-Identifier: GPL-2.0-only
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include "lwip/init.h"
#include "lwip/tcp.h"
#include "lwip/priv/tcp_priv.h"

static uint32_t seed;
uint32_t lanplay_random(void) { return seed; }
uint32_t sys_now(void) { return 1; }

static int check_port(void) {
    struct tcp_pcb *pcb = tcp_new_ip_type(IPADDR_TYPE_V4);
    assert(pcb);
    const err_t rc = tcp_bind(pcb, IP_ADDR_ANY, 0);
    if (rc != ERR_OK || pcb->local_port < 49152) {
        fprintf(stderr, "TCP bind failed for seed %u, error %d, port %u\n",
                (unsigned)seed, (int)rc, (unsigned)pcb->local_port);
        return 1;
    }
    assert(tcp_close(pcb) == ERR_OK);
    return 0;
}

int main(void) {
    lwip_init();
    // Exercise the first real auto-bind for every low word, including 0x3fff.
    for (seed = 0; seed < 65536; ++seed) {
        tcp_init();
        if (check_port()) return 1;
    }
    seed = UINT32_MAX;
    tcp_init();
    // Cover a complete allocation cycle without re-initializing the stack.
    for (unsigned i = 0; i < 16384; ++i) {
        if (check_port()) return 1;
    }
    puts("PASS automatic TCP binds across all 16-bit seeds and a complete port cycle");
    return 0;
}
