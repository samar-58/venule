// The phone's own screen for a new calendar event. Wire format: calendar.blood.
#import "PhoneServices.h"
#import <EventKit/EventKit.h>
#import <EventKitUI/EventKitUI.h>
#import <stdlib.h>

#if VENULE_WITHOUT_CALENDAR
__attribute__((constructor)) static void refuseCalendar(void) { PhoneRefuse(@"calendar.add_event"); }
#else

@interface VenuleEventSession : NSObject <EKEventEditViewDelegate, UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, weak) UIViewController *editor;
@property(nonatomic) BOOL finished;
@property(nonatomic, copy) void (^onFinish)(VenuleEventSession *session);
@end

@implementation VenuleEventSession
- (void)finish {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    _editor = nil;
    void (^done)(VenuleEventSession *) = _onFinish;
    _onFinish = nil;
    [call replyWithValues:@[] body:nil];
    if (done) done(self);
}

- (void)cancel {
    if (_finished) return;
    _finished = YES;
    UIViewController *editor = _editor;
    _editor = nil;
    _call = nil;
    void (^done)(VenuleEventSession *) = _onFinish;
    _onFinish = nil;
    PhoneDismiss(editor);
    if (done) done(self);
}

- (void)eventEditViewController:(EKEventEditViewController *)controller didCompleteWithAction:(EKEventEditViewAction)action {
    (void)action;
    [controller dismissViewControllerAnimated:YES completion:^{ [self finish]; }];
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    [self finish];
}
@end

static NSMutableSet *activeEventSessions(void) {
    static NSMutableSet *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static void handleAddEvent(PhoneCall *call) {
    NSString *title = [call arg:0];
    long long startMs = strtoll([call arg:1].UTF8String, NULL, 10);
    long long endMs = strtoll([call arg:2].UTF8String, NULL, 10);
    NSString *place = [call arg:3];
    NSString *notes = [call arg:4];

    if (startMs > 0 && endMs > 0 && endMs < startMs) {
        [call failWithReason:@"invalid time range"];
        return;
    }
    UIViewController *presenter = call.presenter;
    if (!presenter || presenter.presentedViewController) { [call failWithReason:@"unavailable"]; return; }

    EKEventStore *store = [[EKEventStore alloc] init];
    EKEvent *event = [EKEvent eventWithEventStore:store];
    event.title = title;
    if (startMs > 0) event.startDate = [NSDate dateWithTimeIntervalSince1970:(double)startMs / 1000.0];
    if (endMs > 0) event.endDate = [NSDate dateWithTimeIntervalSince1970:(double)endMs / 1000.0];
    else if (event.startDate) event.endDate = [event.startDate dateByAddingTimeInterval:3600.0];
    if (place.length) event.location = place;
    if (notes.length) event.notes = notes;

    VenuleEventSession *session = [[VenuleEventSession alloc] init];
    session.call = call;
    session.onFinish = ^(VenuleEventSession *done) { [activeEventSessions() removeObject:done]; };
    [activeEventSessions() addObject:session];

    EKEventEditViewController *editor = [[EKEventEditViewController alloc] init];
    editor.eventStore = store;
    editor.event = event;
    editor.editViewDelegate = session;
    editor.presentationController.delegate = session;
    session.editor = editor;

    __weak VenuleEventSession *weakSession = session;
    call.onCancel = ^{ [weakSession cancel]; };
    [presenter presentViewController:editor animated:YES completion:nil];
}

__attribute__((constructor)) static void registerCalendar(void) {
    PhoneRegister(@"calendar.add_event", ^(PhoneCall *call) { handleAddEvent(call); });
}
#endif
