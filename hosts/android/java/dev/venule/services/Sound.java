package dev.venule.services;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import dev.venule.Call;
import dev.venule.Hidden;
import dev.venule.VenuleActivity;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/** Sound playback (foreground and background with MediaSession foreground service) and AAC/m4a recording. */
public final class Sound {
    private static final String MEDIA_CHANNEL = "venule_playback";
    private static final int MEDIA_NOTIFICATION_ID = 4102;
    private static final String ACTION_PLAY = "dev.venule.SOUND_PLAY";
    private static final String ACTION_PAUSE = "dev.venule.SOUND_PAUSE";
    private static final String ACTION_NEXT = "dev.venule.SOUND_NEXT";
    private static final String ACTION_PREV = "dev.venule.SOUND_PREV";
    private static final String ACTION_STOP = "dev.venule.SOUND_STOP";
    private static final String ACTION_SYNC = "dev.venule.SOUND_SYNC";

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final Map<Integer, PlayerSession> players = new HashMap<>();
    private static final Map<Integer, RecorderSession> recorders = new HashMap<>();
    private static final List<Call> eventWatchers = new ArrayList<>();
    private static int nextId;
    private static int focusBgId;

    private static Context appContext;
    private static AudioManager audioManager;
    private static AudioFocusRequest focusRequest;
    private static boolean noisyRegistered;
    private static boolean lifecycleRegistered;
    private static boolean duckedActive;
    private static PlaybackService activeService;
    /** Waits while the app, out of sight, picks the next track. Android would not let it start the service again. */
    private static Runnable letGo;

