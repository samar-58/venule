// Icons for Android. iOS draws SF Symbols from the system; these are our own drawings under the same
// names, so View.icon("trash") works on both.
#pragma once

#include <jni.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool symbol_exists(const char *name);

/// Draws a symbol centered in a `width` by `height` bitmap, `size` pixels tall. `weight` runs from 0
/// (regular) to 3 (bold). Returns white RGBA with straight alpha, or NULL. The caller frees it.
uint8_t *symbol_draw(JNIEnv *env, const char *name, uint32_t width, uint32_t height, float size, uint32_t weight);

/// Draws an emoji in color, the same way.
uint8_t *emoji_draw(JNIEnv *env, const char *text, uint32_t width, uint32_t height, float size);
