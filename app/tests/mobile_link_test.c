// SPDX-License-Identifier: GPL-2.0-only
#include "mobile_link.h"
#include "mobile_https.h"
#include "mobile_storage.h"
#include "roomcircuit_storage.h"
#include "../../common/roomcircuit_paths.h"
#include "app_socket.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define SECRET "1234567890123456789012345678901234567890ABC"
#define TOKEN  "abcdefghijabcdefghijabcdefghijabcdefghij_-D"
#define NONCE  "5zVo2M2jSo5aG2Qyp5kbaUx7zCQ_52-l"
#define CLAIM  "QwErtY1234QwErtY1234qZ"
#define ID     "abcdefABCDEF2345"
#define ROUTE  "game=0100a3d008c5c000\ncode=ABC234\nnode=0\nflags=1\nprovider=self\nhash=" \
               "d1977c92e5aa3b241a703d9c2cdfb028852d1dc2d379a47429d399cc24a785a9"
#define INVITE "\nname=晨风=Blue\nid=" ID "\nttl=220\n" ROUTE "\n"
#define START  "state=waiting\nnonce=" NONCE "\nsecret=" SECRET "\nttl=300\n"
#define POLL   "state=claimed\nttl=295\nname=晨风=Blue\nclaim=" CLAIM "\ncheck=023456\n"
#define LINKED "state=linked\nname=晨风=Blue\ntoken=" TOKEN "\n"
#define FILE_NAME RC_CURRENT_PATH("mobile-device.bin")

/* Complete jobs explicitly, including completion after the UI backed out. */
static Thread *pending;
static bool cancelled, deny_worker, socket_held;
static int posts, wakes;
static const char *want_path, *want_json, *want_response;
static int want_status;
static UEvent wake;
static u64 time_ms = 10000;

int threadCreate(Thread *t, void (*run)(void *), void *arg, void *stack, size_t bytes, int prio, int core)
{
    assert(!pending && !stack && bytes >= 32768 && prio && core == -2);
    if (deny_worker) return 1;
    *t = (Thread){run, arg};
    return 0;
}
int threadStart(Thread *t) { assert(!pending); pending = t; return 0; }
void threadWaitForExit(Thread *t) { assert(!pending && t->run); }
void threadClose(Thread *t) { t->run = NULL; }
void mutexLock(Mutex *m) { assert(*m == 0); *m = 1; }
void mutexUnlock(Mutex *m) { assert(*m == 1); *m = 0; }
void ueventSignal(UEvent *e) { assert(e == &wake); wakes++; }
void svcSleepThread(u64 ms) { (void)ms; assert(0); }
int fsdevCommitDevice(const char *device) { assert(!strcmp(device,"sdmc")); return 0; }
bool app_socket_acquire(void) { assert(!socket_held); return socket_held = true; }
void app_socket_release(void) { assert(socket_held); socket_held = false; }
void mobile_https_reset(void) { cancelled = false; }
void mobile_https_poll(bool cancel) { cancelled |= cancel; }
int mobile_https_post(const char *path, const char *bearer, const char *json, char *body, size_t size)
{
    assert(socket_held && want_path && !strcmp(path, want_path));
    assert(!strcmp(json, want_json));
    if (!strcmp(path, "/api/switch/pair/start")) assert(!bearer);
    else assert(bearer && !strcmp(bearer, strstr(path, "/pair/") ? SECRET : TOKEN));
    assert(size > strlen(want_response));
    strcpy(body, want_response);
    posts++;
    return want_status;
}

static void finish(const char *path, const char *json, int code, const char *body)
{
    want_path = path;
    want_json = json;
    want_status = code;
    want_response = body;
    Thread *t = pending;
    assert(t && t->run);
    pending = NULL;
    t->run(t->arg);
    assert(!socket_held && mobile_tick(++time_ms));
}

static bool parse(enum MobileOp op, const char *text)
{
    char body[1024], credential[44];
    MobileReply reply;
    assert(strlen(text) < sizeof(body));
    strcpy(body,text);
    return mobile_parse(op,body,&reply,credential);
}

