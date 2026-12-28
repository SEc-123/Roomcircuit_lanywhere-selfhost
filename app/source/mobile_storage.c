// SPDX-License-Identifier: GPL-2.0-only
#define _POSIX_C_SOURCE 200809L
#include "mobile_storage.h"
#include "mobile_protocol.h"
#include "mobile_https.h"
#include "roomcircuit_storage.h"
#include "../../common/roomcircuit_paths.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <switch.h>
#include <sys/stat.h>
#include <unistd.h>

#define DEVICE_FILE(leaf) rc_storage_path_gen(roomcircuit_storage_generation(), \
    RC_LEGACY_PATH(leaf), RC_V1_PATH(leaf), RC_CURRENT_PATH(leaf))
/* SD media is removable. Save only a revocable device credential, never
 * phone sessions or pairing secrets. Bind it to the compiled HTTPS origin
 * so a differently configured build cannot replay it to another server. */
static const char prefix[] = "RC1 https://" MOBILE_HOST "\n";
typedef struct {
    char origin[sizeof(prefix) - 1];
    char token[43];
} DeviceRecord;

static bool regular_or_absent(const char *file, bool *exists)
{
    struct stat info;
    *exists = lstat(file, &info) == 0;
    return *exists ? S_ISREG(info.st_mode) : errno == ENOENT;
}

static bool remove_record(const char *file)
{
    bool exists;
    return regular_or_absent(file, &exists) && (!exists || unlink(file) == 0);
}

bool mobile_storage_forget(void)
{
    return roomcircuit_storage_available() && remove_record(DEVICE_FILE("mobile-device.new")) &&
        remove_record(DEVICE_FILE("mobile-device.bin")) && R_SUCCEEDED(fsdevCommitDevice("sdmc"));
}

bool mobile_storage_load(char token[44])
{
    mobile_clear(token, 44);
    if (!roomcircuit_storage_available()) return false;
    const char *path = DEVICE_FILE("mobile-device.bin");
    const char *temp = DEVICE_FILE("mobile-device.new");
    bool exists, pending;
    if (!regular_or_absent(path, &exists) || !regular_or_absent(temp, &pending)) return false;
    if (!exists && !pending) return true;
    int fd = open(exists ? path : temp, O_RDONLY);
    if (fd < 0) return false;
    DeviceRecord record;
    struct stat info;
    bool ok = fstat(fd, &info) == 0 && info.st_size == (off_t)sizeof(record) &&
        read(fd, &record, sizeof(record)) == (ssize_t)sizeof(record);
    if (close(fd) != 0) ok = false;
    if (ok && !memcmp(record.origin, prefix, sizeof(record.origin))) {
        memcpy(token, record.token, sizeof(record.token));
        ok = mobile_credential_valid(token);
    } else ok = false;
    mobile_clear(&record, sizeof(record));
    if (ok && pending) {
        ok = (exists ? remove_record(temp) : rename(temp, path) == 0) &&
             R_SUCCEEDED(fsdevCommitDevice("sdmc"));
    }
    if (!ok) mobile_clear(token, 44);
    return ok;
}

bool mobile_storage_save(const char token[44])
{
    if (!roomcircuit_storage_available() || !mobile_credential_valid(token)) return false;
    const char *path = DEVICE_FILE("mobile-device.bin");
    const char *temp = DEVICE_FILE("mobile-device.new");
    bool exists;
    if (!regular_or_absent(path, &exists) || exists) return false;
    int fd = open(temp, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return false;
    DeviceRecord record;
    memcpy(record.origin, prefix, sizeof(record.origin));
    memcpy(record.token, token, sizeof(record.token));
    bool ok = write(fd, &record, sizeof(record)) == (ssize_t)sizeof(record) && fsync(fd) == 0;
    mobile_clear(&record, sizeof(record));
    if (close(fd) != 0) ok = false;
    if (!ok || rename(temp, path) != 0) {
        unlink(temp);
        return false;
    }
    return R_SUCCEEDED(fsdevCommitDevice("sdmc"));
}
