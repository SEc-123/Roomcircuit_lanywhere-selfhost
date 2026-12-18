#include "update_ui.h"
#include "update_core.h"
#include "update_network.h"
#include "app_socket.h"
#include "ui_text.h"
#include "gfx.h"
#include "relay_config.h"
#include "module_service.h"
#include "../../common/roomcircuit_hos.h"

#include <errno.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef LANYWHERE_APP_VERSION
#define LANYWHERE_APP_VERSION "0.7.0"
#endif
#define UpdateRoot "sdmc:/"
#define UpdateDownload "sdmc:/lanywhere/update-download.bin"
#define UpdateBuildVersionIpc 34

static const u32 BackgroundTop = RGBA(0x00, 0x00, 0x00, 0xFF);
static const u32 BackgroundBottom = RGBA(0x00, 0x00, 0x00, 0xFF);
static const u32 Text = RGBA(0xE8, 0xE8, 0xE8, 0xFF);
static const u32 Dim = RGBA(0xAE, 0xAE, 0xAE, 0xFF);
static const u32 Accent = RGBA(0xD8, 0xD8, 0xD8, 0xFF);
static const u32 Error = RGBA(0xEE, 0x8E, 0x88, 0xFF);

typedef enum {
    UpdateChecking, UpdateCurrent, UpdateOffered, UpdateDownloading,
    UpdateInstalling, UpdateRestart, UpdateFailed, UpdateNoCompatible, UpdateRecoveryBlocked
} UpdateScreen;

typedef struct {
    UpdateScreen screen;
    UpdateManifest manifest;
    unsigned completed, total;
    const char *error;
    bool changed;
} UpdateView;

static Mutex lock;
static UpdateView state;
static Thread worker;
static bool thread_created, socket_ready, canonical_path, canonical_install, initialized;
static bool update_only;
static uint32_t current_hos;
static atomic_bool rollback_pending, must_exit;
static atomic_bool worker_done, cancel_requested;
static bool (*installation_allowed)(void *);
static void *installation_context;

static UpdateView snapshot(void)
{
    mutexLock(&lock);
    const UpdateView copy = state;
    mutexUnlock(&lock);
    return copy;
}

static void set_state(UpdateScreen screen, const char *error)
{
    mutexLock(&lock);
    state.screen = screen;
    state.error = error;
    state.changed = true;
    mutexUnlock(&lock);
}

static void set_progress(unsigned completed, unsigned total, void *unused)
{
    (void)unused;
    mutexLock(&lock);
    state.completed = completed;
    state.total = total;
    state.changed = true;
    mutexUnlock(&lock);
}

static const char *network_error(UpdateNetworkResult result)
{
    if (result == UpdateNetworkCancelled) return "Download cancelled.";
    if (result == UpdateNetworkBusy) return "Update server is busy. Try again.";
    if (result == UpdateNetworkIo) return "Could not save the download to the SD card.";
    if (result == UpdateNetworkInvalid) return "Update response is invalid. Try again.";
    return "Update server is unavailable. Try again.";
}

static const char *core_error(UpdateResult result)
{
    if (result == UPDATE_UNSAFE_ROLLBACK || result == UPDATE_RECOVERY_REQUIRED)
        return "Move lanywhere/.update off the SD card, then install the complete SD package.";
    if (result == UPDATE_SPACE) return "Free some SD space and try again.";
    if (result == UPDATE_IO) return "Could not prepare the installation files on the SD card.";
    if (result == UPDATE_RECOVERY_CONFLICT) return "Move switch/lanywhere-recovery.nro off the SD card, then retry.";
    if (result == UPDATE_PRIVATE_RECOVERY_CONFLICT) return "Move lanywhere/RoomCircuit-Recovery.nro off the SD card, then retry.";
    if (result == UPDATE_ENTRYPOINT_OWNERSHIP_CONFLICT) return "Move .entrypoints-owned-* out of switch/RoomCircuit, then retry.";
    if (result == UPDATE_RENAMED_APP_CONFLICT) return "Move conflicting switch/RoomCircuit/RoomCircuit.nro, then retry.";
    if (result == UPDATE_RENAMED_OVERLAY_CONFLICT) return "Move conflicting switch/.overlays/RoomCircuit.ovl, then retry.";
    if (result == UPDATE_SIGNATURE || result == UPDATE_INVALID) return "Update verification failed. Try again.";
    return "Update cannot be installed. Use the complete SD package.";
}

