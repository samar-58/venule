// System contact picker and calendar event screen. Wire formats: examples/host/contacts.blood.
#import "PhoneServices.h"
#import <Contacts/Contacts.h>
#import <ContactsUI/ContactsUI.h>
#import <EventKit/EventKit.h>
#import <EventKitUI/EventKitUI.h>
#import <stdlib.h>

// ---- Contact picker -----------------------------------------------------------------------------

@interface VenuleContactSession : NSObject <CNContactPickerDelegate, UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, weak) UIViewController *picker;
@property(nonatomic) BOOL finished;
@property(nonatomic, copy) void (^onFinish)(VenuleContactSession *session);
@end

@implementation VenuleContactSession
- (void)finishWithValues:(NSArray<NSString *> *)values error:(NSString *)error {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    _picker = nil;
    void (^done)(VenuleContactSession *) = _onFinish;
    _onFinish = nil;
    if (error) [call failWithReason:error];
    else [call replyWithValues:values body:nil];
    if (done) done(self);
}

- (void)cancel {
    if (_finished) return;
    _finished = YES;
    UIViewController *picker = _picker;
    _picker = nil;
    _call = nil;
    void (^done)(VenuleContactSession *) = _onFinish;
    _onFinish = nil;
    if (picker.presentingViewController) [picker dismissViewControllerAnimated:YES completion:nil];
    if (done) done(self);
}

- (void)contactPickerDidCancel:(CNContactPickerViewController *)picker {
    (void)picker;
    [self finishWithValues:nil error:@"cancelled"];
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    [self finishWithValues:nil error:@"cancelled"];
}

- (void)contactPicker:(CNContactPickerViewController *)picker didSelectContact:(CNContact *)contact {
    (void)picker;
    NSString *name = [CNContactFormatter stringFromContact:contact style:CNContactFormatterStyleFullName];
    if (!name.length) name = contact.organizationName ?: @"";
    NSMutableArray<NSString *> *phones = [NSMutableArray array];
    for (CNLabeledValue<CNPhoneNumber *> *lv in contact.phoneNumbers) {
        if (lv.value.stringValue.length) [phones addObject:lv.value.stringValue];
    }
    NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:name, @(phones.count).stringValue, nil];
    [values addObjectsFromArray:phones];
    for (CNLabeledValue<NSString *> *lv in contact.emailAddresses) {
        if (lv.value.length) [values addObject:lv.value];
    }
    [self finishWithValues:values error:nil];
}
@end

// ---- Calendar event editor ----------------------------------------------------------------------

#if !VENULE_WITHOUT_CALENDAR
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
    if (editor.presentingViewController) [editor dismissViewControllerAnimated:YES completion:nil];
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

#endif

static NSMutableSet *activeContactSessions(void) {
    static NSMutableSet *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static void handlePickContact(PhoneCall *call) {
    UIViewController *presenter = call.presenter;
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController) { [call failWithReason:@"presenter busy"]; return; }

    VenuleContactSession *session = [[VenuleContactSession alloc] init];
    session.call = call;
    session.onFinish = ^(VenuleContactSession *done) { [activeContactSessions() removeObject:done]; };
    [activeContactSessions() addObject:session];

    CNContactPickerViewController *picker = [[CNContactPickerViewController alloc] init];
    picker.delegate = session;
    picker.presentationController.delegate = session;
    session.picker = picker;

    __weak VenuleContactSession *weakSession = session;
    call.onCancel = ^{ [weakSession cancel]; };
    [presenter presentViewController:picker animated:YES completion:nil];
}

#if !VENULE_WITHOUT_CALENDAR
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
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController) { [call failWithReason:@"presenter busy"]; return; }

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
    session.onFinish = ^(VenuleEventSession *done) { [activeContactSessions() removeObject:done]; };
    [activeContactSessions() addObject:session];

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
#endif

__attribute__((constructor)) static void registerContactAndCalendarServices(void) {
    PhoneRegister(@"contacts.pick", ^(PhoneCall *call) { handlePickContact(call); });
#if VENULE_WITHOUT_CALENDAR
    PhoneRefuse(@"calendar.add_event");
#else
    PhoneRegister(@"calendar.add_event", ^(PhoneCall *call) { handleAddEvent(call); });
#endif
}
