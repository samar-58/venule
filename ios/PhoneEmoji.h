#import "ui_abi.h"
#include "../hosts/android/paragraphs.h"

/// Moves the emoji in `frame`'s text to its icons. The new lists last until the next call. Main thread only.
void PhoneColorEmoji(UiMetal *renderer, float scale, ParagraphFrame *frame);
