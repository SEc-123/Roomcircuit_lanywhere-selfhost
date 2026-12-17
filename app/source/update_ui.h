#pragma once
#include <stdbool.h>
#include <switch.h>

/* Open the standalone updater for recovery or unsupported system software. */
bool update_ui_initialize(const char *running_path, uint32_t hos_version);
void update_ui_shutdown(void);
bool update_ui_available(void);
bool update_ui_changed(void);
const char *update_ui_app_version(void);
const char *update_ui_button_label(bool available);
/* Modal returns true when the caller must leave the app. */
bool update_ui_open(PadState *pad, bool (*can_install)(void *), void *context);
