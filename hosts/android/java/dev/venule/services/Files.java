package dev.venule.services;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import dev.venule.FileShareProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.UUID;

/** Document picker, file sharing and saving photos. Wire formats: framework/core/files.blood. */
public final class Files {
    private static final long DEFAULT_PICK_LIMIT = 16_777_216L;
    private static final long SHARE_TTL_MS = 3_600_000L;

    private Files() {}

    public static boolean validName(String name) {
        if (name == null || name.isEmpty() || ".".equals(name) || "..".equals(name)) return false;
        if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('\0') >= 0) return false;
        return name.getBytes(StandardCharsets.UTF_8).length <= 200;
    }

    public static File filesDir(Context context) {
        File dir = new File(context.getFilesDir(), "venule-files");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /** Resolves an existing file in venule-files, falling back to storage.blood's hex-encoded keys. */
    public static File storedFile(Context context, String name) {
        if (!validName(name)) return null;
        File direct = new File(filesDir(context), name);
        if (direct.isFile()) return direct;
        File stored = storageFile(context, name);
        return stored != null && stored.isFile() ? stored : null;
    }

    /** Where storage.blood keeps what is stored under {@code key}, or null for a key that is too long. */
    static File storageFile(Context context, String key) {
        byte[] utf8 = key.getBytes(StandardCharsets.UTF_8);
        if (utf8.length > 120) return null;
        StringBuilder hex = new StringBuilder(1 + utf8.length * 2).append('k');
        for (byte b : utf8) hex.append(String.format("%02x", b & 0xFF));
        return new File(new File(context.getFilesDir(), "venule-store"), hex.toString());
    }

    public static void pick(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        ArrayList<String> mimes = new ArrayList<>();
        boolean any = false;
        for (int i = 1; i < call.argCount(); i++) {
            String m = call.arg(i).trim();
            if (m.isEmpty()) continue;
            if ("*/*".equals(m) || "*".equals(m)) { any = true; break; }
            mimes.add(m);
        }

        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
        if (any || mimes.isEmpty()) {
            intent.setType("*/*");
        } else if (mimes.size() == 1) {
            intent.setType(mimes.get(0));
        } else {
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
        }

        try {
            activity.startForResult(intent, call, null);
        } catch (ActivityNotFoundException e) {
            call.fail("unavailable");
        }
    }

    public static void pickDone(Call call, String keep, int code, Intent data) {
        if (code != VenuleActivity.RESULT_OK || data == null || data.getData() == null) {
            call.fail("cancelled");
            return;
        }
        ContentResolver resolver = VenuleActivity.current().getApplicationContext().getContentResolver();
        long limit = call.number(0) > 0 ? call.number(0) : DEFAULT_PICK_LIMIT;
        call.inBackground(() -> readPicked(call, resolver, data.getData(), limit));
    }

    private static void readPicked(Call call, ContentResolver resolver, Uri uri, long limit) throws Exception {
        String name = "file";
        long reportedSize = -1;
        try (Cursor cursor = resolver.query(uri, new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) name = cursor.getString(nameIdx);
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) reportedSize = cursor.getLong(sizeIdx);
            }
        }
        if (reportedSize > limit) { call.fail("too-large"); return; }
        String mime = resolver.getType(uri);
        if (mime == null || mime.isEmpty()) mime = "application/octet-stream";

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) { call.fail("could not open file"); return; }
            byte[] buf = new byte[65536];
            long total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > limit) { call.fail("too-large"); return; }
                out.write(buf, 0, n);
            }
        }
        call.reply(out.toByteArray(), name, mime);
    }

    public static void share(Call call) {
        String name = call.arg(0);
        if (!validName(name)) { call.fail("invalid file name"); return; }
        String mime = call.arg(1).isEmpty() ? "application/octet-stream" : call.arg(1);
        VenuleActivity activity = VenuleActivity.current();
        Context app = activity.getApplicationContext();

        call.inBackground(() -> {
            File root = FileShareProvider.shareRoot(app);
            pruneOldShares(root);
            String token = UUID.randomUUID().toString().replace("-", "");
            File dir = new File(root, token);
            if (!dir.mkdirs()) { call.fail("could not stage file"); return; }
            File target = new File(dir, name);
            try (FileOutputStream out = new FileOutputStream(target)) {
                out.write(call.body);
            }
            Uri uri = FileShareProvider.uriFor(app, token, name, mime);
            new Handler(Looper.getMainLooper()).post(() -> {
                VenuleActivity current = VenuleActivity.current();
                if (!call.isOpen()) { deleteTree(dir); return; }
                if (current == null) { call.fail("unavailable"); return; }
                Intent send = new Intent(Intent.ACTION_SEND)
                    .setType(mime)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                send.setClipData(ClipData.newRawUri(name, uri));
                Intent chooser = Intent.createChooser(send, null)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    current.startForResult(chooser, call, null);
                } catch (ActivityNotFoundException e) {
                    call.fail("unavailable");
                }
            });
        });
    }

    /** The file stays for the app it was given to, which may only be starting to read it. */
    public static void shareDone(Call call, String keep, int code, Intent data) { call.reply(); }

    private static void pruneOldShares(File root) {
        File[] dirs = root.listFiles();
        if (dirs == null) return;
        long cutoff = System.currentTimeMillis() - SHARE_TTL_MS;
        for (File dir : dirs) {
            if (dir.lastModified() < cutoff) deleteTree(dir);
        }
    }

    static void deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }

    public static void savePhoto(Call call) {
        if (call.body.length < 2 || (call.body[0] & 0xFF) != 0xFF || (call.body[1] & 0xFF) != 0xD8) {
            call.fail("not an image");
            return;
        }
        VenuleActivity activity = VenuleActivity.current();
        String permission = Manifest.permission.WRITE_EXTERNAL_STORAGE; // Since Android 10 an app may add photos without.
        if (Build.VERSION.SDK_INT >= 29 || activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
            write(call, activity);
            return;
        }
        activity.askFor(new String[] {permission}, () -> {
            if (activity.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) call.fail("permission denied");
            else if (call.isOpen()) write(call, activity);
        });
    }

    private static void write(Call call, VenuleActivity activity) {
        ContentResolver resolver = activity.getApplicationContext().getContentResolver();
        call.inBackground(() -> {
            ContentValues row = new ContentValues();
            row.put(MediaStore.MediaColumns.DISPLAY_NAME, "venule_" + System.currentTimeMillis() + ".jpg");
            row.put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg");
            if (Build.VERSION.SDK_INT >= 29) {
                row.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES);
                row.put(MediaStore.MediaColumns.IS_PENDING, 1);
            }
            Uri uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, row);
            if (uri == null) { call.fail("failed to save photo"); return; }
            try {
                try (OutputStream out = resolver.openOutputStream(uri)) {
                    if (out == null) throw new Exception("could not open photo stream");
                    out.write(call.body);
                }
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(uri, done, null, null);
                }
                call.reply();
            } catch (Exception e) {
                resolver.delete(uri, null, null);
                throw e;
            }
        });
    }
}