static bool game_closed(void)
{
    if (R_FAILED(pmdmntInitialize())) return false;
    u64 application = 0, current = 0;
    const Result status = pmdmntGetApplicationProcessId(&application);
    pmdmntExit();
    if (status == MAKERESULT(15, 1)) return true; // pm::ProcessNotFound.
    if (R_FAILED(status) || R_FAILED(svcGetProcessId(&current, CUR_PROCESS_HANDLE))) return false;
    return !application || application == current;
}

static bool installation_safe(void)
{
    return canonical_path && appletGetFocusState() == AppletFocusState_InFocus && game_closed() && (!installation_allowed || installation_allowed(installation_context));
}

static void finish_worker(void)
{
    atomic_store(&worker_done, true);
}

static void check_worker(void *unused)
{
    (void)unused;
    uint8_t raw[UPDATE_MANIFEST_SIZE];
    UpdateManifest manifest = {0};
    UpdateNetworkResult result = update_network_manifest(RELAY_PROFILE_IPV4, RELAY_PROFILE_PORT, raw, &cancel_requested);
    UpdateResult valid = UPDATE_INVALID;
    if (result == UpdateNetworkOk) {
        valid = update_manifest_parse(raw, LANYWHERE_APP_VERSION, &manifest);
        if (update_only && valid == UPDATE_OK) {
            // Both signatures bind the offer to the same version and bundle.
            result = update_network_hos_manifest(RELAY_PROFILE_IPV4, RELAY_PROFILE_PORT, raw, &cancel_requested);
            if (result == UpdateNetworkOk) {
                valid = update_manifest_check_hos(raw, &manifest, current_hos);
                if (valid == UPDATE_UNSUPPORTED) valid = UPDATE_NO_UPDATE;
            }
        }
    }
    mutexLock(&lock);
    state.manifest = (UpdateManifest){0};
    state.error = NULL;
    if (result != UpdateNetworkOk) {
        state.screen = UpdateFailed;
        state.error = network_error(result);
    } else if (update_only && !roomcircuit_hos_valid(current_hos)) {
        state.screen = UpdateFailed;
        state.error = "Reopen RoomCircuit to check compatibility.";
    } else if (valid == UPDATE_OK) {
        state.manifest = manifest;
        state.screen = UpdateOffered;
    } else if (valid == UPDATE_NO_UPDATE || valid == UPDATE_OLDER) {
        if (!update_only && valid == UPDATE_NO_UPDATE) state.manifest = manifest;
        state.screen = update_only ? UpdateNoCompatible : UpdateCurrent;
    } else {
        state.screen = UpdateFailed;
        state.error = core_error(valid);
    }
    state.changed = true;
    mutexUnlock(&lock);
    finish_worker();
}

static void install_worker(void *unused)
{
    (void)unused;
    const UpdateManifest manifest = snapshot().manifest;
    const UpdateScreen offered = strcmp(manifest.version, LANYWHERE_APP_VERSION) ? UpdateOffered : UpdateCurrent;
    if (!installation_safe()) {
        set_state(UpdateFailed, canonical_path ? "Close the game from HOME, then try again." :
                                                "Open switch/RoomCircuit/RoomCircuit.nro to continue.");
        finish_worker();
        return;
    }
    if (mkdir("sdmc:/lanywhere", 0777) != 0 && errno != EEXIST) {
        set_state(UpdateFailed, "Could not write the update to SD.");
        finish_worker();
        return;
    }
    struct stat folder;
    if (lstat("sdmc:/lanywhere", &folder) != 0 || !S_ISDIR(folder.st_mode)) {
        set_state(UpdateFailed, "Could not write the update to SD.");
        finish_worker();
        return;
    }
    const UpdateNetworkResult downloaded = update_network_download(RELAY_PROFILE_IPV4, RELAY_PROFILE_PORT,
        manifest.bundle_sha256, manifest.compressed_size, UpdateDownload, &cancel_requested, set_progress, NULL);
    if (downloaded != UpdateNetworkOk) {
        set_state(downloaded == UpdateNetworkCancelled ? offered : UpdateFailed, network_error(downloaded));
        finish_worker();
        return;
    }
    if (atomic_load(&cancel_requested) || !installation_safe()) {
        unlink(UpdateDownload);
        set_state(offered, atomic_load(&cancel_requested) ? "Download cancelled." : "Close the game from HOME, then try again.");
        finish_worker();
        return;
    }
    mutexLock(&lock);
    if (atomic_load(&cancel_requested)) {
        mutexUnlock(&lock);
        unlink(UpdateDownload);
        set_state(offered, "Download cancelled.");
        finish_worker();
        return;
    }
    state.screen = UpdateInstalling;
    state.completed = 0;
    state.total = UPDATE_FILE_COUNT;
    state.error = NULL;
    state.changed = true;
    mutexUnlock(&lock);
    const UpdateResult installed = canonical_install ?
        update_install_canonical(UpdateRoot, &manifest, UpdateDownload, set_progress, NULL, current_hos) :
        update_install(UpdateRoot, &manifest, UpdateDownload, set_progress, NULL, current_hos);
    unlink(UpdateDownload);
    if (installed == UPDATE_OK || installed == UPDATE_INSTALLED) {
        must_exit = true;
        set_state(UpdateRestart, NULL);
    }
    else {
        const UpdateResult recovery = update_recover_for_hos(UpdateRoot, current_hos);
        if (recovery == UPDATE_RECOVERED || recovery == UPDATE_INSTALLED) {
            rollback_pending = recovery == UPDATE_RECOVERED;
            must_exit = true;
            set_state(UpdateRestart, rollback_pending ? "Previous files restored. Restart the console." : NULL);
        }
        else if (recovery == UPDATE_OK) set_state(UpdateFailed, core_error(installed));
        else set_state(UpdateRecoveryBlocked, core_error(recovery));
    }
    finish_worker();
}

