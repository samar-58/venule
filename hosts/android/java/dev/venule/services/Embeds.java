package dev.venule.services;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.VideoView;
import dev.venule.VenuleActivity;
import dev.venule.Call;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;

/** Web pages and video inside the app. Wire formats: framework/core/embeds.blood. */
public final class Embeds {
    private static final Map<Integer, Frame> open = new HashMap<>();
    private static ByteBuffer places = ByteBuffer.allocate(0);
    private static boolean visibilityRegistered;

    private Embeds() {}

    /**
     * One embed, in a window of its own just above the app's. Blood draws straight to the app's window, so
     * Android never draws the views inside that one.
     */
    @SuppressLint("ViewConstructor")
    private static final class Frame extends FrameLayout {
        final View content;
        final WindowManager windows;
        final WindowManager.LayoutParams window = new WindowManager.LayoutParams();
        boolean added;

        Frame(Activity activity, View content) {
            super(activity);
            this.content = content;
            windows = activity.getWindowManager();
            window.type = WindowManager.LayoutParams.TYPE_APPLICATION_PANEL;
            window.token = activity.getWindow().getDecorView().getWindowToken();
            window.format = PixelFormat.TRANSLUCENT;
            window.gravity = Gravity.TOP | Gravity.LEFT;
            // Typing goes to the app until the embed is touched.
            window.flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED;
            addView(content);
        }

        /** Shows the part of the embed at {@code part}, both in points from the app's corner. */
        void place(float[] at) {
            float scale = getResources().getDisplayMetrics().density;
            int[] px = new int[8];
            for (int i = 0; i < 8; i++) px[i] = Math.round(at[i] * scale);
            LayoutParams inside = new LayoutParams(px[2], px[3], Gravity.TOP | Gravity.LEFT); // Also where the phone reads from right to left.
            inside.leftMargin = px[0] - px[4];
            inside.topMargin = px[1] - px[5];
            content.setLayoutParams(inside);
            window.x = px[4];
            window.y = px[5];
            window.width = px[6];
            window.height = px[7];
            setVisibility(VISIBLE);
            if (added) windows.updateViewLayout(this, window);
            else windows.addView(this, window);
            added = true;
        }

        void close() {
            if (added) windows.removeViewImmediate(this);
            added = false; // Two things may close it.
            if (content instanceof WebView) ((WebView) content).destroy();
            if (content instanceof Controls) ((Controls) content).video.stopPlayback();
        }

        private void focus(boolean on) {
            int flag = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            if (!added || (window.flags & flag) == 0 == on) return;
            window.flags = on ? window.flags & ~flag : window.flags | flag;
            windows.updateViewLayout(this, window);
        }

        @Override
        public boolean dispatchTouchEvent(MotionEvent event) {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) focus(true);
            if (event.getActionMasked() == MotionEvent.ACTION_OUTSIDE) focus(false);
            return super.dispatchTouchEvent(event);
        }

