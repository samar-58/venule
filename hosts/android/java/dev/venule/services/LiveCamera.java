package dev.venule.services;

import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureFailure;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.MeteringRectangle;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.hardware.display.DisplayManager;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaMetadataRetriever;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.util.Size;
import android.view.Display;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.OrientationEventListener;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** The camera inside the app's own screen. Wire formats: framework/core/live_camera.blood. */
public final class LiveCamera {
    private static final String TAG = "VenuleCamera";
    private static final List<String> READABLE = Arrays.asList("qr", "ean-13", "ean-8", "upc-a", "upc-e");
    private static final long FORGET_CODE_MS = 2000, PHOTO_TIMEOUT_MS = 15_000, FOCUS_MS = 5000;

    private static final Handler main = new Handler(Looper.getMainLooper());
    /** Opening, changing and closing a camera waits, so all of that happens on a thread of its own. */
    private static Handler work;
    /** Looking for codes takes longer than the time between two pictures, so that has another. */
    private static Handler reading;
    private static Open open; // UI thread only.

    private LiveCamera() {}

    // ---- Services ----

    public static void open(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        CameraManager cameras = activity.getSystemService(CameraManager.class);
        int side = call.arg(1).equals("front") ? CameraCharacteristics.LENS_FACING_FRONT : CameraCharacteristics.LENS_FACING_BACK;
        if (work == null) {
            work = startThread("venule-camera");
            reading = startThread("venule-codes");
        }
        boolean[] cancelled = new boolean[1];
        call.onCancel(() -> cancelled[0] = true);
        work.post(() -> {
            Lens lens = Lens.find(cameras, side);
            main.post(() -> {
                if (cancelled[0]) return;
                if (lens == null) { call.fail("unavailable"); return; }
                Permissions.ask(activity, "camera", () -> {
                    if (cancelled[0]) return;
                    if (!Permissions.granted(activity, "camera")) { call.fail("permission denied"); return; }
                    if (VenuleActivity.current() != activity) { call.fail("cancelled"); return; }
                    if (open != null) open.end("cancelled");
                    open = new Open(call, activity, cameras, lens);
                });
            });
        });
    }

    public static void photo(Call call) {
        if (!hasCamera(call) || !validName(call)) return;
        Open camera = open;
        Photo photo = new Photo(call);
        call.onCancel(() -> photo.cancelled = true);
        work.post(() -> camera.take(photo));
    }

    public static void torch(Call call) {
        if (!hasCamera(call)) return;
        Open camera = open;
        work.post(() -> camera.light(call));
    }

    public static void zoom(Call call) {
        if (!hasCamera(call)) return;
        Open camera = open;
        work.post(() -> camera.zoom(call));
    }

    public static void focus(Call call) {
        if (!hasCamera(call)) return;
        Open camera = open;
        work.post(() -> camera.focus(call));
    }

    public static void record(Call call) {
        if (!hasCamera(call) || !validName(call)) return;
        VenuleActivity activity = VenuleActivity.current();
        Film film = new Film(call, activity);
        call.onCancel(() -> {
            film.cancelled = true;
            work.post(film::stop);
        });
        Permissions.ask(activity, "microphone", () -> {
            if (film.cancelled) return;
            if (!Permissions.granted(activity, "microphone")) { call.fail("permission denied"); return; }
            if (!hasCamera(call)) return; // It may have been closed meanwhile.
            Open camera = open;
            work.post(() -> camera.record(film));
        });
    }

    public static void stop(Call call) {
        if (!hasCamera(call)) return;
        Open camera = open;
        work.post(() -> { if (camera.film != null) camera.film.stop(); });
        call.reply();
    }

    private static boolean hasCamera(Call call) {
        if (open == null) call.fail("no camera open");
        return open != null;
    }

    private static boolean validName(Call call) {
        String name = call.arg(0);
        boolean valid = Files.validName(name) && Files.storageFile(VenuleActivity.current(), name) != null;
        if (!valid) call.fail("invalid file name");
        return valid;
    }

    private static Handler startThread(String name) {
        HandlerThread thread = new HandlerThread(name);
        thread.start();
        return new Handler(thread.getLooper());
    }

    /** Puts a finished file where storage.blood keeps the value of the key {@code name}. */
    private static boolean keep(Context context, File file, String name) {
        File stored = Files.storageFile(context, name);
        File folder = stored.getParentFile();
        return (folder.isDirectory() || folder.mkdirs()) && file.renameTo(stored);
    }

    private static File temporary(Context context, String end) {
        return new File(context.getCacheDir(), "camera-" + UUID.randomUUID() + end);
    }

    // ---- Codes ----

    private static Call scan; // UI thread only, like the two after it.
    /** When each code was last in sight. */
    private static final Map<String, Long> seen = new HashMap<>();
    private static final Map<String, Long> once = new HashMap<>();
    private static volatile List<String> kinds = new ArrayList<>(); // Empty while nothing is scanned.