static void collect_worker(void)
{
    if (thread_created && atomic_load(&worker_done)) {
        threadWaitForExit(&worker);
        threadClose(&worker);
        thread_created = false;
    }
}

static bool start_worker(bool install)
{
    if (!RELAY_PROFILE_FIXED) {
        set_state(UpdateFailed, "Use the SD package for your custom build.");
        return false;
    }
    collect_worker();
    if (thread_created) return false;
    if (!socket_ready) socket_ready = app_socket_acquire();
    if (!socket_ready) {
        set_state(UpdateFailed, "Network services are unavailable. Reopen RoomCircuit.");
        return false;
    }
    atomic_store(&cancel_requested, false);
    atomic_store(&worker_done, false);
    state.completed = state.total = 0;
    set_state(install ? UpdateDownloading : UpdateChecking, NULL);
    if (R_FAILED(threadCreate(&worker, install ? install_worker : check_worker, NULL, NULL, 0x20000, 0x2c, -2))) {
        set_state(UpdateFailed, "Could not start the update. Reopen RoomCircuit.");
        return false;
    }
    thread_created = true;
    if (R_FAILED(threadStart(&worker))) {
        threadClose(&worker);
        thread_created = false;
        set_state(UpdateFailed, "Could not start the update. Reopen RoomCircuit.");
        return false;
    }
    return true;
}

static bool running_version_matches(const char *version)
{
    if (update_only) return false;
    if (strcmp(version, LANYWHERE_APP_VERSION)) return false;
    if (!roomcircuit_storage_available()) return false;
    Service module;
    if (!roomcircuit_open_module(&module)) return false;
    char runtime[16] = {0};
    Result result = serviceDispatch(&module, UpdateBuildVersionIpc,
        .buffer_attrs = { SfBufferAttr_Out | SfBufferAttr_HipcMapAlias },
        .buffers = { { runtime, sizeof(runtime) } });
    serviceClose(&module);
    return R_SUCCEEDED(result) && memchr(runtime, 0, sizeof(runtime)) && !strcmp(runtime, version);
}

