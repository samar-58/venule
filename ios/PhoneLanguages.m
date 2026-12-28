// The person's languages, the app's language files, numbers, and text that has to follow a language's own rules.
// Wire formats: framework/core/languages.blood.
#import "PhoneServices.h"
#import "PhoneLanguages.h"
#import <stdatomic.h>

NSNotificationName const PhoneLocaleDidChange = @"PhoneLocaleDidChange";
static NSNotificationName const PhoneLanguageChosen = @"PhoneLanguageChosen";
static NSString *const kAppleLanguages = @"AppleLanguages";

static NSLocale *chosenLocale; // What the app said it is in, where that isn't the phone's own.
/// One at a time, so that a request sees the language set by the one before it.
static dispatch_queue_t work(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("dev.venule.languages", dispatch_queue_attr_make_with_qos_class(NULL, QOS_CLASS_USER_INITIATED, 0));
    });
    return queue;
}

static atomic_bool unchosen; // The person went back to the phone's language since the app started.

BOOL PhoneLocaleIsPhones(void) {
    @synchronized(PhoneLocaleDidChange) { return chosenLocale == nil; }
}

NSLocale *PhoneLocale(void) {
    @synchronized(PhoneLocaleDidChange) { return chosenLocale ?: NSLocale.autoupdatingCurrentLocale; }
}

/// Writes dates and numbers as `tag` does, such as "pt-BR", keeping what the person set about them in Settings
/// where it still applies.
static void useLanguage(NSString *tag) {
    NSString *phones = NSLocale.autoupdatingCurrentLocale.localeIdentifier;
    NSMutableDictionary<NSString *, NSString *> *parts = [[NSLocale componentsFromLocaleIdentifier:phones] mutableCopy];
    NSDictionary<NSString *, NSString *> *wanted = [NSLocale componentsFromLocaleIdentifier:tag];
    NSString *script = parts[NSLocaleScriptCode], *wantedScript = wanted[NSLocaleScriptCode];
    BOOL same = [parts[NSLocaleLanguageCode] isEqualToString:wanted[NSLocaleLanguageCode] ?: @""]
        && [parts[NSLocaleCountryCode] ?: @"" isEqualToString:wanted[NSLocaleCountryCode] ?: @""]
        && (!script || !wantedScript || [script isEqualToString:wantedScript]);
    NSLocale *next = nil;
    if (!same) {
        for (NSString *part in @[NSLocaleLanguageCode, NSLocaleScriptCode, NSLocaleCountryCode]) parts[part] = wanted[part];
        [parts removeObjectForKey:@"numbers"]; // The digits belong to the other language.
        next = [NSLocale localeWithLocaleIdentifier:[NSLocale localeIdentifierFromComponents:parts]];
    }
    @synchronized(PhoneLocaleDidChange) {
        if (next == chosenLocale || [next.localeIdentifier isEqualToString:chosenLocale.localeIdentifier]) return;
        chosenLocale = next;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSNotificationCenter.defaultCenter postNotificationName:PhoneLocaleDidChange object:nil];
    });
}

// ---- The person's languages ----

/// The language chosen for this app, here or in Settings, or an empty string.
static NSString *chosenLanguage(void) {
    NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"";
    NSArray *languages = [NSUserDefaults.standardUserDefaults persistentDomainForName:app][kAppleLanguages];
    return [languages isKindOfClass:NSArray.class] && languages.count ? [languages.firstObject description] : @"";
}

static NSArray<NSString *> *preferredLanguages(void) {
    if (unchosen) {
        // Foundation keeps the languages the app started with.
        NSArray *phones = CFBridgingRelease(CFPreferencesCopyValue((__bridge CFStringRef)kAppleLanguages,
            kCFPreferencesAnyApplication, kCFPreferencesCurrentUser, kCFPreferencesAnyHost));
        if ([phones isKindOfClass:NSArray.class] && phones.count) return phones;
    }
    return NSLocale.preferredLanguages;
}