static void protocol(void)
{
    assert(parse(MobileStart,START) && parse(MobilePoll,POLL) && parse(MobileConfirm,LINKED));
    assert(parse(MobileInbox,"state=invite" INVITE));
    assert(!parse(MobileAccept,"state=invite" INVITE));
    assert(!parse(MobileInbox,"state=invite" INVITE "id=" ID));
    assert(!parse(MobileInbox,"state=invite" INVITE "host=other.test"));
    assert(!parse(MobilePoll,"state=waiting\nttl=0"));
    assert(!parse(MobilePoll,"state=waiting\nttl=0001"));
    assert(!parse(MobilePoll,"state=waiting\nttl=6000"));
    assert(!parse(MobilePoll,"state=waiting\nttl=299\ntoken=" TOKEN));
    assert(!parse(MobileConfirm, "state=linked\nname=\xe2\x80\xae" "Alice\ntoken=" TOKEN));
    assert(!parse(MobileConfirm, "state=linked\nname=Alice\ntoken=x"));
    assert(!parse(MobileConfirm, "state=linked\nname=Alice \ntoken=" TOKEN));
    assert(!parse(MobileStart, START "\n"));
    assert(!parse(MobileUnlink, "state=unlinked\r\n"));
    const char *path;
    char json[80];
    assert(!mobile_request(MobileAccept, "abc\"\nabc123456789-", &path, json));
    assert(!mobile_request(MobileConfirm, "", &path, json));
    assert(!mobile_request(MobileLoad, "", &path, json));
    char body[512];
    const char *bad[] = {"game=0", "code=IA000O", "node=1", "flags=2", "provider=bad", "hash=0"};
    for (unsigned i = 0; i < sizeof(bad)/sizeof(*bad); i++) {
        strcpy(body, "state=invite" INVITE);
        char *target = strstr(body, "=");
        switch (i) {
        case 0: target=strstr(body,"game="); break;
        case 1: target=strstr(body,"code="); break;
        case 2: target=strstr(body,"node="); break;
        case 3: target=strstr(body,"flags="); break;
        case 4: target=strstr(body,"provider="); break;
        case 5: target=strstr(body,"hash="); break;
        }
        char *end = strchr(target,'\n');
        assert(end && strlen(bad[i]) <= (size_t)(end-target));
        memmove(target + strlen(bad[i]), end, strlen(end)+1);
        memcpy(target,bad[i],strlen(bad[i]));
        assert(!parse(MobileInbox,body));
    }
    assert(parse(MobileInbox,"state=invite\nname=Guest\nid=" ID "\nttl=10\ngame=0100a3d008c5c000\n"
                 "code=ABC234\nnode=24\nflags=1\nprovider=relay-eu\nhash="));
    assert(parse(MobileInbox,"state=invite\nname=Guest\nid=" ID "\nttl=10\ngame=ffffffffffffffff\n"
                 "code=ABC234\nnode=13\nflags=1\nprovider=custom-13\nhash="
                 "ec16a4665377b26f493e57c5770a193761a6fb9747594f63e72ece8c88cb4210"));
}

static void storage(void)
{
    roomcircuit_storage_init();
    char token[44];
    assert(!mobile_storage_load(token) && !mobile_storage_save(TOKEN));
    const unsigned generations[] = {0,1,3};
    for (unsigned i = 0; i < 3; ++i) {
        roomcircuit_storage_init();
        roomcircuit_storage_set_generation(generations[i]);
        assert(mobile_storage_load(token) && !token[0]);
        assert(mobile_storage_save(TOKEN) && !mobile_storage_save(SECRET));
        assert(mobile_storage_load(token) && !strcmp(token,TOKEN));
        assert(mobile_storage_forget());
    }
    assert(mobile_storage_save(TOKEN));
    assert(rename(FILE_NAME, RC_CURRENT_PATH("mobile-device.new")) == 0);
    assert(mobile_storage_load(token) && !strcmp(token,TOKEN));
    FILE *file = fopen(FILE_NAME,"r+b");
    assert(file && fputc('X',file) == 'X' && fclose(file) == 0);
    assert(!mobile_storage_load(token) && !token[0]);
    assert(mobile_storage_forget());
    assert(symlink("other-file", FILE_NAME) == 0);
    assert(!mobile_storage_load(token) && !mobile_storage_forget() && unlink(FILE_NAME) == 0);
}