bool update_ui_initialize(const char *running_path, uint32_t hos_version)
{
    mutexInit(&lock);
    initialized = true;
    state = (UpdateView){0};
    rollback_pending = must_exit = false;
    current_hos = hos_version;
    update_only = !roomcircuit_hos_supported(current_hos);
    const bool renamed_path = running_path && (!strcmp(running_path, "sdmc:/switch/RoomCircuit/RoomCircuit.nro") ||
        !strcmp(running_path, "/switch/RoomCircuit/RoomCircuit.nro"));
    const bool legacy_path = running_path && (!strcmp(running_path, "sdmc:/switch/lanywhere.nro") ||
        !strcmp(running_path, "/switch/lanywhere.nro"));
    canonical_path = renamed_path || legacy_path;
    canonical_install = renamed_path;
    UpdateResult recovered = UPDATE_OK;
    if (game_closed()) {
        recovered = update_recover_for_hos(UpdateRoot, current_hos);
    } else if (update_transaction_pending(UpdateRoot) != UPDATE_OK) {
        set_state(UpdateRecoveryBlocked, "Close the game from HOME, then try again.");
        return true;
    }
    if (recovered == UPDATE_INSTALLED || recovered == UPDATE_RECOVERED) {
        char version[32];
        const UpdateResult pending = update_pending_version(UpdateRoot, version);
        if (pending == UPDATE_INSTALLED) {
            const UpdateResult bridge = update_promote_renamed(UpdateRoot, renamed_path);
            if (bridge != UPDATE_OK) {
                set_state(UpdateRecoveryBlocked, core_error(bridge));
                return true;
            }
        }
        // The module deliberately stays offline on a newer HOS. A verified
        // transaction for this running app can still finish without IPC.
        const bool files_only = update_only || (pending == UPDATE_INSTALLED && !roomcircuit_storage_available() &&
            roomcircuit_module_status() == RoomCircuitModuleAbsent);
        const bool matches = pending == recovered && (files_only ?
            canonical_path && !strcmp(version, LANYWHERE_APP_VERSION) : running_version_matches(version));
        if (matches && update_acknowledge(UpdateRoot) == UPDATE_OK) {
            /* Reopen storage after acknowledging the legacy update journal.
             * The module chooses its data generation only during boot. */
            if (pending == UPDATE_INSTALLED && legacy_path && files_only) {
                set_state(UpdateRecoveryBlocked, "Open switch/RoomCircuit/RoomCircuit.nro to continue.");
                return true;
            }
            if (!files_only && pending == UPDATE_INSTALLED && (legacy_path || roomcircuit_storage_generation() != 3)) {
                must_exit = true;
                set_state(UpdateRestart, NULL);
                return true;
            }
            state.screen = UpdateChecking;
        } else if (update_only) {
            set_state(UpdateRecoveryBlocked, core_error(UPDATE_RECOVERY_REQUIRED));
            return true;
        } else {
            rollback_pending = recovered == UPDATE_RECOVERED && pending == UPDATE_RECOVERED &&
                canonical_path && !strcmp(version, LANYWHERE_APP_VERSION);
            must_exit = true;
            set_state(UpdateRestart, recovered == UPDATE_RECOVERED ? "Previous files restored. Restart the console." : NULL);
            return true;
        }
    } else if (recovered == UPDATE_UNSAFE_ROLLBACK || recovered == UPDATE_RECOVERY_REQUIRED) {
        set_state(UpdateRecoveryBlocked, core_error(UPDATE_RECOVERY_REQUIRED));
        return true;
    } else if (recovered != UPDATE_OK) {
        set_state(UpdateRecoveryBlocked, "Update recovery needs the complete SD package.");
        return true;
    }
    if (renamed_path && running_version_matches(LANYWHERE_APP_VERSION)) {
        update_finish_legacy_cleanup(UpdateRoot);
        update_record_renamed_ownership(UpdateRoot, LANYWHERE_APP_VERSION);
        update_cleanup_known_legacy(UpdateRoot, LANYWHERE_APP_VERSION);
    }
    start_worker(false);
    return update_only;
}

void update_ui_shutdown(void)
{
    if (!initialized) return;
    if (thread_created) {
        atomic_store(&cancel_requested, true);
        threadWaitForExit(&worker);
        threadClose(&worker);
        thread_created = false;
    }
    if (socket_ready) app_socket_release();
    initialized = socket_ready = false;
}

bool update_ui_available(void)
{
    return initialized && snapshot().screen == UpdateOffered;
}

bool update_ui_changed(void)
{
    if (!initialized) return false;
    collect_worker();
    mutexLock(&lock);
    const bool changed = state.changed;
    state.changed = false;
    mutexUnlock(&lock);
    return changed;
}

const char *update_ui_app_version(void)
{
    return LANYWHERE_APP_VERSION;
}

const char *update_ui_button_label(bool available)
{
    return ui_text(available ? "Update available" : "Check updates");
}

static u64 modal_touch(void)
{
    HidTouchScreenState touch = {0};
    static bool held;
    const bool touched = hidGetTouchScreenStates(&touch, 1) && touch.count;
    if (!touched) { held = false; return 0; }
    if (held) return 0;
    held = true;
    const int x = touch.touches[0].x, y = touch.touches[0].y;
    if (y >= 650 && x < 600) return HidNpadButton_A;
    if (y >= 650 && x >= 800) return HidNpadButton_B;
    return 0;
}