static NSURL *languageFolder(void) {
    return [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"assets/languages"];
}

static NSArray<NSString *> *languageFiles(void) {
    NSArray<NSString *> *names = [NSFileManager.defaultManager contentsOfDirectoryAtPath:languageFolder().path error:nil];
    NSMutableArray<NSString *> *files = [NSMutableArray array];
    for (NSString *name in [names sortedArrayUsingSelector:@selector(compare:)]) {
        if ([name.pathExtension isEqualToString:@"json"]) [files addObject:name.stringByDeletingPathExtension];
    }
    return files;
}

/// A language in its own words.
static NSString *nameOf(NSString *file) {
    NSLocale *language = [NSLocale localeWithLocaleIdentifier:file];
    NSString *name = [language localizedStringForLocaleIdentifier:file] ?: file;
    NSUInteger first = name.length ? NSMaxRange([name rangeOfComposedCharacterSequenceAtIndex:0]) : 0;
    return [[[name substringToIndex:first] uppercaseStringWithLocale:language] stringByAppendingString:[name substringFromIndex:first]];
}

NSString *PhoneLanguageNames(void) {
    NSArray<NSString *> *files = languageFiles();
    if (files.count < 2) return @"";
    NSMutableArray<NSString *> *names = [NSMutableArray array];
    for (NSString *file in files) [names addObject:nameOf(file)];
    return [names componentsJoinedByString:@" "];
}

static void handleWatch(PhoneCall *call) {
#ifdef NDEBUG
    NSString *developing = @"false";
#else
    NSString *developing = @"true";
#endif
    void (^send)(void) = ^{
        dispatch_async(work(), ^{
            NSArray<NSString *> *files = languageFiles();
            NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:
                developing, chosenLanguage(), NSLocale.autoupdatingCurrentLocale.countryCode ?: @"",
                [preferredLanguages() componentsJoinedByString:@" "], [files componentsJoinedByString:@" "], nil];
            for (NSString *file in files) [values addObject:nameOf(file)];
            [call sendValues:values body:nil];
        });
    };
    NSMutableArray *observers = [NSMutableArray array];
    for (NSNotificationName name in @[PhoneLanguageChosen, NSCurrentLocaleDidChangeNotification]) {
        [observers addObject:[NSNotificationCenter.defaultCenter addObserverForName:name object:nil queue:NSOperationQueue.mainQueue
                                                                         usingBlock:^(__unused NSNotification *n) { send(); }]];
    }
    call.onCancel = ^{ for (id observer in observers) [NSNotificationCenter.defaultCenter removeObserver:observer]; };
    send();
}

/// The same setting that Settings writes for this app.
static void handleChoose(PhoneCall *call) {
    NSString *tag = [call arg:0];
    if (tag.length) {
        NSMutableArray<NSString *> *languages = [NSMutableArray arrayWithObject:tag];
        for (NSString *other in preferredLanguages()) if (![other isEqualToString:tag]) [languages addObject:other];
        [NSUserDefaults.standardUserDefaults setObject:languages forKey:kAppleLanguages];
    } else {
        [NSUserDefaults.standardUserDefaults removeObjectForKey:kAppleLanguages];
    }
    unchosen = tag.length == 0;
    [NSNotificationCenter.defaultCenter postNotificationName:PhoneLanguageChosen object:nil];
    [call replyWithValues:@[] body:nil];
}

// ---- Numbers ----

static NSString *bothSigns(NSNumberFormatter *f) {
    return [NSString stringWithFormat:@"%@;%@", f.positiveFormat, f.negativeFormat];
}

static NSNumberFormatter *numbers(NSLocale *locale, NSNumberFormatterStyle style) {
    NSNumberFormatter *f = [[NSNumberFormatter alloc] init];
    f.locale = locale;
    f.numberStyle = style;
    return f;
}

