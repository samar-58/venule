package dev.venule.services;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.provider.ContactsContract.CommonDataKinds.Email;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.Set;

/** Choosing a contact. Wire formats: framework/core/contacts.blood. */
public final class Contacts {
    private Contacts() {}

    public static void pick(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        try {
            // Choosing one of a contact's numbers lets the app read it without any permission. Choosing
            // the contact itself would only reveal the name.
            activity.startForResult(new Intent(Intent.ACTION_PICK, Phone.CONTENT_URI), call, null);
        } catch (ActivityNotFoundException e) {
            call.fail("unavailable");
        }
    }

    public static void pickDone(Call call, String keep, int code, Intent data) {
        if (code != VenuleActivity.RESULT_OK || data == null || data.getData() == null) {
            call.fail("cancelled");
            return;
        }
        VenuleActivity activity = VenuleActivity.current();
        boolean all = activity.checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED;
        call.inBackground(() -> read(call, activity.getContentResolver(), data.getData(), all));
    }

    private static void read(Call call, ContentResolver contacts, Uri chosen, boolean all) {
        String id, name;
        Set<String> phones = new LinkedHashSet<>(), emails = new LinkedHashSet<>();
        try (Cursor row = contacts.query(chosen, new String[] {Phone.CONTACT_ID, Phone.DISPLAY_NAME, Phone.NUMBER}, null, null, null)) {
            if (row == null || !row.moveToFirst()) { call.fail("unavailable"); return; }
            id = row.getString(0);
            name = row.getString(1);
            phones.add(row.getString(2));
        }
        if (all) {
            addAll(phones, contacts, Phone.CONTENT_URI, Phone.NUMBER, Phone.CONTACT_ID, id);
            addAll(emails, contacts, Email.CONTENT_URI, Email.ADDRESS, Email.CONTACT_ID, id);
        }
        ArrayList<String> values = new ArrayList<>();
        values.add(name);
        values.add(String.valueOf(phones.size()));
        values.addAll(phones);
        values.addAll(emails);
        call.reply(values.toArray(new String[0]));
    }

    private static void addAll(Set<String> found, ContentResolver contacts, Uri table, String column, String key, String id) {
        try (Cursor rows = contacts.query(table, new String[] {column}, key + " = ?", new String[] {id}, null)) {
            while (rows != null && rows.moveToNext()) found.add(rows.getString(0));
        }
    }
}
