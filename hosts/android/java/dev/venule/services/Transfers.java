package dev.venule.services;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import dev.venule.Call;
import dev.venule.Hidden;
import dev.venule.VenuleActivity;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLConnection;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLException;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Streaming downloads (with resume) and uploads, foreground and background.
 * Background transfers run in {@link TransferJobService} using user-initiated data transfer jobs
 * on API 34+, expedited JobScheduler jobs on API 31-33, and standard JobScheduler jobs on API 28-30.
 * Wire formats: framework/core/transfers.blood.
 */
public final class Transfers {
    private static final long DEFAULT_MAX_DOWNLOAD = 268_435_456L;
    private static final long DEFAULT_MAX_BODY = 16_777_216L;
    private static final int MAX_PERSISTED_UPLOAD_RESPONSE = 65_536;
    private static final int JOB_ID_BASE = 10_000;
    private static final int MAX_TRIES = 5;
    private static final String EXTRA_TRANSFER_ID = "transfer_id";
    private static final String TRANSFER_CHANNEL = "venule_transfers";
    private static final int TRANSFER_NOTIF_BASE = 4200;

    /** Set once the app has asked to hear of transfers, which is what it is then started for. */
    private static final String WATCHED = "transfers";
    private static final Object bgLock = new Object();
    private static final List<Call> bgWatchers = new ArrayList<>();
    private static final Map<String, ActiveJob> activeJobs = new HashMap<>();
    private static final ExecutorService jobPool = Executors.newCachedThreadPool();

    private Transfers() {}

    private static boolean validTransferId(String id) {
        return Files.validName(id) && id.getBytes(StandardCharsets.UTF_8).length <= 120;
    }

    private static HttpURLConnection openHttp(String rawUrl, int timeoutMs) throws Exception {
        URL parsed = new URL(rawUrl);
        String scheme = parsed.getProtocol() == null ? "" : parsed.getProtocol().toLowerCase();
        if ((!"https".equals(scheme) && !"http".equals(scheme)) || parsed.getHost() == null || parsed.getHost().isEmpty()) {
            throw new MalformedURLException("bad-url");
        }
        URLConnection raw = parsed.openConnection();
        if (!(raw instanceof HttpURLConnection)) throw new MalformedURLException("bad-url");
        HttpURLConnection conn = (HttpURLConnection) raw;
        conn.setConnectTimeout(timeoutMs);
        conn.setReadTimeout(timeoutMs);
        conn.setUseCaches(false);
        return conn;
    }

    private static boolean validHttpUrl(String rawUrl) {
        try {
            URL parsed = new URL(rawUrl);
            String scheme = parsed.getProtocol() == null ? "" : parsed.getProtocol().toLowerCase();
            return ("https".equals(scheme) || "http".equals(scheme))
                && parsed.getHost() != null && !parsed.getHost().isEmpty();
        } catch (MalformedURLException e) {
            return false;
        }
    }

