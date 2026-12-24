#include "paragraphs.h"
#if __has_include("../../ui_host_abi.h")
#include "../../ui_host_abi.h"
#include "../../ui_clips.h"
#else // Built for iOS, by ios/PhoneEmoji.m.
#include "ui_host_abi.h"
#include "ui_clips.h"
#endif

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define SLOTS 1024u // A power of two.
#define PROBES 8u
#ifndef UI_RUN_OVERLAY
#define UI_RUN_OVERLAY 0x80u // As in text_atlas_android.c; the shared headers leave it out.
#endif
#define ALIGN_MASK 3u
#define ALIGN_CENTER 1u
#define ALIGN_RIGHT 2u

// Lines are drawn in pieces about this wide, so a screen of text packs into the 2048-pixel atlas.
static const float k_piece_pixels = 500.0f;
// `ui` rounds boxes to pixels, which mustn't push the last word of a line onto the next one.
static const float k_slack = 0.5f;

/// Part of a line. `x` is from the left edge of the paragraph's box.
typedef struct Piece { uint32_t offset, length, line; float x, width; bool emoji; } Piece;

/// How one text breaks at one width. No pieces means the renderer already draws it correctly.
typedef struct Layout {
    uint64_t key;
    uint32_t length, last_used;
    Piece *pieces;
    uint32_t count, capacity;
    uint8_t *cut; // The text with its "…", if it was cut short. Pieces then index this instead.
    uint32_t cut_length;
    float line_height;
} Layout;

/// One text being laid out.
typedef struct Work {
    const ParagraphSource *source;
    const uint8_t *text;
    uint32_t length, face;
    float size, width;
    uint8_t align;
    bool wraps;
    Layout *out;
    uint32_t line;
} Work;

static Layout g_layouts[SLOTS];
static uint32_t g_frame;
static TextRun *g_runs;
static uint32_t g_run_count, g_run_capacity;
static IconRun *g_icons;
static uint32_t g_icon_count, g_icon_capacity;
static uint8_t *g_text;
static size_t g_text_length, g_text_capacity;

static float measure(const Work *w, uint32_t from, uint32_t to) {
    return to > from ? w->source->measure(w->source->context, w->text + from, to - from, w->size, w->face) : 0.0f;
}

// ---- Where text may break -----------------------------------------------------------------------

/// Decodes the character at `at`, moving past it.
static uint32_t next_character(const uint8_t *text, uint32_t length, uint32_t *at) {
    uint8_t lead = text[*at];
    uint32_t extra = lead < 0xC0u ? 0u : lead < 0xE0u ? 1u : lead < 0xF0u ? 2u : 3u;
    uint32_t c = extra == 0u ? lead : lead & (0x3Fu >> extra);
    *at += 1u;
    for (; extra > 0u && *at < length; extra -= 1u, *at += 1u) c = c << 6 | (text[*at] & 0x3Fu);
    return c;
}

/// Whether `c` draws as part of the character before it: accents, vowel signs, and emoji modifiers.
static bool joins_previous(uint32_t c) {
    return (c >= 0x0300u && c <= 0x036Fu) || (c >= 0x0591u && c <= 0x05C7u) || (c >= 0x064Bu && c <= 0x065Fu) ||
        (c >= 0x0900u && c <= 0x0D7Fu && ((c & 0x7Fu) <= 0x03u || ((c & 0x7Fu) >= 0x3Cu && (c & 0x7Fu) <= 0x4Du && (c & 0x7Fu) != 0x3Du))) ||
        c == 0x0E31u || (c >= 0xE0020u && c <= 0xE007Fu) || (c >= 0x0E34u && c <= 0x0E3Au) || (c >= 0x0E47u && c <= 0x0E4Eu) || c == 0x200Du ||
        (c >= 0x20D0u && c <= 0x20FFu) || (c >= 0xFE00u && c <= 0xFE0Fu) || (c >= 0x1F3FBu && c <= 0x1F3FFu);
}

/// The end of the character at `at`, with everything that joins it.
static uint32_t next_boundary(const uint8_t *text, uint32_t length, uint32_t at) {
    uint32_t c = next_character(text, length, &at);
    bool flag = c >= 0x1F1E6u && c <= 0x1F1FFu; // Two of these make one flag.
    while (at < length) {
        uint32_t next = at, joined = next_character(text, length, &next);
        bool pair = flag && joined >= 0x1F1E6u && joined <= 0x1F1FFu;
        if (!pair && !joins_previous(joined) && c != 0x200Du) break;
        flag = false;
        c = joined;
        at = next;
    }
    return at;
}

