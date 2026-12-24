package dev.bloodmobile.services;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/** Sound playback and AAC/m4a recording with audio focus handling. Wire formats: examples/host/sound.blood. */
public final class Sound {
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final Map<Integer, PlayerSession> players = new HashMap<>();
    private static final Map<Integer, RecorderSession> recorders = new HashMap<>();
    private static int nextId;

    private static Context appContext;
    private static AudioManager audioManager;
    private static AudioFocusRequest focusRequest;
    private static boolean noisyRegistered;
    private static boolean lifecycleRegistered;

    private static final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                main.post(() -> pauseAllPlayers(false));
            }
        }
    };

    private static final BloodActivity.Lifecycle backgroundListener = () -> main.post(() -> {
        pauseAllPlayers(false);
        for (RecorderSession r : new ArrayList<>(recorders.values())) r.finishAndDeliver();
    });

    private static final AudioManager.OnAudioFocusChangeListener focusListener = change -> main.post(() -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            pauseAllPlayers(false);
            for (RecorderSession r : new ArrayList<>(recorders.values())) r.finishAndDeliver();
            abandonFocus();
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            pauseAllPlayers(true);
            for (RecorderSession r : new ArrayList<>(recorders.values())) r.finishAndDeliver();
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            for (PlayerSession p : players.values()) p.setDucked(true);
        } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
            for (PlayerSession p : players.values()) {
                p.setDucked(false);
                if (p.pausedByFocus) {
                    p.pausedByFocus = false;
                    p.resumeInternal();
                }
            }
        }
    });

    private Sound() {}

    private static void ensureInit(Context context) {
        if (appContext == null) {
            appContext = context.getApplicationContext();
            audioManager = appContext.getSystemService(AudioManager.class);
        }
        if (!lifecycleRegistered) {
            lifecycleRegistered = true;
            BloodActivity.addLifecycle(backgroundListener);
        }
    }

    private static boolean requestFocus(boolean forRecording) {
        if (audioManager == null) return true;
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(forRecording ? AudioAttributes.CONTENT_TYPE_SPEECH : AudioAttributes.CONTENT_TYPE_MUSIC)
            .build();
        int gain = forRecording ? AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE : AudioManager.AUDIOFOCUS_GAIN;
        AudioFocusRequest req = new AudioFocusRequest.Builder(gain)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener(focusListener, main)
            .build();
        int res = audioManager.requestAudioFocus(req);
        if (res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            focusRequest = req;
            registerNoisy();
            return true;
        }
        return false;
    }

    private static void registerNoisy() {
        if (!noisyRegistered && appContext != null) {
            noisyRegistered = true;
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= 33) {
                appContext.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                appContext.registerReceiver(noisyReceiver, filter);
            }
        }
    }

    private static void abandonFocus() {
        if (audioManager != null && focusRequest != null) {
            audioManager.abandonAudioFocusRequest(focusRequest);
            focusRequest = null;
        }
        if (noisyRegistered && appContext != null) {
            noisyRegistered = false;
            try { appContext.unregisterReceiver(noisyReceiver); } catch (IllegalArgumentException ignored) {}
        }
    }

    private static void updateFocusIfIdle() {
        if (players.isEmpty() && recorders.isEmpty()) abandonFocus();
    }

    private static void pauseAllPlayers(boolean byFocus) {
        for (PlayerSession p : new ArrayList<>(players.values())) {
            if (p.isPlaying()) p.pauseInternal(byFocus);
        }
    }

    // ---- Playback -------------------------------------------------------------------------------

    private static final class PlayerSession {
        final int id;
        final Call call;
        final MediaPlayer player;
        final File tempFile;
        final float volume;
        boolean pausedByFocus;
        boolean finished;
        final Runnable ticker = new Runnable() {
            @Override
            public void run() {
                if (finished || !isPlaying()) return;
                call.send("position", String.valueOf(positionMs()), String.valueOf(durationMs()));
                main.postDelayed(this, 250);
            }
        };

        PlayerSession(int id, Call call, MediaPlayer player, File tempFile, float volume) {
            this.id = id;
            this.call = call;
            this.player = player;
            this.tempFile = tempFile;
            this.volume = volume;
        }

        boolean isPlaying() {
            try { return !finished && player.isPlaying(); } catch (IllegalStateException e) { return false; }
        }

        long positionMs() {
            try { return Math.max(0, player.getCurrentPosition()); } catch (IllegalStateException e) { return 0; }
        }

        long durationMs() {
            try { return Math.max(0, player.getDuration()); } catch (IllegalStateException e) { return 0; }
        }

        void setDucked(boolean duck) {
            if (finished) return;
            float v = duck ? volume * 0.25f : volume;
            try { player.setVolume(v, v); } catch (IllegalStateException ignored) {}
        }

        void pauseInternal(boolean byFocus) {
            if (finished) return;
            pausedByFocus = byFocus;
            main.removeCallbacks(ticker);
            try { if (player.isPlaying()) player.pause(); } catch (IllegalStateException ignored) {}
            call.send("paused", String.valueOf(positionMs()), String.valueOf(durationMs()));
        }

        void resumeInternal() {
            if (finished) return;
            try {
                player.start();
                main.removeCallbacks(ticker);
                main.postDelayed(ticker, 250);
                call.send("resumed", String.valueOf(positionMs()), String.valueOf(durationMs()));
            } catch (IllegalStateException ignored) {}
        }

        void release() {
            main.removeCallbacks(ticker);
            players.remove(id);
            try { player.stop(); } catch (IllegalStateException ignored) {}
            try { player.release(); } catch (Exception ignored) {}
            if (tempFile != null) tempFile.delete();
            updateFocusIfIdle();
        }

        void stopFromCancel() {
            if (finished) return;
            finished = true;
            release();
        }

        void stopFromCommand() {
            if (finished) return;
            finished = true;
            long pos = positionMs();
            release();
            call.reply("stopped", String.valueOf(pos));
        }

        void finishCompleted() {
            if (finished) return;
            finished = true;
            long dur = durationMs();
            release();
            call.reply("finished", String.valueOf(dur));
        }
    }

    public static void play(Call call) {
        BloodActivity activity = BloodActivity.current();
        ensureInit(activity);
        String name = call.arg(0);
        boolean loop = "true".equals(call.arg(1));
        float parsedVol = 1.0f;
        if (!call.arg(2).isEmpty()) {
            try { parsedVol = Float.parseFloat(call.arg(2)); } catch (NumberFormatException ignored) {}
        }
        final float volume = Math.max(0.0f, Math.min(1.0f, parsedVol));
        if (name.isEmpty() && call.body.length == 0) { call.fail("missing audio"); return; }
        if (!name.isEmpty() && !Files.validName(name)) { call.fail("invalid file name"); return; }

        final AtomicBoolean cancelled = new AtomicBoolean(false);
        call.onCancel(() -> cancelled.set(true));

        call.inBackground(() -> {
            File source;
            File temp = null;
            if (!name.isEmpty()) {
                source = Files.storedFile(appContext, name);
                if (source == null) { call.fail("missing"); return; }
            } else {
                File dir = new File(appContext.getCacheDir(), "blood-sound");
                dir.mkdirs();
                temp = new File(dir, "play_" + UUID.randomUUID().toString().replace("-", "") + ".tmp");
                try (FileOutputStream out = new FileOutputStream(temp)) {
                    out.write(call.body);
                }
                source = temp;
            }
            MediaPlayer mp = new MediaPlayer();
            try {
                mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build());
                mp.setDataSource(source.getAbsolutePath());
                mp.setLooping(loop);
                mp.setVolume(volume, volume);
                mp.prepare();
            } catch (Exception e) {
                mp.release();
                if (temp != null) temp.delete();
                call.fail("unsupported audio");
                return;
            }

            final File tempFile = temp;
            main.post(() -> {
                if (cancelled.get()) {
                    mp.release();
                    if (tempFile != null) tempFile.delete();
                    return;
                }
                if (!requestFocus(false)) {
                    mp.release();
                    if (tempFile != null) tempFile.delete();
                    call.fail("audio focus denied");
                    return;
                }
                int id = ++nextId;
                PlayerSession session = new PlayerSession(id, call, mp, tempFile, volume);
                players.put(id, session);
                mp.setOnCompletionListener(p -> main.post(session::finishCompleted));
                mp.setOnErrorListener((p, what, extra) -> {
                    main.post(() -> {
                        if (!session.finished) {
                            session.finished = true;
                            session.release();
                            call.fail("playback error " + what);
                        }
                    });
                    return true;
                });
                call.onCancel(() -> main.post(session::stopFromCancel));
                mp.start();
                call.send("started", String.valueOf(id), String.valueOf(session.durationMs()));
                main.postDelayed(session.ticker, 250);
            });
        });
    }

    public static void pause(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        s.pauseInternal(false);
        call.reply();
    }

    public static void resume(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        if (!requestFocus(false)) { call.fail("audio focus denied"); return; }
        s.pausedByFocus = false;
        s.resumeInternal();
        call.reply();
    }

    public static void seek(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        long target = Math.max(0L, Math.min(call.number(1), s.durationMs()));
        try { s.player.seekTo((int) target); } catch (IllegalStateException e) { call.fail("seek failed"); return; }
        s.call.send("position", String.valueOf(target), String.valueOf(s.durationMs()));
        call.reply();
    }

    public static void stop(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        s.stopFromCommand();
        call.reply();
    }

    // ---- Recording ------------------------------------------------------------------------------

    private static final class RecorderSession {
        final int id;
        final Call call;
        final MediaRecorder recorder;
        final File outFile;
        final long startUptimeMs;
        boolean finished;
        final Runnable meter = new Runnable() {
            @Override
            public void run() {
                if (finished) return;
                int amp = 0;
                try { amp = recorder.getMaxAmplitude(); } catch (IllegalStateException ignored) {}
                float linear = Math.max(0.0f, Math.min(1.0f, amp / 32767.0f));
                long elapsed = Math.max(0L, SystemClock.uptimeMillis() - startUptimeMs);
                call.send("level", String.format(Locale.ROOT, "%.3f", linear), String.valueOf(elapsed));
                main.postDelayed(this, 100);
            }
        };

        RecorderSession(int id, Call call, MediaRecorder recorder, File outFile, long startUptimeMs) {
            this.id = id;
            this.call = call;
            this.recorder = recorder;
            this.outFile = outFile;
            this.startUptimeMs = startUptimeMs;
        }

        void finishAndDeliver() {
            if (finished) return;
            finished = true;
            main.removeCallbacks(meter);
            recorders.remove(id);
            long elapsed = Math.max(0L, SystemClock.uptimeMillis() - startUptimeMs);
            boolean stoppedOk = true;
            try { recorder.stop(); } catch (RuntimeException e) { stoppedOk = false; }
            try { recorder.release(); } catch (Exception ignored) {}
            updateFocusIfIdle();

            final boolean ok = stoppedOk;
            call.inBackground(() -> {
                try {
                    if (!ok || !outFile.isFile() || outFile.length() == 0) {
                        call.fail("recording failed");
                        return;
                    }
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream((int) outFile.length());
                    try (FileInputStream in = new FileInputStream(outFile)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) >= 0) bytes.write(buf, 0, n);
                    }
                    call.reply(bytes.toByteArray(), "finished", String.valueOf(elapsed), "audio/mp4");
                } finally {
                    outFile.delete();
                }
            });
        }

        void cancel() {
            if (finished) return;
            finished = true;
            main.removeCallbacks(meter);
            recorders.remove(id);
            try { recorder.stop(); } catch (RuntimeException ignored) {}
            try { recorder.release(); } catch (Exception ignored) {}
            outFile.delete();
            updateFocusIfIdle();
        }
    }

    public static void record(Call call) {
        BloodActivity activity = BloodActivity.current();
        ensureInit(activity);
        if (!Permissions.granted(activity, "microphone")) { call.fail("permission denied"); return; }

        long parsedLimit = call.number(0);
        int limitSec = parsedLimit <= 0 ? 60 : (int) Math.min(3600L, parsedLimit);
        if (!requestFocus(true)) { call.fail("audio focus denied"); return; }

        File dir = new File(appContext.getCacheDir(), "blood-sound");
        dir.mkdirs();
        File outFile = new File(dir, "rec_" + UUID.randomUUID().toString().replace("-", "") + ".m4a");

        MediaRecorder rec = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(appContext) : new MediaRecorder();
        try {
            rec.setAudioSource(MediaRecorder.AudioSource.MIC);
            rec.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            rec.setAudioSamplingRate(44100);
            rec.setAudioChannels(1);
            rec.setAudioEncodingBitRate(64000);
            rec.setMaxDuration(limitSec * 1000);
            rec.setOutputFile(outFile.getAbsolutePath());
            rec.prepare();
            rec.start();
            try { rec.getMaxAmplitude(); } catch (Exception ignored) {} // Prime amplitude baseline.
        } catch (Exception e) {
            try { rec.release(); } catch (Exception ignored) {}
            outFile.delete();
            updateFocusIfIdle();
            call.fail("unavailable");
            return;
        }

        int id = ++nextId;
        RecorderSession session = new RecorderSession(id, call, rec, outFile, SystemClock.uptimeMillis());
        recorders.put(id, session);
        rec.setOnInfoListener((mr, what, extra) -> {
            if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) {
                main.post(session::finishAndDeliver);
            }
        });
        call.onCancel(() -> main.post(session::cancel));
        call.send("started", String.valueOf(id));
        main.postDelayed(session.meter, 100);
    }

    public static void recordStop(Call call) {
        RecorderSession s = recorders.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        s.finishAndDeliver();
        call.reply();
    }
}
