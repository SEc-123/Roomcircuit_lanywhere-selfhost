#include "mobile_qr.h"

#include <assert.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

static void verify_encoder(void)
{
    static const int capacities[] = {14, 26, 42, 62, 84, 106, 122, 152};
    MobileQr qr;
    char text[MOBILE_QR_MAX_BYTES + 2] = {0};
    int version = 1;
    for (int length = 1; length <= MOBILE_QR_MAX_BYTES; ++length) {
        text[length - 1] = (char)('a' + length % 26);
        if (length > capacities[version - 1]) ++version;
        assert(mobile_qr_encode(&qr, text));
        assert(qr.size == 17 + 4 * version);
        assert(mobile_qr_dark(&qr, 0, 0));
        assert(mobile_qr_dark(&qr, 0, qr.size - 1));
        assert(mobile_qr_dark(&qr, qr.size - 1, 0));
        assert(!mobile_qr_dark(&qr, -1, 0));
        assert(!mobile_qr_dark(&qr, 0, -1));
        assert(!mobile_qr_dark(&qr, qr.size, 0));
        assert(!mobile_qr_dark(&qr, 0, qr.size));
    }

    text[MOBILE_QR_MAX_BYTES] = 'z';
    assert(!mobile_qr_encode(&qr, text));
    assert(qr.size == 0 && !mobile_qr_dark(&qr, 0, 0));
    for (int y = 0; y < MOBILE_QR_MAX_SIZE; ++y) assert(qr.rows[y] == 0);
    assert(!mobile_qr_encode(NULL, "url"));
    assert(!mobile_qr_encode(&qr, NULL));
    assert(!mobile_qr_encode(&qr, ""));
    assert(!mobile_qr_dark(NULL, 0, 0));
    qr.size = INT_MAX;
    assert(!mobile_qr_dark(&qr, INT_MAX - 1, INT_MAX - 1));
}

int main(int argc, char **argv)
{
    if (argc == 1) {
        verify_encoder();
        return 0;
    }

    // Emit one byte per module through the same accessor used by the renderer.
    MobileQr qr;
    if (argc != 2 || !mobile_qr_encode(&qr, argv[1])) return 1;
    for (int y = 0; y < qr.size; ++y)
        for (int x = 0; x < qr.size; ++x)
            putchar(mobile_qr_dark(&qr, x, y));
    return 0;
}
