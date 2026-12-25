package dev.venule;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import dev.venule.services.Files;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.net.URLConnection;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Minimal non-exported ContentProvider for sharing files via temporary URI grants, and for the camera to leave a photo in.
 * Serves only files inside {@code <cacheDir>/venule-share/<token>/<name>}.
 */
public final class FileShareProvider extends ContentProvider {
    /** How the tokens of photos start. */
    public static final String CAMERA = "camera-";
    private static final ConcurrentHashMap<String, String> mimeTypes = new ConcurrentHashMap<>();

    public static File shareRoot(Context context) {
        File dir = new File(context.getCacheDir(), "venule-share");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    public static Uri uriFor(Context context, String token, String name, String mime) {
        if (mime != null && !mime.isEmpty()) mimeTypes.put(token, mime);
        return new Uri.Builder()
            .scheme("content")
            .authority(context.getPackageName() + ".files")
            .appendPath(token)
            .appendPath(name)
            .build();
    }

    @Override
    public boolean onCreate() { return true; }

    private File resolve(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) throw new FileNotFoundException("no context");
        List<String> segments = uri.getPathSegments();
        if (segments == null || segments.size() != 2) throw new FileNotFoundException("bad uri");
        String token = segments.get(0), name = segments.get(1);
        if (!token.matches("[A-Za-z0-9_-]{8,64}") || !Files.validName(name)) {
            throw new FileNotFoundException("invalid path");
        }
        try {
            File root = shareRoot(context).getCanonicalFile();
            File target = new File(new File(root, token), name).getCanonicalFile();
            String prefix = root.getPath() + File.separator;
            if (!target.getPath().startsWith(prefix) || !target.isFile()) {
                throw new FileNotFoundException("not found");
            }
            return target;
        } catch (IOException e) {
            throw new FileNotFoundException(e.getMessage());
        }
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = resolve(uri);
        // Only the camera is let to write, and only its own photo.
        if (!"r".equals(mode) && !uri.getPathSegments().get(0).startsWith(CAMERA)) throw new SecurityException("read-only");
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode));
    }

    @Override
    public String getType(Uri uri) {
        List<String> segments = uri.getPathSegments();
        if (segments != null && segments.size() == 2) {
            String mapped = mimeTypes.get(segments.get(0));
            if (mapped != null) return mapped;
            String guessed = URLConnection.guessContentTypeFromName(segments.get(1));
            if (guessed != null) return guessed;
        }
        return "application/octet-stream";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file;
        try { file = resolve(uri); } catch (FileNotFoundException e) { return null; }
        String[] cols = projection != null ? projection
            : new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = file.getName();
            else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = file.length();
        }
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        cursor.addRow(row);
        return cursor;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String sel, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String sel, String[] args) { throw new UnsupportedOperationException(); }
}