static const char *screen_title(UpdateScreen screen)
{
    switch (screen) {
        case UpdateChecking: return "Checking for updates…";
        case UpdateCurrent: return "You are up to date";
        case UpdateNoCompatible: return "No compatible update yet";
        case UpdateOffered: return "Update available";
        case UpdateDownloading: return "Downloading…";
        case UpdateInstalling: return "Installing…";
        case UpdateRestart: return "Restart required";
        case UpdateRecoveryBlocked: return "Update recovery";
        default: return "Update could not finish";
    }
}

static void draw_release_note(const UpdateManifest *manifest)
{
    const char *preferred = ui_chinese() ? manifest->notes_zh : manifest->notes_en;
    const char *fallback = ui_chinese() ? manifest->notes_en : manifest->notes_zh;
    preferred += strspn(preferred, " \n");
    fallback += strspn(fallback, " \n");
    const char *note = *preferred ? preferred : *fallback ? fallback : ui_text("No release notes provided.");
    char lines[sizeof(manifest->notes_en)];
    snprintf(lines, sizeof(lines), "%s", note);
    for (char *p = lines; *p; p++)
        if (*p == '\n') *p = ' ';

    enum { Left = 56, Top = 356, Width = 1168, FontSize = 27, LineHeight = 34, LineCount = 4 };
    const char *remainder = lines;
    for (int row = 0; row < LineCount && *remainder; row++) {
        const int y = Top + row * LineHeight;
        if (gfx_text_width(FontSize, remainder) <= Width || row == LineCount - 1) {
            gfx_text_fit(Left, y, FontSize, Text, remainder, Width);
            break;
        }
        char line[sizeof(lines)];
        size_t length = strlen(remainder);
        memcpy(line, remainder, length + 1);
        do {
            do { length--; } while (length && ((unsigned char)line[length] & 0xC0) == 0x80);
            line[length] = '\0';
        } while (gfx_text_width(FontSize, line) > Width);
        const char *space = strrchr(line, ' ');
        if (remainder[length] != ' ' && space && (size_t)(space - line) >= length / 2) {
            length = (size_t)(space - line);
            line[length] = '\0';
        }
        gfx_text(Left, y, FontSize, Text, line);
        remainder += length;
        remainder += strspn(remainder, " ");
    }
}

static void draw_update(const UpdateView *view)
{
    gfx_begin();
    gfx_clear_gradient(BackgroundTop, BackgroundBottom);
    gfx_text(56, 40, 36, Text, "RoomCircuit");
    gfx_text(56, 142, 34, Text, ui_text(screen_title(view->screen)));
    char version[128];
    if (update_only && view->screen != UpdateRestart) {
        if (roomcircuit_hos_valid(current_hos)) {
            snprintf(version, sizeof(version), ui_text("This version of RoomCircuit does not support HOS %u.%u.%u."),
                     current_hos >> 16, (current_hos >> 8) & 255u, current_hos & 255u);
            gfx_text_fit(56, 91, 24, Error, version, 1168);
        } else gfx_text(56, 91, 24, Error, ui_text("Could not read the system version."));
    }
    if (view->screen == UpdateOffered) {
        gfx_text(56, 204, 23, Dim, ui_text("Current version"));
        gfx_text(56, 238, 38, Text, LANYWHERE_APP_VERSION);
        gfx_text(614, 204, 23, Dim, ui_text("New version"));
        gfx_text(614, 238, 38, Text, view->manifest.version);
        gfx_rect(56, 299, 1168, 1, RGBA(0x36, 0x36, 0x36, 0xFF));
        gfx_text(56, 324, 23, Dim, ui_text("What's new"));
        draw_release_note(&view->manifest);
        gfx_text(56, 527, 23, Dim, ui_text("Close the game before installing."));
    } else {
        snprintf(version, sizeof(version), "%s  %s", ui_text("Current version"), LANYWHERE_APP_VERSION);
        gfx_text(56, 204, 24, Dim, version);
        if (view->screen != UpdateChecking && view->manifest.version[0] && strcmp(view->manifest.version, LANYWHERE_APP_VERSION) != 0) {
            snprintf(version, sizeof(version), "%s  %s", ui_text("New version"), view->manifest.version);
            gfx_text(56, 244, 24, Dim, version);
        }
    }
    if (view->screen == UpdateDownloading || view->screen == UpdateInstalling) {
        const unsigned percentage = view->total ? (unsigned)((uint64_t)view->completed * 100 / view->total) : 0;
        snprintf(version, sizeof(version), "%u%%", percentage);
        gfx_text(56, 326, 28, Text, version);
        gfx_round_rect(56, 380, 1168, 16, 8, RGBA(0x36, 0x36, 0x36, 0xFF));
        if (percentage) gfx_round_rect(56, 380, (int)(1168 * percentage / 100), 16, 8, Accent);
        if (view->screen == UpdateInstalling) gfx_text(56, 440, 23, Dim, ui_text("Keep the console on until installation finishes."));
    }
    if (view->screen == UpdateRestart) gfx_text(56, 330, 26, Text, ui_text("Restart into the same Atmosphère mode."));
    if (view->screen == UpdateNoCompatible) {
        gfx_text(56, 300, 26, Text, ui_text("Contact the maintainers on GitHub with your system version."));
        gfx_text(56, 348, 23, Dim, "github.com/SEc-123/Roomcircuit_lanywhere-selfhost/issues");
    }
    if (view->error) gfx_text_fit(56, view->screen == UpdateOffered ? 569 : 500, 23, Error, ui_text(view->error), 1168);
    gfx_rect(0, 648, 1280, 1, RGBA(0x36, 0x36, 0x36, 0xFF));
    if (view->screen == UpdateOffered) gfx_button(56, 670, "A", ui_text("Download and install"));
    else if (view->screen == UpdateNoCompatible) gfx_button(56, 670, "A", ui_text("Check updates"));
    else if (view->screen == UpdateCurrent) gfx_button(56, 670, "A", ui_text(view->manifest.version[0] ? "Repair installation" : "Check updates"));
    else if (view->screen == UpdateRestart && rollback_pending) gfx_button(56, 670, "A", ui_text("Repair installation"));
    else if (view->screen == UpdateFailed) gfx_button(56, 670, "A", ui_text("Try again"));
    if (update_only && view->screen != UpdateInstalling && view->screen != UpdateDownloading)
        gfx_button(960, 670, "B", ui_text("Exit"));
    else if (view->screen != UpdateInstalling && view->screen != UpdateRestart && view->screen != UpdateRecoveryBlocked)
        gfx_button(960, 670, "B", ui_text(view->screen == UpdateOffered ? "Later" :
            view->screen == UpdateDownloading ? "Cancel" : "Back"));
    gfx_end();
}

