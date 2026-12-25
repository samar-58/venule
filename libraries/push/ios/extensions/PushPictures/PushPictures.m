// Puts the picture in a push before iOS shows it. iOS runs this by itself, apart from the app, for pushes with
// "mutable-content" in their `aps`, and gives it about 30 seconds.
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <UserNotifications/UserNotifications.h>

@interface PushPictures : UNNotificationServiceExtension
@end

@implementation PushPictures {
    void (^_show)(UNNotificationContent *);
    UNMutableNotificationContent *_content;
}

- (void)didReceiveNotificationRequest:(UNNotificationRequest *)request withContentHandler:(void (^)(UNNotificationContent *))show {
    @synchronized(self) { _show = show; }
    _content = [request.content mutableCopy];
    NSString *address = request.content.userInfo[@"image"];
    NSURL *url = [address isKindOfClass:NSString.class] ? [NSURL URLWithString:address] : nil;
    if (![url.scheme isEqualToString:@"https"]) { [self showNow]; return; }
    [[NSURLSession.sharedSession downloadTaskWithURL:url completionHandler:^(NSURL *file, NSURLResponse *response, NSError *error) {
        UTType *type = response.MIMEType ? [UTType typeWithMIMEType:response.MIMEType] : nil;
        if (file && !error && [type conformsToType:UTTypeImage]) {
            // iOS moves the file away, and leaves the notification as it was when it can't show it.
            UNNotificationAttachment *picture = [UNNotificationAttachment attachmentWithIdentifier:@"picture" URL:file
                options:@{UNNotificationAttachmentOptionsTypeHintKey: type.identifier} error:nil];
            if (picture) self->_content.attachments = @[picture];
        }
        [self showNow];
    }] resume];
}

- (void)serviceExtensionTimeWillExpire { [self showNow]; }

- (void)showNow {
    void (^show)(UNNotificationContent *);
    @synchronized(self) {
        show = _show;
        _show = nil;
    }
    if (show) show([_content copy]);
}
@end
