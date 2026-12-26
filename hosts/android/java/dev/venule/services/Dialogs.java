package dev.venule.services;

import android.app.AlertDialog;
import android.app.DatePickerDialog;
import android.app.Dialog;
import android.app.TimePickerDialog;
import android.content.DialogInterface;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.format.DateFormat;
import android.text.style.ForegroundColorSpan;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.TextView;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;

/** Native alert, action sheet and date/time picker dialogs. Wire formats: framework/core/dialogs.blood. */
public final class Dialogs {
    private static final int DESTRUCTIVE_RED = 0xFFD32F2F;

    private Dialogs() {}

    public static void alert(Call call) {
        if (call.argCount() < 4) { call.fail("no buttons"); return; }
        VenuleActivity activity = VenuleActivity.current();
        String title = call.arg(0), message = call.arg(1);
        List<String> styles = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        int cancelIndex = -1;
        for (int i = 2; i + 1 < call.argCount(); i += 2) {
            if ("cancel".equals(call.arg(i)) && cancelIndex < 0) cancelIndex = styles.size();
            styles.add(call.arg(i));
            labels.add(call.arg(i + 1));
        }

        AlertDialog.Builder builder = new AlertDialog.Builder(activity);
        if (!title.isEmpty()) builder.setTitle(title);
        // Android leaves the buttons out of a dialog that has both a message and a list of them.
        boolean messageInList = labels.size() > 3 && !message.isEmpty();
        if (!message.isEmpty() && !messageInList) builder.setMessage(message);

        boolean[] finished = { false };
        int[] destructiveSlots = new int[3];
        int destructiveCount = 0;

        if (labels.size() <= 3) {
            int[] slots = assignAlertSlots(styles);
            for (int i = 0; i < labels.size(); i++) {
                int index = i;
                int slot = slots[i];
                DialogInterface.OnClickListener click = (d, w) -> {
                    if (finished[0]) return;
                    finished[0] = true;
                    call.reply(String.valueOf(index));
                };
                if (slot == DialogInterface.BUTTON_POSITIVE) builder.setPositiveButton(labels.get(i), click);
                else if (slot == DialogInterface.BUTTON_NEGATIVE) builder.setNegativeButton(labels.get(i), click);
                else builder.setNeutralButton(labels.get(i), click);
                if ("destructive".equals(styles.get(i))) destructiveSlots[destructiveCount++] = slot;
            }
        } else {
            CharSequence[] items = styledItems(styles, labels);
            builder.setItems(items, (d, which) -> {
                if (finished[0]) return;
                finished[0] = true;
                call.reply(String.valueOf(messageInList ? which - 1 : which));
            });
        }

        int finalCancel = cancelIndex;
        builder.setCancelable(finalCancel >= 0);
        builder.setOnDismissListener(d -> {
            if (finished[0]) return;
            finished[0] = true;
            if (finalCancel >= 0) call.reply(String.valueOf(finalCancel));
            else call.fail("cancelled");
        });

        AlertDialog dialog = builder.create();
        if (messageInList) {
            TextView text = new TextView(dialog.getContext());
            text.setText(message);
            text.setTextAppearance(android.R.style.TextAppearance_DeviceDefault_Medium);
            int side = Math.round(24 * activity.getResources().getDisplayMetrics().density);
            text.setPadding(side, side / 2, side, side / 2);
            dialog.getListView().addHeaderView(text, null, false);
        }
        call.onCancel(() -> activity.runOnUiThread(() -> { finished[0] = true; dialog.dismiss(); }));
        show(dialog);
        for (int i = 0; i < destructiveCount; i++) {
            Button b = dialog.getButton(destructiveSlots[i]);
            if (b != null) b.setTextColor(DESTRUCTIVE_RED);
        }
    }

    public static void actionSheet(Call call) {
        if (call.argCount() < 3) { call.fail("no buttons"); return; }
        VenuleActivity activity = VenuleActivity.current();
        String title = call.arg(0);
        List<String> itemStyles = new ArrayList<>();
        List<String> itemLabels = new ArrayList<>();
        List<Integer> itemIndices = new ArrayList<>();
        int cancelIndex = -1;
        String cancelLabel = null;

        int total = 0;
        for (int i = 1; i + 1 < call.argCount(); i += 2, total++) {
            String style = call.arg(i), label = call.arg(i + 1);
            if ("cancel".equals(style) && cancelIndex < 0) {
                cancelIndex = total;
                cancelLabel = label;
            } else {
                itemStyles.add(style);
                itemLabels.add(label);
                itemIndices.add(total);
            }
        }

        AlertDialog.Builder builder = new AlertDialog.Builder(activity);
        if (!title.isEmpty()) builder.setTitle(title);

        boolean[] finished = { false };
        if (!itemLabels.isEmpty()) {
            builder.setItems(styledItems(itemStyles, itemLabels), (d, which) -> {
                if (finished[0]) return;
                finished[0] = true;
                call.reply(String.valueOf(itemIndices.get(which)));
            });
        }
        int finalCancel = cancelIndex;
        if (finalCancel >= 0) {
            builder.setNegativeButton(cancelLabel, (d, w) -> {
                if (finished[0]) return;
                finished[0] = true;
                call.reply(String.valueOf(finalCancel));
            });
        }
        builder.setCancelable(true);
        builder.setOnDismissListener(d -> {
            if (finished[0]) return;
            finished[0] = true;
            if (finalCancel >= 0) call.reply(String.valueOf(finalCancel));
            else call.fail("cancelled");
        });

        AlertDialog dialog = builder.create();
        call.onCancel(() -> activity.runOnUiThread(() -> { finished[0] = true; dialog.dismiss(); }));
        show(dialog);
    }

