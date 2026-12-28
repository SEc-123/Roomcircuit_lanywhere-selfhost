#include "mobile_https.h"

#include <switch.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>

// Horizon ssl, ResultIoWouldBlock. No other TLS failure is retryable.
#define SSL_IO_WOULD_BLOCK MAKERESULT(123, 204)

enum { RequestTimeoutMs = 8000, HeaderLimit = 4096, BodyLimit = 1023 };
static const char host[] = MOBILE_HOST;
static atomic_bool cancelled;
static Mutex resolver_lock;
static u32 resolver_handle;
static u64 resolver_deadline;

static u64 now_ms(void)
{
    return armTicksToNs(armGetSystemTick()) / 1000000;
}

static bool running(u64 deadline)
{
    return !atomic_load(&cancelled) && now_ms() < deadline;
}

void mobile_https_reset(void)
{
    atomic_store(&cancelled, false);
}

void mobile_https_poll(bool cancel)
{
    if (cancel)
        atomic_store(&cancelled, true);
    // Keep cancellation and retirement serialized. The resolver may reuse the
    // same handle on a later call from this thread.
    mutexLock(&resolver_lock);
    if (resolver_handle && !running(resolver_deadline))
        resolverCancel(resolver_handle);
    mutexUnlock(&resolver_lock);
}

static int connect_ip(struct in_addr ip, u64 deadline)
{
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_port = htons(443);
    address.sin_addr = ip;
    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0)
        return -1;
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0)
        goto failed;
    if (connect(fd, (struct sockaddr *)&address, sizeof(address)) == 0)
        return fd;
    if (errno != EINPROGRESS && errno != EWOULDBLOCK)
        goto failed;
    while (running(deadline)) {
        struct pollfd event = {fd, POLLOUT, 0};
        int ready = poll(&event, 1, 50);
        if (!ready || (ready < 0 && errno == EINTR))
            continue;
        int error = 0;
        socklen_t size = sizeof(error);
        if (ready > 0 && (event.revents & POLLOUT) &&
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && !error)
            return fd;
        break;
    }
failed:
    close(fd);
    return -1;
}

static int open_socket(u64 deadline)
{
    struct in_addr numeric;
    if (inet_pton(AF_INET, host, &numeric) == 1)
        return connect_ip(numeric, deadline);

    const u32 handle = resolverGetCancelHandle();
    if (!handle || !running(deadline))
        return -1;
    mutexLock(&resolver_lock);
    resolver_handle = handle;
    resolver_deadline = deadline;
    mutexUnlock(&resolver_lock);
    struct addrinfo hints = {0}, *addresses = NULL;
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    int resolved = getaddrinfo(host, NULL, &hints, &addresses);
    mutexLock(&resolver_lock);
    resolver_handle = 0;
    mutexUnlock(&resolver_lock);
    if (resolved)
        return -1;

    int fd = -1;
    for (struct addrinfo *p = addresses; p && fd < 0 && running(deadline); p = p->ai_next) {
        if (p->ai_family == AF_INET && p->ai_addr && p->ai_addrlen == sizeof(struct sockaddr_in))
            fd = connect_ip(((struct sockaddr_in *)p->ai_addr)->sin_addr, deadline);
    }
    freeaddrinfo(addresses);
    return fd;
}

static bool verify_peer(SslConnection *connection, u64 deadline)
{
    const u32 required = SslVerifyOption_PeerCa | SslVerifyOption_HostName | SslVerifyOption_DateCheck;
    u32 active = 0;
    if (R_FAILED(sslConnectionSetIoMode(connection, SslIoMode_NonBlocking)) ||
        R_FAILED(sslConnectionSetHostName(connection, host, sizeof(host))) ||
        R_FAILED(sslConnectionSetVerifyOption(connection, required)) ||
        R_FAILED(sslConnectionGetVerifyOption(connection, &active)) || (active & required) != required ||
        R_FAILED(sslConnectionSetSessionCacheMode(connection, SslSessionCacheMode_None)))
        return false;
    while (running(deadline)) {
        Result rc = sslConnectionDoHandshake(connection, NULL, NULL, NULL, 0);
        if (rc != SSL_IO_WOULD_BLOCK)
            return R_SUCCEEDED(rc);
        svcSleepThread(10000000);
    }
    return false;
}

