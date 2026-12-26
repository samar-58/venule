package dev.venule.services;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.os.Build;
import android.provider.MediaStore;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import dev.venule.FileShareProvider;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.util.UUID;

/** Taking and choosing photos. Wire formats are in framework/core/camera.blood. */
public final class Camera {
    private static final String PHOTO = "photo.jpg";

    private Camera() {}

    /** Asks for the camera first, as an iPhone does by itself. */
    public static void take(Call call) {
        boolean[] cancelled = {false};
        call.onCancel(() -> cancelled[0] = true);
        Permissions.ask(VenuleActivity.current(), "camera", () -> { if (!cancelled[0]) takeNow(call); });
    }

    private static void takeNow(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            call.fail("permission denied");
            return;
        }
        // It leaves the photo in a folder of ours, which needs no permission and keeps it out of the photo library.
        String token = FileShareProvider.CAMERA + UUID.randomUUID();
        File folder = new File(FileShareProvider.shareRoot(activity), token), photo = new File(folder, PHOTO);
        try {
            if (!folder.mkdirs() || !photo.createNewFile()) throw new IOException("could not make room for the photo");
        } catch (IOException e) {
            call.fail(e);
            return;
        }
        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, FileShareProvider.uriFor(activity, token, photo.getName(), "image/jpeg"))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        try {
            activity.startForResult(intent, call, folder.getPath());
        } catch (ActivityNotFoundException e) {
            Files.deleteTree(folder);
            call.fail("unavailable");
        }
    }

    public static void takeDone(Call call, String keep, int code, Intent data) {
        File folder = new File(keep);
        if (code == VenuleActivity.RESULT_OK) {
            read(call, ImageDecoder.createSource(new File(folder, PHOTO)), folder);
        } else {
            Files.deleteTree(folder);
            call.fail("cancelled");
        }
    }

    public static void pick(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        // The photo picker shows an app only what the user chooses, so it needs no permission.
        Intent intent = Build.VERSION.SDK_INT >= 33
            ? new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*")
            : new Intent(Intent.ACTION_GET_CONTENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE);
        try {
            activity.startForResult(intent, call, null);
        } catch (ActivityNotFoundException e) {
            call.fail("unavailable");
        }
    }

    public static void pickDone(Call call, String keep, int code, Intent data) {
        if (code == VenuleActivity.RESULT_OK && data != null && data.getData() != null) {
            read(call, ImageDecoder.createSource(VenuleActivity.current().getContentResolver(), data.getData()), null);
        } else {
            call.fail("cancelled");
        }
    }

    /** Replies with the photo upright, as a JPEG whose longer side is at most the call's first argument. Then deletes {@code folder}. */
    private static void read(Call call, ImageDecoder.Source photo, File folder) {
        long limit = call.number(0);
        call.inBackground(() -> {
            try {
                Bitmap bitmap = ImageDecoder.decodeBitmap(photo, (decoder, info, source) -> {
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
                if (folder != null) Files.deleteTree(folder);
            }
        });
    }
}
