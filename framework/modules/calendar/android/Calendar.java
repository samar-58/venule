package dev.venule.services;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.provider.CalendarContract;
import dev.venule.VenuleActivity;
import dev.venule.Call;

/** System calendar event editor screen. Wire format: framework/modules/contacts/contacts.blood. */
public final class Calendar {
    private Calendar() {}

    public static void addEvent(Call call) {
        String title = call.arg(0);
        long startMs = call.number(1);
        long endMs = call.number(2);
        String place = call.arg(3);
        String notes = call.arg(4);

        if (startMs > 0 && endMs > 0 && endMs < startMs) {
            call.fail("invalid time range");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_INSERT)
            .setData(CalendarContract.Events.CONTENT_URI)
            .putExtra(CalendarContract.Events.TITLE, title);
        if (startMs > 0) intent.putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs);
        if (endMs > 0) intent.putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMs);
        if (!place.isEmpty()) intent.putExtra(CalendarContract.Events.EVENT_LOCATION, place);
        if (!notes.isEmpty()) intent.putExtra(CalendarContract.Events.DESCRIPTION, notes);

        try {
            VenuleActivity.current().startActivity(intent);
            call.reply();
        } catch (ActivityNotFoundException e) {
            call.fail("unavailable");
        }
    }
}
