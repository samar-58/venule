// Native alert, action sheet and date/time picker dialogs. Wire formats: examples/host/dialogs.blood.
#import "PhoneServices.h"
#import <stdlib.h>

@interface VenuleSheetDismissDelegate : NSObject <UIPopoverPresentationControllerDelegate>
@property(nonatomic, copy) void (^onDismiss)(void);
@end

@implementation VenuleSheetDismissDelegate
- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    void (^done)(void) = _onDismiss;
    _onDismiss = nil;
    if (done) done();
}
@end

static NSMutableSet<id> *activeDialogRetainers(void) {
    static NSMutableSet<id> *set;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ set = [NSMutableSet set]; });
    return set;
}

static UIAlertActionStyle alertStyleFor(NSString *wire, BOOL *hasCancel) {
    if ([wire isEqualToString:@"destructive"]) return UIAlertActionStyleDestructive;
    if ([wire isEqualToString:@"cancel"]) {
        // UIAlertController throws an exception if given more than one cancel action.
        if (!*hasCancel) { *hasCancel = YES; return UIAlertActionStyleCancel; }
    }
    return UIAlertActionStyleDefault;
}

static void presentAlert(PhoneCall *call, UIAlertControllerStyle style, NSUInteger buttonStart, NSString *title, NSString *message) {
    if (call.args.count < buttonStart + 2) {
        [call failWithReason:@"no buttons"];
        return;
    }
    UIViewController *presenter = call.presenter;
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController != nil) { [call failWithReason:@"presenter busy"]; return; }

    UIAlertController *alert = [UIAlertController alertControllerWithTitle:title.length ? title : nil
                                                                   message:message.length ? message : nil
                                                            preferredStyle:style];
    __block BOOL finished = NO;
    __block VenuleSheetDismissDelegate *dismissDelegate = nil;
    void (^releaseDelegate)(void) = ^{
        if (dismissDelegate) {
            [activeDialogRetainers() removeObject:dismissDelegate];
            dismissDelegate = nil;
        }
    };
    BOOL hasCancel = NO;
    NSInteger cancelIndex = -1;
    NSUInteger index = 0;
    for (NSUInteger i = buttonStart; i + 1 < call.args.count; i += 2, index += 1) {
        NSString *styleWire = call.args[i];
        NSString *label = call.args[i + 1];
        if ([styleWire isEqualToString:@"cancel"] && cancelIndex < 0) cancelIndex = (NSInteger)index;
        UIAlertActionStyle actionStyle = alertStyleFor(styleWire, &hasCancel);
        NSUInteger captured = index;
        [alert addAction:[UIAlertAction actionWithTitle:label style:actionStyle handler:^(UIAlertAction *a) {
            (void)a;
            if (finished) return;
            finished = YES;
            releaseDelegate();
            [call replyWithValues:@[@(captured).stringValue] body:nil];
        }]];
    }

    if (alert.popoverPresentationController) {
        alert.popoverPresentationController.sourceView = presenter.view;
        CGRect bounds = presenter.view.bounds;
        alert.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds), 1, 1);
        alert.popoverPresentationController.permittedArrowDirections = 0;
        dismissDelegate = [[VenuleSheetDismissDelegate alloc] init];
        dismissDelegate.onDismiss = ^{
            releaseDelegate();
            if (finished) return;
            finished = YES;
            if (cancelIndex >= 0) [call replyWithValues:@[@(cancelIndex).stringValue] body:nil];
            else [call failWithReason:@"cancelled"];
        };
        [activeDialogRetainers() addObject:dismissDelegate];
        alert.popoverPresentationController.delegate = dismissDelegate;
    }

    __weak UIAlertController *weakAlert = alert;
    call.onCancel = ^{
        finished = YES;
        releaseDelegate();
        UIAlertController *shown = weakAlert;
        if (shown && shown.presentingViewController) [shown dismissViewControllerAnimated:YES completion:nil];
    };
    [presenter presentViewController:alert animated:YES completion:nil];
}

// ---- Date / Time Picker -------------------------------------------------------------------------

@interface VenuleDatePickerController : UIViewController <UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) UIDatePicker *picker;
@property(nonatomic, copy) void (^onPick)(NSDate *date);
@property(nonatomic, copy) void (^onCancelPick)(void);
@end

