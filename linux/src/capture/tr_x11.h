#pragma once

#include "tr_capture_internal.h"

#include <stdlib.h>

static inline bool tr_x11_active(void) {
#ifdef TAILREMOTE_HAS_X11
    const char *display = getenv("DISPLAY");
    const char *session = getenv("XDG_SESSION_TYPE");
    const char *wayland = getenv("WAYLAND_DISPLAY");
    return display && *display && ((session && strcmp(session, "x11") == 0) ||
                                   ((!session || !*session) && (!wayland || !*wayland)));
#else
    return false;
#endif
}

#ifdef TAILREMOTE_HAS_X11
#include <X11/Xlib.h>

Display *tr_x11_open(void);
int tr_x11_list_displays(tr_display_t *out, int max_out);
bool tr_x11_find_display(Display *dpy, const char *id, tr_display_t *out);
void *tr_x11_capture_thread(void *arg);
int tr_x11_preview(const char *id, char **png, size_t *size);
#endif
