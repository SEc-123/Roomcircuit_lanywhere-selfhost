// SPDX-License-Identifier: GPL-2.0-only
#pragma once
#include <stdbool.h>

/* Worker-only. Empty token on success indicates a console with no link. */
bool mobile_storage_load(char token[44]);
bool mobile_storage_save(const char token[44]);
bool mobile_storage_forget(void);