    public static void pickDate(Call call) {
        String kind = call.arg(0);
        if (!kind.equals("date") && !kind.equals("time") && !kind.equals("date_time")) {
            call.fail("unknown date picker kind");
            return;
        }
        Calendar cal = Calendar.getInstance();
        int year = cal.get(Calendar.YEAR);
        int month = cal.get(Calendar.MONTH) + 1;
        int day = cal.get(Calendar.DAY_OF_MONTH);
        int hour = cal.get(Calendar.HOUR_OF_DAY);
        int minute = cal.get(Calendar.MINUTE);
        if (call.argCount() >= 6) {
            year = (int) call.number(1);
            month = (int) call.number(2);
            day = (int) call.number(3);
            hour = (int) call.number(4);
            minute = (int) call.number(5);
            if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
                call.fail("invalid date");
                return;
            }
        }

        VenuleActivity activity = VenuleActivity.current();
        Dialog[] active = new Dialog[1];
        boolean[] finished = { false };
        call.onCancel(() -> activity.runOnUiThread(() -> {
            finished[0] = true;
            if (active[0] != null) active[0].dismiss();
        }));

        int startHour = hour, startMinute = minute;
        if (kind.equals("time")) {
            showTimePicker(activity, call, year, month, day, startHour, startMinute, active, finished);
            return;
        }
        boolean[] datePicked = { false };
        DatePickerDialog dateDialog = new DatePickerDialog(activity, (view, y, m, d) -> {
            if (finished[0] || datePicked[0]) return;
            datePicked[0] = true;
            if (kind.equals("date_time")) {
                showTimePicker(activity, call, y, m + 1, d, startHour, startMinute, active, finished);
            } else {
                finished[0] = true;
                replyDate(call, y, m + 1, d, startHour, startMinute);
            }
        }, year, month - 1, day);
        // AlertDialog's Cancel button dismisses without invoking OnCancelListener.
        dateDialog.setOnDismissListener(d -> {
            if (datePicked[0] || finished[0]) return;
            finished[0] = true;
            call.fail("cancelled");
        });
        active[0] = dateDialog;
        show(dateDialog);
    }

    private static void showTimePicker(
        VenuleActivity activity, Call call, int year, int month, int day, int hour, int minute,
        Dialog[] active, boolean[] finished
    ) {
        boolean[] timePicked = { false };
        TimePickerDialog timeDialog = new TimePickerDialog(activity, (view, h, min) -> {
            if (finished[0] || timePicked[0]) return;
            timePicked[0] = true;
            finished[0] = true;
            replyDate(call, year, month, day, h, min);
        }, hour, minute, DateFormat.is24HourFormat(activity));
        timeDialog.setOnDismissListener(d -> {
            if (timePicked[0] || finished[0]) return;
            finished[0] = true;
            call.fail("cancelled");
        });
        active[0] = timeDialog;
        show(timeDialog);
    }

    private static void replyDate(Call call, int year, int month, int day, int hour, int minute) {
        call.reply(
            String.valueOf(year), String.valueOf(month), String.valueOf(day),
            String.valueOf(hour), String.valueOf(minute));
    }

    private static int[] assignAlertSlots(List<String> styles) {
        int[] slots = new int[styles.size()];
        boolean posUsed = false, negUsed = false, neuUsed = false;
        for (int i = 0; i < styles.size(); i++) {
            if ("cancel".equals(styles.get(i)) && !negUsed) {
                slots[i] = DialogInterface.BUTTON_NEGATIVE;
                negUsed = true;
            }
        }
        for (int i = 0; i < styles.size(); i++) {
            if (slots[i] != 0) continue;
            if (!posUsed) { slots[i] = DialogInterface.BUTTON_POSITIVE; posUsed = true; }
            else if (!neuUsed) { slots[i] = DialogInterface.BUTTON_NEUTRAL; neuUsed = true; }
            else { slots[i] = DialogInterface.BUTTON_NEGATIVE; negUsed = true; }
        }
        return slots;
    }

    private static CharSequence[] styledItems(List<String> styles, List<String> labels) {
        CharSequence[] items = new CharSequence[labels.size()];
        for (int i = 0; i < labels.size(); i++) {
            if ("destructive".equals(styles.get(i))) {
                SpannableString s = new SpannableString(labels.get(i));
                s.setSpan(new ForegroundColorSpan(DESTRUCTIVE_RED), 0, s.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                items[i] = s;
            } else {
                items[i] = labels.get(i);
            }
        }
        return items;
    }

    /** The main window's own views are drawn without the graphics engine. Dialogs scroll and animate, so they get it. */
    private static void show(Dialog dialog) {
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        dialog.show();
    }
}