enum Reply { Exact, Full, Replaced, Duplicate, Stale, Slow, Cancelled };
static enum Reply fixture;
static unsigned pages;
static bool fetch(const MobileInvite *invite, u32 offset, u32 snapshot, MobilePage *page)
{
    assert(invite->node == 0 && invite->flags == 1 && invite->room.game_id == UINT64_C(0x0100A3D008C5C000));
    assert((offset == 0 && snapshot == 0) || (offset == 1 && snapshot == 4));
    pages++;
    page->info = (UnifiedPage){.count=1, .snapshot=4, .next=offset ? LOBBY_PAGE_END : 1};
    if (offset && fixture == Stale) page->info.snapshot = 7;
    LobbyGroup group={.game_id=invite->room.game_id, .code="ABC234", .players=2, .max_players=4};
    if (!offset && fixture != Duplicate) group.game_id = UINT64_C(0x01008F6008C5E000);
    if (fixture == Full) group.players = 4;
    page->groups[0] = group;
    page->rows[0] = (LobbyNodeRoom){.group=group, .flags=1, .locator={.code="ABC234"}};
    if (fixture == Replaced) page->rows[0].locator.bssid[5] = 1;
    strcpy(page->versions[0],"2.0");
    strcpy(page->sources[0],"self");
    if (fixture == Cancelled) assert(!mobile_input(HidNpadButton_B,time_ms));
    return true;
}

static void pair(void)
{
    mobile_open(time_ms);
    if (mobile_panel()->notice == MobileCodeExpired) {
        assert(!pending);
        assert(!mobile_input(HidNpadButton_A,time_ms));
    }
    assert(mobile_panel()->active && !mobile_tick(time_ms));
    finish("/api/switch/pair/start","{}",200,START);
    assert(mobile_panel()->mode == MobileScan && mobile_panel()->qr.size);
    time_ms += 3000;
    assert(mobile_tick(time_ms));
    assert(!mobile_input(HidNpadButton_A,time_ms));
    finish("/api/switch/pair/poll","{}",200,POLL);
    assert(mobile_panel()->mode == MobileClaimed && !mobile_panel()->qr.size);
    assert(!strcmp(mobile_panel()->check,"023456") && !strcmp(mobile_panel()->name,"晨风=Blue"));
    assert(!pending && access(FILE_NAME,F_OK) != 0);
    time_ms += 4000;
    assert(!mobile_tick(time_ms) && !pending);
    assert(!mobile_input(HidNpadButton_A,time_ms));
    finish("/api/switch/pair/confirm","{\"claim\":\"" CLAIM "\"}",200,LINKED);
    assert(mobile_panel()->mode == MobileLinked && pending);
    struct stat info;
    assert(!stat(FILE_NAME,&info) && (info.st_mode & 0777) == 0600);
    FILE *file = fopen(FILE_NAME,"rb");
    char record[256] = {0};
    assert(file && fread(record,1,sizeof(record),file) == strlen("RC1 https://device.test\n" TOKEN) && !fclose(file));
    assert(!strcmp(record,"RC1 https://device.test\n" TOKEN));
}

static void review(enum Reply mode)
{
    fixture=mode;
    time_ms += 11000;
    if (!pending) assert(mobile_tick(time_ms));
    finish("/api/switch/inbox","{}",200,"state=invite" INVITE);
    assert(mobile_has_invite() && !pending);
    if (!mobile_panel()->active) mobile_open(time_ms);
    assert(!mobile_input(HidNpadButton_A,time_ms));
    finish("/api/switch/accept","{\"id\":\"" ID "\"}",200,"state=accepted" INVITE);
    assert(mobile_panel()->mode == MobileReview && mobile_panel()->looking);
    assert(!mobile_input(HidNpadButton_A,time_ms));
    pages=0;
    assert(mobile_directory_exchange(fetch));
    if (mode == Cancelled) {
        assert(pages == 1 && mobile_panel()->mode == MobileLinked && !mobile_review_valid(time_ms));
        return;
    }
    if (mode == Slow) time_ms += 17000;
    assert(pages == 2 && mobile_tick(time_ms));
    assert(mobile_review_valid(time_ms) == (mode == Exact));
    if (mode == Exact) {
        assert(!strcmp(mobile_panel()->candidate.version,"2.0"));
        assert(!mobile_input(0,time_ms));
        assert(mobile_input(HidNpadButton_A,time_ms));
        time_ms += 15000;
        assert(!mobile_input(HidNpadButton_A,time_ms));
        assert(mobile_panel()->looking);
    } else {
        assert(mobile_panel()->notice == (mode == Full ? MobileRoomFull : (mode == Stale || mode == Slow) ? MobileDirectoryError : MobileUnavailable));
        assert(!mobile_panel()->candidate.group.game_id);
    }
    assert(!mobile_input(HidNpadButton_B,time_ms));
    assert(!mobile_directory_exchange(fetch));
}

