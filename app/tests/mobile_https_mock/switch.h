#pragma once

// Host adapter for mobile_https.c. Send the actual libnx TLS calls through
// Python's ssl module. Never resolve a public name or leave the loopback.
#include <arpa/inet.h>
#include <assert.h>
#include <errno.h>
#include <netdb.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <time.h>

typedef uint32_t u32, Result;
typedef uint64_t u64;
typedef int Mutex;
typedef int SslContext;
typedef struct { int fd; u32 flags; } SslConnection;

#define R_FAILED(rc) ((rc) != 0)
#define R_SUCCEEDED(rc) ((rc) == 0)
#define MAKERESULT(module, desc) ((module) + ((desc) << 9))
enum {
    SslVersion_TlsV12 = 32, SslVersion_TlsV13 = 64, SslIoMode_NonBlocking = 2,
    SslVerifyOption_PeerCa = 1, SslVerifyOption_HostName = 2, SslVerifyOption_DateCheck = 4,
    SslSessionCacheMode_None = 0, SslOptionType_DoNotCloseSocket = 0,
};

typedef int (*Bridge)(char, const void *, int);
static Bridge tls;
static int port;
static int resources;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_uint offset;

void configure(int listener, Bridge callback)
{
    assert(resources == 0);
    port = listener;
    tls = callback;
    atomic_store(&offset, 0);
}

void expire_request(void) { atomic_store(&offset, 8000); }
static void mutexLock(Mutex *m) { (void)m; assert(!pthread_mutex_lock(&lock)); }
static void mutexUnlock(Mutex *m) { (void)m; assert(!pthread_mutex_unlock(&lock)); }
static bool hosversionAtLeast(int x, int y, int z) { return x <= 19 && !y && !z; }
static u64 armTicksToNs(u64 n) { return n; }
static u64 armGetSystemTick(void)
{
    struct timespec t;
    assert(!clock_gettime(CLOCK_MONOTONIC, &t));
    return (u64)t.tv_sec * 1000000000 + t.tv_nsec + (u64)atomic_load(&offset) * 1000000;
}

static void svcSleepThread(long ns)
{
    assert(ns > 0 && ns <= 50000000);
    struct timespec wait = {0, 1000000};
    nanosleep(&wait, NULL);
}

static u32 resolverGetCancelHandle(void) { return 17; }
static Result resolverCancel(u32 handle) { return tls('X', NULL, handle); }
static int resolve_local(const char *host, const char *service, const struct addrinfo *hints, struct addrinfo **out)
{
    assert(!strcmp(host, MOBILE_HOST) && !service && hints->ai_family == AF_INET);
    if (tls('D', NULL, 0))
        return EAI_NONAME;
    struct addrinfo local = *hints;
    local.ai_flags |= AI_NUMERICHOST;
    return getaddrinfo("127.0.0.1", NULL, &local, out);
}

static int connect_local(int fd, const struct sockaddr *address, socklen_t length)
{
    assert(length == sizeof(struct sockaddr_in));
    struct sockaddr_in local = *(const struct sockaddr_in *)address;
    assert(local.sin_family == AF_INET);
    if (ntohl(local.sin_addr.s_addr) >> 24 != 127) {
        /* The bundled IP is tested as an HTTP Host and certificate identity
         * only. Always redirect the underlying socket to the test listener. */
        struct in_addr configured;
        assert(inet_pton(AF_INET, MOBILE_HOST, &configured) == 1);
        assert(local.sin_addr.s_addr == configured.s_addr);
    }
    local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    assert(ntohs(local.sin_port) == 443);
    local.sin_port = htons(port);
    return connect(fd, (struct sockaddr *)&local, length);
}
#define getaddrinfo resolve_local
#define connect connect_local

static Result sslInitialize(u32 sessions) { assert(sessions && !resources); resources++; return 0; }
static void sslExit(void) { assert(resources == 1); resources--; }
static Result sslCreateContext(SslContext *c, u32 versions)
{
    assert(versions == (SslVersion_TlsV12 | SslVersion_TlsV13) && resources == 1);
    *c = ++resources;
    return 0;
}
static void sslContextClose(SslContext *c) { assert(*c == 2 && resources == 2); resources--; }
static Result sslContextCreateConnection(SslContext *c, SslConnection *s)
{
    assert(*c == 2 && resources == 2);
    s->fd = -1;
    resources++;
    return 0;
}
static void sslConnectionClose(SslConnection *s)
{
    assert(resources == 3);
    tls('C', NULL, s->fd);
    resources--;
}
static Result sslConnectionSetOption(SslConnection *s, int option, bool on)
{
    assert(s->fd == -1 && option == SslOptionType_DoNotCloseSocket && on);
    return 0;
}
static int socketSslConnectionSetSocketDescriptor(SslConnection *s, int fd)
{
    s->fd = fd;
    errno = ENOENT;
    return -1;
}
static Result sslConnectionSetIoMode(SslConnection *s, int mode)
{
    assert(s->fd >= 0 && mode == SslIoMode_NonBlocking);
    return 0;
}
static Result sslConnectionSetHostName(SslConnection *s, const char *name, u32 n)
{
    assert(n == sizeof(MOBILE_HOST) && !strcmp(name, MOBILE_HOST));
    return tls('H', name, s->fd);
}
static Result sslConnectionSetVerifyOption(SslConnection *s, u32 flags)
{
    assert(flags == 7);
    s->flags = flags;
    return 0;
}
static Result sslConnectionGetVerifyOption(SslConnection *s, u32 *active)
{
    *active = s->flags & ~tls('F', NULL, 0);
    return 0;
}
static Result sslConnectionSetSessionCacheMode(SslConnection *s, int mode)
{
    assert(s->flags == 7 && mode == SslSessionCacheMode_None);
    return 0;
}

static Result io(char op, const void *buf, u32 size, u32 *done)
{
    int n = tls(op, buf, size);
    if (n == -2)
        return MAKERESULT(123, 204);
    if (n < 0)
        return MAKERESULT(123, 301);
    if (done)
        *done = n;
    return 0;
}

static Result sslConnectionDoHandshake(SslConnection *s, u32 *size, u32 *count, void *buf, u32 n)
{
    assert(s->flags == 7 && !size && !count && !buf && !n);
    return io('T', NULL, 0, NULL);
}
static Result sslConnectionWrite(SslConnection *s, const void *buf, u32 n, u32 *sent)
{
    assert(s->flags == 7 && n);
    return io('W', buf, n, sent);
}
static Result sslConnectionRead(SslConnection *s, void *buf, u32 n, u32 *received)
{
    assert(s->flags == 7 && n);
    return io('R', buf, n, received);
}