bool update_ui_open(PadState *pad, bool (*can_install)(void *), void *context)
{
    installation_allowed = can_install;
    installation_context = context;
    collect_worker();
    const UpdateScreen initial = snapshot().screen;
    if (!update_only && !thread_created && (initial == UpdateCurrent || initial == UpdateFailed || initial == UpdateChecking))
        start_worker(false);
    bool dirty = true;
    bool offer_shown = false;
    while (appletMainLoop()) {
        collect_worker();
        padUpdate(pad);
        const u64 down = padGetButtonsDown(pad) | modal_touch();
        UpdateView view = snapshot();
        if ((down & (HidNpadButton_B | HidNpadButton_Plus)) && view.screen != UpdateInstalling) {
            if (view.screen == UpdateDownloading || view.screen == UpdateChecking) {
                mutexLock(&lock);
                const bool installing = state.screen == UpdateInstalling;
                if (!installing) atomic_store(&cancel_requested, true);
                mutexUnlock(&lock);
                if (installing) continue;
                if (thread_created) { threadWaitForExit(&worker); threadClose(&worker); thread_created = false; }
                view = snapshot();
            }
            return must_exit || view.screen == UpdateRestart || view.screen == UpdateRecoveryBlocked;
        }
        if ((down & HidNpadButton_A) && !thread_created) {
            if (view.screen == UpdateRestart && rollback_pending) {
                if (update_acknowledge(UpdateRoot) == UPDATE_OK) {
                    rollback_pending = false;
                    start_worker(false);
                } else set_state(UpdateRecoveryBlocked, "Update recovery needs the complete SD package.");
            } else if (view.screen == UpdateFailed || view.screen == UpdateNoCompatible ||
                       (view.screen == UpdateCurrent && !view.manifest.version[0])) {
                start_worker(false);
            } else if ((!update_only && view.screen == UpdateCurrent) || (view.screen == UpdateOffered && offer_shown)) {
                start_worker(true);
            }
            dirty = true;
        }
        if (dirty || update_ui_changed()) {
            const UpdateView current = snapshot();
            draw_update(&current);
            offer_shown = current.screen == UpdateOffered;
            dirty = false;
        }
        svcSleepThread(33000000ULL);
    }
    update_ui_shutdown();
    return true;
}