int main(void)
{
    protocol();
    storage();
    mobile_initialize(&wake);
    finish(NULL,NULL,0,NULL);
    assert(!mobile_panel()->active && !pending && !posts);
    deny_worker = true;
    mobile_open(time_ms);
    assert(!pending && mobile_panel()->notice == MobileNetworkError);
    deny_worker = false;
    assert(!mobile_input(HidNpadButton_A,time_ms));
    finish("/api/switch/pair/start","{}",200,START);
    time_ms += 3000;
    assert(mobile_tick(time_ms));
    assert(!mobile_input(HidNpadButton_B,time_ms) && cancelled);
    finish("/api/switch/pair/poll","{}",200,POLL);
    assert(pending && !mobile_panel()->active && mobile_panel()->busy == MobileCancel);
    finish("/api/switch/pair/cancel","{}",200,"state=cancelled\n");
    assert(!mobile_panel()->active && !pending && !mobile_panel()->check[0]);
    mobile_open(time_ms);
    finish("/api/switch/pair/start","{}",200,START);
    time_ms += 301000;
    assert(mobile_tick(time_ms) && mobile_panel()->notice == MobileCodeExpired && !mobile_panel()->qr.size);
    assert(!mobile_input(HidNpadButton_B,time_ms));
    pair();
    finish("/api/switch/inbox","{}",200,"state=empty\nname=晨风=Blue\n");
    assert(!mobile_input(HidNpadButton_B,time_ms));
    mobile_shutdown();
    mobile_initialize(&wake);
    finish(NULL,NULL,0,NULL);
    assert(pending && !mobile_panel()->active);
    finish("/api/switch/inbox","{}",200,"state=invite" INVITE);
    assert(mobile_has_invite() && !mobile_panel()->active);
    mobile_open(time_ms);
    assert(!mobile_input(HidNpadButton_X,time_ms));
    finish("/api/switch/dismiss","{\"id\":\"" ID "\"}",200,"state=dismissed");
    assert(!mobile_has_invite());
    for (enum Reply i=Exact; i<=Cancelled; ++i) review(i);
    assert(wakes >= 6);
    time_ms += 11000;
    assert(mobile_tick(time_ms));
    finish("/api/switch/inbox","{}",200,"state=invite" INVITE);
    assert(!mobile_input(HidNpadButton_A,time_ms));
    char replacement[]="state=accepted" INVITE;
    strstr(replacement,"id=")[3]='Z';
    finish("/api/switch/accept","{\"id\":\"" ID "\"}",200,replacement);
    assert(!mobile_panel()->looking && !mobile_has_invite());
    assert(!mobile_input(HidNpadButton_Y,time_ms));
    assert(mobile_panel()->mode == MobileRemove && !pending);
    assert(!mobile_input(HidNpadButton_B,time_ms) && mobile_panel()->mode == MobileLinked);
    assert(!mobile_input(HidNpadButton_Y,time_ms));
    assert(!mobile_input(HidNpadButton_A,time_ms));
    finish("/api/switch/unlink","{}",200,"state=unlinked");
    assert(access(FILE_NAME,F_OK) != 0 && mobile_panel()->mode == MobileUnpaired);
    pair();
    finish("/api/switch/inbox","{}",401,"Unauthorized");
    assert(mobile_panel()->mode == MobileLinked && access(FILE_NAME,F_OK) == 0);
    time_ms += 11000;
    assert(mobile_tick(time_ms));
    finish("/api/switch/inbox","{}",401,"error=DEVICE_NOT_FOUND\n");
    assert(!mobile_panel()->invite.id[0] && mobile_panel()->notice == MobileRevoked && access(FILE_NAME,F_OK) != 0);
    mobile_shutdown();
    puts("PASS phone pairing, confirmation, delayed cancellation, scoped SD storage, revocation, exact multi-page room selection and stale guards");
    return 0;
}