/// Characters below U+1F000 that are emoji without being asked to be. Pairs of first and last.
static const uint16_t k_emoji[][2] = {
    { 0x231A, 0x231B }, { 0x23E9, 0x23EC }, { 0x23F0, 0x23F0 }, { 0x23F3, 0x23F3 }, { 0x25FD, 0x25FE }, { 0x2614, 0x2615 },
    { 0x2648, 0x2653 }, { 0x267F, 0x267F }, { 0x2693, 0x2693 }, { 0x26A1, 0x26A1 }, { 0x26AA, 0x26AB }, { 0x26BD, 0x26BE },
    { 0x26C4, 0x26C5 }, { 0x26CE, 0x26CE }, { 0x26D4, 0x26D4 }, { 0x26EA, 0x26EA }, { 0x26F2, 0x26F3 }, { 0x26F5, 0x26F5 },
    { 0x26FA, 0x26FA }, { 0x26FD, 0x26FD }, { 0x2705, 0x2705 }, { 0x270A, 0x270B }, { 0x2728, 0x2728 }, { 0x274C, 0x274C },
    { 0x274E, 0x274E }, { 0x2753, 0x2755 }, { 0x2757, 0x2757 }, { 0x2795, 0x2797 }, { 0x27B0, 0x27B0 }, { 0x27BF, 0x27BF },
    { 0x2B1B, 0x2B1C }, { 0x2B50, 0x2B50 }, { 0x2B55, 0x2B55 },
};

/// Whether the character spanning [at, end) is an emoji.
static bool is_emoji(const uint8_t *text, uint32_t at, uint32_t end) {
    if (text[at] < 0xE2u && end - at < 4u) return false;
    uint32_t c = next_character(text, end, &at);
    if (c >= 0x1F000u && c <= 0x1FAFFu) return true;
    for (size_t i = 0u; i < sizeof(k_emoji) / sizeof(k_emoji[0]); i += 1u) {
        if (c >= k_emoji[i][0] && c <= k_emoji[i][1]) return true;
    }
    while (at < end) {
        if (next_character(text, end, &at) == 0xFE0Fu) return true; // Asks for the emoji form.
    }
    return false;
}

/// The start of the first emoji at or after `at`, or `to`.
static uint32_t next_emoji(const uint8_t *text, uint32_t at, uint32_t to) {
    while (at < to) {
        uint32_t end = next_boundary(text, to, at);
        if (is_emoji(text, at, end)) return at;
        at = end;
    }
    return to;
}

static bool right_to_left(const uint8_t *text, uint32_t length) {
    for (uint32_t at = 0u; at < length;) {
        uint32_t c = next_character(text, length, &at);
        if ((c >= 0x0590u && c <= 0x08FFu) || (c >= 0xFB1Du && c <= 0xFDFFu) || (c >= 0xFE70u && c <= 0xFEFCu)) return true;
    }
    return false;
}

/// The end of the longest part of [from, to) that fits in `width`, and at least one character.
static uint32_t fit(const Work *w, uint32_t from, uint32_t to, float width) {
    uint32_t good = next_boundary(w->text, to, from), bad = to + 1u;
    while (good < to) {
        uint32_t middle = good + (bad - good) / 2u, boundary = good;
        // The first boundary past the middle, or the last one before `bad`.
        for (uint32_t next = good; boundary < middle; boundary = next) {
            next = next_boundary(w->text, to, boundary);
            if (next >= bad) break;
        }
        if (boundary == good) return good;
        if (measure(w, from, boundary) <= width) good = boundary;
        else bad = boundary;
    }
    return good;
}

// ---- Layout -------------------------------------------------------------------------------------

static void add_piece(Layout *out, Piece piece) {
    if (out->count == out->capacity) {
        uint32_t capacity = out->capacity == 0u ? 4u : out->capacity * 2u;
        Piece *grown = realloc(out->pieces, capacity * sizeof(*grown));
        if (grown == NULL) return;
        out->pieces = grown;
        out->capacity = capacity;
    }
    out->pieces[out->count++] = piece;
}

