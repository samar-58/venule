// The field being typed in. See framework/core/typing.blood for the design and the wire format.
#import "PhoneTyping.h"
#import <CoreText/CoreText.h>

enum { Text, Name, Username, Email, Password, NewPassword, OneTimeCode, Number, Decimal, Phone, Url, Search, Plain };

static NSUInteger bytesIn(NSString *text, NSUInteger units) {
    return [[text substringToIndex:units] lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
}

/// The font Blood draws `face` with.
static UIFont *fontFor(uint32_t face, CGFloat size) {
    if (face >= 16) {
        NSURL *folder = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"assets/fonts"];
        for (NSURL *file in [NSFileManager.defaultManager contentsOfDirectoryAtURL:folder includingPropertiesForKeys:nil options:0 error:nil]) {
            if ((uint32_t)file.lastPathComponent.integerValue != face) continue;
            NSArray *found = CFBridgingRelease(CTFontManagerCreateFontDescriptorsFromURL((__bridge CFURLRef)file));
            if (found.count) return CFBridgingRelease(CTFontCreateWithFontDescriptor((__bridge CTFontDescriptorRef)found[0], size, NULL));
        }
        return [UIFont systemFontOfSize:size];
    }
    switch (face) {
        case 1: return [UIFont systemFontOfSize:size weight:UIFontWeightMedium];
        case 2: return [UIFont systemFontOfSize:size weight:UIFontWeightSemibold];
        case 3: return [UIFont systemFontOfSize:size weight:UIFontWeightBold];
        case 5: return [UIFont systemFontOfSize:size weight:UIFontWeightLight];
        case 4: case 6: return [UIFont monospacedSystemFontOfSize:size weight:UIFontWeightRegular];
        default: return [UIFont systemFontOfSize:size];
    }
}

@implementation PhoneTyping {
    UIView *_canvas;
    UIView *_part; // The visible part of the field, which may be partly scrolled away.
    UIView<UITextInput> *_input; // A UITextField, or a UITextView for a text area.
    UITextView *_area; // `_input`, when it is one.
    void (^_edited)(NSString *, CGFloat, CGFloat, CGFloat);
    void (^_returned)(void);
    NSArray<NSString *> *_args; // The latest request. Empty when nothing is being typed in.
    NSData *_body;
    BOOL _changed;
    CGFloat _reported; // The height of the text in `_area` the app was last told.
    uint64_t _shown; // The field `_input` is set up for.
}

- (instancetype)initOn:(UIView *)canvas edited:(void (^)(NSString *, CGFloat, CGFloat, CGFloat))edited returned:(void (^)(void))returned {
    if (!(self = [super init])) return nil;
    _canvas = canvas;
    _edited = edited;
    _returned = returned;
    _part = [[UIView alloc] init];
    _part.clipsToBounds = YES;
    _part.hidden = YES;
    [canvas addSubview:_part];
    return self;
}

- (UIView *)view { return _input; }

- (void)place:(NSArray<NSString *> *)args body:(NSData *)body {
    // Two requests can arrive before the field is updated. Neither may drop a text the other set.
    BOOL setText = [args.count > 2 ? args[2] : @"" isEqual:@"true"] || (_changed && _args.count > 2 && [_args[2] isEqual:@"true"]);
    if (args.count > 2) {
        NSMutableArray *both = [args mutableCopy];
        both[2] = setText ? @"true" : @"false";
        args = both;
    }
    _args = args;
    _body = body;
    _changed = YES;
    _field = args.count > 4 ? strtoull(args[4].UTF8String, NULL, 10) : 0;
}

