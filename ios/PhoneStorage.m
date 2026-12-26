// Keys and values as files in the app's private folder, and secrets in the Keychain.
// Wire format: framework/core/storage.blood.
#import "PhoneStorage.h"
#import "PhoneServices.h"
#import <Security/Security.h>

// storage.blood refuses longer keys, because a file name holds 255 bytes and each takes two.
static const NSUInteger MaxKey = 120;

/// Runs everything in the order the app asked for it.
static dispatch_queue_t storageQueue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("venule.storage", DISPATCH_QUEUE_SERIAL); });
    return queue;
}

static NSURL *folder(void) {
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *support = [files URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
        appropriateForURL:nil create:YES error:nil];
    NSURL *url = [support URLByAppendingPathComponent:@"venule-store" isDirectory:YES];
    [files createDirectoryAtURL:url withIntermediateDirectories:YES attributes:nil error:nil];
    return url;
}

NSURL *PhoneStorageFile(NSString *key) {
    NSData *bytes = [key dataUsingEncoding:NSUTF8StringEncoding];
    NSMutableString *name = [NSMutableString stringWithString:@"k"]; // So the empty key has a name too.
    for (NSUInteger i = 0; i < bytes.length; i += 1) [name appendFormat:@"%02x", ((const uint8_t *)bytes.bytes)[i]];
    return [folder() URLByAppendingPathComponent:name isDirectory:NO];
}

void PhoneStorageRead(NSString *key, void (^done)(NSData *value)) {
    dispatch_async(storageQueue(), ^{ done([NSData dataWithContentsOfURL:PhoneStorageFile(key)]); });
}

static NSArray<NSString *> *keysStartingWith(NSString *prefix) {
    NSMutableArray<NSString *> *keys = [NSMutableArray array];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:folder().path error:nil]) {
        if (![name hasPrefix:@"k"] || name.length % 2 != 1) continue;
        NSMutableData *bytes = [NSMutableData data];
        for (NSUInteger i = 1; i < name.length; i += 2) {
            uint8_t byte = (uint8_t)strtoul([name substringWithRange:NSMakeRange(i, 2)].UTF8String, NULL, 16);
            [bytes appendBytes:&byte length:1];
        }
        NSString *key = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
        // hasPrefix: is false for an empty prefix.
        if (key && (prefix.length == 0 || [key hasPrefix:prefix])) [keys addObject:key];
    }
    return keys;
}

static NSDictionary *secretQuery(NSString *key, NSDictionary *extra) {
    NSMutableDictionary *query = [@{
        (id)kSecClass: (id)kSecClassGenericPassword,
        (id)kSecAttrService: @"venule-secrets",
        (id)kSecAttrAccount: key,
    } mutableCopy];
    [query addEntriesFromDictionary:extra];
    return query;
}

static OSStatus setSecret(NSString *key, NSData *value) {
    NSDictionary *attributes = @{
        (id)kSecValueData: value,
        // Readable while locked, for background work, but never in a backup or on another phone.
        (id)kSecAttrAccessible: (id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    };
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)secretQuery(key, @{}), (__bridge CFDictionaryRef)attributes);
    if (status != errSecItemNotFound) return status;
    return SecItemAdd((__bridge CFDictionaryRef)secretQuery(key, attributes), NULL);
}

static void replyFound(PhoneCall *call, NSData *value) {
    [call replyWithValues:@[value ? @"found" : @"missing"] body:value];
}

static void replyStatus(PhoneCall *call, OSStatus status) {
    if (status == errSecSuccess || status == errSecItemNotFound) { [call replyWithValues:@[] body:nil]; return; }
    NSString *message = CFBridgingRelease(SecCopyErrorMessageString(status, NULL));
    [call failWithReason:message ?: [NSString stringWithFormat:@"keychain error %d", (int)status]];
}

static void run(PhoneCall *call) {
    NSString *action = [call arg:0], *key = [call arg:1];
    if ([action isEqual:@"keys"]) {
        [call replyWithValues:keysStartingWith(key) body:nil];
    } else if ([key lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > MaxKey) {
        [call failWithReason:@"the key is too long"];
    } else if ([action isEqual:@"set"]) {
        NSError *error = nil;
        if ([call.body writeToURL:PhoneStorageFile(key) options:NSDataWritingAtomic error:&error]) [call replyWithValues:@[] body:nil];
        else [call failWithReason:error.localizedDescription ?: @"could not write"];
    } else if ([action isEqual:@"get"]) {
        replyFound(call, [NSData dataWithContentsOfURL:PhoneStorageFile(key)]);
    } else if ([action isEqual:@"delete"]) {
        NSError *error = nil;
        if ([NSFileManager.defaultManager removeItemAtURL:PhoneStorageFile(key) error:&error] || error.code == NSFileNoSuchFileError) {
            [call replyWithValues:@[] body:nil];
        } else {
            [call failWithReason:error.localizedDescription ?: @"could not delete"];
        }
    } else if ([action isEqual:@"secret-set"]) {
        replyStatus(call, setSecret(key, call.body));
    } else if ([action isEqual:@"secret-get"]) {
        CFTypeRef value = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)secretQuery(key, @{ (id)kSecReturnData: @YES }), &value);
        NSData *found = CFBridgingRelease(value);
        if (status == errSecSuccess || status == errSecItemNotFound) replyFound(call, found);
        else replyStatus(call, status);
    } else if ([action isEqual:@"secret-delete"]) {
        replyStatus(call, SecItemDelete((__bridge CFDictionaryRef)secretQuery(key, @{})));
    } else {
        [call failWithReason:@"unknown action"];
    }
}

__attribute__((constructor)) static void registerStorage(void) {
    PhoneRegister(@"storage", ^(PhoneCall *call) { call.answersSoon = YES; dispatch_async(storageQueue(), ^{ run(call); }); });
}