    private static String mapError(Exception e) {
        if (e instanceof SocketTimeoutException) return "timeout";
        if (e instanceof SSLException) return "tls";
        if (e instanceof MalformedURLException) return "bad-url";
        String msg = e.toString();
        if (e instanceof UnknownHostException || e instanceof SocketException
            || (msg != null && msg.contains("unexpected end of stream"))) {
            return "unreachable";
        }
        return "failed: " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName());
    }

    private static long parseContentRangeTotal(String header) {
        if (header == null) return -1;
        int slash = header.indexOf('/');
        if (slash < 0) return -1;
        String tail = header.substring(slash + 1).trim();
        if ("*".equals(tail)) return -1;
        try { return Long.parseLong(tail); } catch (NumberFormatException e) { return -1; }
    }

    private static String readSmallText(File file) {
        if (!file.isFile() || file.length() <= 0 || file.length() > 4096) return null;
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[(int) file.length()];
            int n = in.read(buf);
            return n > 0 ? new String(buf, 0, n, StandardCharsets.UTF_8).trim() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static void writeSmallText(File file, String text) {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }

    private static final Set<String> writing = new HashSet<>();

    /** Waits until no other download writes the stored file {@code name}. False if cancelled meanwhile. */
    private static boolean claim(String name, AtomicBoolean cancelled) {
        synchronized (writing) {
            while (!writing.add(name)) {
                if (cancelled.get()) return false;
                try { writing.wait(200); } catch (InterruptedException e) { return false; }
            }
            return true;
        }
    }

    private static void release(String name) {
        synchronized (writing) {
            writing.remove(name);
            writing.notifyAll();
        }
    }

    // ---- Foreground streaming transfers ---------------------------------------------------------

    public static void download(Call call) {
        call.answersSoon();
        String urlStr = call.arg(0);
        String name = call.arg(1);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        int timeoutMs = (int) (call.number(2) > 0 ? call.number(2) : 30_000L);
        long maxBytes = call.number(3) > 0 ? call.number(3) : DEFAULT_MAX_DOWNLOAD;
        Context app = VenuleActivity.context().getApplicationContext();

        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicReference<HttpURLConnection> active = new AtomicReference<>();
        call.onCancel(() -> {
            cancelled.set(true);
            HttpURLConnection c = active.getAndSet(null);
            if (c != null) c.disconnect();
        });

        call.inBackground(() -> {
            if (!claim(name, cancelled)) return;
            try {
                runDownload(call, app, urlStr, name, timeoutMs, maxBytes, cancelled, active, false);
            } finally {
                release(name);
            }
        });
    }

    private static void runDownload(
        Call call, Context app, String urlStr, String name, int timeoutMs, long maxBytes,
        AtomicBoolean cancelled, AtomicReference<HttpURLConnection> active, boolean retried416
    ) {
        File dir = Files.filesDir(app);
        File dest = new File(dir, name);
        File part = new File(dir, name + ".part");
        File meta = new File(dir, name + ".part.meta");

        HttpURLConnection conn = null;
        try {
            long existing = part.isFile() ? part.length() : 0L;
            if (existing > maxBytes || readSmallText(meta) == null) { // Without a validator it could be of another file.
                part.delete();
                meta.delete();
                existing = 0L;
            }
            conn = openHttp(urlStr, timeoutMs);
            active.set(conn);
            if (cancelled.get()) return;
            conn.setRequestMethod("GET");
            for (int i = 4; i + 1 < call.argCount(); i += 2) {
                conn.addRequestProperty(call.arg(i), call.arg(i + 1));
            }
            // Android would unpack a gzip answer, and count the rest of the file from the wrong place.
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (existing > 0) {
                conn.setRequestProperty("Range", "bytes=" + existing + "-");
                String validator = readSmallText(meta);
                if (validator != null && !validator.isEmpty()) conn.setRequestProperty("If-Range", validator);
            }

            int status = conn.getResponseCode();
            if (cancelled.get()) return;
            if (status == 416 && existing > 0 && !retried416) {
                conn.disconnect();
                active.set(null);
                part.delete();
                meta.delete();
                runDownload(call, app, urlStr, name, timeoutMs, maxBytes, cancelled, active, true);
                return;
            }
            if (status < 200 || status >= 300) {
                call.reply("done", String.valueOf(status), "0", name);
                return;
            }

            boolean resuming = (status == 206 && existing > 0);
            long contentLen = conn.getContentLengthLong();
            long total;
            if (resuming) {
                long fromRange = parseContentRangeTotal(conn.getHeaderField("Content-Range"));
                total = fromRange >= 0 ? fromRange : (contentLen >= 0 ? existing + contentLen : -1L);
            } else {
                existing = 0L;
                total = contentLen >= 0 ? contentLen : -1L;
            }
            if (total > 0 && total > maxBytes) {
                part.delete();
                meta.delete();
                call.fail("too-large");
                return;
            }

            String validator = conn.getHeaderField("ETag");
            if (validator == null || validator.isEmpty()) validator = conn.getHeaderField("Last-Modified");
            if (validator != null && !validator.isEmpty()) writeSmallText(meta, validator); else meta.delete();

            long received = existing;
            long lastProgress = SystemClock.uptimeMillis();
            if (resuming) call.send("progress", String.valueOf(received), String.valueOf(total));

            boolean tooLarge = false;
            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(part, resuming)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (cancelled.get()) return; // Keeps .part for resume.
                    if (received + n > maxBytes) {
                        tooLarge = true;
                        break;
                    }
                    out.write(buf, 0, n);
                    received += n;
                    long now = SystemClock.uptimeMillis();
                    if (now - lastProgress >= 100) {
                        lastProgress = now;
                        call.send("progress", String.valueOf(received), String.valueOf(total));
                    }
                }
                if (!tooLarge) out.getFD().sync();
            }
            if (tooLarge) {
                part.delete();
                meta.delete();
                call.fail("too-large");
                return;
            }
            if (cancelled.get()) return;
            if (!part.renameTo(dest)) { call.fail("could not finalize download"); return; }
            meta.delete();
            call.reply("done", String.valueOf(status), String.valueOf(received), name);
        } catch (Exception e) {
            if (!cancelled.get()) call.fail(mapError(e));
        } finally {
            active.set(null);
            if (conn != null) conn.disconnect();
        }
    }

    public static void upload(Call call) {
        call.answersSoon();
        String method = call.arg(0).isEmpty() ? "POST" : call.arg(0);
        String urlStr = call.arg(1);
        String name = call.arg(2);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        int timeoutMs = (int) (call.number(3) > 0 ? call.number(3) : 30_000L);
        long maxBody = call.number(4) > 0 ? call.number(4) : DEFAULT_MAX_BODY;
        Context app = VenuleActivity.context().getApplicationContext();

        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicReference<HttpURLConnection> active = new AtomicReference<>();
        call.onCancel(() -> {
            cancelled.set(true);
            HttpURLConnection c = active.getAndSet(null);
            if (c != null) c.disconnect();
        });

        call.inBackground(() -> {
            File file = Files.storedFile(app, name);
            if (file == null) { call.fail("missing"); return; }
            long total = file.length();
            HttpURLConnection conn = null;
            try {
                conn = openHttp(urlStr, timeoutMs);
                active.set(conn);
                if (cancelled.get()) return;
                conn.setRequestMethod(method);
                for (int i = 5; i + 1 < call.argCount(); i += 2) {
                    conn.addRequestProperty(call.arg(i), call.arg(i + 1));
                }
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(total);

                long sent = 0;
                long lastProgress = SystemClock.uptimeMillis();
                try (FileInputStream in = new FileInputStream(file); OutputStream out = conn.getOutputStream()) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelled.get()) return;
                        out.write(buf, 0, n);
                        sent += n;
                        long now = SystemClock.uptimeMillis();
                        if (now - lastProgress >= 100 || sent >= total) {
                            lastProgress = now;
                            call.send("progress", String.valueOf(sent), String.valueOf(total));
                        }
                    }
                    out.flush();
                }
                if (cancelled.get()) return;

                int status = conn.getResponseCode();
                InputStream resp = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                if (resp != null) {
                    try (InputStream in = resp) {
                        byte[] buf = new byte[65536];
                        long len = 0;
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (cancelled.get()) return;
                            len += n;
                            if (len > maxBody) { call.fail("too-large"); return; }
                            body.write(buf, 0, n);
                        }
                    }
                }
                ArrayList<String> values = new ArrayList<>();
                values.add("done");
                values.add(String.valueOf(status));
                for (int i = 0; i < 129; i++) {
                    String key = conn.getHeaderFieldKey(i);
                    String val = conn.getHeaderField(i);
                    if (key == null && val == null) { if (i > 0) break; else continue; }
                    if (key != null && val != null && !key.startsWith("X-Android-")) {
                        values.add(key);
                        values.add(val);
                    }
                }
                call.reply(body.toByteArray(), values.toArray(new String[0]));
            } catch (Exception e) {
                if (!cancelled.get()) call.fail(mapError(e));
            } finally {
                active.set(null);
                if (conn != null) conn.disconnect();
            }
        });
    }

    // ---- Background JobScheduler transfers ------------------------------------------------------

    private static final class ActiveJob {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicBoolean userCancelled = new AtomicBoolean(false);
        final AtomicReference<HttpURLConnection> conn = new AtomicReference<>();

        void abort(boolean byUser) {
            if (byUser) userCancelled.set(true);
            cancelled.set(true);
            HttpURLConnection c = conn.getAndSet(null);
            if (c != null) c.disconnect();
        }
    }

    private static File bgDir(Context app) {
        File dir = new File(app.getFilesDir(), "venule-bg-transfers");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private static File bgIndexFile(Context app) { return new File(bgDir(app), "index.json"); }

    private static File bgStagedUpload(Context app, String id) {
        File dir = new File(bgDir(app), "uploads");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, id + ".up");
    }

    private static File bgResponseFile(Context app, String id) {
        File dir = new File(bgDir(app), "responses");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, id + ".body");
    }

    private static JSONObject loadBgIndexLocked(Context app) {
        File file = bgIndexFile(app);
        if (!file.isFile() || file.length() == 0) return new JSONObject();
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
            return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private static void saveBgIndexLocked(Context app, JSONObject root) {
        File file = bgIndexFile(app);
        File tmp = new File(bgDir(app), "index.json.tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(root.toString().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        } catch (Exception ignored) {
            tmp.delete();
            return;
        }
        tmp.renameTo(file); // Replaces the old one in one step, so neither is missing if the app ends here.
    }

    private static int nextJobIdLocked(JSONObject root) {
        int next = root.optInt("_nextJobId", JOB_ID_BASE);
        if (next < JOB_ID_BASE || next > JOB_ID_BASE + 9000) next = JOB_ID_BASE;
        try { root.put("_nextJobId", next + 1); } catch (Exception ignored) {}
        return next;
    }

    private static JSONObject recordsObjLocked(JSONObject root) {
        JSONObject recs = root.optJSONObject("records");
        if (recs == null) {
            recs = new JSONObject();
            try { root.put("records", recs); } catch (Exception ignored) {}
        }
        return recs;
    }

    private static String checkTransferManifest(Context app) {
        PackageManager pm = app.getPackageManager();
        ServiceInfo info;
        try {
            info = pm.getServiceInfo(new ComponentName(app, TransferJobService.class), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return "manifest missing service dev.venule.services.Transfers$TransferJobService with android.permission.BIND_JOB_SERVICE";
        }
        if (!JobService.PERMISSION_BIND.equals(info.permission)) {
            return "manifest service dev.venule.services.Transfers$TransferJobService missing permission android.permission.BIND_JOB_SERVICE";
        }
        if (Build.VERSION.SDK_INT >= 34 &&
            app.checkSelfPermission(Manifest.permission.RUN_USER_INITIATED_JOBS) != PackageManager.PERMISSION_GRANTED) {
            return "manifest missing permission android.permission.RUN_USER_INITIATED_JOBS";
        }
        return null;
    }

    private static String[] eventValues(JSONObject rec) {
        String state = rec.optString("state", "failed");
        String id = rec.optString("id", "");
        String kind = rec.optString("kind", "download");
        String name = rec.optString("name", "");
        switch (state) {
            case "queued": return new String[] { "queued", id, kind, name };
            case "running":
                return new String[] {
                    "running", id, kind, name,
                    String.valueOf(rec.optLong("doneBytes", 0L)),
                    String.valueOf(rec.optLong("totalBytes", -1L)),
                };
            case "done":
                return new String[] {
                    "done", id, kind, name,
                    String.valueOf(rec.optInt("status", 200)),
                    String.valueOf(rec.optLong("bytes", 0L)),
                };
            case "cancelled": return new String[] { "cancelled", id, kind, name };
            default: return new String[] { "failed", id, kind, name, rec.optString("error", "failed") };
        }
    }

    private static byte[] readResponseBody(Context app, JSONObject rec) {
        if (!"done".equals(rec.optString("state")) || !"upload".equals(rec.optString("kind"))) return null;
        File f = bgResponseFile(app, rec.optString("id", ""));
        if (!f.isFile() || f.length() <= 0 || f.length() > MAX_PERSISTED_UPLOAD_RESPONSE) return null;
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream((int) f.length());
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
            return out.toByteArray();
        } catch (Exception e) {
            return null;
        }
    }

    private static void notifyWatchersLocked(Context app, JSONObject rec) {
        if (bgWatchers.isEmpty()) return;
        String[] values = eventValues(rec);
        byte[] body = readResponseBody(app, rec);
        for (Call watcher : new ArrayList<>(bgWatchers)) {
            watcher.send(body, values);
        }
    }

    /** Marks active records whose JobScheduler job vanished (e.g., after a user force-stop) as cancelled. */
    private static void reconcileMissingJobsLocked(Context app, JSONObject root) {
        JobScheduler scheduler = app.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JSONObject recs = recordsObjLocked(root);
        boolean changed = false;
        long now = System.currentTimeMillis();
        Iterator<String> it = recs.keys();
        while (it.hasNext()) {
            String tid = it.next();
            JSONObject rec = recs.optJSONObject(tid);
            if (rec == null) continue;
            String st = rec.optString("state");
            if (!"queued".equals(st) && !"running".equals(st)) continue;
            if (activeJobs.containsKey(tid)) continue;
            int jobId = rec.optInt("jobId", -1);
            long createdAt = rec.optLong("createdAt", 0L);
            if (jobId >= 0 && scheduler.getPendingJob(jobId) == null && now - createdAt > 2000L) {
                try {
                    rec.put("state", "failed");
                    rec.put("error", "cancelled");
                } catch (Exception ignored) {}
                bgStagedUpload(app, tid).delete();
                changed = true;
            }
        }
        if (changed) saveBgIndexLocked(app, root);
    }

    private static int scheduleTransferJob(Context app, int jobId, String tid, boolean wifiOnly, long estDown, long estUp) {
        JobScheduler scheduler = app.getSystemService(JobScheduler.class);
        if (scheduler == null) return JobScheduler.RESULT_FAILURE;
        PersistableBundle extras = new PersistableBundle();
        extras.putString(EXTRA_TRANSFER_ID, tid);
        JobInfo.Builder b = new JobInfo.Builder(jobId, new ComponentName(app, TransferJobService.class))
            .setRequiredNetworkType(wifiOnly ? JobInfo.NETWORK_TYPE_UNMETERED : JobInfo.NETWORK_TYPE_ANY)
            .setEstimatedNetworkBytes(Math.max(1L, estDown), Math.max(1L, estUp))
            .setExtras(extras);
        if (Build.VERSION.SDK_INT >= 34) {
            b.setUserInitiated(true);
        } else if (Build.VERSION.SDK_INT >= 31) {
            b.setExpedited(true);
        } else {
            b.setBackoffCriteria(10_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL);
        }
        return scheduler.schedule(b.build());
    }

    public static void bgDownload(Call call) {
        call.answersSoon();
        String tid = call.arg(0);
        if (!validTransferId(tid)) { call.fail("invalid transfer id"); return; }
        String urlStr = call.arg(1);
        if (!validHttpUrl(urlStr)) { call.fail("bad-url"); return; }
        String name = call.arg(2);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        long maxBytes = call.number(3) > 0 ? call.number(3) : DEFAULT_MAX_DOWNLOAD;
        boolean wifiOnly = "true".equals(call.arg(4));
        String title = call.arg(5).isEmpty() ? ("Downloading " + name) : call.arg(5);

        Context app = VenuleActivity.context().getApplicationContext();
        String missing = checkTransferManifest(app);
        if (missing != null) { call.fail(missing); return; }

        JSONArray headers = new JSONArray();
        for (int i = 6; i + 1 < call.argCount(); i += 2) {
            headers.put(call.arg(i));
            headers.put(call.arg(i + 1));
        }

        call.inBackground(() -> {
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                reconcileMissingJobsLocked(app, root);
                JSONObject recs = recordsObjLocked(root);
                JSONObject existing = recs.optJSONObject(tid);
                if (existing != null) {
                    String st = existing.optString("state");
                    if ("queued".equals(st) || "running".equals(st)) {
                        call.fail("already running");
                        return;
                    }
                }
                int jobId = nextJobIdLocked(root);
                JSONObject rec = new JSONObject();
                rec.put("id", tid);
                rec.put("kind", "download");
                rec.put("url", urlStr);
                rec.put("name", name);
                rec.put("title", title);
                rec.put("maxBytes", maxBytes);
                rec.put("wifiOnly", wifiOnly);
                rec.put("headers", headers);
                rec.put("jobId", jobId);
                rec.put("state", "queued");
                rec.put("doneBytes", 0L);
                rec.put("totalBytes", -1L);
                rec.put("createdAt", System.currentTimeMillis());
                recs.put(tid, rec);
                bgResponseFile(app, tid).delete();
                saveBgIndexLocked(app, root);

                int scheduled;
                try {
                    scheduled = scheduleTransferJob(app, jobId, tid, wifiOnly, 1_048_576L, 1024L);
                } catch (RuntimeException e) {
                    recs.remove(tid);
                    saveBgIndexLocked(app, root);
                    call.fail(e.getMessage() != null ? e.getMessage() : "failed to schedule transfer");
                    return;
                }
                if (scheduled != JobScheduler.RESULT_SUCCESS) {
                    recs.remove(tid);
                    saveBgIndexLocked(app, root);
                    call.fail("failed to schedule transfer");
                    return;
                }
                notifyWatchersLocked(app, rec);
                call.reply("queued", tid);
            }
        });
    }

    public static void bgUpload(Call call) {
        call.answersSoon();
        String tid = call.arg(0);
        if (!validTransferId(tid)) { call.fail("invalid transfer id"); return; }
        String method = call.arg(1).isEmpty() ? "POST" : call.arg(1);
        String urlStr = call.arg(2);
        if (!validHttpUrl(urlStr)) { call.fail("bad-url"); return; }
        String name = call.arg(3);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        long rawMax = call.number(4);
        int maxBody = (rawMax <= 0 || rawMax > MAX_PERSISTED_UPLOAD_RESPONSE)
            ? MAX_PERSISTED_UPLOAD_RESPONSE : (int) rawMax;
        boolean wifiOnly = "true".equals(call.arg(5));
        String title = call.arg(6).isEmpty() ? ("Uploading " + name) : call.arg(6);

        Context app = VenuleActivity.context().getApplicationContext();
        String missing = checkTransferManifest(app);
        if (missing != null) { call.fail(missing); return; }

        JSONArray headers = new JSONArray();
        for (int i = 7; i + 1 < call.argCount(); i += 2) {
            headers.put(call.arg(i));
            headers.put(call.arg(i + 1));
        }

        call.inBackground(() -> {
            File src = Files.storedFile(app, name);
            if (src == null) { call.fail("missing"); return; }
            // Before taking the lock: a video takes seconds to copy, and starting another transfer waits for it on the main thread.
            File copy = File.createTempFile("upload", null, app.getCacheDir());
            try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(copy)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
                out.getFD().sync();
            } catch (Exception e) {
                copy.delete();
                call.fail("could not stage upload");
                return;
            }
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                reconcileMissingJobsLocked(app, root);
                JSONObject recs = recordsObjLocked(root);
                JSONObject existing = recs.optJSONObject(tid);
                if (existing != null) {
                    String st = existing.optString("state");
                    if ("queued".equals(st) || "running".equals(st)) {
                        copy.delete();
                        call.fail("already running");
                        return;
                    }
                }
                File staged = bgStagedUpload(app, tid);
                if (!copy.renameTo(staged)) {
                    copy.delete();
                    call.fail("could not stage upload");
                    return;
                }
                long fileSize = staged.length();
                int jobId = nextJobIdLocked(root);
                JSONObject rec = new JSONObject();
                rec.put("id", tid);
                rec.put("kind", "upload");
                rec.put("method", method);
                rec.put("url", urlStr);
                rec.put("name", name);
                rec.put("title", title);
                rec.put("maxBody", maxBody);
                rec.put("wifiOnly", wifiOnly);
                rec.put("headers", headers);
                rec.put("jobId", jobId);
                rec.put("state", "queued");
                rec.put("doneBytes", 0L);
                rec.put("totalBytes", fileSize);
                rec.put("createdAt", System.currentTimeMillis());
                recs.put(tid, rec);
                bgResponseFile(app, tid).delete();
                saveBgIndexLocked(app, root);

                int scheduled;
                try {
                    scheduled = scheduleTransferJob(app, jobId, tid, wifiOnly, 4096L, Math.max(1L, fileSize));
                } catch (RuntimeException e) {
                    recs.remove(tid);
                    staged.delete();
                    saveBgIndexLocked(app, root);
                    call.fail(e.getMessage() != null ? e.getMessage() : "failed to schedule transfer");
                    return;
                }
                if (scheduled != JobScheduler.RESULT_SUCCESS) {
                    recs.remove(tid);
                    staged.delete();
                    saveBgIndexLocked(app, root);
                    call.fail("failed to schedule transfer");
                    return;
                }
                notifyWatchersLocked(app, rec);
                call.reply("queued", tid);
            }
        });
    }

    /** Whether the app has asked to hear of transfers, kept for when it isn't running. Background has its own in there. */
    private static SharedPreferences watched(Context app) { return app.getSharedPreferences("venule-watched", Context.MODE_PRIVATE); }

    public static void bgWatch(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            watched(app).edit().putBoolean(WATCHED, true).apply();
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                reconcileMissingJobsLocked(app, root);
                bgWatchers.add(call);
                call.onCancel(() -> {
                    synchronized (bgLock) { bgWatchers.remove(call); }
                });
                JSONObject recs = recordsObjLocked(root);
                List<String> keys = new ArrayList<>();
                Iterator<String> it = recs.keys();
                while (it.hasNext()) keys.add(it.next());
                Collections.sort(keys);
                for (String tid : keys) {
                    JSONObject rec = recs.optJSONObject(tid);
                    if (rec != null) call.send(readResponseBody(app, rec), eventValues(rec));
                }
            }
        });
    }

    public static void bgList(Call call) {
        call.answersSoon();
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                reconcileMissingJobsLocked(app, root);
                JSONObject recs = recordsObjLocked(root);
                List<String> keys = new ArrayList<>();
                Iterator<String> it = recs.keys();
                while (it.hasNext()) keys.add(it.next());
                Collections.sort(keys);
                ArrayList<String> out = new ArrayList<>();
                for (String tid : keys) {
                    JSONObject rec = recs.optJSONObject(tid);
                    if (rec == null) continue;
                    String st = rec.optString("state", "failed");
                    String kind = rec.optString("kind", "download");
                    String name = rec.optString("name", "");
                    String a = "";
                    String b = "";
                    if ("queued".equals(st)) {
                        a = "0"; b = "-1";
                    } else if ("running".equals(st)) {
                        a = String.valueOf(rec.optLong("doneBytes", 0L));
                        b = String.valueOf(rec.optLong("totalBytes", -1L));
                    } else if ("done".equals(st)) {
                        a = String.valueOf(rec.optInt("status", 200));
                        b = String.valueOf(rec.optLong("bytes", 0L));
                    } else if ("failed".equals(st)) {
                        a = rec.optString("error", "failed");
                    }
                    out.add(st); out.add(tid); out.add(kind); out.add(name); out.add(a); out.add(b);
                }
                call.reply(out.toArray(new String[0]));
            }
        });
    }

    public static void bgCancel(Call call) {
        call.answersSoon();
        String tid = call.arg(0);
        if (tid.isEmpty()) { call.fail("invalid transfer id"); return; }
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                JSONObject recs = recordsObjLocked(root);
                JSONObject rec = recs.optJSONObject(tid);
                if (rec == null) { call.fail("not found"); return; }
                String st = rec.optString("state");
                if (!"queued".equals(st) && !"running".equals(st)) {
                    call.reply();
                    return;
                }
                int jobId = rec.optInt("jobId", -1);
                try { rec.put("state", "cancelled"); } catch (Exception ignored) {}
                saveBgIndexLocked(app, root);
                ActiveJob active = activeJobs.get(tid);
                if (active != null) active.abort(true);
                JobScheduler scheduler = app.getSystemService(JobScheduler.class);
                if (scheduler != null && jobId >= 0) scheduler.cancel(jobId);
                bgStagedUpload(app, tid).delete();
                notifyWatchersLocked(app, rec);
                call.reply();
            }
        });
    }

    public static void bgClear(Call call) {
        call.answersSoon();
        String tid = call.arg(0);
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                JSONObject recs = recordsObjLocked(root);
                if (tid.isEmpty()) {
                    List<String> toRemove = new ArrayList<>();
                    Iterator<String> it = recs.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        JSONObject r = recs.optJSONObject(k);
                        String st = r != null ? r.optString("state") : "";
                        if (!"queued".equals(st) && !"running".equals(st)) toRemove.add(k);
                    }
                    for (String k : toRemove) {
                        recs.remove(k);
                        bgResponseFile(app, k).delete();
                    }
                    saveBgIndexLocked(app, root);
                    call.reply();
                    return;
                }
                JSONObject rec = recs.optJSONObject(tid);
                if (rec == null) { call.fail("not found"); return; }
                String st = rec.optString("state");
                if ("queued".equals(st) || "running".equals(st)) {
                    call.fail("transfer still active");
                    return;
                }
                recs.remove(tid);
                bgResponseFile(app, tid).delete();
                saveBgIndexLocked(app, root);
                call.reply();
            }
        });
    }

    /** JobService executing background downloads and uploads while the app is closed or backgrounded. */
    public static final class TransferJobService extends JobService {
        @Override
        public boolean onStartJob(JobParameters params) {
            String tid = params.getExtras().getString(EXTRA_TRANSFER_ID);
            if (tid == null || tid.isEmpty()) return false;
            Context app = getApplicationContext();
            JSONObject snapshot;
            synchronized (bgLock) {
                JSONObject root = loadBgIndexLocked(app);
                JSONObject rec = recordsObjLocked(root).optJSONObject(tid);
                if (rec == null) return false;
                String st = rec.optString("state");
                if (!"queued".equals(st) && !"running".equals(st)) return false;
                try {
                    snapshot = new JSONObject(rec.toString());
                } catch (Exception e) {
                    return false;
                }
            }
            if (Build.VERSION.SDK_INT >= 34) {
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) {
                    NotificationChannel ch = new NotificationChannel(
                        TRANSFER_CHANNEL, "Background transfers", NotificationManager.IMPORTANCE_LOW);
                    ch.setShowBadge(false);
                    nm.createNotificationChannel(ch);
                }
                Intent launch = new Intent(this, VenuleActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                PendingIntent pi = PendingIntent.getActivity(this, 0, launch,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                int icon = getApplicationInfo().icon != 0 ? getApplicationInfo().icon : android.R.drawable.stat_sys_download;
                String title = snapshot.optString("title", "Transferring file");
                Notification notif = new Notification.Builder(this, TRANSFER_CHANNEL)
                    .setSmallIcon(icon)
                    .setContentTitle(title)
                    .setContentText(snapshot.optString("name", ""))
                    .setOngoing(true)
                    .setContentIntent(pi)
                    .build();
                int notifId = TRANSFER_NOTIF_BASE + (params.getJobId() % 500);
                setNotification(params, notifId, notif, JobService.JOB_END_NOTIFICATION_POLICY_REMOVE);
            }

            ActiveJob job = new ActiveJob();
            synchronized (bgLock) { activeJobs.put(tid, job); }
            jobPool.execute(() -> {
                boolean wantsReschedule = false;
                try {
                    if ("upload".equals(snapshot.optString("kind"))) {
                        wantsReschedule = executeBgUpload(app, tid, snapshot, job);
                    } else if (!claim(snapshot.optString("name"), job.cancelled)) {
                        wantsReschedule = !job.userCancelled.get();
                    } else {
                        try {
                            wantsReschedule = executeBgDownload(app, tid, snapshot, job, false);
                        } finally {
                            release(snapshot.optString("name"));
                        }
                    }
                } finally {
                    synchronized (bgLock) { activeJobs.remove(tid, job); } // Android may have started it again by now.
                    boolean again = wantsReschedule;
                    Runnable done = () -> jobFinished(params, again);
                    // The app is told what has finished, by now or when it asks for `bg_watch` as it opens.
                    boolean listens = !again && watched(app).getBoolean(WATCHED, false);
                    new Handler(Looper.getMainLooper()).post(() -> { if (!listens || !Hidden.run(app, done)) done.run(); });
                }
            });
            return true;
        }

        @Override
        public boolean onStopJob(JobParameters params) {
            String tid = params.getExtras().getString(EXTRA_TRANSFER_ID);
            if (tid == null) return false;
            ActiveJob job;
            synchronized (bgLock) { job = activeJobs.get(tid); }
            if (job == null) return false;
            boolean byUser = job.userCancelled.get();
            job.abort(false);
            return !byUser;
        }
    }

    private static void updateBgRecord(Context app, String tid, RecordMutator mutator, boolean persist) {
        synchronized (bgLock) {
            JSONObject root = loadBgIndexLocked(app);
            JSONObject rec = recordsObjLocked(root).optJSONObject(tid);
            if (rec == null || "cancelled".equals(rec.optString("state"))) return;
            try { mutator.apply(rec); } catch (Exception ignored) {}
            if (persist) saveBgIndexLocked(app, root);
            notifyWatchersLocked(app, rec);
        }
    }

    private interface RecordMutator { void apply(JSONObject rec) throws Exception; }

    private static boolean executeBgDownload(
        Context app, String tid, JSONObject cfg, ActiveJob job, boolean retried416
    ) {
        String urlStr = cfg.optString("url");
        String name = cfg.optString("name");
        long maxBytes = cfg.optLong("maxBytes", DEFAULT_MAX_DOWNLOAD);
        JSONArray headers = cfg.optJSONArray("headers");
        File dir = Files.filesDir(app);
        File dest = new File(dir, name);
        File part = new File(dir, name + ".part");
        File meta = new File(dir, name + ".part.meta");

        HttpURLConnection conn = null;
        try {
            long existing = part.isFile() ? part.length() : 0L;
            if (existing > maxBytes || readSmallText(meta) == null) { part.delete(); meta.delete(); existing = 0L; }
            conn = openHttp(urlStr, 60_000);
            job.conn.set(conn);
            if (job.cancelled.get()) return !job.userCancelled.get();
            conn.setRequestMethod("GET");
            if (headers != null) {
                for (int i = 0; i + 1 < headers.length(); i += 2) {
                    conn.addRequestProperty(headers.optString(i), headers.optString(i + 1));
                }
            }
            // Android would unpack a gzip answer, and count the rest of the file from the wrong place.
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (existing > 0) {
                conn.setRequestProperty("Range", "bytes=" + existing + "-");
                String validator = readSmallText(meta);
                if (validator != null && !validator.isEmpty()) conn.setRequestProperty("If-Range", validator);
            }

            int status = conn.getResponseCode();
            if (job.cancelled.get()) return !job.userCancelled.get();
            if (status == 416 && existing > 0 && !retried416) {
                conn.disconnect();
                job.conn.set(null);
                part.delete();
                meta.delete();
                return executeBgDownload(app, tid, cfg, job, true);
            }
            if (status < 200 || status >= 300) {
                int finalStatus = status;
                updateBgRecord(app, tid, r -> {
                    r.put("state", "done");
                    r.put("status", finalStatus);
                    r.put("bytes", 0L);
                }, true);
                return false;
            }

            boolean resuming = (status == 206 && existing > 0);
            long contentLen = conn.getContentLengthLong();
            long total;
            if (resuming) {
                long fromRange = parseContentRangeTotal(conn.getHeaderField("Content-Range"));
                total = fromRange >= 0 ? fromRange : (contentLen >= 0 ? existing + contentLen : -1L);
            } else {
                existing = 0L;
                total = contentLen >= 0 ? contentLen : -1L;
            }
            if (total > 0 && total > maxBytes) {
                part.delete();
                meta.delete();
                updateBgRecord(app, tid, r -> {
                    r.put("state", "failed");
                    r.put("error", "too-large");
                }, true);
                return false;
            }
            String validator = conn.getHeaderField("ETag");
            if (validator == null || validator.isEmpty()) validator = conn.getHeaderField("Last-Modified");
            if (validator != null && !validator.isEmpty()) writeSmallText(meta, validator); else meta.delete();

            long received = existing;
            final long finalTotal = total;
            final long startReceived = received;
            updateBgRecord(app, tid, r -> {
                r.put("state", "running");
                r.put("doneBytes", startReceived);
                r.put("totalBytes", finalTotal);
            }, true);

            long lastProgress = SystemClock.uptimeMillis();
            boolean tooLarge = false;
            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(part, resuming)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (job.cancelled.get()) return !job.userCancelled.get();
                    if (received + n > maxBytes) { tooLarge = true; break; }
                    out.write(buf, 0, n);
                    received += n;
                    long now = SystemClock.uptimeMillis();
                    if (now - lastProgress >= 250) {
                        lastProgress = now;
                        long snap = received;
                        updateBgRecord(app, tid, r -> {
                            r.put("state", "running");
                            r.put("doneBytes", snap);
                            r.put("totalBytes", finalTotal);
                        }, false);
                    }
                }
                if (!tooLarge) out.getFD().sync();
            }
            if (tooLarge) {
                part.delete();
                meta.delete();
                updateBgRecord(app, tid, r -> {
                    r.put("state", "failed");
                    r.put("error", "too-large");
                }, true);
                return false;
            }
            if (job.cancelled.get()) return !job.userCancelled.get();
            if (!part.renameTo(dest)) {
                updateBgRecord(app, tid, r -> {
                    r.put("state", "failed");
                    r.put("error", "could not finalize download");
                }, true);
                return false;
            }
            meta.delete();
            int finalStatus = status;
            long finalBytes = received;
            updateBgRecord(app, tid, r -> {
                r.put("state", "done");
                r.put("status", finalStatus);
                r.put("bytes", finalBytes);
                r.put("doneBytes", finalBytes);
                r.put("totalBytes", finalBytes);
            }, true);
            return false;
        } catch (Exception e) {
            if (job.cancelled.get()) return !job.userCancelled.get();
            String err = mapError(e);
            if (("unreachable".equals(err) || "timeout".equals(err)) && triesAgain(app, tid)) return true;
            updateBgRecord(app, tid, r -> {
                r.put("state", "failed");
                r.put("error", err);
            }, true);
            return false;
        } finally {
            job.conn.set(null);
            if (conn != null) conn.disconnect();
        }
    }

    /** Leaving Wi-Fi breaks a download off. Its job goes on once there is a network, but not forever without getting further. */
    private static boolean triesAgain(Context app, String tid) {
        boolean[] again = { false };
        updateBgRecord(app, tid, r -> {
            String name = r.optString("name");
            long had = new File(Files.filesDir(app), name + ".part").length();
            int tries = had > r.optLong("triedAt", 0L) ? 0 : r.optInt("tries", 0);
            again[0] = tries < MAX_TRIES;
            if (!again[0]) return;
            r.put("tries", tries + 1);
            r.put("triedAt", had);
            r.put("state", "queued");
        }, true);
        return again[0];
    }

    private static boolean executeBgUpload(Context app, String tid, JSONObject cfg, ActiveJob job) {
        String method = cfg.optString("method", "POST");
        String urlStr = cfg.optString("url");
        int maxBody = cfg.optInt("maxBody", MAX_PERSISTED_UPLOAD_RESPONSE);
        if (maxBody <= 0 || maxBody > MAX_PERSISTED_UPLOAD_RESPONSE) maxBody = MAX_PERSISTED_UPLOAD_RESPONSE;
        JSONArray headers = cfg.optJSONArray("headers");
        File staged = bgStagedUpload(app, tid);
        if (!staged.isFile()) {
            updateBgRecord(app, tid, r -> {
                r.put("state", "failed");
                r.put("error", "missing");
            }, true);
            return false;
        }
        long total = staged.length();
        HttpURLConnection conn = null;
        try {
            conn = openHttp(urlStr, 60_000);
            job.conn.set(conn);
            if (job.cancelled.get()) return !job.userCancelled.get();
            conn.setRequestMethod(method);
            if (headers != null) {
                for (int i = 0; i + 1 < headers.length(); i += 2) {
                    conn.addRequestProperty(headers.optString(i), headers.optString(i + 1));
                }
            }
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(total);

            updateBgRecord(app, tid, r -> {
                r.put("state", "running");
                r.put("doneBytes", 0L);
                r.put("totalBytes", total);
            }, true);

            long sent = 0L;
            long lastProgress = SystemClock.uptimeMillis();
            try (FileInputStream in = new FileInputStream(staged); OutputStream out = conn.getOutputStream()) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (job.cancelled.get()) return !job.userCancelled.get();
                    out.write(buf, 0, n);
                    sent += n;
                    long now = SystemClock.uptimeMillis();
                    if (now - lastProgress >= 250 || sent >= total) {
                        lastProgress = now;
                        long snap = sent;
                        updateBgRecord(app, tid, r -> {
                            r.put("state", "running");
                            r.put("doneBytes", snap);
                            r.put("totalBytes", total);
                        }, false);
                    }
                }
                out.flush();
            }
            if (job.cancelled.get()) return !job.userCancelled.get();

            int status = conn.getResponseCode();
            InputStream resp = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            if (resp != null) {
                try (InputStream in = resp) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (job.cancelled.get()) return !job.userCancelled.get();
                        int room = maxBody - body.size();
                        if (room > 0) body.write(buf, 0, Math.min(n, room));
                    }
                }
            }
            if (body.size() > 0) {
                try (FileOutputStream out = new FileOutputStream(bgResponseFile(app, tid))) {
                    out.write(body.toByteArray());
                } catch (Exception ignored) {}
            }
            staged.delete();
            long finalSent = sent;
            updateBgRecord(app, tid, r -> {
                r.put("state", "done");
                r.put("status", status);
                r.put("bytes", finalSent);
                r.put("doneBytes", finalSent);
                r.put("totalBytes", total);
            }, true);
            return false;
        } catch (Exception e) {
            if (job.cancelled.get()) return !job.userCancelled.get();
            staged.delete();
            String err = mapError(e);
            updateBgRecord(app, tid, r -> {
                r.put("state", "failed");
                r.put("error", err);
            }, true);
            return false;
        } finally {
            job.conn.set(null);
            if (conn != null) conn.disconnect();
        }
    }
}