static bool write_request(SslConnection *connection, const char *request, u32 size, u64 deadline)
{
    while (size && running(deadline)) {
        u32 sent = 0;
        Result rc = sslConnectionWrite(connection, request, size, &sent);
        if (rc == SSL_IO_WOULD_BLOCK) {
            svcSleepThread(10000000);
            continue;
        }
        if (R_FAILED(rc) || !sent || sent > size)
            return false;
        request += sent;
        size -= sent;
    }
    return !size;
}

// The device API sends one uncompressed UTF-8 response with Content-Length.
// Reject ambiguous framing and proxy-generated HTML (especially a proxy 401,
// which would otherwise invalidate the saved device credential).
static int parse_headers(char *packet, size_t *length)
{
    char *line = strstr(packet, "\r\n");
    if (!line || line - packet < 12 ||
        (strncmp(packet, "HTTP/1.1 ", 9) && strncmp(packet, "HTTP/1.0 ", 9)) ||
        packet[9] < '2' || packet[9] > '5' ||
        packet[10] < '0' || packet[10] > '9' || packet[11] < '0' || packet[11] > '9' ||
        (line != packet + 12 && packet[12] != ' '))
        return 0;
    const int status = (packet[9] - '0') * 100 + (packet[10] - '0') * 10 + packet[11] - '0';
    if (status >= 300 && status < 400)
        return 0;
    bool have_length = false, plain = false;
    for (line += 2; *line; ) {
        char *end = strstr(line, "\r\n");
        if (!end)
            return 0;
        if (end == line)
            return have_length && plain ? status : 0;
        *end = 0;
        char *value = strchr(line, ':');
        if (!value || value == line)
            return 0;
        *value++ = 0;
        if (strpbrk(line, " \t\r\n") || strpbrk(value, "\r\n"))
            return 0;
        while (*value == ' ' || *value == '\t')
            value++;
        char *last = end;
        while (last > value && (last[-1] == ' ' || last[-1] == '\t'))
            *--last = 0;
        if (!strcasecmp(line, "Content-Length")) {
            if (have_length || !*value)
                return 0;
            have_length = true;
            *length = 0;
            for (; *value; value++) {
                if (*value < '0' || *value > '9')
                    return 0;
                *length = *length * 10 + (*value - '0');
                if (*length > BodyLimit)
                    return 0;
            }
        } else if (!strcasecmp(line, "Content-Type")) {
            if (plain || (strcasecmp(value, "text/plain; charset=utf-8") &&
                          strcasecmp(value, "text/plain;charset=utf-8")))
                return 0;
            plain = true;
        } else if (!strcasecmp(line, "Transfer-Encoding") || !strcasecmp(line, "Content-Encoding")) {
            return 0;
        }
        line = end + 2;
    }
    return 0;
}

static void wipe(char *buffer, size_t length)
{
    volatile char *p = buffer;
    while (length--)
        *p++ = 0;
}

static int read_response(SslConnection *connection, char *response, size_t capacity, u64 deadline)
{
    char packet[HeaderLimit + BodyLimit + 1];
    size_t used = 0, headers = 0, length = 0;
    int status = 0, result = 0;
    while (running(deadline)) {
        const u32 remaining = sizeof(packet) - 1 - used;
        u32 count = 0;
        Result rc = sslConnectionRead(connection, packet + used, remaining, &count);
        if (rc == SSL_IO_WOULD_BLOCK) {
            svcSleepThread(10000000);
            continue;
        }
        if (R_FAILED(rc) || !count || count > remaining || memchr(packet + used, 0, count))
            break;
        char *scan = packet + (used > 3 ? used - 3 : 0);
        used += count;
        packet[used] = 0;
        if (!headers) {
            const char *end = strstr(scan, "\r\n\r\n");
            if (!end) {
                if (used >= HeaderLimit)
                    break;
                continue;
            }
            headers = end + 4 - packet;
            if (headers > HeaderLimit)
                break;
            status = parse_headers(packet, &length);
            if (!status || length >= capacity)
                break;
        }
        if (used > headers + length)
            break;
        if (used == headers + length && running(deadline)) {
            memcpy(response, packet + headers, length + 1);
            result = status;
            break;
        }
    }
    wipe(packet, sizeof(packet));
    return result;
}

