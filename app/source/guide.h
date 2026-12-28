#pragma once
#include <stdbool.h>
#include <switch.h>

enum { GuideAppointmentsPage = 4 };
int guide_page_count(void);
// Draw within the caller's gfx_begin()/gfx_end() frame. Spanish uses English.
void guide_draw(int page, bool chinese, bool spanish);
// Call on touch release. Navigation uses ZL/ZR/B.
u64 guide_touch_action(int x, int y, int page);