    public static void scan(Call call) {
        List<String> asked = new ArrayList<>();
        for (String kind : READABLE) {
            boolean wanted = call.argCount() == 0;
            for (int i = 0; i < call.argCount(); i++) wanted |= call.arg(i).equals(kind);
            if (wanted) asked.add(kind);
        }
        if (asked.isEmpty()) { call.fail("unavailable"); return; }
        if (scan != null) scan.fail("cancelled");
        scan = call;
        seen.clear();
        once.clear();
        kinds = asked;
        call.onCancel(() -> {
            if (scan != call) return;
            scan = null;
            kinds = new ArrayList<>();
            scanChanged();
        });
        scanChanged();
        List<String> values = new ArrayList<>(asked);
        values.add(0, "reading");
        call.send(values.toArray(new String[0]));
    }

    private static void scanChanged() {
        Open camera = open;
        if (camera != null) work.post(camera::repeat);
    }

    /** Reports a code, unless it has been in sight all along. {@code at} is its place in points. */
    private static void saw(String kind, String text, RectF at) {
        List<String> wanted = kinds;
        if (scan == null) return;
        if (kind.equals("ean-13") && text.startsWith("0") && wanted.contains("upc-a")) {
            kind = "upc-a";
            text = text.substring(1);
        }
        if (!wanted.contains(kind)) return;
        long now = SystemClock.elapsedRealtime();
        String key = kind + " " + text;
        // A barcode has one check digit, so one picture isn't proof enough. A QR code has many.
        Long first = once.put(key, now);
        if (!kind.equals("qr") && (first == null || now - first > FORGET_CODE_MS)) return;
        Long before = seen.put(key, now);
        if (before != null && now - before < FORGET_CODE_MS) return;
        scan.send("code", kind, text, "" + at.left, "" + at.top, "" + at.width(), "" + at.height());
    }

    // ---- What a camera is like ----

    private static final class Lens {
        final String id;
        final boolean front, flash, focuses, pointsFocus, pointsLight;
        /** How far its pictures must be turned to the right to be upright while the phone is held as usual. */
        final int turn;
        final Rect sensor;
        final float mostZoom;
        final Size photo, live, reading, video, liveVideo;

