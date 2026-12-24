#import <UIKit/UIKit.h>

/// The system text field shown over the one Blood drew, while it is being typed in. What it is told is
/// described in examples/host/typing.blood.
@interface PhoneTyping : NSObject <UITextFieldDelegate>
/// `edited` gets everything in the field after each change. `returned` runs for the Return key.
- (instancetype)initOn:(UIView *)canvas edited:(void (^)(NSString *))edited returned:(void (^)(void))returned;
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
