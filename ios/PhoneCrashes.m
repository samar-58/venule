// Keeps what failed in the app's own code. Wire format: framework/core/crashes.blood.
#import "PhoneServices.h"
#import <sys/utsname.h>

static NSURL *folder(void) {
    return [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
        inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
}

static NSURL *reportsFile(void) { return [folder() URLByAppendingPathComponent:@"venule-crashes.plist"]; }

static NSArray<NSArray<NSString *> *> *reports(void) { return [NSArray arrayWithContentsOfURL:reportsFile() error:nil] ?: @[]; }

void PhoneRecordCrash(NSString *message) {
    struct utsname machine;
    uname(&machine);
    NSOperatingSystemVersion os = NSProcessInfo.processInfo.operatingSystemVersion;
    NSArray *report = @[
        [NSString stringWithFormat:@"%lld", (long long)(NSDate.date.timeIntervalSince1970 * 1000)],
        message ?: @"failed",
        NSBundle.mainBundle.infoDictionary[@"CFBundleShortVersionString"] ?: @"",
        [NSString stringWithFormat:@"iOS %ld.%ld", (long)os.majorVersion, (long)os.minorVersion],
        NSProcessInfo.processInfo.environment[@"SIMULATOR_MODEL_IDENTIFIER"] ?: @(machine.machine),
    ];
    NSArray *all = [reports() arrayByAddingObject:report];
    if (all.count > 20) all = [all subarrayWithRange:NSMakeRange(all.count - 20, 20)];
    [all writeToURL:reportsFile() error:nil];
}

/// One made before they had numbers has none.
static NSString *const Aside = @"venule-state.failed";

void PhoneSetAside(NSURL *saved) {
    NSString *name = [NSString stringWithFormat:@"%@-%lld", Aside, (long long)(NSDate.date.timeIntervalSince1970 * 1000)];
    NSError *error = nil;
    if (![NSFileManager.defaultManager moveItemAtURL:saved toURL:[folder() URLByAppendingPathComponent:name] error:&error])
        NSLog(@"Cannot set the saved data aside: %@", error);
}

/// Oldest first.
static NSArray<NSString *> *aside(void) {
    NSArray<NSString *> *names = [NSFileManager.defaultManager contentsOfDirectoryAtPath:folder().path error:nil];
    return [[names filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"SELF BEGINSWITH %@", Aside]]
        sortedArrayUsingSelector:@selector(compare:)];
}

__attribute__((constructor)) static void registerCrashes(void) {
    PhoneRegister(@"crashes.set_aside_data", ^(PhoneCall *call) {
        NSArray<NSString *> *found = aside();
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSError *error = nil;
            NSData *data = found.count ? [NSData dataWithContentsOfURL:[folder() URLByAppendingPathComponent:found[0]] options:0 error:&error] : nil;
            if (error) [call failWithReason:error.localizedDescription];
            else [call replyWithValues:@[@(found.count).stringValue] body:data];
        });
    });
    PhoneRegister(@"crashes.drop_set_aside_data", ^(PhoneCall *call) {
        NSString *first = aside().firstObject;
        if (first) [NSFileManager.defaultManager removeItemAtURL:[folder() URLByAppendingPathComponent:first] error:nil];
        [call replyWithValues:@[] body:nil];
    });
    PhoneRegister(@"crashes.list", ^(PhoneCall *call) {
        NSMutableArray<NSString *> *values = [NSMutableArray array];
        for (NSArray<NSString *> *report in reports()) [values addObjectsFromArray:report];
        [call replyWithValues:values body:nil];
    });
    PhoneRegister(@"crashes.clear", ^(PhoneCall *call) {
        [NSFileManager.defaultManager removeItemAtURL:reportsFile() error:nil];
        [call replyWithValues:@[] body:nil];
    });
}