- (void)updateWhileHeld:(BOOL)held light:(BOOL)light {
    if (!_changed) return;
    float n[18], tap[2];
    uint32_t face, align, kind, area;
    if (_args.count < 5 || _body.length < sizeof n + 16 + sizeof tap) {
        _part.hidden = YES;
        if (held) return; // Comes back here when the finger lifts.
        _changed = NO;
        _shown = 0;
        [_input resignFirstResponder];
        [_input removeFromSuperview];
        _input = _area = nil;
        return;
    }
    _changed = NO;
    [_body getBytes:n range:NSMakeRange(0, sizeof n)];
    [_body getBytes:&face range:NSMakeRange(sizeof n, 4)];
    [_body getBytes:&align range:NSMakeRange(sizeof n + 4, 4)];
    [_body getBytes:&kind range:NSMakeRange(sizeof n + 8, 4)];
    [_body getBytes:&area range:NSMakeRange(sizeof n + 12, 4)];
    [_body getBytes:tap range:NSMakeRange(sizeof n + 16, sizeof tap)];

    UIView *old = nil;
    if (_shown != _field || !_input) {
        // A new view each time, so that one field's undo history and suggestions never reach another.
        old = _input;
        _area = area ? [self makeArea] : nil;
        _input = _area ?: [self makeField];
        _reported = 0;
        [self setUpFor:kind];
        [_part addSubview:_input];
        _shown = _field;
    }
    UIColor *ink = [self colorAt:n + 9];
    _part.hidden = NO;
    _part.frame = CGRectMake(n[4], n[5], n[6], n[7]);
    _input.frame = CGRectMake(n[0] - n[4], n[1] - n[5], n[2], n[3]);
    _input.tintColor = [self colorAt:n + 13];
    _input.keyboardAppearance = light ? UIKeyboardAppearanceLight : UIKeyboardAppearanceDark;
    _input.overrideUserInterfaceStyle = light ? UIUserInterfaceStyleLight : UIUserInterfaceStyleDark;
    UIFont *font = fontFor(face, n[8]);
    NSTextAlignment side = align == 1 ? NSTextAlignmentCenter : align == 2 ? NSTextAlignmentRight : NSTextAlignmentLeft;
    BOOL set = [_args[2] isEqual:@"true"] && ![self.text isEqual:_args[1]];
    if (_area) {
        _area.accessibilityLabel = _args[0]; // Blood draws the hint.
        if (set) _area.text = _args[1];
        [self drawAreaWith:font color:ink side:side];
        [self fitArea];
    } else {
        UITextField *input = (UITextField *)_input;
        input.font = font;
        input.textColor = ink;
        input.textAlignment = side;
        input.attributedPlaceholder = [[NSAttributedString alloc] initWithString:_args[0]
            attributes:@{NSForegroundColorAttributeName: [ink colorWithAlphaComponent:n[17]]}];
        if (set) input.text = _args[1];
        [self nameField];
    }
    if (set) [self putCaretAt:(NSUInteger)_args[3].longLongValue];
    if (!_input.isFirstResponder) {
        [_input becomeFirstResponder];
        [self putCaretAt:(NSUInteger)_args[3].longLongValue];
        if (_area && tap[1] >= 0) {
            [_area layoutIfNeeded];
            UITextPosition *at = [_area closestPositionToPoint:CGPointMake(tap[0], tap[1])];
            if (at) _area.selectedTextRange = [_area textRangeFromPosition:at toPosition:at];
        }
    }
    [old removeFromSuperview]; // After the new one took over, so the keyboard stays up.
}

/// VoiceOver reads the hint of an empty field, and forgets the name of a full one.
- (void)nameField { _input.accessibilityLabel = _area || self.text.length ? _args.firstObject : nil; }

- (UITextField *)makeField {
    UITextField *made = [[UITextField alloc] init];
    made.delegate = self;
    [made addTarget:self action:@selector(changed) forControlEvents:UIControlEventEditingChanged];
    return made;
}

// ---- Text areas ----

- (UITextView *)makeArea {
    UITextView *made = [[UITextView alloc] init];
    made.delegate = self;
    made.backgroundColor = UIColor.clearColor;
    made.textContainerInset = UIEdgeInsetsZero;
    made.textContainer.lineFragmentPadding = 0;
    made.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    made.scrollsToTop = NO;
    UIPanGestureRecognizer *drag = [[UIPanGestureRecognizer alloc] initWithTarget:self action:@selector(drag:)];
    drag.delegate = self;
    drag.maximumNumberOfTouches = 1;
    [made addGestureRecognizer:drag];
    return made;
}

/// Gives the text the lines Blood gives it, which emoji and other scripts don't make taller.
- (void)drawAreaWith:(UIFont *)font color:(UIColor *)color side:(NSTextAlignment)side {
    CTFontRef metrics = (__bridge CTFontRef)font;
    CGFloat height = CTFontGetAscent(metrics) + CTFontGetDescent(metrics) + CTFontGetLeading(metrics);
    NSMutableParagraphStyle *lines = [[NSMutableParagraphStyle alloc] init];
    lines.minimumLineHeight = lines.maximumLineHeight = height;
    lines.alignment = side;
    NSDictionary *look = @{NSFontAttributeName: font, NSForegroundColorAttributeName: color, NSParagraphStyleAttributeName: lines};
    if (![_area.typingAttributes isEqual:look]) _area.typingAttributes = look;
    NSTextStorage *text = _area.textStorage;
    if (!text.length || _area.markedTextRange) return;
    NSRange all = NSMakeRange(0, text.length), same;
    NSDictionary *now = [text attributesAtIndex:0 longestEffectiveRange:&same inRange:all];
    if (NSEqualRanges(same, all) && [now[NSParagraphStyleAttributeName] isEqual:lines] && [now[NSForegroundColorAttributeName] isEqual:color] &&
        [now[NSFontAttributeName] isEqual:font]) return;
    [text addAttributes:look range:all];
}

- (BOOL)areaScrolls { return _area.contentSize.height > _area.bounds.size.height + 1; }

/// The box grows just after the text does. Until then the text view has scrolled to keep the caret in it.
- (void)fitArea {
    [_area layoutIfNeeded];
    if (![self areaScrolls] && _area.contentOffset.y != 0) _area.contentOffset = CGPointZero;
    if ([self areaScrolls] && _area.contentSize.height != _reported) {
        __weak PhoneTyping *weakSelf = self;
        dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf changed]; });
    }
}

