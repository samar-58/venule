// The phone's own contact picker. Wire formats: contacts.blood.
#import "PhoneServices.h"
#import <Contacts/Contacts.h>
#import <ContactsUI/ContactsUI.h>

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
    PhoneDismiss(picker);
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

static NSMutableSet *activeContactSessions(void) {
    static NSMutableSet *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static void handlePickContact(PhoneCall *call) {
    UIViewController *presenter = call.presenter;
    if (!presenter || presenter.presentedViewController) { [call failWithReason:@"unavailable"]; return; }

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

__attribute__((constructor)) static void registerContacts(void) {
    PhoneRegister(@"contacts.pick", ^(PhoneCall *call) { handlePickContact(call); });
}
