package dev.venule.services;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.WindowManager;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.util.Locale;
import java.util.TimeZone;

/** Haptics, clipboard, links, sharing and facts about the phone. Wire formats are in framework/core/device.blood. */
public final class Device {
    private Device() {}

    public static void haptic(Call call) {
        VibrationEffect effect;
        switch (call.arg(0)) {
            case "impact_light": case "selection": effect = tap(2, 12, 90); break;  // EFFECT_TICK
            case "impact_medium": effect = tap(0, 22, 160); break;                  // EFFECT_CLICK
            case "impact_heavy": effect = tap(5, 40, 255); break;                   // EFFECT_HEAVY_CLICK
            case "success": effect = tap(1, 22, 160); break;                        // EFFECT_DOUBLE_CLICK
            case "warning":
                effect = VibrationEffect.createWaveform(new long[] {0, 25, 45, 35}, new int[] {0, 140, 0, 200}, -1);
                break;
            case "error":
                effect = VibrationEffect.createWaveform(
                    new long[] {0, 30, 35, 30, 35, 45}, new int[] {0, 180, 0, 180, 0, 255}, -1);
                break;
            default: call.fail("unknown haptic kind"); return;
        }
        Vibrator vibrator = VenuleActivity.current().getSystemService(Vibrator.class);
        if (vibrator != null && vibrator.hasVibrator()) vibrator.vibrate(effect);
        call.reply();
    }

    private static VibrationEffect tap(int predefined, long milliseconds, int strength) {
        return Build.VERSION.SDK_INT >= 29
            ? VibrationEffect.createPredefined(predefined) : VibrationEffect.createOneShot(milliseconds, strength);
    }

    public static void clipboardGet(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        ClipData clip = activity.getSystemService(ClipboardManager.class).getPrimaryClip();
        call.reply(clip == null || clip.getItemCount() == 0 ? "" : clip.getItemAt(0).coerceToText(activity).toString());
    }

    public static void clipboardSet(Call call) {
        VenuleActivity.current().getSystemService(ClipboardManager.class)
            .setPrimaryClip(ClipData.newPlainText("text", call.arg(0)));
        call.reply();
    }

    public static void openUrl(Call call) {
        if (call.arg(0).indexOf(':') < 0) { call.fail("invalid url"); return; }
        try {
            VenuleActivity.current().startActivity(
                new Intent(Intent.ACTION_VIEW, Uri.parse(call.arg(0))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.reply();
        } catch (ActivityNotFoundException e) {
            call.fail("cannot open url");
        }
    }

    public static void share(Call call) {
        String text = call.arg(0), url = call.arg(1);
        if (text.isEmpty() && url.isEmpty()) { call.fail("nothing to share"); return; }
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text.isEmpty() || url.isEmpty() ? text + url : text + "\n" + url);
        VenuleActivity.current().startForResult(Intent.createChooser(send, null), call, null);
    }

    public static void shareDone(Call call, String keep, int code, Intent data) { call.reply(); }

    public static void info(Call call) {
        int mode = VenuleActivity.current().getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        call.reply("android", Build.VERSION.RELEASE, Build.MODEL, Locale.getDefault().toLanguageTag(),
            TimeZone.getDefault().getID(), String.valueOf(mode == Configuration.UI_MODE_NIGHT_YES));
    }

    public static void keepAwake(Call call) {
        switch (call.arg(0)) {
            case "true": VenuleActivity.current().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); break;
            case "false": VenuleActivity.current().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); break;
            default: call.fail("invalid keep_awake value"); return;
        }
        call.reply();
    }

    /** One partial reply for every link that opens the app, starting with the one that launched it. */
    public static void watchLinks(Call call) {
        VenuleActivity.Links listener = call::send;
        call.onCancel(() -> VenuleActivity.removeLinks(listener));
        VenuleActivity.addLinks(listener);
    }
}
