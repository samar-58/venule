package dev.venule.services;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;

/** Keeps what failed in the app's own code. Wire format: examples/host/crashes.blood. */
public final class Crashes {
    private static final int MOST = 20;

    private Crashes() {}

    private static SharedPreferences store(Context context) { return context.getSharedPreferences("venule_crashes", Context.MODE_PRIVATE); }

    private static JSONArray reports(Context context) {
        try {
            return new JSONArray(store(context).getString("reports", "[]"));
        } catch (JSONException e) {
            return new JSONArray();
        }
    }

    public static void record(Context context, String message) {
        String version = "";
        try {
            version = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
        } catch (PackageManager.NameNotFoundException e) { /* This app is installed. */ }
        JSONArray all = reports(context).put(new JSONArray()
            .put(String.valueOf(System.currentTimeMillis())).put(message).put(version == null ? "" : version)
            .put("Android " + Build.VERSION.RELEASE).put(Build.MODEL));
        while (all.length() > MOST) all.remove(0);
        store(context).edit().putString("reports", all.toString()).commit(); // Now: the app may be about to end.
    }

    public static void list(Call call) throws JSONException {
        JSONArray all = reports(VenuleActivity.current());
        List<String> values = new ArrayList<>();
        for (int i = 0; i < all.length(); i++) {
            for (int j = 0; j < all.getJSONArray(i).length(); j++) values.add(all.getJSONArray(i).getString(j));
        }
        call.reply(values.toArray(new String[0]));
    }

    public static void clear(Call call) {
        store(VenuleActivity.current()).edit().clear().apply();
        call.reply();
    }
}
