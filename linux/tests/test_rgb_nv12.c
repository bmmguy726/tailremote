#include "../src/encoder/tr_rgb_nv12.h"

#ifdef NDEBUG
#undef NDEBUG
#endif
#include <assert.h>
#include <stdlib.h>

static uint32_t random_state = 0x12345678;
static uint8_t random_byte(void) {
    random_state = random_state * 1664525U + 1013904223U;
    return (uint8_t)(random_state >> 24);
}

int main(void) {
    const uint32_t formats[] = {TR_DRM_FORMAT_ARGB8888, TR_DRM_FORMAT_XRGB8888,
                                TR_DRM_FORMAT_ABGR8888, TR_DRM_FORMAT_XBGR8888};
    const uint32_t widths[] = {2, 4, 6, 10, 128, 1920};
    for (size_t f = 0; f < sizeof(formats) / sizeof(formats[0]); ++f) {
        for (size_t w = 0; w < sizeof(widths) / sizeof(widths[0]); ++w) {
            const uint32_t width = widths[w], height = 10;
            const uint32_t stride = width * 4 + 12, pitch = width + 8;
            size_t pixels = (size_t)stride * height, y_bytes = (size_t)pitch * height;
            size_t uv_bytes = (size_t)pitch * (height / 2);
            uint8_t *src = malloc(pixels), *expected = malloc(y_bytes + uv_bytes);
            uint8_t *actual = malloc(y_bytes + uv_bytes);
            assert(src && expected && actual);
            for (size_t i = 0; i < pixels; ++i) src[i] = random_byte();
            memset(expected, 0x55, y_bytes + uv_bytes);
            memset(actual, 0x55, y_bytes + uv_bytes);
            rgb32_to_nv12_bt709_scalar(src, stride, width, height, formats[f],
                                       expected, pitch, expected + y_bytes, pitch);
            rgb32_to_nv12_bt709(src, stride, width, height, formats[f],
                                actual, pitch, actual + y_bytes, pitch);
            assert(memcmp(expected, actual, y_bytes + uv_bytes) == 0);
            // Scaled fallback remains unchanged and correctly accepts padded rows.
            rgb32_to_nv12_bt709_scaled(src, stride, width, height, width, height, formats[f],
                                       actual, pitch, actual + y_bytes, pitch);
            assert(memcmp(expected, actual, y_bytes + uv_bytes) == 0);
            free(actual); free(expected); free(src);
        }
    }
    return 0;
}
