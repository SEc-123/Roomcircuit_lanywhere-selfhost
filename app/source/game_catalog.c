#include "game_catalog.h"
#include "../../common/game_family.h"

#include <string.h>

enum { HeaderSize = 20, TitleSizeV1 = 16, TitleSizeV2 = 20, AliasSize = 24 };

static uint32_t read32(const unsigned char *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint64_t read64(const unsigned char *p)
{
    return read32(p) | ((uint64_t)read32(p + 4) << 32);
}

bool game_catalog_open(GameCatalog *catalog, const void *data, size_t size)
{
    if (!catalog) return false;
    *catalog = (GameCatalog){0};
    const unsigned char *p = data;
    if (!p || size < HeaderSize) return false;
    size_t stride = TitleSizeV1;
    if (memcmp(p, "LYCAT2\0\0", 8) == 0) stride = TitleSizeV2;
    else if (memcmp(p, "LYCAT1\0\0", 8) != 0) return false;
    const size_t titles = read32(p + 8), aliases = read32(p + 12), text = read32(p + 16);
    const size_t remaining = size - HeaderSize;
    if (!titles || titles > remaining / stride || aliases > (remaining - titles * stride) / AliasSize ||
        !text || text != remaining - titles * stride - aliases * AliasSize)
        return false;
    const unsigned char *alias_data = p + HeaderSize + titles * stride;
    *catalog = (GameCatalog){.titles = p + HeaderSize, .aliases = alias_data, .text = alias_data + aliases * AliasSize,
        .title_count = titles, .alias_count = aliases, .text_size = text, .title_stride = stride};
    return true;
}

static const unsigned char *find_id(const unsigned char *table, size_t count, size_t stride, uint64_t id)
{
    if (!id || id == UINT64_MAX) return NULL;
    size_t lo = 0, hi = count;
    while (lo < hi) {
        const size_t mid = lo + (hi - lo) / 2;
        const unsigned char *row = table + mid * stride;
        const uint64_t current = read64(row);
        if (current == id) return row;
        if (current < id) lo = mid + 1;
        else hi = mid;
    }
    return NULL;
}

static const char *title_text(const GameCatalog *catalog, uint32_t offset)
{
    if (offset >= catalog->text_size || catalog->text[offset] == 0) return NULL;
    const unsigned char *s = catalog->text + offset;
    return memchr(s, 0, catalog->text_size - offset) ? (const char *)s : NULL;
}

static CatalogMatch by_application(const GameCatalog *catalog, uint64_t id, CatalogKind kind)
{
    const unsigned char *row = find_id(catalog->titles, catalog->title_count, catalog->title_stride, id);
    if (!row) return (CatalogMatch){0};
    const char *en = title_text(catalog, read32(row + 8)), *zh = title_text(catalog, read32(row + 12));
    const char *original = catalog->title_stride == TitleSizeV2 ? title_text(catalog, read32(row + 16)) : NULL;
    return en || zh || original ?
        (CatalogMatch){.app_id = id, .en = en, .zh = zh, .kind = kind, .original = original} : (CatalogMatch){0};
}

CatalogMatch game_catalog_identify(const GameCatalog *catalog, uint64_t host_app_id, uint64_t lcid)
{
    if (!catalog) return (CatalogMatch){0};
    CatalogMatch explicit_id = by_application(catalog, host_app_id, CatalogApplication);
    if (explicit_id.kind) return explicit_id;
    const unsigned char *alias = find_id(catalog->aliases, catalog->alias_count, AliasSize, lcid);
    if (alias) {
        const uint64_t app_id = read64(alias + 8);
        if (app_id) return by_application(catalog, app_id, CatalogCommunication);
        return (CatalogMatch){.en = title_text(catalog, read32(alias + 16)),
            .zh = title_text(catalog, read32(alias + 20)), .kind = CatalogShared};
    }
    /* Equal 64-bit values are only a display clue; NACP can use a different or shared LCID. */
    return by_application(catalog, lcid, CatalogEqualId);
}

const char *game_catalog_name(const CatalogMatch *match, bool chinese)
{
    if (!match) return NULL;
    const char *preferred = chinese ? match->zh : match->en;
    const char *alternate = chinese ? match->en : match->zh;
    return preferred ? preferred : alternate ? alternate : match->original;
}

/* A catalog label for the selected language takes priority over room/cache
 * names, which can carry untranslated text in either slot. */
const char *game_display_name(const CatalogMatch *match, bool chinese, const char *local, bool local_preferred,
                              const char *en, const char *zh)
{
    const char *localized = match ? (chinese ? match->zh : match->en) : NULL;
    if (localized) return localized;
    if (local_preferred && local && local[0]) return local;
    const char *preferred = chinese ? zh : en;
    if (preferred && preferred[0]) return preferred;
    if (local && local[0]) return local;
    const char *alternate = chinese ? en : zh;
    return alternate && alternate[0] ? alternate : game_catalog_name(match, chinese);
}

enum { SearchQuerySize = 96, SearchTitleSize = 384 };

/* The catalog mixes Simplified and Traditional editions. Fold the characters
 * used in paired titles for search only, without changing any display name. */
static const char *search_variant(uint32_t cp)
{
    switch (cp) {
    case 0x5bf6: return "宝"; /* 寶 */
    case 0x5922: return "梦"; /* 夢 */
    case 0x528d: return "剑"; /* 劍 */
    case 0x71e6: return "灿"; /* 燦 */
    case 0x947d: return "钻"; /* 鑽 */
    case 0x50b3: return "传"; /* 傳 */
    case 0x8aaa: return "说"; /* 說 */
    case 0x723e: return "尔"; /* 爾 */
    case 0x9748: return "灵"; /* 靈 */
    default: return NULL;
    }
}

static uint32_t search_character(const unsigned char **cursor)
{
    const unsigned char *p = *cursor;
    uint32_t cp = *p++;
    unsigned tail = cp >= 0xf0 ? 3 : cp >= 0xe0 ? 2 : cp >= 0xc0 ? 1 : 0;
    if (tail) cp &= 0x3f >> tail;
    while (tail && (*p & 0xc0) == 0x80) {
        cp = (cp << 6) | (*p++ & 0x3f);
        tail--;
    }
    *cursor = p;
    return tail ? 0 : cp;
}

static void normalize_search(const char *text, char *out, size_t capacity, bool keep_words)
{
    static const char latin1[] =
        "aaaaaaaceeeeiiii" "dnooooo ouuuuyts"
        "aaaaaaaceeeeiiii" "dnooooo ouuuuyty";
    size_t used = 0;
    const unsigned char *p = (const unsigned char *)(text ? text : "");
    while (*p && used + 1 < capacity) {
        const unsigned char *start = p;
        uint32_t cp = search_character(&p);
        if (cp >= 0xff01 && cp <= 0xff5e) cp -= 0xfee0;
        if (cp >= 0xc0 && cp <= 0xff) cp = (unsigned char)latin1[cp - 0xc0];
        if (cp >= 'A' && cp <= 'Z') cp += 'a' - 'A';
        if ((cp >= 'a' && cp <= 'z') || (cp >= '0' && cp <= '9')) {
            out[used++] = (char)cp;
        } else if (cp >= 0x300 && cp <= 0x36f) {
            continue;
        } else if (cp < 0x80 || cp == 0xa0 || cp == 0xae || cp == 0xb7 || cp == 0x3000 || cp == 0x2122 ||
                   (cp >= 0x2000 && cp <= 0x206f)) {
            if (keep_words && used && out[used - 1] != ' ') out[used++] = ' ';
        } else {
            const char *variant = search_variant(cp);
            const size_t bytes = variant ? strlen(variant) : (size_t)(p - start);
            if (bytes >= capacity - used) break;
            memcpy(out + used, variant ? variant : (const char *)start, bytes);
            used += bytes;
        }
    }
    if (used && out[used - 1] == ' ') used--;
    out[used] = '\0';
}

static bool search_title(const CatalogMatch *title, const char *compact, const char *words)
{
    if (!*compact) return true;
    char en[SearchTitleSize], zh[SearchTitleSize], original[SearchTitleSize];
    normalize_search(title->en, en, sizeof(en), false);
    normalize_search(title->zh, zh, sizeof(zh), false);
    normalize_search(title->original, original, sizeof(original), false);
    if (strstr(en, compact) || strstr(zh, compact) || strstr(original, compact)) return true;
    while (*words) {
        char token[SearchQuerySize];
        const size_t length = strcspn(words, " ");
        memcpy(token, words, length);
        token[length] = '\0';
        bool matched = strstr(en, token) || strstr(zh, token) || strstr(original, token);
        if (!matched) {
            /* A series name may be attached to an edition without spaces,
             * or separated from it by a subtitle such as Let's Go. */
            const char *edition = !strncmp(token, "宝可梦", strlen("宝可梦")) ? token + strlen("宝可梦") :
                                  !strncmp(token, "pokemon", 7) ? token + 7 : NULL;
            matched = edition &&
                (strstr(en, "pokemon") || strstr(zh, "pokemon") || strstr(original, "pokemon") ||
                 strstr(en, "宝可梦") || strstr(zh, "宝可梦") || strstr(original, "宝可梦")) &&
                (strstr(en, edition) || strstr(zh, edition) || strstr(original, edition));
        }
        if (!matched) return false;
        words += length;
        if (*words) words++;
    }
    return true;
}

static bool search_pair(uint64_t shared, const char *query)
{
    if (!strncmp(query, "宝可梦", strlen("宝可梦"))) query += strlen("宝可梦");
    else if (!strncmp(query, "pokemon", 7)) query += 7;
    switch (shared) {
    case UINT64_C(0x0100ABF008968000): return !strcmp(query,"剑盾") || !strcmp(query,"盾剑") || !strcmp(query,"swsh");
    case UINT64_C(0x0100000011D90000): return !strcmp(query,"晶钻明珠") || !strcmp(query,"晶灿钻石明亮珍珠") || !strcmp(query,"bdsp");
    case UINT64_C(0x010003F003A34000): return !strcmp(query,"皮卡丘伊布") || !strcmp(query,"伊布皮卡丘") || !strcmp(query,"lgpe");
    case UINT64_C(0x0100A3D008C5C000): return !strcmp(query,"朱紫") || !strcmp(query,"紫朱") || !strcmp(query,"sv");
    default: return false;
    }
}

size_t game_catalog_choices(const GameCatalog *catalog, const char *query, size_t offset,
                            CatalogGameChoice *out, size_t capacity, size_t *next)
{
    if (next) *next = SIZE_MAX;
    if (!catalog || !out || !capacity || offset > catalog->alias_count + catalog->title_count) return 0;
    char compact[SearchQuerySize], words[SearchQuerySize];
    normalize_search(query, compact, sizeof(compact), false);
    normalize_search(query, words, sizeof(words), true);
    size_t count = 0;
    const size_t rows = catalog->alias_count + catalog->title_count;
    for (size_t index = offset; index < rows; index++) {
        const bool alias = index < catalog->alias_count;
        const uint64_t id = alias ? read64(catalog->aliases + index * AliasSize) :
            read64(catalog->titles + (index - catalog->alias_count) * catalog->title_stride);
        /* Keep a single choice for documented pairs, using the shared LCID as
         * the exact fallback for older relays. Never merge by name alone. */
        if (!id || id == UINT64_MAX || (!alias && find_id(catalog->aliases, catalog->alias_count, AliasSize, id)))
            continue;
        const uint64_t shared = room_game_family(id);
        if (id != shared) {
            const unsigned char *primary = find_id(catalog->aliases, catalog->alias_count, AliasSize, shared);
            if (primary && !read64(primary + 8)) continue;
        }
        const CatalogMatch title = game_catalog_identify(catalog, 0, id);
        if (!title.kind || (!(title.kind == CatalogShared && search_pair(shared, compact)) &&
                            !search_title(&title, compact, words))) continue;
        if (count == capacity) {
            if (next) *next = index;
            break;
        }
        out[count++] = (CatalogGameChoice){id, title};
    }
    return count;
}