@implementation VenuleDatePickerController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.systemBackgroundColor;
    self.navigationItem.leftBarButtonItem =
        [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemCancel target:self action:@selector(tappedCancel)];
    self.navigationItem.rightBarButtonItem =
        [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemDone target:self action:@selector(tappedDone)];
    _picker.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:_picker];
    [NSLayoutConstraint activateConstraints:@[
        [_picker.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [_picker.centerYAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.centerYAnchor],
    ]];
}

- (void)tappedCancel {
    void (^done)(void) = _onCancelPick;
    _onCancelPick = nil;
    _onPick = nil;
    [self dismissViewControllerAnimated:YES completion:^{ if (done) done(); }];
}

- (void)tappedDone {
    NSDate *picked = _picker.date;
    void (^done)(NSDate *) = _onPick;
    _onCancelPick = nil;
    _onPick = nil;
    [self dismissViewControllerAnimated:YES completion:^{ if (done) done(picked); }];
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    void (^done)(void) = _onCancelPick;
    _onCancelPick = nil;
    _onPick = nil;
    if (done) done();
}
@end

static void handlePickDate(PhoneCall *call) {
    NSString *kind = [call arg:0];
    UIDatePickerMode mode;
    if ([kind isEqualToString:@"date"]) mode = UIDatePickerModeDate;
    else if ([kind isEqualToString:@"time"]) mode = UIDatePickerModeTime;
    else if ([kind isEqualToString:@"date_time"]) mode = UIDatePickerModeDateAndTime;
    else { [call failWithReason:@"unknown date picker kind"]; return; }

    NSCalendar *cal = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    cal.timeZone = NSTimeZone.localTimeZone;
    NSDate *startDate = NSDate.date;
    if (call.args.count >= 6) {
        NSInteger year = [call arg:1].integerValue;
        NSInteger month = [call arg:2].integerValue;
        NSInteger day = [call arg:3].integerValue;
        NSInteger hour = [call arg:4].integerValue;
        NSInteger minute = [call arg:5].integerValue;
        if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
            [call failWithReason:@"invalid date"];
            return;
        }
        NSDateComponents *comps = [[NSDateComponents alloc] init];
        comps.year = year; comps.month = month; comps.day = day; comps.hour = hour; comps.minute = minute;
        NSDate *built = [cal dateFromComponents:comps];
        if (!built) { [call failWithReason:@"invalid date"]; return; }
        startDate = built;
    }

    UIViewController *presenter = call.presenter;
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController != nil) { [call failWithReason:@"presenter busy"]; return; }

    UIDatePicker *picker = [[UIDatePicker alloc] init];
    picker.datePickerMode = mode;
    picker.preferredDatePickerStyle = UIDatePickerStyleWheels;
    picker.calendar = cal;
    picker.timeZone = cal.timeZone;
    picker.date = startDate;

    VenuleDatePickerController *controller = [[VenuleDatePickerController alloc] init];
    controller.picker = picker;
    __block BOOL finished = NO;
    controller.onPick = ^(NSDate *date) {
        if (finished) return;
        finished = YES;
        NSCalendarUnit units = NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay |
                               NSCalendarUnitHour | NSCalendarUnitMinute;
        NSDateComponents *c = [cal components:units fromDate:date];
        [call replyWithValues:@[
            @(c.year).stringValue,
            @(c.month).stringValue,
            @(c.day).stringValue,
            @(c.hour).stringValue,
            @(c.minute).stringValue,
        ] body:nil];
    };
    controller.onCancelPick = ^{
        if (finished) return;
        finished = YES;
        [call failWithReason:@"cancelled"];
    };

    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:controller];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    nav.presentationController.delegate = controller;
    if (nav.sheetPresentationController) {
        nav.sheetPresentationController.detents = @[UISheetPresentationControllerDetent.mediumDetent];
    }

    __weak UINavigationController *weakNav = nav;
    call.onCancel = ^{
        finished = YES;
        UINavigationController *shown = weakNav;
        if (shown && shown.presentingViewController) [shown dismissViewControllerAnimated:YES completion:nil];
    };
    [presenter presentViewController:nav animated:YES completion:nil];
}

__attribute__((constructor)) static void registerDialogsService(void) {
    PhoneRegister(@"dialogs.alert", ^(PhoneCall *call) {
        presentAlert(call, UIAlertControllerStyleAlert, 2, [call arg:0], [call arg:1]);
    });
    PhoneRegister(@"dialogs.action_sheet", ^(PhoneCall *call) {
        presentAlert(call, UIAlertControllerStyleActionSheet, 1, [call arg:0], nil);
    });
    PhoneRegister(@"dialogs.pick_date", ^(PhoneCall *call) { handlePickDate(call); });
}
