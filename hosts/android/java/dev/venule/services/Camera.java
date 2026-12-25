package dev.venule.services;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.io.ByteArrayOutputStream;

/** Taking and choosing photos. Wire formats are in examples/host/camera.blood. */
public final class Camera {
    private Camera() {}

    public static void take(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            call.fail("permission denied");
            return;
        }
        ContentResolver files = activity.getContentResolver();
        ContentValues row = new ContentValues();
        row.put(MediaStore.MediaColumns.DISPLAY_NAME, "venule_" + System.nanoTime() + ".jpg");
        row.put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg");
        Uri photo = files.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, row);
        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, photo)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        try {
            activity.startForResult(intent, call, (code, data) -> {
                if (code == VenuleActivity.RESULT_OK) {
                    read(call, files, photo, true);
                } else {
                    files.delete(photo, null, null);
                    call.fail("cancelled");
                }
            });
        } catch (ActivityNotFoundException e) {
            files.delete(photo, null, null);
            call.fail("unavailable");
        }
    }

    public static void pick(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        // The photo picker shows an app only what the user chooses, so it needs no permission.
        Intent intent = Build.VERSION.SDK_INT >= 33
            ? new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*")
            : new Intent(Intent.ACTION_GET_CONTENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE);
        try {
            activity.startForResult(intent, call, (code, data) -> {
                if (code == VenuleActivity.RESULT_OK && data != null && data.getData() != null) {
                    read(call, activity.getContentResolver(), data.getData(), false);
                } else {
                    call.fail("cancelled");
                }
            });
        } catch (ActivityNotFoundException e) {
            call.fail("unavailable");
        }
    }

    /** Replies with the photo upright, as a JPEG whose longer side is at most the call's first argument. */
    private static void read(Call call, ContentResolver files, Uri photo, boolean temporary) {
        long limit = call.number(0);
        call.inBackground(() -> {
            try {
                Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(files, photo), (decoder, info, source) -> {
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    int width = info.getSize().getWidth(), height = info.getSize().getHeight();
                    int longest = Math.max(width, height);
                    if (limit > 0 && longest > limit) {
                        decoder.setTargetSize(
                            Math.max(1, Math.round(width * (float) limit / longest)),
                            Math.max(1, Math.round(height * (float) limit / longest)));
                    }
                });
                ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 85, jpeg)) throw new Exception("failed to decode photo");
                call.reply(jpeg.toByteArray(), "" + bitmap.getWidth(), "" + bitmap.getHeight());
                bitmap.recycle();
            } finally {
                if (temporary) files.delete(photo, null, null);
            }
        });
    }
}
