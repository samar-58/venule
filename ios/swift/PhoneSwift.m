#import "PhoneSwift.h"
#import <dlfcn.h>
#import <objc/runtime.h>

/// Only looks through the app's own classes: the system's are tens of thousands.
__attribute__((constructor)) static void registerSwiftServices(void) {
    static const char here;
    Dl_info app;
    if (!dladdr(&here, &app)) return;
    unsigned count = 0;
    const char **names = objc_copyClassNamesForImage(app.dli_fname, &count);
    for (unsigned i = 0; i < count; i++) {
        Class type = objc_getClass(names[i]);
        if (class_conformsToProtocol(type, @protocol(PhoneServices))) [(Class<PhoneServices>)type registerServices];
    }
    free(names);
}