static void add_line(Work *w, uint32_t from, uint32_t to) {
    uint32_t line = w->line++;
    float width = measure(w, from, to), x = 0.0f;
    // Right-to-left text must be drawn whole: its first piece belongs on the right.
    bool reversed = right_to_left(w->text + from, to - from);
    if (w->align == ALIGN_CENTER) x = fmaxf(0.0f, (w->width - width) * 0.5f);
    if (w->align == ALIGN_RIGHT || (w->align == 0u && w->wraps && reversed)) x = fmaxf(0.0f, w->width - width);
    float limit = k_piece_pixels / w->source->scale;
    for (uint32_t at = from, emoji = reversed ? to : next_emoji(w->text, from, to); at < to;) {
        Piece piece = { .offset = at, .line = line, .x = x + measure(w, from, at), .emoji = at == emoji };
        uint32_t end = emoji;
        if (piece.emoji) {
            end = next_boundary(w->text, to, at);
            emoji = next_emoji(w->text, end, to);
        } else if (!reversed && width > limit) {
            end = fit(w, at, emoji, limit);
            for (uint32_t back = end; end < emoji && back > at + (end - at) / 2u; back -= 1u) {
                if (w->text[back - 1u] == ' ') { end = back; break; }
            }
        }
        piece.length = end - at;
        piece.width = measure(w, at, end);
        add_piece(w->out, piece);
        at = end;
    }
}

/// Breaks lines exactly where the pinned package's HostText.wrap does, since that decided the box's height.
static void lay_out_paragraph(Work *w) {
    float limit = w->width + k_slack, used = 0.0f, space = 0.0f;
    if (memchr(w->text, ' ', w->length) != NULL) {
        space = w->source->measure(w->source->context, (const uint8_t *)" ", 1u, w->size, w->face);
    }
    uint32_t line_start = 0u, line_end = 0u, word = 0u, spaces = 0u;
    for (uint32_t i = 0u; i <= w->length; i += 1u) {
        uint8_t c = i < w->length ? w->text[i] : '\n';
        if (c != ' ' && c != '\n') continue;
        if (i > word) {
            float gap = space * (float)spaces, width = measure(w, word, i);
            if (used + gap > 0.0f && used + gap + width > limit) {
                add_line(w, line_start, line_end);
                line_start = word;
                used = gap = 0.0f;
            }
            while (used + gap == 0.0f && width > limit) {
                uint32_t cut = fit(w, word, i, limit);
                if (cut >= i) break;
                add_line(w, word, cut);
                line_start = word = cut;
                width = measure(w, word, i);
            }
            used += gap + width;
            spaces = 0u;
            line_end = i;
        }
        if (c == ' ') spaces += 1u;
        if (c == '\n') {
            add_line(w, line_start, line_end);
            line_start = line_end = i + 1u;
            used = 0.0f;
            spaces = 0u;
        }
        word = i + 1u;
    }
}

/// Cuts a label to fit and ends it with "…".
static void cut_short(Work *w) {
    static const uint8_t k_dots[] = { 0xE2u, 0x80u, 0xA6u };
    float dots = w->source->measure(w->source->context, k_dots, sizeof(k_dots), w->size, w->face);
    uint32_t end = fit(w, 0u, w->length, fmaxf(0.0f, w->width - dots));
    while (end > 1u && w->text[end - 1u] == ' ') end -= 1u;
    uint8_t *cut = malloc((size_t)end + sizeof(k_dots));
    if (cut == NULL) return;
    memcpy(cut, w->text, end);
    memcpy(cut + end, k_dots, sizeof(k_dots));
    w->out->cut = cut;
    w->out->cut_length = end + (uint32_t)sizeof(k_dots);
    w->text = cut;
    add_line(w, 0u, w->out->cut_length);
}

typedef enum Shape { LABEL, SCROLLED, PARAGRAPH } Shape;

static void lay_out(Work *w, Shape shape) {
    float m[4] = { 0 };
    if (w->source->metrics(w->source->context, w->size, w->face, m)) w->out->line_height = m[0] + m[1] + m[2];
    if (!(w->out->line_height > 0.0f)) w->out->line_height = w->size;
    w->wraps = shape == PARAGRAPH;
    if (w->wraps) { lay_out_paragraph(w); return; }
    float width = measure(w, 0u, w->length);
    // The iOS renderer leaves very narrow boxes alone too: they are mid-animation or hold a symbol.
    if (shape == LABEL && width > w->width + 1.0f && w->width > 20.0f) cut_short(w);
    else if (width * w->source->scale > k_piece_pixels * 3.0f || next_emoji(w->text, 0u, w->length) < w->length) {
        add_line(w, 0u, w->length);
    }
}

