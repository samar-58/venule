// The pinned text renderer draws every glyph in one color, which turns emoji into blobs. Their runs are split so
// that emoji are drawn as icons, with the same code Android uses for all of its text.
#import "PhoneEmoji.h"
#include "../hosts/android/paragraphs.c"

static float measureRun(void *renderer, const uint8_t *text, uint32_t length, float size, uint32_t face) {
    return ui_metal_measure_text(renderer, text, length, size, face, NULL, 0);
}

static bool measureFont(void *renderer, float size, uint32_t face, float out[4]) {
    return ui_metal_font_metrics(renderer, size, face, out);
}

void PhoneColorEmoji(UiMetal *renderer, float scale, ParagraphFrame *frame) {
    ParagraphSource source = {
        .context = renderer, .measure = measureRun, .metrics = measureFont, .scale = scale, .emoji_only = true,
    };
    paragraphs_split(&source, frame);
}