static NSArray<NSString *> *numberWords(NSLocale *locale) {
    NSNumberFormatter *plain = numbers(locale, NSNumberFormatterDecimalStyle);
    NSNumberFormatter *percent = numbers(locale, NSNumberFormatterPercentStyle);
    NSNumberFormatter *money = numbers(locale, NSNumberFormatterCurrencyStyle);
    NSString *group = plain.groupingSeparator ?: @"";
    // Some languages, such as Spanish, only group from five digits.
    BOOL four = group.length && [[plain stringFromNumber:@1234] containsString:group];
    return @[
        [plain stringFromNumber:@0], plain.decimalSeparator, group, plain.minusSign, four ? @"1" : @"2",
        bothSigns(plain), bothSigns(percent), percent.percentSymbol, bothSigns(money),
        money.currencyDecimalSeparator, money.currencyGroupingSeparator, locale.currencyCode ?: @"",
    ];
}

/// Code, sign and number of decimals of every currency that isn't just written as its code with two.
static NSArray<NSString *> *currencies(NSLocale *locale) {
    NSMutableArray<NSString *> *out = [NSMutableArray array];
    NSNumberFormatter *money = numbers(locale, NSNumberFormatterCurrencyStyle);
    for (NSString *code in NSLocale.ISOCurrencyCodes) {
        money.currencyCode = code;
        NSString *sign = money.currencySymbol ?: code;
        if ([sign isEqualToString:code] && money.maximumFractionDigits == 2) continue;
        [out addObjectsFromArray:@[code, sign, [NSString stringWithFormat:@"%lu", (unsigned long)money.maximumFractionDigits]]];
    }
    return out;
}

static void handleLoad(PhoneCall *call) {
    dispatch_async(work(), ^{
        useLanguage([call arg:0]);
        NSLocale *locale = PhoneLocale();
        NSMutableData *body = [NSMutableData data];
        NSMutableArray<NSString *> *sizes = [NSMutableArray array];
        for (NSUInteger i = 1; i < call.args.count; i++) {
            NSString *name = [[call arg:i].lastPathComponent stringByAppendingPathExtension:@"json"];
            NSData *file = [NSData dataWithContentsOfURL:[languageFolder() URLByAppendingPathComponent:name]];
            if (!file) { [call failWithReason:[@"no language file " stringByAppendingString:name]]; return; }
            [sizes addObject:[NSString stringWithFormat:@"%lu", (unsigned long)file.length]];
            [body appendData:file];
        }
        NSMutableArray<NSString *> *values = [numberWords(locale) mutableCopy];
        [values addObject:[sizes componentsJoinedByString:@" "]];
        [values addObjectsFromArray:currencies(locale)];
        [call replyWithValues:values body:body];
    });
}

// ---- What the framework says by itself ----

static NSDictionary<NSString *, NSString *> *ownWords;

NSString *PhoneWord(NSString *name, NSString *english) {
    @synchronized(PhoneLocaleDidChange) { return ownWords[name] ?: english; }
}

/// The phone's own word, from UIKit, or an empty string.
static NSString *phonesWord(NSString *name) {
    NSString *key = @{@"back": @"Back", @"close": @"Close", @"play": @"Play", @"pause": @"Pause"}[name];
    if (!key) return @"";
    NSBundle *uikit = [NSBundle bundleForClass:UIView.class];
    NSString *language = [NSBundle preferredLocalizationsFromArray:uikit.localizations forPreferences:@[PhoneLocale().languageIdentifier]].firstObject;
    NSString *folder = [uikit pathForResource:language ofType:@"lproj"];
    return folder ? [[NSBundle bundleWithPath:folder] localizedStringForKey:key value:@"" table:nil] : @"";
}

static void handleWords(PhoneCall *call) {
    dispatch_async(work(), ^{
        NSMutableDictionary<NSString *, NSString *> *words = [NSMutableDictionary dictionary];
        NSMutableArray<NSString *> *out = [NSMutableArray array];
        for (NSUInteger i = 0; i + 1 < call.args.count; i += 2) {
            NSString *word = call.args[i + 1].length ? call.args[i + 1] : phonesWord(call.args[i]);
            if (word.length) words[call.args[i]] = word;
            [out addObject:word];
        }
        @synchronized(PhoneLocaleDidChange) { ownWords = words; }
        [call replyWithValues:out body:nil];
    });
}