static bool valid_target(const char *path, const char *bearer)
{
    static const char alnum[] = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    static const char *const authenticated[] = {
        "/api/switch/pair/poll", "/api/switch/pair/confirm", "/api/switch/pair/cancel",
        "/api/switch/inbox", "/api/switch/accept", "/api/switch/dismiss", "/api/switch/unlink",
    };
    if (!path || !host[0] || sizeof(host) > 0xff || strlen(host) != sizeof(host) - 1)
        return false;
    for (const char *p = host; *p; p++)
        if (!strchr(alnum, *p) && *p != '-' && *p != '.')
            return false;
    if (!bearer)
        return !strcmp(path, "/api/switch/pair/start");
    if (strlen(bearer) != 43)
        return false;
    for (const char *p = bearer; *p; p++)
        if (!strchr(alnum, *p) && *p != '-' && *p != '_')
            return false;
    for (size_t i = 0; i < sizeof(authenticated) / sizeof(authenticated[0]); i++)
        if (!strcmp(path, authenticated[i]))
            return true;
    return false;
}

int mobile_https_post(const char *path, const char *bearer, const char *json,
                      char *response, size_t capacity)
{
    if (!response || !capacity)
        return 0;
    response[0] = 0;
    if (!valid_target(path, bearer) || !json || !*json || strlen(json) > 128 || atomic_load(&cancelled))
        return 0;
    const u64 deadline = now_ms() + RequestTimeoutMs;
    int fd = open_socket(deadline);
    if (fd < 0)
        return 0;

    int result = 0;
    if (!running(deadline) || R_FAILED(sslInitialize(1)))
        goto close_socket;
    SslContext context = {0};
    SslConnection connection = {0};
    const u32 versions = SslVersion_TlsV12 | (hosversionAtLeast(14, 0, 0) ? SslVersion_TlsV13 : 0);
    if (R_FAILED(sslCreateContext(&context, versions)))
        goto exit_ssl;
    if (R_FAILED(sslContextCreateConnection(&context, &connection)))
        goto close_context;
    if (R_FAILED(sslConnectionSetOption(&connection, SslOptionType_DoNotCloseSocket, true)))
        goto close_connection;
    // With DoNotCloseSocket libnx reports ENOENT when no additional descriptor
    // is returned. We retain the original descriptor until TLS teardown.
    int extra = socketSslConnectionSetSocketDescriptor(&connection, fd);
    if ((extra >= 0 || errno == ENOENT) && verify_peer(&connection, deadline)) {
        char request[768];
        int bytes = snprintf(request, sizeof(request),
                             "POST %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n"
                             "Accept: text/plain\r\nAccept-Encoding: identity\r\nCache-Control: no-store\r\n"
                             "Content-Type: application/json\r\nContent-Length: %zu\r\n%s%s%s\r\n%s",
                             path, host, strlen(json), bearer ? "Authorization: Bearer " : "",
                             bearer ? bearer : "", bearer ? "\r\n" : "", json);
        bool sent = bytes > 0 && (size_t)bytes < sizeof(request) &&
                    write_request(&connection, request, (u32)bytes, deadline);
        wipe(request, sizeof(request));
        if (sent)
            result = read_response(&connection, response, capacity, deadline);
    }
    if (extra >= 0 && extra != fd)
        close(extra);
close_connection:
    sslConnectionClose(&connection);
close_context:
    sslContextClose(&context);
exit_ssl:
    sslExit();
close_socket:
    close(fd);
    return result;
}
