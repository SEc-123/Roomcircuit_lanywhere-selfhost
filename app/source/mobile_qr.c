// SPDX-License-Identifier: GPL-2.0-only
#include "mobile_qr.h"

#include <limits.h>
#include <stdlib.h>
#include <string.h>

// ISO/IEC 18004 block parameters at level M. The first entry is version 1.
typedef struct {
    int data, blocks, parity;
} Layout;

static const Layout layouts[] = {
    {16, 1, 10}, {28, 1, 16}, {44, 1, 26}, {64, 2, 18},
    {86, 2, 24}, {108, 4, 16}, {124, 4, 18}, {154, 4, 22},
};

enum {
    VERSION_COUNT = sizeof(layouts) / sizeof(layouts[0]),
    MAX_PARITY = 26,
    MAX_WORDS = 154 + 4 * 22,
};
_Static_assert(17 + 4 * VERSION_COUNT == MOBILE_QR_MAX_SIZE, "QR size mismatch");
_Static_assert(MOBILE_QR_MAX_SIZE + 4 <= 64, "QR rows require more than 64 bits");
enum { FIXED = 2 };  // The low bit stores the color. Only data cells are masked.
typedef uint8_t Grid[MOBILE_QR_MAX_SIZE][MOBILE_QR_MAX_SIZE];

static uint8_t multiply(int a, int b)
{
    int product = 0;
    while (b) {
        if (b & 1) product ^= a;
        b >>= 1;
        a <<= 1;
        if (a & 0x100) a ^= 0x11d;  // QR's GF(256) polynomial.
    }
    return (uint8_t)product;
}

static void codewords(const char *url, int length, Layout layout, uint8_t *words)
{
    // Four mode bits, eight length bits, raw bytes and four zero terminator bits.
    uint8_t data[MOBILE_QR_MAX_BYTES + 2];
    data[0] = (uint8_t)(0x40 | (length >> 4));
    data[1] = (uint8_t)(length << 4);
    for (int i = 0; i < length; ++i) {
        uint8_t c = (uint8_t)url[i];
        data[i + 1] |= c >> 4;
        data[i + 2] = (uint8_t)(c << 4);
    }
    for (int i = length + 2; i < layout.data; ++i)
        data[i] = ((i - length) & 1) ? 0x11 : 0xec;

    // Reed–Solomon generator (x + 1)(x + 2)... in descending degree order.
    uint8_t generator[MAX_PARITY + 1] = {1};
    uint8_t root = 1;
    for (int i = 1; i <= layout.parity; ++i) {
        for (int j = i; j > 0; --j)
            generator[j] ^= multiply(generator[j - 1], root);
        root = multiply(root, 2);
    }

    // Interleave columns across blocks. Version 8 ends with two longer blocks.
    int width = layout.data / layout.blocks;
    int short_blocks = layout.blocks - layout.data % layout.blocks;
    int offset = 0;
    for (int b = 0; b < layout.blocks; ++b) {
        uint8_t remainder[MAX_PARITY + 1] = {0};
        int count = width + (b >= short_blocks);
        for (int i = 0; i < count; ++i) {
            uint8_t byte = data[offset++];
            int col = i == width ? b - short_blocks : b;
            words[i * layout.blocks + col] = byte;
            uint8_t factor = byte ^ remainder[0];
            for (int j = 0; j < layout.parity; ++j)
                remainder[j] = remainder[j + 1] ^ multiply(generator[j + 1], factor);
        }
        for (int j = 0; j < layout.parity; ++j)
            words[layout.data + j * layout.blocks + b] = remainder[j];
    }
}

static void target(Grid grid, int size, int cx, int cy, bool finder)
{
    // Finder patterns include a white separator. Alignment patterns are 5x5.
    int radius = finder ? 4 : 2;
    for (int dy = -radius; dy <= radius; ++dy) {
        for (int dx = -radius; dx <= radius; ++dx) {
            int x = cx + dx, y = cy + dy;
            if (x < 0 || x >= size || y < 0 || y >= size) continue;
            int ring = abs(dx) > abs(dy) ? abs(dx) : abs(dy);
            bool dark = finder ? (ring < 2 || ring == 3) : (ring != 1);
            grid[y][x] = FIXED | dark;
        }
    }
}

static void format(Grid grid, int n, int mask)
{
    // BCH-protected format information for correction level M and masks 0–7.
    static const uint16_t formats[] = {
        0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
    };
    for (int i = 0; i < 15; ++i) {
        uint8_t bit = FIXED | ((formats[mask] >> i) & 1);
        if (i < 8) {
            grid[i < 6 ? i : i + 1][8] = bit;
            grid[8][n - 1 - i] = bit;
        } else {
            grid[8][i == 8 ? 7 : 14 - i] = bit;
            grid[n - 15 + i][8] = bit;
        }
    }
    grid[n - 8][8] = FIXED | 1;
}