// ---- Letters, order and search ----

static void handleLetters(PhoneCall *call) {
    BOOL upper = [[call arg:0] isEqualToString:@"upper"];
    if (!upper && ![[call arg:0] isEqualToString:@"lower"]) { [call failWithReason:@"unknown case"]; return; }
    dispatch_async(work(), ^{
        NSLocale *locale = PhoneLocale();
        NSMutableArray<NSString *> *out = [NSMutableArray array];
        for (NSUInteger i = 1; i < call.args.count; i++) {
            [out addObject:upper ? [call.args[i] uppercaseStringWithLocale:locale] : [call.args[i] lowercaseStringWithLocale:locale]];
        }
        [call replyWithValues:out body:nil];
    });
}

static void handleSort(PhoneCall *call) {
    dispatch_async(work(), ^{
        NSLocale *locale = PhoneLocale();
        NSArray<NSString *> *texts = call.args;
        NSMutableArray<NSNumber *> *order = [NSMutableArray array];
        for (NSUInteger i = 0; i < texts.count; i++) [order addObject:@(i)];
        [order sortWithOptions:NSSortStable usingComparator:^(NSNumber *a, NSNumber *b) {
            NSString *first = texts[a.unsignedIntegerValue];
            return [first compare:texts[b.unsignedIntegerValue]
                          options:NSCaseInsensitiveSearch | NSNumericSearch | NSWidthInsensitiveSearch | NSForcedOrderingSearch
                            range:NSMakeRange(0, first.length) locale:locale];
        }];
        NSMutableArray<NSString *> *out = [NSMutableArray array];
        for (NSNumber *index in order) [out addObject:index.stringValue];
        [call replyWithValues:out body:nil];
    });
}

static NSUInteger bytesBefore(NSString *text, NSUInteger index) {
    return [text substringToIndex:index].length ? [[text substringToIndex:index] lengthOfBytesUsingEncoding:NSUTF8StringEncoding] : 0;
}

static void handleSearch(PhoneCall *call) {
    dispatch_async(work(), ^{
        NSLocale *locale = PhoneLocale();
        NSString *query = [call arg:0];
        NSMutableArray<NSString *> *out = [NSMutableArray array];
        for (NSUInteger i = 1; i < call.args.count; i++) {
            NSString *text = call.args[i];
            NSRange found = query.length == 0 ? NSMakeRange(0, 0) : [text rangeOfString:query
                options:NSCaseInsensitiveSearch | NSDiacriticInsensitiveSearch | NSWidthInsensitiveSearch
                range:NSMakeRange(0, text.length) locale:locale];
            if (found.location == NSNotFound) continue;
            [out addObject:[NSString stringWithFormat:@"%lu", (unsigned long)(i - 1)]];
            [out addObject:[NSString stringWithFormat:@"%lu", (unsigned long)bytesBefore(text, found.location)]];
            [out addObject:[NSString stringWithFormat:@"%lu", (unsigned long)bytesBefore(text, NSMaxRange(found))]];
        }
        [call replyWithValues:out body:nil];
    });
}

__attribute__((constructor)) static void registerLanguages(void) {
    PhoneRegister(@"languages.watch", ^(PhoneCall *call) { handleWatch(call); });
    PhoneRegister(@"languages.choose", ^(PhoneCall *call) { handleChoose(call); });
    PhoneRegister(@"languages.load", ^(PhoneCall *call) { handleLoad(call); });
    PhoneRegister(@"languages.words", ^(PhoneCall *call) { handleWords(call); });
    PhoneRegister(@"languages.letters", ^(PhoneCall *call) { handleLetters(call); });
    PhoneRegister(@"languages.sort", ^(PhoneCall *call) { handleSort(call); });
    PhoneRegister(@"languages.search", ^(PhoneCall *call) { handleSearch(call); });
}