    private static final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                main.post(() -> {
                    boolean had = pauseAllPlayers(false, true);
                    updateMediaService();
                    if (had || activeBackgroundPlayer() != null) emitEvent("interruption", "unplugged");
                });
            }
        }
    };

    private static final VenuleActivity.Lifecycle backgroundListener = () -> main.post(() -> {
        pauseAllPlayers(false, false);
        for (RecorderSession r : new ArrayList<>(recorders.values())) r.finishAndDeliver();
    });

    private static final AudioManager.OnAudioFocusChangeListener focusListener = change -> main.post(() -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            boolean had = pauseAllPlayers(false, true);
            for (RecorderSession r : new ArrayList<>(recorders.values())) { had = true; r.finishAndDeliver(); }
            abandonFocus();
            updateMediaService();
            if (had || activeBackgroundPlayer() != null) emitEvent("interruption", "call");
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            boolean had = pauseAllPlayers(true, true);
            for (RecorderSession r : new ArrayList<>(recorders.values())) { had = true; r.finishAndDeliver(); }
            updateMediaService();
            if (had || activeBackgroundPlayer() != null) emitEvent("interruption", "call");
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            duckedActive = true;
            for (PlayerSession p : players.values()) p.setDucked(true);
            if (!players.isEmpty()) emitEvent("interruption", "ducked");
        } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
            boolean wasDucked = duckedActive;
            duckedActive = false;
            boolean resumedAny = false;
            for (PlayerSession p : players.values()) {
                p.setDucked(false);
                if (p.pausedByFocus) {
                    p.pausedByFocus = false;
                    p.resumeInternal();
                    resumedAny = true;
                }
            }
            updateMediaService();
            if (wasDucked) emitEvent("interruption", "unducked");
            if (resumedAny) emitEvent("interruption", "ended-resume");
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
            VenuleActivity.addLifecycle(backgroundListener);
        }
    }

    private static void emitEvent(String... values) {
        for (Call watcher : new ArrayList<>(eventWatchers)) {
            watcher.send(values);
        }
    }

    private static PlayerSession activeBackgroundPlayer() {
        PlayerSession focused = focusBgId != 0 ? players.get(focusBgId) : null;
        if (focused != null && focused.background && !focused.finished) return focused;
        PlayerSession best = null;
        for (PlayerSession p : players.values()) {
            if (!p.background || p.finished) continue;
            if (best == null || p.id > best.id) best = p;
        }
        focusBgId = best != null ? best.id : 0;
        return best;
    }

    private static void updateMediaService() {
        PlayerSession bg = activeBackgroundPlayer();
        if (bg == null && Hidden.offScreen() && activeService != null) {
            if (letGo != null) return;
            letGo = Sound::letGo;
            main.postDelayed(letGo, 10_000);
            return;
        }
        if (bg != null && letGo != null) {
            main.removeCallbacks(letGo);
            letGo = null;
        }
        if (bg != null) Hidden.keep("sound", bg.isPlaying()); else Hidden.release("sound");
        if (bg == null) {
            // Android ends an app that stops a service before it showed its notification. One still starting stops itself then.
            if (activeService != null) activeService.shutdown();
            return;
        }
        PlaybackService svc = activeService;
        if (svc != null) svc.syncFromPlayer(bg);
    }

    private static void letGo() {
        if (letGo != null) main.removeCallbacks(letGo);
        letGo = null;
        if (activeBackgroundPlayer() != null) return;
        if (activeService != null) activeService.shutdown();
        updateFocusIfIdle();
        Hidden.release("sound");
    }

    private static String checkBackgroundManifest(Context app) {
        PackageManager pm = app.getPackageManager();
        ServiceInfo info;
        try {
            info = pm.getServiceInfo(new ComponentName(app, PlaybackService.class), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return "manifest missing service dev.venule.services.Sound$PlaybackService";
        }
        if (app.checkSelfPermission(Manifest.permission.FOREGROUND_SERVICE) != PackageManager.PERMISSION_GRANTED) {
            return "manifest missing permission android.permission.FOREGROUND_SERVICE";
        }
        if (Build.VERSION.SDK_INT >= 34) {
            if (app.checkSelfPermission(Manifest.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK)
                != PackageManager.PERMISSION_GRANTED) {
                return "manifest missing permission android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK";
            }
            if ((info.getForegroundServiceType() & ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) == 0) {
                return "manifest service dev.venule.services.Sound$PlaybackService missing foregroundServiceType mediaPlayback";
            }
        }
        return null;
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
        if (players.isEmpty() && recorders.isEmpty() && letGo == null) abandonFocus();
    }

    private static boolean pauseAllPlayers(boolean byFocus, boolean includeBackground) {
        boolean pausedAny = false;
        for (PlayerSession p : new ArrayList<>(players.values())) {
            if (!includeBackground && p.background) continue;
            if (p.isPlaying()) {
                p.pauseInternal(byFocus);
                pausedAny = true;
            }
        }
        return pausedAny;
    }

    private static void handleRemotePlay() {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null) return;
        if (!p.isPlaying() && requestFocus(false)) {
            p.pausedByFocus = false;
            p.resumeInternal();
        }
        updateMediaService();
        emitEvent("command", "play");
    }

    private static void handleRemotePause() {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null) return;
        if (p.isPlaying()) p.pauseInternal(false);
        updateMediaService();
        emitEvent("command", "pause");
    }

    private static void handleRemoteStop() {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null) return;
        p.stopFromCommand();
        letGo(); // Whoever stops it wants no other.
        emitEvent("command", "stop");
    }

    private static void handleRemoteNext() {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null || !p.canNext) return;
        emitEvent("command", "next");
    }

    private static void handleRemotePrevious() {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null || !p.canPrevious) return;
        emitEvent("command", "previous");
    }

    private static void handleRemoteSeek(long posMs) {
        PlayerSession p = activeBackgroundPlayer();
        if (p == null) return;
        long target = Math.max(0L, Math.min(posMs, p.durationMs()));
        try { p.player.seekTo((int) target); } catch (IllegalStateException ignored) {}
        p.call.send("position", String.valueOf(target), String.valueOf(p.durationMs()));
        updateMediaService();
        emitEvent("command", "seek", String.valueOf(target));
    }

    private static void stopAllBackgroundPlayers() {
        for (PlayerSession p : new ArrayList<>(players.values())) {
            if (p.background) p.stopFromCommand();
        }
        letGo();
        Hidden.end();
    }

    // ---- Playback -------------------------------------------------------------------------------

    private static final class PlayerSession {
        final int id;
        final Call call;
        final MediaPlayer player;
        final File tempFile;
        final float volume;
        final boolean background;
        String title;
        String artist;
        String album;
        boolean canNext;
        boolean canPrevious;
        Bitmap artwork;
        boolean pausedByFocus;
        boolean finished;
        final Runnable ticker = new Runnable() {
            @Override
            public void run() {
                if (finished || !isPlaying()) return;
                if (Hidden.offScreen()) { main.postDelayed(this, 1000); return; } // Nobody sees it move.
                call.send("position", String.valueOf(positionMs()), String.valueOf(durationMs()));
                main.postDelayed(this, 250);
            }
        };

        PlayerSession(int id, Call call, MediaPlayer player, File tempFile, float volume, boolean background) {
            this.id = id;
            this.call = call;
            this.player = player;
            this.tempFile = tempFile;
            this.volume = volume;
            this.background = background;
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
            if (background) updateMediaService();
        }

        void resumeInternal() {
            if (finished) return;
            try {
                player.start();
                main.removeCallbacks(ticker);
                main.postDelayed(ticker, 250);
                call.send("resumed", String.valueOf(positionMs()), String.valueOf(durationMs()));
                if (background) updateMediaService();
            } catch (IllegalStateException ignored) {}
        }

        void release() {
            main.removeCallbacks(ticker);
            players.remove(id);
            try { player.stop(); } catch (IllegalStateException ignored) {}
            try { player.release(); } catch (Exception ignored) {}
            if (tempFile != null) tempFile.delete();
            if (background) {
                if (focusBgId == id) focusBgId = 0;
                updateMediaService();
            }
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

    private static void startPlay(
        Call call, String name, byte[] audioBytes, boolean loop, float volume,
        boolean background, String title, String artist, String album,
        boolean canNext, boolean canPrevious, byte[] artworkBytes
    ) {
        if (name.isEmpty() && audioBytes.length == 0) { call.fail("missing audio"); return; }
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
                File dir = new File(appContext.getCacheDir(), "venule-sound");
                dir.mkdirs();
                temp = new File(dir, "play_" + UUID.randomUUID().toString().replace("-", "") + ".tmp");
                try (FileOutputStream out = new FileOutputStream(temp)) {
                    out.write(audioBytes);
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
            final Bitmap art = (background && artworkBytes != null && artworkBytes.length > 0)
                ? BitmapFactory.decodeByteArray(artworkBytes, 0, artworkBytes.length) : null;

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
                PlayerSession session = new PlayerSession(id, call, mp, tempFile, volume, background);
                session.title = title;
                session.artist = artist;
                session.album = album;
                session.canNext = canNext;
                session.canPrevious = canPrevious;
                session.artwork = art;
                players.put(id, session);
                if (background) {
                    focusBgId = id;
                    try {
                        if (activeService == null) {
                            appContext.startForegroundService(new Intent(appContext, PlaybackService.class).setAction(ACTION_SYNC));
                        }
                    } catch (SecurityException e) {
                        session.stopFromCancel();
                        call.fail("permission denied");
                        return;
                    } catch (IllegalStateException e) {
                        session.stopFromCancel();
                        call.fail("background start not allowed");
                        return;
                    }
                }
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
                if (background) updateMediaService();
                call.send("started", String.valueOf(id), String.valueOf(session.durationMs()));
                main.postDelayed(session.ticker, 250);
            });
        });
    }

    public static void play(Call call) {
        Context activity = VenuleActivity.context();
        ensureInit(activity);
        String name = call.arg(0);
        boolean loop = "true".equals(call.arg(1));
        float parsedVol = 1.0f;
        if (!call.arg(2).isEmpty()) {
            try { parsedVol = Float.parseFloat(call.arg(2)); } catch (NumberFormatException ignored) {}
        }
        float volume = Math.max(0.0f, Math.min(1.0f, parsedVol));
        startPlay(call, name, call.body, loop, volume, false, "", "", "", false, false, null);
    }

    public static void playBackground(Call call) {
        call.answersSoon(false);
        Context activity = VenuleActivity.context();
        ensureInit(activity);
        String missing = checkBackgroundManifest(appContext);
        if (missing != null) { call.fail(missing); return; }

        String name = call.arg(0);
        boolean loop = "true".equals(call.arg(1));
        float parsedVol = 1.0f;
        if (!call.arg(2).isEmpty()) {
            try { parsedVol = Float.parseFloat(call.arg(2)); } catch (NumberFormatException ignored) {}
        }
        float volume = Math.max(0.0f, Math.min(1.0f, parsedVol));
        String title = call.arg(3);
        String artist = call.arg(4);
        String album = call.arg(5);
        boolean canNext = "true".equals(call.arg(6));
        boolean canPrev = "true".equals(call.arg(7));
        long artLen = call.number(8);
        if (artLen < 0 || artLen > call.body.length) { call.fail("malformed audio payload"); return; }

        int audioLen = call.body.length - (int) artLen;
        byte[] audioBytes = name.isEmpty() ? Arrays.copyOfRange(call.body, 0, audioLen) : new byte[0];
        byte[] artBytes = artLen > 0 ? Arrays.copyOfRange(call.body, audioLen, call.body.length) : null;
        startPlay(call, name, audioBytes, loop, volume, true, title, artist, album, canNext, canPrev, artBytes);
    }

    public static void nowPlaying(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        if (!s.background) { call.fail("not background sound"); return; }
        String title = call.arg(1);
        String artist = call.arg(2);
        String album = call.arg(3);
        boolean canNext = "true".equals(call.arg(4));
        boolean canPrev = "true".equals(call.arg(5));
        byte[] artBytes = call.body;
        call.inBackground(() -> {
            Bitmap art = (artBytes != null && artBytes.length > 0)
                ? BitmapFactory.decodeByteArray(artBytes, 0, artBytes.length) : null;
            main.post(() -> {
                if (s.finished) { call.fail("not found"); return; }
                s.title = title;
                s.artist = artist;
                s.album = album;
                s.canNext = canNext;
                s.canPrevious = canPrev;
                s.artwork = art;
                focusBgId = s.id;
                updateMediaService();
                call.reply();
            });
        });
    }

    public static void watchEvents(Call call) {
        Context activity = VenuleActivity.context();
        ensureInit(activity);
        eventWatchers.add(call);
        call.onCancel(() -> main.post(() -> eventWatchers.remove(call)));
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
        if (s.background) updateMediaService();
        call.reply();
    }

    public static void stop(Call call) {
        PlayerSession s = players.get((int) call.number(0));
        if (s == null) { call.fail("not found"); return; }
        s.stopFromCommand();
        call.reply();
    }

    // ---- Background MediaSession foreground service ---------------------------------------------

    public static final class PlaybackService extends Service {
        private MediaSession mediaSession;

        @Override
        public void onCreate() {
            super.onCreate();
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(MEDIA_CHANNEL, Languages.word("media", "Media playback"), NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
            mediaSession = new MediaSession(this, "VenulePlayback");
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override public void onPlay() { main.post(Sound::handleRemotePlay); }
                @Override public void onPause() { main.post(Sound::handleRemotePause); }
                @Override public void onStop() { main.post(Sound::handleRemoteStop); }
                @Override public void onSkipToNext() { main.post(Sound::handleRemoteNext); }
                @Override public void onSkipToPrevious() { main.post(Sound::handleRemotePrevious); }
                @Override public void onSeekTo(long pos) { main.post(() -> handleRemoteSeek(pos)); }
            }, main);
            mediaSession.setActive(true);
        }

        @Override
        public int onStartCommand(Intent intent, int flags, int startId) {
            String action = intent != null ? intent.getAction() : null;
            if (ACTION_PLAY.equals(action)) main.post(Sound::handleRemotePlay);
            else if (ACTION_PAUSE.equals(action)) main.post(Sound::handleRemotePause);
            else if (ACTION_NEXT.equals(action)) main.post(Sound::handleRemoteNext);
            else if (ACTION_PREV.equals(action)) main.post(Sound::handleRemotePrevious);
            else if (ACTION_STOP.equals(action)) main.post(Sound::handleRemoteStop);

            PlayerSession bg = activeBackgroundPlayer();
            Notification notif = buildNotification(bg);
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(MEDIA_NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(MEDIA_NOTIFICATION_ID, notif);
            }
            activeService = this;
            if (bg != null) syncMediaSession(bg);
            else if (letGo == null) shutdown();
            return START_NOT_STICKY;
        }

        void syncFromPlayer(PlayerSession p) {
            if (p == null || p.finished) { shutdown(); return; }
            syncMediaSession(p);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(MEDIA_NOTIFICATION_ID, buildNotification(p));
        }

        private void syncMediaSession(PlayerSession p) {
            if (mediaSession == null) return;
            MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, p.title != null && !p.title.isEmpty() ? p.title : Languages.word("audio", "Audio"))
                .putLong(MediaMetadata.METADATA_KEY_DURATION, p.durationMs());
            if (p.artist != null && !p.artist.isEmpty()) meta.putString(MediaMetadata.METADATA_KEY_ARTIST, p.artist);
            if (p.album != null && !p.album.isEmpty()) meta.putString(MediaMetadata.METADATA_KEY_ALBUM, p.album);
            if (p.artwork != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, p.artwork);
            mediaSession.setMetadata(meta.build());

            boolean playing = p.isPlaying();
            long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP | PlaybackState.ACTION_SEEK_TO;
            if (p.canNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
            if (p.canPrevious) actions |= PlaybackState.ACTION_SKIP_TO_PREVIOUS;
            PlaybackState state = new PlaybackState.Builder()
                .setActions(actions)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                    p.positionMs(), playing ? 1.0f : 0.0f)
                .build();
            mediaSession.setPlaybackState(state);
        }

        private PendingIntent serviceIntent(String action, int reqCode) {
            Intent i = new Intent(this, PlaybackService.class).setAction(action);
            return PendingIntent.getService(this, reqCode, i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }

        private Notification buildNotification(PlayerSession p) {
            boolean playing = p != null && p.isPlaying();
            String title = (p != null && p.title != null && !p.title.isEmpty()) ? p.title : Languages.word("audio", "Audio");
            String artist = (p != null && p.artist != null) ? p.artist : "";

            Intent launch = new Intent(this, VenuleActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent openApp = PendingIntent.getActivity(this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            int smallIcon = getApplicationInfo().icon != 0 ? getApplicationInfo().icon : android.R.drawable.ic_media_play;

            Notification.Builder b = new Notification.Builder(this, MEDIA_CHANNEL)
                .setSmallIcon(smallIcon)
                .setContentTitle(title)
                .setContentText(artist)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(playing)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setContentIntent(openApp)
                .setDeleteIntent(serviceIntent(ACTION_STOP, 5));
            if (p != null && p.artwork != null) b.setLargeIcon(p.artwork);

            int actionCount = 0;
            ArrayList<Integer> compact = new ArrayList<>();
            if (p != null && p.canPrevious) {
                b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_media_previous),
                    Languages.word("previous", "Previous"), serviceIntent(ACTION_PREV, 1)).build());
                compact.add(actionCount++);
            }
            if (playing) {
                b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_media_pause),
                    Languages.word("pause", "Pause"), serviceIntent(ACTION_PAUSE, 2)).build());
            } else {
                b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_media_play),
                    Languages.word("play", "Play"), serviceIntent(ACTION_PLAY, 3)).build());
            }
            compact.add(actionCount++);
            if (p != null && p.canNext) {
                b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_media_next),
                    Languages.word("next", "Next"), serviceIntent(ACTION_NEXT, 4)).build());
                compact.add(actionCount++);
            }

            Notification.MediaStyle style = new Notification.MediaStyle();
            if (mediaSession != null) style.setMediaSession(mediaSession.getSessionToken());
            int[] compactIdx = new int[compact.size()];
            for (int i = 0; i < compact.size(); i++) compactIdx[i] = compact.get(i);
            style.setShowActionsInCompactView(compactIdx);
            b.setStyle(style);
            return b.build();
        }

        void shutdown() {
            if (activeService == this) activeService = null;
            if (mediaSession != null) {
                try { mediaSession.setActive(false); } catch (Exception ignored) {}
                try { mediaSession.release(); } catch (Exception ignored) {}
                mediaSession = null;
            }
            try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
            stopSelf();
        }

        @Override
        public void onTaskRemoved(Intent rootIntent) {
            Sound.stopAllBackgroundPlayers();
            super.onTaskRemoved(rootIntent);
        }

        @Override
        public void onDestroy() {
            if (activeService == this) activeService = null;
            if (mediaSession != null) {
                try { mediaSession.setActive(false); } catch (Exception ignored) {}
                try { mediaSession.release(); } catch (Exception ignored) {}
                mediaSession = null;
            }
            super.onDestroy();
        }

        @Override
        public IBinder onBind(Intent intent) { return null; }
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
        Context activity = VenuleActivity.context();
        ensureInit(activity);
        if (!Permissions.granted(activity, "microphone")) { call.fail("permission denied"); return; }

        long parsedLimit = call.number(0);
        int limitSec = parsedLimit <= 0 ? 60 : (int) Math.min(3600L, parsedLimit);
        if (!requestFocus(true)) { call.fail("audio focus denied"); return; }

        File dir = new File(appContext.getCacheDir(), "venule-sound");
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
