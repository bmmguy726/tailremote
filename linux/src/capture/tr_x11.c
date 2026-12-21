#include "tr_x11.h"

#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xfixes.h>
#include <X11/extensions/Xrandr.h>
#include <png.h>
#include <poll.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>
#include <stdio.h>

#define TR_XRGB8888 UINT32_C(0x34325258)

static pthread_once_t x11_once = PTHREAD_ONCE_INIT;

static int x11_error(Display *dpy, XErrorEvent *event) {
    (void)dpy;
    (void)event;
    return 0;
}

static void x11_init(void) {
    XInitThreads();
    // A monitor may be disconnected between enumeration and capture.
    XSetErrorHandler(x11_error);
}

Display *tr_x11_open(void) {
    pthread_once(&x11_once, x11_init);
    return XOpenDisplay(NULL);
}

static int list_displays(Display *dpy, tr_display_t *out, int max_out) {
    Window root = DefaultRootWindow(dpy);
    XRRScreenResources *res = XRRGetScreenResourcesCurrent(dpy, root);
    if (!res) return -1;
    RROutput primary = XRRGetOutputPrimary(dpy, root);
    int count = 0;
    bool has_primary = false;
    for (int i = 0; i < res->noutput && count < max_out; i++) {
        XRROutputInfo *output = XRRGetOutputInfo(dpy, res, res->outputs[i]);
        if (!output) continue;
        if (output->connection == RR_Connected && output->crtc) {
            XRRCrtcInfo *crtc = XRRGetCrtcInfo(dpy, res, output->crtc);
            if (crtc && crtc->width && crtc->height) {
                tr_display_t *disp = &out[count++];
                memset(disp, 0, sizeof(*disp));
                snprintf(disp->id, sizeof(disp->id), "%.*s", output->nameLen, output->name);
                snprintf(disp->name, sizeof(disp->name), "%s", disp->id);
                disp->x = crtc->x;
                disp->y = crtc->y;
                disp->width = crtc->width;
                disp->height = crtc->height;
                disp->scale = 1.0f;
                disp->primary = res->outputs[i] == primary;
                has_primary |= disp->primary;
                for (int m = 0; m < res->nmode; m++) {
                    XRRModeInfo *mode = &res->modes[m];
                    if (mode->id == crtc->mode && mode->hTotal && mode->vTotal) {
                        disp->refresh_hz = (int)((double)mode->dotClock / mode->hTotal / mode->vTotal + 0.5);
                        break;
                    }
                }
            }
            if (crtc) XRRFreeCrtcInfo(crtc);
        }
        XRRFreeOutputInfo(output);
    }
    XRRFreeScreenResources(res);
    if (count && !has_primary) out[0].primary = true;
    return count;
}

int tr_x11_list_displays(tr_display_t *out, int max_out) {
    if (!out || max_out <= 0) return -1;
    Display *dpy = tr_x11_open();
    if (!dpy) return -1;
    int count = list_displays(dpy, out, max_out);
    XCloseDisplay(dpy);
    return count;
}

bool tr_x11_find_display(Display *dpy, const char *id, tr_display_t *out) {
    tr_display_t displays[TR_MAX_OUTPUTS];
    int count = list_displays(dpy, displays, TR_MAX_OUTPUTS);
    for (int i = 0; i < count; i++) {
        if (id && *id ? strcmp(displays[i].id, id) == 0 : displays[i].primary) {
            *out = displays[i];
            return true;
        }
    }
    return false;
}

typedef struct {
    XImage *image;
    XShmSegmentInfo shm;
    bool attached;
} x11_image_t;

static void image_destroy(Display *dpy, x11_image_t *buffer) {
    if (buffer->attached) {
        XShmDetach(dpy, &buffer->shm);
        XSync(dpy, False);
    }
    if (buffer->image) {
        if (buffer->shm.shmaddr && buffer->shm.shmaddr != (char *)-1)
            buffer->image->data = NULL;
        XDestroyImage(buffer->image);
    }
    if (buffer->shm.shmaddr && buffer->shm.shmaddr != (char *)-1)
        shmdt(buffer->shm.shmaddr);
    memset(buffer, 0, sizeof(*buffer));
}

