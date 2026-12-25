#import <Foundation/Foundation.h>

/// The language and region to write dates, numbers and names in. The phone's own until the app has said which
/// of its languages it is in. Safe on any thread.
NSLocale *PhoneLocale(void);
/// Whether that is the phone's own, with everything the person has changed about it in Settings.
BOOL PhoneLocaleIsPhones(void);
/// What the app says for `name`, such as "page", in its own language, or else `english`. See languages.blood.
NSString *PhoneWord(NSString *name, NSString *english);
/// Posted on the main thread when `PhoneLocale` has changed.
extern NSNotificationName const PhoneLocaleDidChange;
