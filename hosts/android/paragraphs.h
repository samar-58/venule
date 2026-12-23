#pragma once

#include "../../mac/ui_types.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// Measures `length` bytes on one line, in points.
typedef float (*ParagraphMeasure)(void *context, const uint8_t *text, uint32_t length, float size, uint32_t face);
/// Fills in ascent, descent, leading and cap height, in points.
typedef bool (*ParagraphMetrics)(void *context, float size, uint32_t face, float out[4]);

typedef struct ParagraphSource {
    void *context;
    ParagraphMeasure measure;
    ParagraphMetrics metrics;
    float scale;
} ParagraphSource;

/// What a frame says, in dp. `text` holds the letters of both lists.
typedef struct ParagraphFrame {
    const TextRun *runs; uint32_t run_count;
    const IconRun *icons; uint32_t icon_count;
    const uint8_t *text; uint64_t text_length;
    const ClipRect *clips; uint32_t clip_count;
} ParagraphFrame;

/// The pinned text renderer draws every run as one line in one color, cut off at its box. This turns each
/// wrapped paragraph into a run per line, ends labels that don't fit with "…", as the iOS renderer does, and
/// turns emoji into icons, which are drawn in color. The new lists last until the next call. Render thread only.
void paragraphs_split(const ParagraphSource *source, ParagraphFrame *frame);