static bool image_create(Display *dpy, x11_image_t *buffer, int width, int height) {
    if (!XShmQueryExtension(dpy)) return false;
    int screen = DefaultScreen(dpy);
    buffer->image = XShmCreateImage(dpy, DefaultVisual(dpy, screen),
        DefaultDepth(dpy, screen), ZPixmap, NULL, &buffer->shm, width, height);
    if (!buffer->image) return false;
    size_t size = (size_t)buffer->image->bytes_per_line * height;
    int shmid = shmget(IPC_PRIVATE, size, IPC_CREAT | 0600);
    if (shmid < 0) {
        image_destroy(dpy, buffer);
        return false;
    }
    buffer->shm.shmid = shmid;
    buffer->shm.shmaddr = shmat(shmid, NULL, 0);
    if (buffer->shm.shmaddr != (char *)-1) {
        buffer->image->data = buffer->shm.shmaddr;
        buffer->shm.readOnly = False;
        buffer->attached = XShmAttach(dpy, &buffer->shm);
        XSync(dpy, False);
    }
    shmctl(shmid, IPC_RMID, NULL);
    if (!buffer->attached) {
        image_destroy(dpy, buffer);
        return false;
    }
    return true;
}

static bool image_is_xrgb(const XImage *image) {
    return image && image->bits_per_pixel == 32 && image->byte_order == LSBFirst &&
           image->red_mask == 0xff0000 && image->green_mask == 0xff00 &&
           image->blue_mask == 0xff;
}

static XImage *read_image(Display *dpy, x11_image_t *buffer, const tr_display_t *disp) {
    if (buffer->image && (buffer->image->width != disp->width ||
                          buffer->image->height != disp->height))
        image_destroy(dpy, buffer);
    if (!buffer->image) image_create(dpy, buffer, disp->width, disp->height);
    Window root = DefaultRootWindow(dpy);
    if (buffer->image && XShmGetImage(dpy, root, buffer->image, disp->x, disp->y, AllPlanes))
        return buffer->image;
    image_destroy(dpy, buffer);
    return XGetImage(dpy, root, disp->x, disp->y, disp->width, disp->height, AllPlanes, ZPixmap);
}

static void overlay_cursor(Display *dpy, XImage *image, const tr_display_t *disp) {
    XFixesCursorImage *cursor = XFixesGetCursorImage(dpy);
    if (!cursor) return;
    int left = cursor->x - cursor->xhot - disp->x;
    int top = cursor->y - cursor->yhot - disp->y;
    for (int y = 0; y < cursor->height; y++) {
        int dy = top + y;
        if (dy < 0 || dy >= image->height) continue;
        for (int x = 0; x < cursor->width; x++) {
            int dx = left + x;
            if (dx < 0 || dx >= image->width) continue;
            unsigned long pixel = cursor->pixels[(size_t)y * cursor->width + x];
            unsigned alpha = (pixel >> 24) & 255U;
            unsigned char *p = (unsigned char *)image->data + (size_t)dy * image->bytes_per_line + dx * 4;
            for (unsigned channel = 0; channel < 3; channel++) {
                unsigned foreground = (pixel >> (channel * 8)) & 255U;
                unsigned value = foreground + (p[channel] * (255U - alpha) + 127U) / 255U;
                p[channel] = value > 255U ? 255U : (unsigned char)value;
            }
        }
    }
    XFree(cursor);
}

static int64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