static Layout *find_layout(const ParagraphSource *source, const TextRun *run, const uint8_t *text, Shape shape) {
    uint8_t align = run->align & ALIGN_MASK;
    float width = run->rect[2];
    uint32_t parts[5] = { 0u, run->size_milli, run->face, align, (uint32_t)shape };
    memcpy(&parts[0], &width, sizeof(width));
    uint64_t key = 14695981039346656037ull;
    for (uint32_t i = 0u; i < 5u; i += 1u) key = (key ^ parts[i]) * 1099511628211ull;
    for (uint32_t i = 0u; i < run->byte_len; i += 1u) key = (key ^ text[i]) * 1099511628211ull;

    Layout *oldest = &g_layouts[key & (SLOTS - 1u)];
    for (uint32_t i = 0u; i < PROBES; i += 1u) {
        Layout *layout = &g_layouts[(key + i) & (SLOTS - 1u)];
        if (layout->length == run->byte_len && layout->key == key) { layout->last_used = g_frame; return layout; }
        if (g_frame - layout->last_used > g_frame - oldest->last_used) oldest = layout;
    }
    free(oldest->pieces);
    free(oldest->cut);
    *oldest = (Layout){ .key = key, .length = run->byte_len, .last_used = g_frame };
    Work work = {
        .source = source, .text = text, .length = run->byte_len, .face = run->face,
        .size = (float)run->size_milli / 16.0f, .width = width, .align = align, .out = oldest,
    };
    lay_out(&work, shape);
    return oldest;
}

// ---- Runs ---------------------------------------------------------------------------------------

static void add_run(const TextRun *run) {
    if (g_run_count == g_run_capacity) {
        uint32_t capacity = g_run_capacity == 0u ? 256u : g_run_capacity * 2u;
        TextRun *grown = aligned_alloc(_Alignof(TextRun), capacity * sizeof(*grown));
        if (grown == NULL) return;
        if (g_run_count > 0u) memcpy(grown, g_runs, g_run_count * sizeof(*grown));
        free(g_runs);
        g_runs = grown;
        g_run_capacity = capacity;
    }
    g_runs[g_run_count++] = *run;
}

static void add_icon(const IconRun *icon) {
    if (g_icon_count == g_icon_capacity) {
        uint32_t capacity = g_icon_capacity == 0u ? 64u : g_icon_capacity * 2u;
        IconRun *grown = aligned_alloc(_Alignof(IconRun), capacity * sizeof(*grown));
        if (grown == NULL) return;
        if (g_icon_count > 0u) memcpy(grown, g_icons, g_icon_count * sizeof(*grown));
        free(g_icons);
        g_icons = grown;
        g_icon_capacity = capacity;
    }
    g_icons[g_icon_count++] = *icon;
}

/// Adds an emoji as an icon that keeps the run's clip and place in the drawing order.
static void add_emoji(const TextRun *run, float width) {
    uint32_t band = ui_run_band(run);
    IconRun icon = {
        .rect = run->rect, .clip = run->clip, .byte_off = run->byte_off, .byte_len = run->byte_len, .size_milli = run->size_milli,
        .kind = (uint8_t)(UI_ICON_EMOJI | (band << UI_ICON_BAND_LO_SHIFT & UI_ICON_BAND_LO_MASK)),
        .weight = (uint8_t)(band & UI_ICON_BAND_HI_MASK),
    };
    if ((run->align & UI_RUN_CLIP_INDEX) != 0u) icon.kind |= UI_ICON_CLIP_INDEX;
    if ((run->align & UI_RUN_OVERLAY) != 0u) icon.kind |= UI_ICON_OVERLAY;
    icon.rect[0] += run->shift[0];
    icon.rect[1] += run->shift[1];
    icon.rect[2] = width;
    memcpy(icon.rgba, run->rgba, sizeof(icon.rgba));
    add_icon(&icon);
}

/// Returns where the bytes went, or UINT32_MAX.
static uint32_t add_text(const uint8_t *bytes, size_t length) {
    if (g_text_length + length > g_text_capacity) {
        size_t capacity = (g_text_length + length) * 2u;
        uint8_t *grown = realloc(g_text, capacity);
        if (grown == NULL) return UINT32_MAX;
        g_text = grown;
        g_text_capacity = capacity;
    }
    if (length > 0u) memcpy(g_text + g_text_length, bytes, length);
    g_text_length += length;
    return (uint32_t)(g_text_length - length);
}

