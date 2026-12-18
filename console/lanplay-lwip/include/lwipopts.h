#pragma once
#define NO_SYS 1
#define SYS_LIGHTWEIGHT_PROT 0
#define LWIP_SOCKET 0
#define LWIP_NETCONN 0
#define LWIP_IPV4 1
#define LWIP_IPV6 0
#define LWIP_ARP 0
#define LWIP_ETHERNET 0
#define LWIP_DHCP 0
#define LWIP_AUTOIP 0
#define LWIP_DNS 0
#define LWIP_IGMP 0
#define LWIP_ICMP 1
#define LWIP_RAW 1
#define LWIP_TCP 1
// The bundled tcp_new_port increments before it checks the exclusive end.
// Starting at 0xffff would wrap a 16-bit port to zero on the first bind.
#define TCP_LOCAL_PORT_RANGE_START 0xc000u
#define TCP_LOCAL_PORT_RANGE_END   0xffffu
#define TCP_ENSURE_LOCAL_PORT_RANGE(port) \
    ((u16_t)(TCP_LOCAL_PORT_RANGE_START + ((u32_t)(port) % (TCP_LOCAL_PORT_RANGE_END - TCP_LOCAL_PORT_RANGE_START))))
// Game TCP sockets can opt in to per-connection address reuse.
#define SO_REUSE 1
#define LWIP_UDP 1
#define MEM_ALIGNMENT 8
#define MEM_SIZE (192 * 1024)
#define MEMP_NUM_PBUF 80
#define PBUF_POOL_SIZE 96
#define PBUF_POOL_BUFSIZE 1536
#define MEMP_NUM_TCP_PCB 24
#define MEMP_NUM_TCP_PCB_LISTEN 10
#define MEMP_NUM_TCP_SEG 128
#define MEMP_NUM_UDP_PCB 32
#define TCP_MSS 1200
#define TCP_WND (12 * TCP_MSS)
#define TCP_SND_BUF (12 * TCP_MSS)
#define TCP_SND_QUEUELEN 48
#define TCP_QUEUE_OOSEQ 1
#define TCP_OOSEQ_MAX_BYTES (4 * TCP_MSS)
#define TCP_OOSEQ_MAX_PBUFS 8
#define TCP_LISTEN_BACKLOG 1
#define TCP_MAXRTX 8
#define TCP_SYNMAXRTX 5
#define IP_REASSEMBLY 1
#define IP_FRAG 1
#define IP_REASS_MAXAGE 5
#define IP_REASS_MAX_PBUFS 64
#define MEMP_NUM_REASSDATA 8
#define LWIP_STATS 0
#define LWIP_DEBUG 0
#define LWIP_CHECKSUM_CTRL_PER_NETIF 0
#define LWIP_NETIF_HOSTNAME 0
#define LWIP_NETIF_STATUS_CALLBACK 0
#define LWIP_NETIF_LINK_CALLBACK 0
#define LWIP_TIMERS 1
#define LWIP_TIMEVAL_PRIVATE 0
#define LWIP_NOASSERT_ON_ERROR 1