void *tr_x11_capture_thread(void *arg) {
    tr_capture_t *cap = arg;
    Display *dpy = tr_x11_open();
    x11_image_t buffer = {0};
    tr_display_t disp;
    int64_t next_refresh = 0;
    int event_base, error_base;
    bool have_cursor = dpy && XFixesQueryExtension(dpy, &event_base, &error_base);
    while (dpy && !atomic_load(&cap->stop_req)) {
        int64_t start = now_us();
        if (start >= next_refresh) {
            if (!tr_x11_find_display(dpy, cap->display_id, &disp)) break;
            next_refresh = start + 1000000;
        }
        XImage *image = read_image(dpy, &buffer, &disp);
        if (image_is_xrgb(image)) {
            if (have_cursor && atomic_load(&cap->show_cursor)) overlay_cursor(dpy, image, &disp);
            tr_frame_t frame = {
                .width = image->width, .height = image->height, .stride = image->bytes_per_line,
                .drm_format = TR_XRGB8888, .dmabuf_fd = -1, .shm_data = (uint8_t *)image->data,
                .shm_size = (size_t)image->bytes_per_line * image->height, .pts_us = start,
                .is_settle = atomic_exchange(&cap->settle_req, false),
            };
            cap->on_frame(&frame, cap->userdata);
        }
        if (image && image != buffer.image) XDestroyImage(image);
        int64_t remaining = 1000000 / cap->target_fps - (now_us() - start);
        if (remaining > 0) {
            struct pollfd fd = {.fd = cap->wake_fd, .events = POLLIN};
            if (poll(&fd, 1, (int)((remaining + 999) / 1000)) > 0) {
                uint64_t value;
                ssize_t ignored = read(cap->wake_fd, &value, sizeof(value));
                (void)ignored;
            }
        }
    }
    if (dpy) {
        image_destroy(dpy, &buffer);
        XCloseDisplay(dpy);
    }
    atomic_store(&cap->active, false);
    return NULL;
}

int tr_x11_preview(const char *id, char **png, size_t *size) {
    *png = NULL;
    *size = 0;
    Display *dpy = tr_x11_open();
    if (!dpy) return -1;
    tr_display_t disp;
    x11_image_t buffer = {0};
    XImage *image = tr_x11_find_display(dpy, id, &disp) ? read_image(dpy, &buffer, &disp) : NULL;
    if (image_is_xrgb(image)) {
        int largest = disp.width > disp.height ? disp.width : disp.height;
        int width = largest > 960 ? disp.width * 960 / largest : disp.width;
        int height = largest > 960 ? disp.height * 960 / largest : disp.height;
        if (width < 1) width = 1;
        if (height < 1) height = 1;
        uint8_t *rgb = malloc((size_t)width * height * 3);
        if (rgb) {
            for (int y = 0; y < height; y++) {
                const uint8_t *row = (const uint8_t *)image->data +
                    (size_t)(y * disp.height / height) * image->bytes_per_line;
                for (int x = 0; x < width; x++) {
                    const uint8_t *p = row + (size_t)(x * disp.width / width) * 4;
                    uint8_t *dst = rgb + ((size_t)y * width + x) * 3;
                    dst[0] = p[2]; dst[1] = p[1]; dst[2] = p[0];
                }
            }
            png_image info = {0};
            info.version = PNG_IMAGE_VERSION;
            info.width = width;
            info.height = height;
            info.format = PNG_FORMAT_RGB;
            png_alloc_size_t bytes = 0;
            if (png_image_write_to_memory(&info, NULL, &bytes, 0, rgb, 0, NULL)) {
                *png = malloc(bytes);
                if (*png && png_image_write_to_memory(&info, *png, &bytes, 0, rgb, 0, NULL))
                    *size = bytes;
            }
            png_image_free(&info);
            free(rgb);
        }
    }
    if (image && image != buffer.image) XDestroyImage(image);
    image_destroy(dpy, &buffer);
    XCloseDisplay(dpy);
    if (*size == 0) {
        free(*png);
        *png = NULL;
        return -1;
    }
    return 0;
}