        private Lens(String id, CameraCharacteristics about) {
            this.id = id;
            front = about.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT;
            flash = Boolean.TRUE.equals(about.get(CameraCharacteristics.FLASH_INFO_AVAILABLE));
            boolean continuous = false;
            for (int mode : about.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)) {
                continuous |= mode == CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE;
            }
            focuses = continuous;
            pointsFocus = continuous && atLeastOne(about.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF));
            pointsLight = atLeastOne(about.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE));
            turn = about.get(CameraCharacteristics.SENSOR_ORIENTATION);
            sensor = about.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE);
            Float zoom = about.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM);
            mostZoom = zoom == null ? 1 : Math.max(1, zoom);
            StreamConfigurationMap sizes = about.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            float shape = (float) sensor.width() / sensor.height();
            photo = best(sizes.getOutputSizes(ImageFormat.JPEG), shape, 16_500_000, 100_000);
            // Every camera can do these three together up to 1080p.
            live = best(sizes.getOutputSizes(SurfaceTexture.class), shape(photo), 1920 * 1080, 1920);
            reading = best(sizes.getOutputSizes(ImageFormat.YUV_420_888), shape(live), 1920 * 1080, 1920);
            video = best(sizes.getOutputSizes(MediaRecorder.class), 16 / 9f, 1920 * 1080, 1920);
            liveVideo = best(sizes.getOutputSizes(SurfaceTexture.class), shape(video), 1920 * 1080, 1920);
        }

        static Lens find(CameraManager cameras, int side) {
            try {
                for (String id : cameras.getCameraIdList()) {
                    CameraCharacteristics about = cameras.getCameraCharacteristics(id);
                    Integer facing = about.get(CameraCharacteristics.LENS_FACING);
                    if (facing == null || facing != side) continue;
                    for (int can : about.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)) {
                        if (can == CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE) return new Lens(id, about);
                    }
                }
            } catch (CameraAccessException | RuntimeException e) {
                Log.e(TAG, "no camera", e);
            }
            return null;
        }

        private static boolean atLeastOne(Integer count) { return count != null && count > 0; }
        private static float shape(Size size) { return (float) size.getWidth() / size.getHeight(); }

        /** The largest size within the limits that is nearest to {@code shape}. */
        private static Size best(Size[] sizes, float shape, long mostPixels, int mostWidth) {
            Size best = null;
            for (Size size : sizes) {
                if ((long) size.getWidth() * size.getHeight() > mostPixels || size.getWidth() > mostWidth) continue;
                if (best == null) { best = size; continue; }
                float off = Math.abs(shape(size) - shape), least = Math.abs(shape(best) - shape);
                boolean asGood = Math.abs(off - least) < 0.03f;
                if (asGood ? size.getWidth() > best.getWidth() : off < least) best = size;
            }
            return best == null ? sizes[0] : best;
        }
    }

    // ---- The picture on screen ----

    /** Where the camera's picture is in the view, for one size and rotation of the view. */
    private static final class Placement {
        final Matrix matrix = new Matrix();
        private final Matrix back = new Matrix();
        final int width, height;
        private final Lens lens;

        /** {@code picture} is the camera's, {@code rotation} the screen's. */
        Placement(Lens lens, Size picture, int width, int height, int rotation) {
            this.lens = lens;
            this.width = width;
            this.height = height;
            // The view stretches the picture over itself, upright for a phone held as usual. This takes the
            // stretching back, turns it as the screen is, and makes it fill the view.
            boolean sideways = lens.turn % 180 != 0;
            float wide = sideways ? picture.getHeight() : picture.getWidth(), high = sideways ? picture.getWidth() : picture.getHeight();
            boolean turned = rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270;
            float scale = Math.max(width / (turned ? high : wide), height / (turned ? wide : high));
            matrix.setScale(wide * scale / width, high * scale / height, width / 2f, height / 2f);
            matrix.postRotate(-90 * rotation, width / 2f, height / 2f);
            matrix.invert(back);
        }

        /** From the view's pixels to a part of the camera's own picture, 0 to 1 each way. */
        float[] toCamera(float x, float y) {
            float[] at = {x, y};
            back.mapPoints(at);
            float u = at[0] / width, v = at[1] / height;
            if (lens.front) u = 1 - u; // The view shows it as a mirror does.
            switch (lens.turn) {
                case 90: return new float[] {v, 1 - u};
                case 180: return new float[] {1 - u, 1 - v};
                case 270: return new float[] {1 - v, u};
                default: return new float[] {u, v};
            }
        }

        float[] toView(float x, float y) {
            float u, v;
            switch (lens.turn) {
                case 90: u = 1 - y; v = x; break;
                case 180: u = 1 - x; v = 1 - y; break;
                case 270: u = y; v = 1 - x; break;
                default: u = x; v = y;
            }
            float[] at = {(lens.front ? 1 - u : u) * width, v * height};
            matrix.mapPoints(at);
            return at;
        }
    }

    @SuppressLint("ViewConstructor")
    private static final class Preview extends TextureView implements TextureView.SurfaceTextureListener {
        private final Open camera;
        private final GestureDetector taps;
        private Size picture;
        private boolean wasShown;

        Preview(Context context, Open camera) {
            super(context);
            this.camera = camera;
            picture = camera.lens.live;
            setSurfaceTextureListener(this);
            float density = getResources().getDisplayMetrics().density;
            taps = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
                @Override public boolean onDown(MotionEvent event) { return true; }
                @Override
                public boolean onSingleTapUp(MotionEvent event) {
                    camera.call.send("tapped", "" + event.getX() / density, "" + event.getY() / density);
                    return true;
                }
            });
        }

        void setPicture(Size size) {
            picture = size;
            arrange();
        }

        void arrange() {
            if (getWidth() == 0 || getHeight() == 0) return;
            Display display = getDisplay();
            Placement placement = new Placement(camera.lens, picture, getWidth(), getHeight(), display == null ? 0 : display.getRotation());
            setTransform(placement.matrix);
            camera.placement = placement;
        }

        @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int width, int height) {
            arrange();
            work.post(() -> camera.setTexture(texture));
        }
        @Override public void onSurfaceTextureSizeChanged(SurfaceTexture texture, int width, int height) { arrange(); }
        @Override public void onSurfaceTextureUpdated(SurfaceTexture texture) {}
        @Override
        public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) {
            work.post(() -> camera.dropTexture(texture));
            return false; // The camera may still be drawing on it, and releases it after.
        }

        /** Runs when the app is left or comes back, and when the app stops or starts drawing the surface. */
        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(visibility);
            boolean shown = visibility == VISIBLE;
            if (!shown && !wasShown) return;
            wasShown = true;
            camera.setShown(shown);
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent event) { return taps.onTouchEvent(event); }
    }

    // ---- The open camera ----

    /** A camera from {@code open} until it is cancelled. What isn't said to be elsewhere is on the camera's thread. */
    private static final class Open implements DisplayManager.DisplayListener {
        final Call call;
        final Lens lens;
        volatile Placement placement;
        Film film;

        private final VenuleActivity activity;
        private final CameraManager cameras;
        private final Preview preview;
        private final Runnable closeFrame;
        private final OrientationEventListener tilt;
        private volatile int tilted; // How far the phone is turned to the right, in steps of 90 degrees.
        private boolean ended; // UI thread only.

        private boolean closed, shown = true, opening, waiting, free, told;
        private int failures;
        private String paused;
        private SurfaceTexture texture;
        private Surface surface;
        private CameraDevice device;
        private CameraCaptureSession session;
        private Object starting; // Which session is being made, or null.
        private ImageReader photos, pictures;

        private float zoom = 1;
        private boolean torch;
        private MeteringRectangle[] point; // What the app told it to focus on.
        private int exposure = CaptureRequest.CONTROL_AE_MODE_ON;

        private final CameraManager.AvailabilityCallback availability = new CameraManager.AvailabilityCallback() {
            @Override
            public void onCameraAvailable(String id) {
                if (!id.equals(lens.id)) return;
                free = true;
                if (!waiting) return;
                waiting = false;
                update();
            }
            @Override public void onCameraUnavailable(String id) { if (id.equals(lens.id)) free = false; }
        };

        /** On the UI thread. */
        Open(Call call, VenuleActivity activity, CameraManager cameras, Lens lens) {
            this.call = call;
            this.activity = activity;
            this.cameras = cameras;
            this.lens = lens;
            preview = new Preview(activity, this);
            Display display = activity.getWindow().getDecorView().getDisplay();
            tilted = display == null ? 0 : (360 - display.getRotation() * 90) % 360;
            tilt = new OrientationEventListener(activity) {
                @Override
                public void onOrientationChanged(int degrees) {
                    // Lying flat it has none. Near the middle between two it stays as it was.
                    if (degrees == ORIENTATION_UNKNOWN) return;
                    int off = Math.abs(degrees - tilted);
                    if (Math.min(off, 360 - off) > 55) tilted = (degrees + 45) / 90 * 90 % 360;
                }
            };
            if (tilt.canDetectOrientation()) tilt.enable();
            activity.getSystemService(DisplayManager.class).registerDisplayListener(this, main);
            cameras.registerAvailabilityCallback(availability, work);
            closeFrame = Embeds.show(call, preview);
            call.onCancel(this::close);
            work.post(this::update);
        }

        /** Turning a phone upside down changes the rotation, but not the size of anything. */
        @Override public void onDisplayChanged(int display) { preview.arrange(); }
        @Override public void onDisplayAdded(int display) {}
        @Override public void onDisplayRemoved(int display) {}

        /** Closes the camera for good, saying why. Any thread. */
        void end(String why) {
            if (Looper.myLooper() != Looper.getMainLooper()) { main.post(() -> end(why)); return; }
            if (ended) return;
            call.fail(why);
            close();
        }

        /** On the UI thread. */
        private void close() {
            if (ended) return;
            ended = true;
            if (open == this) open = null;
            tilt.disable();
            activity.getSystemService(DisplayManager.class).unregisterDisplayListener(this);
            cameras.unregisterAvailabilityCallback(availability);
            work.post(() -> {
                closed = true;
                update();
            });
            closeFrame.run();
        }

        /** On the UI thread. */
        void setShown(boolean on) {
            if (ended) return;
            if (!on) tilt.disable();
            else if (tilt.canDetectOrientation()) tilt.enable();
            work.post(() -> {
                shown = on;
                waiting = false;
                failures = 0;
                update();
            });
        }

        void setTexture(SurfaceTexture now) {
            texture = now;
            update();
        }

        void dropTexture(SurfaceTexture old) {
            if (texture == old) {
                letGo();
                texture = null;
                update();
            }
            old.release();
        }

        /** Does whatever is next on the way to a running camera, or lets go of it. */
        private void update() {
            work.removeCallbacks(retry);
            if (closed || !shown) {
                letGo();
                if (!closed) tell("hidden");
            } else if (device == null) {
                if (!opening && !waiting) openDevice();
            } else if (session == null && starting == null && texture != null) {
                startSession();
            }
        }
        private final Runnable retry = () -> {
            waiting = false;
            update();
        };

        private void tell(String why) {
            if (why == null ? paused == null : why.equals(paused)) return;
            paused = why;
            if (why != null) call.send("paused", why); else if (told) call.send("resumed");
        }

        private void letGo() {
            stopSession();
            if (device != null) device.close();
            device = null;
            freeUsed();
            torch = false;
            point = null;
        }

        /** The camera doesn't work, or went to someone else. */
        private void lost(String why) {
            Log.w(TAG, "lost: " + why);
            letGo();
            if (closed || !shown) return;
            failures++;
            if (!told && failures > 4 && !why.equals("in use")) { end(why); return; }
            tell(why.equals("in use") ? why : "unavailable");
            // Trying again takes it away from an app beside this one, so that waits until the camera is free.
            waiting = true;
            work.postDelayed(why.equals("in use") && !free ? this::pollWhenFree : retry, Math.min(5000, 400L * failures));
        }
        private void pollWhenFree() { if (waiting && !closed && shown && free) retry.run(); }

        @SuppressLint("MissingPermission")
        private void openDevice() {
            opening = true;
            try {
                cameras.openCamera(lens.id, new CameraDevice.StateCallback() {
                    @Override
                    public void onOpened(CameraDevice opened) {
                        opening = false;
                        if (closed || !shown) { opened.close(); return; }
                        device = opened;
                        if (!told) {
                            told = true;
                            paused = null;
                            call.send("ready", "" + lens.flash, "" + lens.flash, "" + (lens.pointsFocus || lens.pointsLight), "" + lens.mostZoom);
                        }
                        update();
                    }
                    @Override
                    public void onDisconnected(CameraDevice gone) {
                        opening = false;
                        gone.close();
                        if (device == gone || device == null) lost("in use");
                    }
                    @Override
                    public void onError(CameraDevice broken, int code) {
                        opening = false;
                        broken.close();
                        if (device == broken || device == null) {
                            lost(code == ERROR_CAMERA_IN_USE || code == ERROR_MAX_CAMERAS_IN_USE ? "in use"
                                : code == ERROR_CAMERA_DISABLED ? "permission restricted" : "unavailable");
                        }
                    }
                }, work);
            } catch (CameraAccessException e) {
                opening = false;
                int why = e.getReason();
                lost(why == CameraAccessException.CAMERA_IN_USE || why == CameraAccessException.MAX_CAMERAS_IN_USE ? "in use"
                    : why == CameraAccessException.CAMERA_DISABLED ? "permission restricted" : "unavailable");
            } catch (SecurityException e) {
                opening = false;
                end("permission denied"); // Taken back in the phone's settings.
            } catch (RuntimeException e) {
                opening = false;
                Log.e(TAG, "open", e);
                lost("unavailable");
            }
        }

        private void startSession() {
            Size live = film == null ? lens.live : lens.liveVideo;
            main.post(() -> preview.setPicture(live));
            Object mine = new Object();
            starting = mine;
            try {
                texture.setDefaultBufferSize(live.getWidth(), live.getHeight());
                surface = new Surface(texture);
                List<Surface> outputs = new ArrayList<>();
                outputs.add(surface);
                if (film != null) {
                    outputs.add(film.recorder.getSurface());
                } else {
                    photos = ImageReader.newInstance(lens.photo.getWidth(), lens.photo.getHeight(), ImageFormat.JPEG, 2);
                    photos.setOnImageAvailableListener(this::gotPhoto, work);
                    pictures = ImageReader.newInstance(lens.reading.getWidth(), lens.reading.getHeight(), ImageFormat.YUV_420_888, 2);
                    pictures.setOnImageAvailableListener(this::gotPicture, work);
                    outputs.add(photos.getSurface());
                    outputs.add(pictures.getSurface());
                }
                device.createCaptureSession(outputs, new CameraCaptureSession.StateCallback() {
                    @Override
                    public void onConfigured(CameraCaptureSession made) {
                        if (starting != mine) { made.close(); return; }
                        starting = null;
                        session = made;
                        failures = 0;
                        freeUsed();
                        repeat();
                        tell(null);
                        if (film != null) film.start();
                        else if (photo != null) focusPhoto();
                    }
                    @Override
                    public void onConfigureFailed(CameraCaptureSession failed) {
                        if (starting != mine) return;
                        Log.e(TAG, "this camera can't do what was asked");
                        lost("unavailable");
                    }
                }, work);
            } catch (CameraAccessException | RuntimeException e) {
                Log.e(TAG, "session", e);
                lost("unavailable");
            }
        }

        private void stopSession() {
            Film recording = film;
            if (recording != null) recording.finish(true);
            if (photo != null) endPhoto("unavailable");
            closeSession();
        }

        /** Makes another kind of session: for a recording, or for photos again. */
        private void startOver() {
            closeSession();
            update();
        }

        private void closeSession() {
            starting = null;
            if (session != null) session.close();
            session = null;
            if (photos != null) used.add(photos::close);
            if (pictures != null) used.add(pictures::close);
            if (surface != null) used.add(surface::release);
            photos = pictures = null;
            surface = null;
        }

        /** What closed sessions drew on. The camera may do so for a little longer, until the next one or its end. */
        private final List<Runnable> used = new ArrayList<>();
        private void freeUsed() {
            for (Runnable free : used) free.run();
            used.clear();
        }

        // ---- What the camera is asked to do for each picture ----

        private CaptureRequest.Builder request(int template) throws CameraAccessException {
            CaptureRequest.Builder out = device.createCaptureRequest(template);
            out.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO);
            out.set(CaptureRequest.CONTROL_AE_MODE, exposure);
            if (torch) out.set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH);
            if (lens.focuses) {
                out.set(CaptureRequest.CONTROL_AF_MODE, point != null && lens.pointsFocus ? CaptureRequest.CONTROL_AF_MODE_AUTO
                    : film != null ? CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO : CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            }
            if (point != null && lens.pointsFocus) out.set(CaptureRequest.CONTROL_AF_REGIONS, point);
            if (point != null && lens.pointsLight) out.set(CaptureRequest.CONTROL_AE_REGIONS, point);
            out.set(CaptureRequest.SCALER_CROP_REGION, seen());
            return out;
        }

        /** The part of the sensor that the zoom leaves. */
        private Rect seen() {
            int wide = Math.round(lens.sensor.width() / zoom), high = Math.round(lens.sensor.height() / zoom);
            int left = (lens.sensor.width() - wide) / 2, top = (lens.sensor.height() - high) / 2;
            return new Rect(left, top, left + wide, top + high);
        }

        private CaptureRequest.Builder liveRequest() throws CameraAccessException {
            CaptureRequest.Builder out = request(film != null ? CameraDevice.TEMPLATE_RECORD : CameraDevice.TEMPLATE_PREVIEW);
            out.addTarget(surface);
            if (film != null) out.addTarget(film.recorder.getSurface());
            else if (!kinds.isEmpty()) out.addTarget(pictures.getSurface());
            return out;
        }

        /** Goes on with the settings as they are now. */
        void repeat() {
            if (session == null) return;
            try {
                session.setRepeatingRequest(liveRequest().build(), progress, work);
            } catch (CameraAccessException | RuntimeException e) {
                Log.w(TAG, "repeat", e); // The camera has gone, which its own callbacks tell about.
            }
        }

        private <T> void once(CaptureRequest.Key<T> key, T value, CameraCaptureSession.CaptureCallback after) {
            try {
                CaptureRequest.Builder request = liveRequest();
                request.set(key, value);
                session.capture(request.build(), after, work);
            } catch (CameraAccessException | RuntimeException e) {
                Log.w(TAG, "once", e);
            }
        }

        void light(Call call) {
            if (!lens.flash || paused != null || device == null) { call.fail("unavailable"); return; }
            torch = call.arg(0).equals("true");
            repeat();
            call.reply();
        }

        void zoom(Call call) {
            float factor = 1;
            try { factor = Float.parseFloat(call.arg(0)); } catch (NumberFormatException ignored) { } // Then none.
            zoom = factor > 1 ? Math.min(factor, lens.mostZoom) : 1;
            work.removeCallbacks(repeating);
            work.post(repeating); // A slider asks many times, and only the last matters.
            call.reply("" + zoom);
        }
        private final Runnable repeating = this::repeat;

        void focus(Call call) {
            Placement place = placement;
            if (!(lens.pointsFocus || lens.pointsLight) || paused != null || session == null || place == null || photo != null) {
                call.fail("unavailable");
                return;
            }
            float density = activity.getResources().getDisplayMetrics().density;
            float[] at;
            try {
                at = place.toCamera(Float.parseFloat(call.arg(0)) * density, Float.parseFloat(call.arg(1)) * density);
            } catch (NumberFormatException e) {
                call.fail("unavailable");
                return;
            }
            // The live picture is the largest part of what the zoom leaves that has its shape.
            Rect all = seen();
            Size live = film == null ? lens.live : lens.liveVideo;
            float scale = Math.min((float) all.width() / live.getWidth(), (float) all.height() / live.getHeight());
            float x = all.centerX() + (at[0] - 0.5f) * live.getWidth() * scale, y = all.centerY() + (at[1] - 0.5f) * live.getHeight() * scale;
            int size = Math.max(2, Math.min(all.width(), all.height()) / 8);
            int left = Math.max(all.left, Math.min(all.right - size, Math.round(x) - size / 2));
            int top = Math.max(all.top, Math.min(all.bottom - size, Math.round(y) - size / 2));
            point = new MeteringRectangle[] {new MeteringRectangle(left, top, size, size, MeteringRectangle.METERING_WEIGHT_MAX - 1)};
            repeat();
            if (lens.pointsFocus) {
                once(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_CANCEL, null);
                once(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START, null);
            }
            work.removeCallbacks(unfocus);
            work.postDelayed(unfocus, FOCUS_MS);
            call.reply();
        }
        private final Runnable unfocus = this::unfocus;
        private void unfocus() {
            if (point == null) return;
            if (photo != null) { work.postDelayed(unfocus, 1000); return; }
            point = null;
            repeat();
        }

        /** How far a photo must be turned to the right to be upright for how the phone is held. */
        private int upright() { return (lens.turn + (lens.front ? 360 - tilted : tilted)) % 360; }

        // ---- Photos: first the focus, then the light if there is a flash, then the photo itself ----

        private static final int IDLE = 0, FOCUSING = 1, MEASURING = 2, TAKING = 3;
        private Photo photo;
        private int stage;
        private boolean triggered;
        private long deadline;

        void take(Photo asked) {
            if (photo != null || film != null) { asked.call.fail("busy"); return; }
            if (!told || paused != null || closed) { asked.call.fail("unavailable"); return; }
            photo = asked;
            work.postDelayed(photoTimeout, PHOTO_TIMEOUT_MS);
            if (session != null) focusPhoto();
        }
        private final Runnable photoTimeout = () -> endPhoto("timeout");

        private final CameraCaptureSession.CaptureCallback trigger = new CameraCaptureSession.CaptureCallback() {
            @Override public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest r, TotalCaptureResult result) { triggered = true; }
            @Override public void onCaptureFailed(CameraCaptureSession s, CaptureRequest r, CaptureFailure failure) { triggered = true; }
        };

        private void focusPhoto() {
            triggered = false;
            deadline = SystemClock.elapsedRealtime() + 1000;
            // A point the app chose is in focus already.
            if (!lens.focuses || point != null) { measureLight(); return; }
            stage = FOCUSING;
            once(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START, trigger);
        }

        private void measureLight() {
            triggered = false;
            deadline = SystemClock.elapsedRealtime() + 2500;
            if (!lens.flash || photo.flash.equals("off")) { shoot(); return; }
            stage = MEASURING;
            exposure = photo.flash.equals("on") ? CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH : CaptureRequest.CONTROL_AE_MODE_ON_AUTO_FLASH;
            repeat();
            once(CaptureRequest.CONTROL_AE_PRECAPTURE_TRIGGER, CaptureRequest.CONTROL_AE_PRECAPTURE_TRIGGER_START, trigger);
        }

        private final CameraCaptureSession.CaptureCallback progress = new CameraCaptureSession.CaptureCallback() {
            @Override
            public void onCaptureCompleted(CameraCaptureSession from, CaptureRequest request, TotalCaptureResult result) {
                if (stage != FOCUSING && stage != MEASURING || from != session) return;
                boolean late = SystemClock.elapsedRealtime() > deadline;
                if (!triggered && !late) return;
                if (stage == FOCUSING) {
                    Integer state = result.get(CaptureResult.CONTROL_AF_STATE);
                    if (late || state == null || state == CaptureResult.CONTROL_AF_STATE_FOCUSED_LOCKED
                        || state == CaptureResult.CONTROL_AF_STATE_NOT_FOCUSED_LOCKED) measureLight();
                } else {
                    Integer state = result.get(CaptureResult.CONTROL_AE_STATE);
                    if (late || state == null || state == CaptureResult.CONTROL_AE_STATE_CONVERGED
                        || state == CaptureResult.CONTROL_AE_STATE_FLASH_REQUIRED || state == CaptureResult.CONTROL_AE_STATE_LOCKED) shoot();
                }
            }
        };

        private void shoot() {
            stage = TAKING;
            Photo mine = photo;
            try {
                CaptureRequest.Builder request = request(CameraDevice.TEMPLATE_STILL_CAPTURE);
                request.addTarget(photos.getSurface());
                request.set(CaptureRequest.JPEG_ORIENTATION, upright());
                request.set(CaptureRequest.JPEG_QUALITY, (byte) 95);
                session.capture(request.build(), new CameraCaptureSession.CaptureCallback() {
                    @Override
                    public void onCaptureFailed(CameraCaptureSession s, CaptureRequest r, CaptureFailure failure) {
                        if (photo == mine) endPhoto("unavailable");
                    }
                }, work);
            } catch (CameraAccessException | RuntimeException e) {
                Log.e(TAG, "photo", e);
                endPhoto("unavailable");
            }
        }

        private void gotPhoto(ImageReader reader) {
            byte[] jpeg = null;
            try (Image image = reader.acquireLatestImage()) {
                if (image == null) return;
                ByteBuffer bytes = image.getPlanes()[0].getBuffer();
                jpeg = new byte[bytes.remaining()];
                bytes.get(jpeg);
            } catch (IllegalStateException e) {
                return; // The reader has just been closed.
            }
            if (stage != TAKING) return; // It took too long.
            Photo done = photo;
            endPhoto(null);
            done.store(activity, jpeg);
        }

        /** Goes back to the live picture. {@code why} fails the photo. */
        private void endPhoto(String why) {
            Photo done = photo;
            photo = null;
            stage = IDLE;
            work.removeCallbacks(photoTimeout);
            if (why != null && done != null) done.call.fail(why);
            exposure = CaptureRequest.CONTROL_AE_MODE_ON;
            if (session == null) return;
            if (lens.focuses && point == null) once(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_CANCEL, null);
            repeat();
        }

        // ---- Video ----

        void record(Film asked) {
            if (photo != null || film != null) { asked.call.fail("busy"); return; }
            if (!told || paused != null || closed || texture == null || asked.cancelled) { asked.call.fail("unavailable"); return; }
            if (!asked.prepare(this)) { asked.call.fail("unavailable"); return; }
            film = asked;
            startOver();
        }

        // ---- Looking for codes ----

        private volatile boolean looking;
        private byte[] grey; // Belongs to the other thread while it is looking.
        private int turn;

        /** Takes every picture at once, because the camera stops when nobody does, and leaves out most. */
        private void gotPicture(ImageReader reader) {
            try (Image image = reader.acquireLatestImage()) {
                if (image == null || looking || kinds.isEmpty()) return;
                int width = image.getWidth(), height = image.getHeight();
                Image.Plane plane = image.getPlanes()[0]; // How light each pixel is, without the colours.
                ByteBuffer bytes = plane.getBuffer();
                if (grey == null || grey.length != width * height) grey = new byte[width * height];
                for (int y = 0; y < height; y++) {
                    bytes.position(y * plane.getRowStride());
                    bytes.get(grey, y * width, width);
                }
                looking = true;
                reading.post(() -> look(width, height));
            } catch (IllegalStateException e) {
                Log.w(TAG, "picture", e); // The reader has just been closed.
            }
        }

        /** On the thread for codes. */
        private void look(int width, int height) {
            long start = SystemClock.elapsedRealtime();
            List<String> wanted = kinds;
            boolean bars = wanted.size() > (wanted.contains("qr") ? 1 : 0);
            try {
                List<Codes.Code> found = Codes.read(grey, width, height, wanted.contains("qr"), bars, turn++);
                if (!found.isEmpty()) main.post(() -> report(found, width, height));
            } catch (RuntimeException e) {
                Log.e(TAG, "codes", e);
            }
            // A rest as long as the work keeps the phone cool.
            long took = SystemClock.elapsedRealtime() - start;
            reading.postDelayed(() -> looking = false, Math.max(40, Math.min(300, took)));
        }

        /** On the UI thread. */
        private void report(List<Codes.Code> found, int width, int height) {
            Placement place = placement;
            if (ended || place == null || !preview.isShown()) return;
            float density = activity.getResources().getDisplayMetrics().density;
            for (Codes.Code code : found) {
                RectF at = null;
                for (int i = 0; i < 8; i += 2) {
                    float[] corner = place.toView(code.corners[i] / width, code.corners[i + 1] / height);
                    if (at == null) at = new RectF(corner[0], corner[1], corner[0], corner[1]);
                    else at.union(corner[0], corner[1]);
                }
                // The camera sees more than its place on screen shows.
                if (at.centerX() < 0 || at.centerY() < 0 || at.centerX() > place.width || at.centerY() > place.height) continue;
                saw(code.kind, code.text, new RectF(at.left / density, at.top / density, at.right / density, at.bottom / density));
            }
        }
    }

    // ---- A photo ----

    private static final class Photo {
        final Call call;
        final String flash;
        volatile boolean cancelled;

        Photo(Call call) {
            this.call = call;
            flash = call.arg(2);
        }

        /** Turned upright and shrunk, because not everything that reads a JPEG looks at which way up it says it is. */
        void store(Context context, byte[] jpeg) {
            long limit = call.number(1);
            call.inBackground(() -> {
                Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(jpeg)), (decoder, info, source) -> {
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                    int width = info.getSize().getWidth(), height = info.getSize().getHeight(), longest = Math.max(width, height);
                    if (limit > 0 && longest > limit) {
                        decoder.setTargetSize(Math.max(1, Math.round(width * (float) limit / longest)), Math.max(1, Math.round(height * (float) limit / longest)));
                    }
                });
                File file = temporary(context, ".jpg");
                try {
                    try (FileOutputStream out = new FileOutputStream(file)) {
                        if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 90, out)) throw new IOException("could not write");
                    }
                    if (cancelled) return;
                    if (!keep(context, file, call.arg(0))) throw new IOException("could not write");
                    call.reply(call.arg(0), "" + bitmap.getWidth(), "" + bitmap.getHeight());
                } finally {
                    bitmap.recycle();
                    file.delete();
                }
            });
        }
    }

    // ---- A video ----

    /** One recording. On the camera's thread, but for {@code cancelled}. */
    private static final class Film {
        final Call call;
        volatile boolean cancelled;
        MediaRecorder recorder;

        private final Context context;
        private final File file;
        private final AudioManager sounds;
        private final AudioFocusRequest quiet;
        private Open camera;
        private boolean started, stopped;

        Film(Call call, Context context) {
            this.call = call;
            this.context = context;
            file = temporary(context, ".mp4");
            sounds = context.getSystemService(AudioManager.class);
            // Other apps' music stops for the recording, as on iPhones.
            quiet = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE).build();
        }

        /** Gets ready for the camera to draw on. False when this phone can't, or is in a call. */
        boolean prepare(Open camera) {
            this.camera = camera;
            if (sounds.requestAudioFocus(quiet) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false;
            Size size = camera.lens.video;
            recorder = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(context) : new MediaRecorder();
            try {
                recorder.setAudioSource(MediaRecorder.AudioSource.CAMCORDER);
                recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE);
                recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
                recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264);
                recorder.setVideoSize(size.getWidth(), size.getHeight());
                recorder.setVideoFrameRate(30);
                recorder.setVideoEncodingBitRate(size.getWidth() * size.getHeight() * 5);
                recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
                recorder.setAudioSamplingRate(44100);
                recorder.setAudioChannels(1);
                recorder.setAudioEncodingBitRate(96000);
                recorder.setOrientationHint(camera.upright());
                if (call.number(1) > 0) recorder.setMaxDuration((int) Math.min(Integer.MAX_VALUE, call.number(1)));
                recorder.setOutputFile(file.getPath());
                recorder.setOnInfoListener((from, what, extra) -> { if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) stop(); });
                recorder.setOnErrorListener((from, what, extra) -> stop());
                recorder.prepare();
                return true;
            } catch (IOException | RuntimeException e) {
                Log.e(TAG, "recorder", e);
                recorder.release();
                sounds.abandonAudioFocusRequest(quiet);
                return false;
            }
        }

        /** The camera draws on it now. */
        void start() {
            if (stopped) { stop(); return; }
            try {
                recorder.start();
                started = true;
                call.send("started");
            } catch (RuntimeException e) {
                Log.e(TAG, "recorder", e);
                stop();
            }
        }

        /** Ends the recording, and goes back to photos. */
        void stop() {
            stopped = true;
            if (camera == null || camera.film != this || camera.session == null) return; // Not begun yet, or over.
            finish(false);
            camera.startOver();
        }

        /** Ends the recording and stores it. {@code lost} when the camera is on its way out. */
        void finish(boolean lost) {
            Open from = camera;
            if (from.film != this) return;
            from.film = null;
            boolean good = started;
            if (from.session != null && !lost) {
                try {
                    from.session.stopRepeating();
                    from.session.abortCaptures();
                } catch (CameraAccessException | RuntimeException ignored) { } // Gone already.
            }
            if (started) {
                try { recorder.stop(); } catch (RuntimeException e) { good = false; } // There was no picture yet.
            }
            sounds.abandonAudioFocusRequest(quiet);
            from.used.add(recorder::release);
            if (!good || cancelled) {
                file.delete();
                call.fail("unavailable");
                return;
            }
            call.inBackground(this::store);
        }

        private void store() throws IOException {
            MediaMetadataRetriever about = new MediaMetadataRetriever();
            try {
                about.setDataSource(file.getPath());
                String width = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
                String height = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
                String turned = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION);
                String duration = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                boolean sideways = "90".equals(turned) || "270".equals(turned);
                if (cancelled) return;
                if (!keep(context, file, call.arg(0))) throw new IOException("could not write");
                call.reply("finished", call.arg(0), duration, sideways ? height : width, sideways ? width : height);
            } finally {
                about.release();
                file.delete();
            }
        }
    }
}