static void patterns(Grid grid, int version, int n)
{
    for (int i = 0; i < n; ++i)
        grid[6][i] = grid[i][6] = FIXED | !(i & 1);
    target(grid, n, 3, 3, true);
    target(grid, n, n - 4, 3, true);
    target(grid, n, 3, n - 4, true);
    if (version >= 2) {
        int last = n - 7;
        int step = (last - 6) / (version >= 7 ? 2 : 1);
        for (int cy = 6; cy <= last; cy += step) {
            for (int cx = 6; cx <= last; cx += step) {
                if ((cx == 6 && (cy == 6 || cy == last)) || (cx == last && cy == 6))
                    continue;  // Skip the three finders.
                target(grid, n, cx, cy, false);
            }
        }
    }
    if (version >= 7) {
        unsigned bits = version == 7 ? 0x7c94 : 0x85bc;
        for (int i = 0; i < 18; ++i) {
            int a = n - 11 + i % 3, b = i / 3;
            grid[a][b] = grid[b][a] = FIXED | ((bits >> i) & 1);
        }
    }
    format(grid, n, 0);  // Reserve both format strips before placing data.
}

static void place(Grid grid, int n, const uint8_t *words, int count)
{
    // Zigzag up and down in pairs of columns, skipping timing column 6.
    int bit = 0;
    bool up = true;
    for (int right = n - 1; right > 0; right -= 2) {
        if (right == 6) --right;
        for (int i = 0; i < n; ++i) {
            int y = up ? n - 1 - i : i;
            for (int x = right; x >= right - 1; --x) {
                if (grid[y][x] & FIXED) continue;
                if (bit < count * 8)
                    grid[y][x] = (words[bit / 8] >> (7 - bit % 8)) & 1;
                ++bit;  // Remainder bits stay zero.
            }
        }
        up = !up;
    }
}

static bool invert(int mask, int x, int y)
{
    switch (mask) {
        case 0: return (x + y) % 2 == 0;
        case 1: return y % 2 == 0;
        case 2: return x % 3 == 0;
        case 3: return (x + y) % 3 == 0;
        case 4: return (x / 3 + y / 2) % 2 == 0;
        case 5: return (x * y) % 2 + (x * y) % 3 == 0;
        case 6: return ((x * y) % 2 + (x * y) % 3) % 2 == 0;
        default: return ((x + y) % 2 + (x * y) % 3) % 2 == 0;
    }
}

static int line_penalty(uint64_t line, int n)
{
    int score = 0, run = 0, last = -1;
    unsigned window = 0;
    for (int i = 0; i < n + 4; ++i) {
        int dark = (line >> i) & 1;
        if (i < n) {
            run = dark == last ? run + 1 : 1;
            last = dark;
            if (run >= 5) score += run == 5 ? 3 : 1;
        }
        // Penalize 1:1:3:1:1 finder lookalikes with four light modules on a side.
        window = ((window << 1) | dark) & 0x7ff;
        if (window == 0x05d || window == 0x5d0) score += 40;
    }
    return score;
}

static int apply_mask(Grid grid, MobileQr *candidate, int mask)
{
    int n = candidate->size;
    format(grid, n, mask);
    int dark = 0, score = 0;
    uint64_t columns[MOBILE_QR_MAX_SIZE] = {0};
    for (int y = 0; y < n; ++y) {
        uint64_t row = 0;
        for (int x = 0; x < n; ++x) {
            int cell = grid[y][x];
            bool bit = (cell & 1) ^ (!(cell & FIXED) && invert(mask, x, y));
            if (bit) {
                row |= UINT64_C(1) << x;
                columns[x] |= UINT64_C(1) << y;
                ++dark;
            }
            if (x && y) {
                int upper = (candidate->rows[y - 1] >> (x - 1)) & 3;
                int lower = (row >> (x - 1)) & 3;
                if (upper == lower && (upper == 0 || upper == 3)) score += 3;
            }
        }
        candidate->rows[y] = row;
        score += line_penalty(row, n);
    }
    for (int x = 0; x < n; ++x) score += line_penalty(columns[x], n);
    return score + 10 * (abs(20 * dark - 10 * n * n) / (n * n));
}

bool mobile_qr_encode(MobileQr *qr, const char *url)
{
    if (!qr) return false;
    memset(qr, 0, sizeof(*qr));
    if (!url || !*url) return false;
    int length = 0;
    while (url[length]) {
        if (length == MOBILE_QR_MAX_BYTES) return false;
        ++length;
    }
    int version = 1;
    while (version <= VERSION_COUNT && length + 2 > layouts[version - 1].data) ++version;
    if (version > VERSION_COUNT) return false;
    Layout layout = layouts[version - 1];
    uint8_t words[MAX_WORDS];
    codewords(url, length, layout, words);
    MobileQr candidate = {.size = 17 + 4 * version};
    Grid grid = {{0}};
    patterns(grid, version, candidate.size);
    place(grid, candidate.size, words, layout.data + layout.blocks * layout.parity);
    int best = INT_MAX;
    for (int mask = 0; mask < 8; ++mask) {
        int score = apply_mask(grid, &candidate, mask);
        if (score < best) {
            best = score;
            *qr = candidate;
        }
    }
    return true;
}

bool mobile_qr_dark(const MobileQr *qr, int x, int y)
{
    if (!qr || qr->size > MOBILE_QR_MAX_SIZE || x < 0 || y < 0 ||
        x >= qr->size || y >= qr->size) return false;
    return ((qr->rows[y] >> x) & 1) != 0;
}
