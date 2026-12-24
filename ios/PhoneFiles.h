#import <Foundation/Foundation.h>

/// Whether `name` is safe as a single file name inside the app's private folders.
BOOL PhoneValidFileName(NSString *name);

/// The app's private folder for downloaded/stored files (`Application Support/venule-files`).
NSURL *PhoneFilesDirectory(void);

/// Resolves an existing stored file in `venule-files`, falling back to `venule-store` hex keys. Nil if missing.
NSURL *PhoneStoredFileURL(NSString *name);