- (void)textViewDidChange:(UITextView *)area { [self changed]; }

- (BOOL)gestureRecognizerShouldBegin:(UIPanGestureRecognizer *)drag {
    CGPoint by = [drag translationInView:_canvas];
    if (fabs(by.x) > fabs(by.y)) return [drag locationInView:_canvas].x - by.x < 24; // Swiping back.
    return ![self areaScrolls];
}

- (void)drag:(UIPanGestureRecognizer *)drag {
    CGPoint at = [drag locationInView:_canvas];
    if (drag.state == UIGestureRecognizerStateBegan) {
        CGPoint by = [drag translationInView:_canvas];
        _dragged(UIGestureRecognizerStateBegan, CGPointMake(at.x - by.x, at.y - by.y));
        _dragged(UIGestureRecognizerStateChanged, at);
    } else _dragged(drag.state, at);
}

/// Colors arrive as light, which is what Metal mixes.
- (UIColor *)colorAt:(const float *)c {
    static CGColorSpaceRef linear;
    if (!linear) linear = CGColorSpaceCreateWithName(kCGColorSpaceLinearSRGB);
    CGFloat parts[] = {c[0], c[1], c[2], c[3]};
    CGColorRef color = CGColorCreate(linear, parts);
    UIColor *made = [UIColor colorWithCGColor:color];
    CGColorRelease(color);
    return made;
}

- (void)putCaretAt:(NSUInteger)bytes {
    NSString *text = self.text;
    NSUInteger units = 0;
    while (units < text.length && bytesIn(text, units) < bytes) units = NSMaxRange([text rangeOfComposedCharacterSequenceAtIndex:units]);
    UITextPosition *at = [_input positionFromPosition:_input.beginningOfDocument offset:(NSInteger)units];
    if (at) _input.selectedTextRange = [_input textRangeFromPosition:at toPosition:at];
}

- (void)setUpFor:(uint32_t)kind {
    BOOL words = kind == Text || kind == Search;
    _input.returnKeyType = _area ? UIReturnKeyDefault : kind == Search ? UIReturnKeySearch : UIReturnKeyDone;
    _input.secureTextEntry = kind == Password || kind == NewPassword;
    _input.autocorrectionType = words ? UITextAutocorrectionTypeDefault : UITextAutocorrectionTypeNo;
    _input.spellCheckingType = words ? UITextSpellCheckingTypeDefault : UITextSpellCheckingTypeNo;
    _input.autocapitalizationType = kind == Text ? UITextAutocapitalizationTypeSentences
        : kind == Name ? UITextAutocapitalizationTypeWords : UITextAutocapitalizationTypeNone;
    if (!words) {
        _input.smartQuotesType = UITextSmartQuotesTypeNo;
        _input.smartDashesType = UITextSmartDashesTypeNo;
        _input.smartInsertDeleteType = UITextSmartInsertDeleteTypeNo;
    }
    switch (kind) {
        case Name: _input.textContentType = UITextContentTypeName; break;
        case Username: _input.textContentType = UITextContentTypeUsername; break;
        case Email: _input.textContentType = UITextContentTypeEmailAddress; _input.keyboardType = UIKeyboardTypeEmailAddress; break;
        case Password: _input.textContentType = UITextContentTypePassword; break;
        case NewPassword: _input.textContentType = UITextContentTypeNewPassword; break;
        case OneTimeCode: _input.textContentType = UITextContentTypeOneTimeCode; _input.keyboardType = UIKeyboardTypeNumberPad; break;
        case Number: _input.keyboardType = UIKeyboardTypeNumberPad; break;
        case Decimal: _input.keyboardType = UIKeyboardTypeDecimalPad; break;
        case Phone: _input.textContentType = UITextContentTypeTelephoneNumber; _input.keyboardType = UIKeyboardTypePhonePad; break;
        case Url: _input.textContentType = UITextContentTypeURL; _input.keyboardType = UIKeyboardTypeURL; break;
        case Search: _input.keyboardType = UIKeyboardTypeWebSearch; break;
        case Plain: _input.keyboardType = UIKeyboardTypeASCIICapable; break;
        default: break;
    }
}

- (NSString *)text { return (_area ? _area.text : ((UITextField *)_input).text) ?: @""; }

- (void)changed {
    if (!_input) return;
    if (!_area) { [self nameField]; _edited(self.text, 0, 0, 0); return; }
    [_area layoutIfNeeded];
    CGRect caret = [_area caretRectForPosition:_area.selectedTextRange.end];
    _reported = _area.contentSize.height;
    _edited(self.text, CGRectGetMinY(caret), CGRectGetMaxY(caret), _reported);
}

- (void)finish { if (_input.markedTextRange) [_input unmarkText]; }

- (BOOL)textFieldShouldReturn:(UITextField *)field {
    if (!field.markedTextRange) _returned();
    return NO;
}
@end