        @Override
        public boolean dispatchKeyEvent(KeyEvent event) {
            if (event.getKeyCode() != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event);
            if (event.getAction() != KeyEvent.ACTION_UP) return true;
            if (content instanceof WebView && ((WebView) content).canGoBack()) ((WebView) content).goBack();
            else VenuleActivity.current().goBack();
            return true;
        }
    }

    /**
     * Shows {@code content} where the app draws the {@code v.surface} numbered by the call's first argument, until
     * the call is cancelled. A caller with more to stop then sets another {@code onCancel}, which runs the result.
     */
    static Runnable show(Call call, View content) {
        if (!visibilityRegistered) {
            visibilityRegistered = true;
            VenuleActivity.addVisibility(Embeds::onScreen);
        }
        int slot = (int) call.number(0);
        Frame old = open.remove(slot);
        if (old != null) old.close();
        Frame frame = new Frame(VenuleActivity.current(), content);
        open.put(slot, frame);
        Runnable close = () -> {
            if (open.get(slot) == frame) open.remove(slot);
            frame.close();
        };
        call.onCancel(close);
        placeAll();
        return close;
    }

    public static void place(Call call) {
        places = ByteBuffer.wrap(call.body).order(ByteOrder.LITTLE_ENDIAN);
        placeAll();
        call.reply();
    }

    private static void placeAll() {
        Set<Integer> shown = new HashSet<>();
        for (int at = 0; at + 36 <= places.capacity(); at += 36) {
            int slot = places.getInt(at);
            Frame frame = open.get(slot);
            if (frame == null) continue;
            float[] numbers = new float[8];
            for (int i = 0; i < 8; i++) numbers[i] = places.getFloat(at + 4 + i * 4);
            frame.place(numbers);
            shown.add(slot);
        }
        for (Map.Entry<Integer, Frame> entry : open.entrySet()) {
            if (!shown.contains(entry.getKey())) entry.getValue().setVisibility(View.GONE);
        }
    }

    /** Pages would go on playing and working after the app has left the screen. */
    public static void onScreen(boolean on) {
        for (Frame frame : open.values()) {
            if (!(frame.content instanceof WebView)) continue;
            if (on) ((WebView) frame.content).onResume(); else ((WebView) frame.content).onPause();
        }
    }

    // ---- Web pages ----

    private static final class Bridge {
        private final Call call;
        Bridge(Call call) { this.call = call; }
        @JavascriptInterface public void postMessage(String text) { call.send("message", text); }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    public static void web(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        WebView web = new WebView(activity);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.addJavascriptInterface(new Bridge(call), "venule");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = String.valueOf(request.getUrl().getScheme());
                if (scheme.equals("http") || scheme.equals("https") || scheme.equals("about")) return false;
                if (scheme.equals("tel") || scheme.equals("mailto") || scheme.equals("sms")) {
                    try {
                        activity.startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                    } catch (ActivityNotFoundException ignored) { } // Nothing on this phone opens it.
                }
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, Bitmap icon) { call.send("loading", url); }
            @Override public void onPageFinished(WebView view, String url) { call.send("loaded", url, view.getTitle()); }
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) call.send("failed", String.valueOf(error.getDescription()));
            }
            /** The page crashed, or the phone needed its memory. Its view can't be used again, and unless it goes the app ends. */
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                int slot = (int) call.number(0);
                Frame frame = open.get(slot);
                if (frame != null && frame.content == view) {
                    open.remove(slot);
                    frame.close();
                }
                call.fail("the page stopped");
                return true;
            }
        });
        if (call.arg(1).isEmpty()) {
            web.loadDataWithBaseURL(null, new String(call.body, StandardCharsets.UTF_8), "text/html", "UTF-8", null);
        } else {
            web.loadUrl(call.arg(1));
        }
        show(call, web);
    }

    public static void run(Call call) {
        Frame frame = open.get((int) call.number(0));
        if (frame == null || !(frame.content instanceof WebView)) { call.fail("no page"); return; }
        ((WebView) frame.content).evaluateJavascript(call.arg(1), result -> {
            try {
                call.reply(new JSONArray("[" + result + "]").getString(0)); // A result arrives as JSON.
            } catch (JSONException e) {
                call.reply(result);
            }
        });
    }

    // ---- Video ----

    public static void video(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        VideoView video = new VideoView(activity);
        Controls controls = new Controls(activity, video);
        video.setOnPreparedListener(player -> {
            player.setLooping(call.arg(2).equals("true"));
            call.send("ready", String.valueOf(player.getDuration()));
            if (controls.leftAt > 0) video.seekTo(controls.leftAt);
            if (controls.plays) video.start();
            controls.show();
        });
        video.setOnCompletionListener(player -> { call.send("ended"); controls.show(); });
        video.setOnErrorListener((player, what, extra) -> { call.send("failed", "can't play this video"); return true; });
        if (call.arg(1).startsWith("stored:")) {
            File file = Files.storedFile(activity, call.arg(1).substring("stored:".length()));
            if (file == null) { call.fail("missing"); return; }
            show(call, controls);
            video.setVideoPath(file.getPath());
            return;
        }
        show(call, controls);
        if (!call.arg(1).startsWith("asset:")) {
            video.setVideoURI(Uri.parse(call.arg(1)));
            return;
        }
        String name = call.arg(1).substring("asset:".length());
        call.inBackground(() -> {
            File file = unpack(activity, name);
            new Handler(Looper.getMainLooper()).post(() -> video.setVideoPath(file.getPath()));
        });
    }

    /** A video with a play button and a position bar. MediaController opens a window, which an embed's can't. */
    @SuppressLint("ViewConstructor")
    private static final class Controls extends FrameLayout {
        private final VideoView video;
        private final LinearLayout bar;
        private final ImageButton play;
        private final SeekBar position;
        private final Runnable update = this::update, hide;
        int leftAt;           // Where it was when it went off screen, in milliseconds,
        boolean plays = true; // and whether it was playing.

        Controls(Context context, VideoView video) {
            super(context);
            this.video = video;
            setBackgroundColor(Color.BLACK);
            addView(video, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER));
            play = new ImageButton(context);
            play.setBackground(null);
            play.setOnClickListener(view -> {
                if (video.isPlaying()) video.pause(); else video.start();
                show();
            });
            position = new SeekBar(context);
            position.setContentDescription(Languages.word("position", "Position"));
            position.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
                @Override public void onProgressChanged(SeekBar bar, int to, boolean byUser) { if (byUser) video.seekTo(to); }
                @Override public void onStartTrackingTouch(SeekBar bar) { removeCallbacks(hide); }
                @Override public void onStopTrackingTouch(SeekBar bar) { show(); }
            });
            bar = new LinearLayout(context);
            bar.setGravity(Gravity.CENTER_VERTICAL);
            bar.setLayoutDirection(LAYOUT_DIRECTION_LTR); // Time runs to the right in every language.
            bar.setBackgroundColor(0x99000000);
            bar.addView(play);
            bar.addView(position, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
            addView(bar, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));
            hide = () -> bar.setVisibility(GONE);
            setOnClickListener(view -> { if (bar.getVisibility() == VISIBLE) hide.run(); else show(); });
        }

        /** Off screen, VideoView closes the video, and later opens it again from the start. This hears of it first. */
        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(visibility);
            if (visibility == VISIBLE || video.getDuration() <= 0) return; // Not open.
            leftAt = video.getCurrentPosition();
            plays = video.isPlaying();
        }

        void show() {
            bar.setVisibility(VISIBLE);
            update();
            removeCallbacks(hide);
            if (video.isPlaying()) postDelayed(hide, 3000);
        }

        private void update() {
            removeCallbacks(update);
            boolean playing = video.isPlaying();
            play.setImageResource(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
            play.setContentDescription(playing ? Languages.word("pause", "Pause") : Languages.word("play", "Play"));
            position.setMax(video.getDuration());
            position.setProgress(video.getCurrentPosition());
            if (bar.getVisibility() == VISIBLE && isAttachedToWindow()) postDelayed(update, 250);
        }
    }

    /** VideoView only plays files, and an asset is a part of the app's own. */
    private static File unpack(Context context, String name) throws IOException {
        File file = new File(context.getCacheDir(), "asset-" + name.replace('/', '-'));
        try (InputStream in = context.getAssets().open(name); FileOutputStream out = new FileOutputStream(file)) {
            byte[] chunk = new byte[65536];
            for (int n; (n = in.read(chunk)) > 0; ) out.write(chunk, 0, n);
        }
        return file;
    }
}