/// The clip box a run was given, if it has one.
static bool clip_of(const TextRun *run, const ClipRect *clips, uint32_t clip_count, float out[4]) {
    if ((run->align & UI_RUN_CLIP_INDEX) != 0u) {
        uint32_t index = 0u;
        memcpy(&index, &run->clip, sizeof(index));
        if (clips == NULL || index >= clip_count) return false;
        memcpy(out, &clips[index].rect, 4u * sizeof(float));
    } else {
        memcpy(out, &run->clip, 4u * sizeof(float));
    }
    return out[2] > 0.0f && out[3] > 0.0f;
}

static void split(const ParagraphSource *source, const TextRun *run, const uint8_t *text, const ClipRect *clips, uint32_t clip_count) {
    float size = (float)run->size_milli / 16.0f, width = run->rect[2], height = run->rect[3], clip[4];
    bool clipped = clip_of(run, clips, clip_count, clip);
    // A text field scrolls by shifting its text left inside a clip no wider than itself.
    bool scrolled = run->shift[0] < 0.0f && clipped && clip[0] >= run->rect[0] - 0.5f &&
        clip[0] + clip[2] <= run->rect[0] + width + 0.5f;
    // The iOS renderer's rule for telling a paragraph from a label.
    Shape shape = scrolled ? SCROLLED : (run->align & UI_RUN_TRIM_CAP) == 0u && height > size * 2.2f ? PARAGRAPH : LABEL;
    TextRun plain = *run;
    if (source->emoji_only && next_emoji(text + run->byte_off, 0u, run->byte_len) == run->byte_len) { add_run(run); return; }
    if (scrolled) plain.rect[2] = width - run->shift[0]; // Its box moved with it; reach back to the clip's edge.
    // No glyph is wider than this for its bytes, so most labels need no measuring.
    bool surely_fits = shape == LABEL && (float)run->byte_len * size * 1.3f < width &&
        next_emoji(text + run->byte_off, 0u, run->byte_len) == run->byte_len;
    const Layout *layout = surely_fits || !(width > 0.0f) ? NULL : find_layout(source, run, text + run->byte_off, shape);
    if (layout == NULL || layout->count == 0u) { add_run(&plain); return; }

    uint32_t base = layout->cut != NULL ? add_text(layout->cut, layout->cut_length) : run->byte_off;
    if (base == UINT32_MAX) return;
    float right = plain.rect[0] + plain.rect[2];
    for (uint32_t i = 0u; i < layout->count; i += 1u) {
        const Piece *piece = &layout->pieces[i];
        TextRun line = plain;
        line.byte_off = base + piece->offset;
        line.byte_len = piece->length;
        line.rect[0] = run->rect[0] + piece->x;
        line.rect[2] = right - line.rect[0];
        line.align = (uint8_t)(run->align & ~ALIGN_MASK); // `x` already accounts for it.
        if (shape == PARAGRAPH) {
            float top = layout->line_height * (float)piece->line;
            if (top + layout->line_height > height + 1.0f) break;
            line.rect[1] = run->rect[1] + top;
            line.rect[3] = layout->line_height;
            float y = line.rect[1] + run->shift[1];
            if (clipped && (y > clip[1] + clip[3] || y + line.rect[3] < clip[1])) continue;
        }
        if (piece->emoji) add_emoji(&line, piece->width); else add_run(&line);
    }
}

void paragraphs_split(const ParagraphSource *source, ParagraphFrame *f) {
    if (f->runs == NULL || f->text == NULL || f->run_count == 0u || !(source->scale > 0.0f)) return;
    if (source->emoji_only && f->text_length <= UINT32_MAX) {
        uint32_t length = (uint32_t)f->text_length;
        if (next_emoji(f->text, 0u, length) == length) return; // As on most screens.
    }
    g_frame += 1u;
    g_run_count = g_icon_count = 0u;
    g_text_length = 0u;
    // Cut labels are added after the original text, so every other offset stays valid.
    if (add_text(f->text, (size_t)f->text_length) == UINT32_MAX) return;
    for (uint32_t i = 0u; i < f->icon_count; i += 1u) add_icon(&f->icons[i]);
    for (uint32_t i = 0u; i < f->run_count; i += 1u) {
        const TextRun *run = &f->runs[i];
        bool valid = run->byte_len > 0u && (uint64_t)run->byte_off + run->byte_len <= f->text_length;
        if (valid) split(source, run, f->text, f->clips, f->clip_count);
    }
    f->runs = g_runs;
    f->run_count = g_run_count;
    f->icons = g_icons;
    f->icon_count = g_icon_count;
    f->text = g_text;
    f->text_length = g_text_length;
}
