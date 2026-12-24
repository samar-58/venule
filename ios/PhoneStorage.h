#import <Foundation/Foundation.h>

/// Reads what the app stored under `key`, after any writes it made earlier. Nil if there is nothing.
/// `done` runs on a background thread.
void PhoneStorageRead(NSString *key, void (^done)(NSData *value));

/// The file with what is stored under `key`, whether or not there is any. Replace it only as a whole.
NSURL *PhoneStorageFile(NSString *key);
