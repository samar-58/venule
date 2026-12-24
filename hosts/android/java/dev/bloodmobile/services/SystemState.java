package dev.bloodmobile.services;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.BatteryManager;
import android.os.Build;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
import java.util.Locale;

/** Live network and battery status. Wire formats are in examples/host/system.blood. */
public final class SystemState {
    private SystemState() {}

    public static void watchNetwork(Call call) {
        ConnectivityManager cm = BloodActivity.current().getSystemService(ConnectivityManager.class);
        if (cm == null) { call.fail("unavailable"); return; }

        String[] last = new String[2];
        Object lock = new Object();
        Runnable emitCurrent = () -> emitNetwork(call, cm.getNetworkCapabilities(cm.getActiveNetwork()), last, lock);

        ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) {
                emitNetwork(call, cm.getNetworkCapabilities(network), last, lock);
            }
            @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                emitNetwork(call, caps, last, lock);
            }
            @Override public void onLost(Network network) { emitCurrent.run(); }
            @Override public void onUnavailable() { emitNetwork(call, null, last, lock); }
        };
        call.onCancel(() -> {
            try { cm.unregisterNetworkCallback(callback); } catch (IllegalArgumentException ignored) {}
        });
        emitCurrent.run();
        cm.registerDefaultNetworkCallback(callback);
    }

    private static void emitNetwork(Call call, NetworkCapabilities caps, String[] last, Object lock) {
        boolean online = caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        String onlineStr = online ? "true" : "false";
        String kind = "none";
        if (online) {
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) kind = "wifi";
            else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) kind = "cellular";
            else kind = "other";
        }
        synchronized (lock) {
            if (onlineStr.equals(last[0]) && kind.equals(last[1])) return;
            last[0] = onlineStr;
            last[1] = kind;
        }
        call.send(onlineStr, kind);
    }

    public static void watchBattery(Call call) {
        Context app = BloodActivity.current().getApplicationContext();
        String[] last = new String[2];
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) { emitBattery(call, intent, last); }
        };
        call.onCancel(() -> {
            try { app.unregisterReceiver(receiver); } catch (IllegalArgumentException ignored) {}
        });
        IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
        Intent initial = Build.VERSION.SDK_INT >= 33
            ? app.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            : app.registerReceiver(receiver, filter);
        emitBattery(call, initial, last);
    }

    private static void emitBattery(Call call, Intent intent, String[] last) {
        if (intent == null) return;
        int rawLevel = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
        int rawScale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
        String level = rawLevel >= 0 && rawScale > 0
            ? String.format(Locale.ROOT, "%.2f", (float) rawLevel / (float) rawScale) : "-1";
        int status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
        int plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
        boolean charging = status == BatteryManager.BATTERY_STATUS_CHARGING
            || (status == BatteryManager.BATTERY_STATUS_FULL && plugged != 0);
        String chargingStr = charging ? "true" : "false";
        if (level.equals(last[0]) && chargingStr.equals(last[1])) return;
        last[0] = level;
        last[1] = chargingStr;
        call.send(level, chargingStr);
    }
}
