#pragma once

#include <stdbool.h>
#include <stddef.h>

// Host only. The QR origin, device credential scope and TLS endpoint must match.
#ifndef MOBILE_HOST
#include "../../common/relay_profile.h"
#if RELAY_PROFILE_FIXED
#define MOBILE_HOST RELAY_PROFILE_IPV4
#else
/* Self-host builds set MOBILE_HOST explicitly to their own HTTPS origin. */
#define MOBILE_HOST "localhost"
#endif
#endif

// The UI owns a single worker. Reset before dispatch, then poll while it is
// running, including during shutdown so a blocked DNS lookup can be cancelled.
void mobile_https_reset(void);
void mobile_https_poll(bool cancel);

// The worker holds an app_socket reference throughout the call. A valid reply
// returns its HTTP status and exact NUL-terminated body. Failure returns 0 and
// leaves an empty string. Only /api/switch/pair/start takes a NULL bearer.
int mobile_https_post(const char *path, const char *bearer, const char *json,
                      char *response, size_t capacity);
