#import <UIKit/UIKit.h>

/// The system text field shown over the one Blood drew, while it is being typed in. What it is told is
/// described in framework/core/typing.blood.
@interface PhoneTyping : NSObject <UITextFieldDelegate, UITextViewDelegate, UIGestureRecognizerDelegate>
/// `edited` gets everything in the field after each change, and in a text area the caret's top and
/// bottom and the height of the text.
/// `returned` runs for the Return key of a single line.
- (instancetype)initOn:(UIView *)canvas edited:(void (^)(NSString *, CGFloat, CGFloat, CGFloat))edited returned:(void (^)(void))returned;
/// Gets a finger that started on a text area but means to scroll what is around it. The point is on the canvas.
@property(nonatomic, copy) void (^dragged)(UIGestureRecognizerState, CGPoint);
/// Takes a `typing.place` request.
- (void)place:(NSArray<NSString *> *)args body:(NSData *)body;
/// Shows, moves or removes the field. With `held`, a keyboard that should close waits: closing it moves
/// everything, which would cancel the tap in progress.
- (void)updateWhileHeld:(BOOL)held light:(BOOL)light;
/// Keeps text the keyboard is still composing, before a tap can move the focus.
- (void)finish;
/// The Blood id of the field shown, or 0, and what VoiceOver reads in its place.
@property(nonatomic, readonly) uint64_t field;
@property(nonatomic, readonly) UIView *view;
@end
