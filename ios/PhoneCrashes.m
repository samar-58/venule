// Keeps what failed in the app's own code. Wire format: examples/host/crashes.blood.
#import "PhoneServices.h"
#import <sys/utsname.h>

static NSURL *reportsFile(void) {
    NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
        inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
    return [support URLByAppendingPathComponent:@"venule-crashes.plist"];
}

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

__attribute__((constructor)) static void registerCrashes(void) {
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
