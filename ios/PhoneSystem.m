// Live system status: network and battery. Wire formats: examples/host/system.blood.
#import "PhoneServices.h"
#import <Network/Network.h>

static void handleWatchNetwork(PhoneCall *call) {
    nw_path_monitor_t monitor = nw_path_monitor_create();
    dispatch_queue_t queue = dispatch_queue_create("dev.bloodmobile.network", DISPATCH_QUEUE_SERIAL);
    __block NSString *lastOnline = nil;
    __block NSString *lastKind = nil;
    nw_path_monitor_set_update_handler(monitor, ^(nw_path_t path) {
        BOOL online = nw_path_get_status(path) == nw_path_status_satisfied;
        NSString *onlineStr = online ? @"true" : @"false";
        NSString *kind = @"none";
        if (online) {
            if (nw_path_uses_interface_type(path, nw_interface_type_wifi)) kind = @"wifi";
            else if (nw_path_uses_interface_type(path, nw_interface_type_cellular)) kind = @"cellular";
            else kind = @"other";
        }
        if ([onlineStr isEqualToString:lastOnline] && [kind isEqualToString:lastKind]) return;
        lastOnline = onlineStr;
        lastKind = kind;
        [call sendValues:@[onlineStr, kind] body:nil];
    });
    call.onCancel = ^{ nw_path_monitor_cancel(monitor); };
    nw_path_monitor_set_queue(monitor, queue);
    nw_path_monitor_start(monitor);
}

static NSUInteger g_batteryWatchers = 0;

static void handleWatchBattery(PhoneCall *call) {
    g_batteryWatchers += 1;
    UIDevice.currentDevice.batteryMonitoringEnabled = YES;

    __block NSString *lastLevel = nil;
    __block NSString *lastCharging = nil;
    void (^emit)(void) = ^{
        float level = UIDevice.currentDevice.batteryLevel;
        UIDeviceBatteryState state = UIDevice.currentDevice.batteryState;
        NSString *levelStr = level < 0.0f ? @"-1" : [NSString stringWithFormat:@"%.2f", level];
        BOOL charging = state == UIDeviceBatteryStateCharging || state == UIDeviceBatteryStateFull;
        NSString *chargingStr = charging ? @"true" : @"false";
        if ([levelStr isEqualToString:lastLevel] && [chargingStr isEqualToString:lastCharging]) return;
        lastLevel = levelStr;
        lastCharging = chargingStr;
        [call sendValues:@[levelStr, chargingStr] body:nil];
    };

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    id levelObs = [nc addObserverForName:UIDeviceBatteryLevelDidChangeNotification
                                  object:nil
                                   queue:NSOperationQueue.mainQueue
                              usingBlock:^(NSNotification *n) { (void)n; emit(); }];
    id stateObs = [nc addObserverForName:UIDeviceBatteryStateDidChangeNotification
                                  object:nil
                                   queue:NSOperationQueue.mainQueue
                              usingBlock:^(NSNotification *n) { (void)n; emit(); }];
    call.onCancel = ^{
        [nc removeObserver:levelObs];
        [nc removeObserver:stateObs];
        if (g_batteryWatchers > 0) g_batteryWatchers -= 1;
        if (g_batteryWatchers == 0) UIDevice.currentDevice.batteryMonitoringEnabled = NO;
    };
    emit();
}

__attribute__((constructor)) static void registerSystemService(void) {
    PhoneRegister(@"system_state.watch_network", ^(PhoneCall *call) { handleWatchNetwork(call); });
    PhoneRegister(@"system_state.watch_battery", ^(PhoneCall *call) { handleWatchBattery(call); });
}
