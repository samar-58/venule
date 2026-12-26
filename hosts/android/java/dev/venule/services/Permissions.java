package dev.venule.services;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import dev.venule.VenuleActivity;
import dev.venule.Call;

/** Asking for the camera, location and so on. Wire formats are in framework/core/permissions.blood. */
public final class Permissions {
    private Permissions() {}

    /** What Android calls a permission, or null for one it doesn't have. The first name is the one that matters most. */
    private static String[] names(String permission) {
        switch (permission) {
            case "camera": return new String[] {Manifest.permission.CAMERA};
            case "microphone": return new String[] {Manifest.permission.RECORD_AUDIO};
            case "location":
                return new String[] {Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION};
            case "notifications":
                return Build.VERSION.SDK_INT >= 33 ? new String[] {Manifest.permission.POST_NOTIFICATIONS} : new String[0];
            default: return null;
        }
    }

    public static boolean granted(Context context, String permission) {
        String[] names = names(permission);
        // Before Android 13 notifications are on until the user turns them off.
        if (names.length == 0) return context.getSystemService(NotificationManager.class).areNotificationsEnabled();
        for (String name : names) {
            if (context.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED) return true;
        }
        return false;
    }

    public static void status(Call call) {
        if (names(call.arg(0)) == null) call.fail("unknown permission");
        else call.reply(describe(VenuleActivity.current(), call.arg(0)));
    }

    public static void request(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        String permission = call.arg(0);
        String[] names = names(permission);
        if (names == null) { call.fail("unknown permission"); return; }
        ask(activity, permission, () -> call.reply(describe(activity, permission)));
    }

    /** Asks, unless it is granted already. {@code done} runs once there is an answer; check what was granted then. */
    static void ask(VenuleActivity activity, String permission, VenuleActivity.Permissions done) {
        String[] names = names(permission);
        if (names.length == 0 || granted(activity, permission)) { done.done(); return; }
        asked(activity).edit().putBoolean(permission, true).apply();
        activity.askFor(names, done);
    }

    public static void openSettings(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
            .setData(Uri.fromParts("package", activity.getPackageName(), null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        call.reply();
    }

    private static String describe(VenuleActivity activity, String permission) {
        if (granted(activity, permission)) return "granted";
        // Android doesn't tell "never asked" from "refused for good", so the app remembers asking.
        return names(permission).length == 0 || asked(activity).getBoolean(permission, false) ? "denied" : "not-asked";
    }

    private static SharedPreferences asked(Context context) {
        return context.getSharedPreferences("venule_permissions", Context.MODE_PRIVATE);
    }
}
