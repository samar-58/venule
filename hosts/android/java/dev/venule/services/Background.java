package dev.venule.services;

import android.Manifest;
import android.app.ActivityManager;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import dev.venule.Call;
import dev.venule.Hidden;
import dev.venule.VenuleActivity;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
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
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLException;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Periodic background HTTP refresh using Android {@link JobScheduler}.
 * Wire formats: framework/core/background.blood.
 */
public final class Background {
    private static final int MIN_REFRESH_MINUTES = 15;
    private static final int DEFAULT_MAX_BYTES = 1_048_576;
    private static final int HARD_MAX_BYTES = 4_194_304;
    private static final int JOB_ID_BASE = 20_000;
    private static final String EXTRA_TASK_ID = "task_id";

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final Object lock = new Object();
    private static final Map<String, ActiveRefresh> activeRefreshes = new HashMap<>();
    private static final ExecutorService pool = Executors.newCachedThreadPool();
    private static final List<Call> watchers = new ArrayList<>();
    /** Set once the app has asked to hear of refreshes, which is what it is then started for. */
    private static final String WATCHED = "refreshes";

    private Background() {}

    private static final class ActiveRefresh {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicReference<HttpURLConnection> conn = new AtomicReference<>();

        void abort() {
            cancelled.set(true);
            HttpURLConnection c = conn.getAndSet(null);
            if (c != null) c.disconnect();
        }
    }

    private static boolean validId(String id) {
        return Files.validName(id) && id.getBytes(StandardCharsets.UTF_8).length <= 120;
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
        return e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
    }

    private static File rootDir(Context app) {
        File dir = new File(app.getFilesDir(), "venule-bg-refresh");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private static File tasksFile(Context app) { return new File(rootDir(app), "tasks.json"); }

    private static File resultsDir(Context app) {
        File dir = new File(rootDir(app), "results");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private static File resultMetaFile(Context app, String id) { return new File(resultsDir(app), id + ".json"); }
    private static File resultBodyFile(Context app, String id) { return new File(resultsDir(app), id + ".body"); }

    private static JSONObject readJsonFile(File file) {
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

    private static void writeAtomicBytes(File target, byte[] bytes) {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(bytes);
            out.getFD().sync();
        } catch (Exception e) {
            tmp.delete();
            return;
        }
        tmp.renameTo(target); // Replaces the old one in one step, so neither is missing if the app ends here.
    }

    private static JSONObject tasksObj(JSONObject root) {
        JSONObject tasks = root.optJSONObject("tasks");
        if (tasks == null) {
            tasks = new JSONObject();
            try { root.put("tasks", tasks); } catch (Exception ignored) {}
        }
        return tasks;
    }

    private static int allocateJobId(JSONObject root) {
        int next = root.optInt("_nextJobId", JOB_ID_BASE);
        if (next < JOB_ID_BASE || next > JOB_ID_BASE + 9000) next = JOB_ID_BASE;
        try { root.put("_nextJobId", next + 1); } catch (Exception ignored) {}
        return next;
    }

    private static String checkManifest(Context app) {
        PackageManager pm = app.getPackageManager();
        ServiceInfo info;
        try {
            info = pm.getServiceInfo(new ComponentName(app, RefreshJobService.class), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return "manifest missing service dev.venule.services.Background$RefreshJobService with android.permission.BIND_JOB_SERVICE";
        }
        if (!JobService.PERMISSION_BIND.equals(info.permission)) {
            return "manifest service dev.venule.services.Background$RefreshJobService missing permission android.permission.BIND_JOB_SERVICE";
        }
        return null;
    }

    public static void status(Call call) {
        call.answersSoon();
        Context app = VenuleActivity.context().getApplicationContext();
        if (checkManifest(app) != null) {
            call.reply("unavailable");
            return;
        }
        ActivityManager am = app.getSystemService(ActivityManager.class);
        if (am != null && am.isBackgroundRestricted()) {
            call.reply("denied");
            return;
        }
        call.reply("available");
    }

    public static void scheduleRefresh(Call call) {
        call.answersSoon();
        String id = call.arg(0);
        if (!validId(id)) { call.fail("invalid refresh id"); return; }
        String urlStr = call.arg(1);
        if (!validHttpUrl(urlStr)) { call.fail("bad-url"); return; }
        String method = call.arg(2).isEmpty() ? "GET" : call.arg(2);
        long rawMins = call.number(3);
        int minMins = (int) Math.max(MIN_REFRESH_MINUTES, JobInfo.getMinPeriodMillis() / 60_000L);
        int mins = rawMins < minMins ? minMins : (int) Math.min(10080L, rawMins);
        boolean wifiOnly = "true".equals(call.arg(4));
        boolean requiresCharging = "true".equals(call.arg(5));
        long rawMax = call.number(6);
        int maxBytes = rawMax <= 0 ? DEFAULT_MAX_BYTES : (int) Math.min(HARD_MAX_BYTES, rawMax);

        Context app = VenuleActivity.context().getApplicationContext();
        String missing = checkManifest(app);
        if (missing != null) { call.fail(missing); return; }

        JSONArray headers = new JSONArray();
        for (int i = 7; i + 1 < call.argCount(); i += 2) {
            headers.put(call.arg(i));
            headers.put(call.arg(i + 1));
        }

        call.inBackground(() -> {
            synchronized (lock) {
                JobScheduler scheduler = app.getSystemService(JobScheduler.class);
                if (scheduler == null) { call.fail("unavailable"); return; }

                JSONObject root = readJsonFile(tasksFile(app));
                JSONObject tasks = tasksObj(root);
                JSONObject prev = tasks.optJSONObject(id);
                int jobId = prev != null && prev.has("jobId") ? prev.optInt("jobId") : allocateJobId(root);

                PersistableBundle extras = new PersistableBundle();
                extras.putString(EXTRA_TASK_ID, id);
                long periodMs = Math.max(JobInfo.getMinPeriodMillis(), mins * 60_000L);
                JobInfo.Builder b = new JobInfo.Builder(jobId, new ComponentName(app, RefreshJobService.class))
                    .setPeriodic(periodMs)
                    .setRequiredNetworkType(wifiOnly ? JobInfo.NETWORK_TYPE_UNMETERED : JobInfo.NETWORK_TYPE_ANY)
                    .setRequiresCharging(requiresCharging)
                    .setExtras(extras);
                if (app.checkSelfPermission(Manifest.permission.RECEIVE_BOOT_COMPLETED) == PackageManager.PERMISSION_GRANTED) {
                    b.setPersisted(true);
                }

                int res;
                try {
                    res = scheduler.schedule(b.build());
                } catch (RuntimeException e) {
                    call.fail(e.getMessage() != null ? e.getMessage() : "failed to schedule refresh");
                    return;
                }
                if (res != JobScheduler.RESULT_SUCCESS) {
                    call.fail("failed to schedule refresh");
                    return;
                }

                JSONObject cfg = new JSONObject();
                cfg.put("id", id);
                cfg.put("url", urlStr);
                cfg.put("method", method);
                cfg.put("intervalMinutes", mins);
                cfg.put("wifiOnly", wifiOnly);
                cfg.put("requiresCharging", requiresCharging);
                cfg.put("maxBytes", maxBytes);
                cfg.put("headers", headers);
                cfg.put("jobId", jobId);
                tasks.put(id, cfg);
                writeAtomicBytes(tasksFile(app), root.toString().getBytes(StandardCharsets.UTF_8));
                call.reply(id, String.valueOf(mins));
            }
        });
    }

    public static void cancelRefresh(Call call) {
        call.answersSoon();
        String id = call.arg(0);
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (lock) {
                JobScheduler scheduler = app.getSystemService(JobScheduler.class);
                JSONObject root = readJsonFile(tasksFile(app));
                JSONObject tasks = tasksObj(root);
                if (id.isEmpty()) {
                    Iterator<String> it = tasks.keys();
                    List<String> keys = new ArrayList<>();
                    while (it.hasNext()) keys.add(it.next());
                    for (String k : keys) {
                        JSONObject cfg = tasks.optJSONObject(k);
                        if (scheduler != null && cfg != null && cfg.has("jobId")) scheduler.cancel(cfg.optInt("jobId"));
                        ActiveRefresh active = activeRefreshes.get(k);
                        if (active != null) active.abort();
                        tasks.remove(k);
                    }
                } else {
                    JSONObject cfg = tasks.optJSONObject(id);
                    if (scheduler != null && cfg != null && cfg.has("jobId")) scheduler.cancel(cfg.optInt("jobId"));
                    ActiveRefresh active = activeRefreshes.get(id);
                    if (active != null) active.abort();
                    tasks.remove(id);
                }
                writeAtomicBytes(tasksFile(app), root.toString().getBytes(StandardCharsets.UTF_8));
                call.reply();
            }
        });
    }

    public static void listRefreshes(Call call) {
        call.answersSoon();
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (lock) {
                JSONObject root = readJsonFile(tasksFile(app));
                JSONObject tasks = tasksObj(root);
                List<String> keys = new ArrayList<>();
                Iterator<String> it = tasks.keys();
                while (it.hasNext()) keys.add(it.next());
                Collections.sort(keys);
                ArrayList<String> out = new ArrayList<>();
                for (String k : keys) {
                    JSONObject cfg = tasks.optJSONObject(k);
                    if (cfg == null) continue;
                    out.add(k);
                    out.add(cfg.optString("url", ""));
                    out.add(String.valueOf(cfg.optInt("intervalMinutes", MIN_REFRESH_MINUTES)));
                }
                call.reply(out.toArray(new String[0]));
            }
        });
    }

    public static void refreshResult(Call call) {
        call.answersSoon();
        String id = call.arg(0);
        if (!validId(id)) { call.fail("invalid refresh id"); return; }
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (lock) {
                JSONObject meta = readJsonFile(resultMetaFile(app, id));
                call.reply(body(app, id, meta), values(meta));
            }
        });
    }

    static SharedPreferences watched(Context app) { return app.getSharedPreferences("venule-watched", Context.MODE_PRIVATE); }

    public static void watchRefreshes(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        call.onCancel(() -> { synchronized (lock) { watchers.remove(call); } });
        call.inBackground(() -> {
            watched(app).edit().putBoolean(WATCHED, true).apply();
            synchronized (lock) {
                watchers.add(call);
                tellWatchers(app);
            }
        });
    }

    /** Tells of every refresh that no watcher was told of yet, oldest first. Hold the lock. */
    private static void tellWatchers(Context app) {
        File[] files = resultsDir(app).listFiles((dir, name) -> name.endsWith(".json"));
        if (files == null || watchers.isEmpty()) return;
        List<JSONObject> news = new ArrayList<>();
        for (File file : files) {
            JSONObject meta = readJsonFile(file);
            if (!meta.has("kind") || meta.optBoolean("told", false)) continue;
            try { meta.put("id", file.getName().substring(0, file.getName().length() - 5)); } catch (JSONException e) { continue; }
            news.add(meta);
        }
        Collections.sort(news, (a, b) -> Long.compare(a.optLong("fetchedAtMs"), b.optLong("fetchedAtMs")));
        for (JSONObject meta : news) {
            String id = meta.optString("id");
            List<String> values = new ArrayList<>();
            values.add(id);
            Collections.addAll(values, values(meta));
            for (Call watcher : watchers) watcher.send(body(app, id, meta), values.toArray(new String[0]));
            try { meta.put("told", true); } catch (JSONException e) { continue; }
            writeAtomicBytes(resultMetaFile(app, id), meta.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String[] values(JSONObject meta) {
        String at = String.valueOf(meta.optLong("fetchedAtMs", 0L));
        switch (meta.optString("kind", "")) {
            case "ok": return new String[] {
                "ok", String.valueOf(meta.optInt("status", 200)), at, meta.optBoolean("notModified", false) ? "true" : "false" };
            case "error": return new String[] { "error", meta.optString("reason", "failed"), at };
            default: return new String[] { "none" };
        }
    }

    private static byte[] body(Context app, String id, JSONObject meta) {
        File file = resultBodyFile(app, id);
        if (!"ok".equals(meta.optString("kind")) || !file.isFile() || file.length() == 0 || file.length() > HARD_MAX_BYTES) return null;
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream((int) file.length());
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
            return out.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    /** The app hears of what has run, and Android lets it run until it has dealt with that. */
    private static void tellApp(Context app, Runnable done) {
        synchronized (lock) { tellWatchers(app); }
        main.post(() -> { if (!watched(app).getBoolean(WATCHED, false) || !Hidden.run(app, done)) done.run(); });
    }

    public static void clearRefreshResult(Call call) {
        call.answersSoon();
        String id = call.arg(0);
        Context app = VenuleActivity.context().getApplicationContext();
        call.inBackground(() -> {
            synchronized (lock) {
                if (id.isEmpty()) {
                    File[] files = resultsDir(app).listFiles();
                    if (files != null) {
                        for (File f : files) f.delete();
                    }
                } else if (validId(id)) {
                    resultMetaFile(app, id).delete();
                    resultBodyFile(app, id).delete();
                }
                call.reply();
            }
        });
    }

    /** Periodic JobService that fetches the configured URL natively and stores the result on disk. */
    public static final class RefreshJobService extends JobService {
        @Override
        public boolean onStartJob(JobParameters params) {
            String id = params.getExtras().getString(EXTRA_TASK_ID);
            if (id == null || id.isEmpty()) return false;
            Context app = getApplicationContext();
            JSONObject cfg;
            synchronized (lock) {
                JSONObject raw = tasksObj(readJsonFile(tasksFile(app))).optJSONObject(id);
                if (raw == null) return false;
                try { cfg = new JSONObject(raw.toString()); } catch (Exception e) { return false; }
            }
            ActiveRefresh active = new ActiveRefresh();
            synchronized (lock) { activeRefreshes.put(id, active); }
            pool.execute(() -> {
                try {
                    runFetch(app, id, cfg, active);
                } finally {
                    synchronized (lock) { activeRefreshes.remove(id); }
                    tellApp(app, () -> jobFinished(params, false));
                }
            });
            return true;
        }

        @Override
        public boolean onStopJob(JobParameters params) {
            String id = params.getExtras().getString(EXTRA_TASK_ID);
            if (id == null) return false;
            ActiveRefresh active;
            synchronized (lock) { active = activeRefreshes.get(id); }
            if (active != null) active.abort();
            return false;
        }
    }

    private static void runFetch(Context app, String id, JSONObject cfg, ActiveRefresh active) {
        String urlStr = cfg.optString("url", "");
        String method = cfg.optString("method", "GET");
        int maxBytes = cfg.optInt("maxBytes", DEFAULT_MAX_BYTES);
        if (maxBytes <= 0 || maxBytes > HARD_MAX_BYTES) maxBytes = DEFAULT_MAX_BYTES;
        JSONArray headers = cfg.optJSONArray("headers");

        String prevEtag = null;
        synchronized (lock) {
            File prevFile = resultMetaFile(app, id);
            if (prevFile.isFile()) {
                String e = readJsonFile(prevFile).optString("etag", "");
                if (!e.isEmpty()) prevEtag = e;
            }
        }

        HttpURLConnection conn = null;
        try {
            URL parsed = new URL(urlStr);
            URLConnection raw = parsed.openConnection();
            if (!(raw instanceof HttpURLConnection)) throw new MalformedURLException("bad-url");
            conn = (HttpURLConnection) raw;
            active.conn.set(conn);
            if (active.cancelled.get()) return;
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(20_000);
            conn.setUseCaches(false);
            conn.setRequestMethod(method);
            if (headers != null) {
                for (int i = 0; i + 1 < headers.length(); i += 2) {
                    conn.addRequestProperty(headers.optString(i), headers.optString(i + 1));
                }
            }
            if (prevEtag != null) conn.setRequestProperty("If-None-Match", prevEtag);

            int status = conn.getResponseCode();
            if (active.cancelled.get()) return;
            long fetchedAtMs = System.currentTimeMillis();

            if (status == 304) {
                JSONObject meta = new JSONObject();
                meta.put("kind", "ok");
                meta.put("status", 304);
                meta.put("fetchedAtMs", fetchedAtMs);
                meta.put("notModified", true);
                if (prevEtag != null) meta.put("etag", prevEtag);
                synchronized (lock) {
                    writeAtomicBytes(resultMetaFile(app, id), meta.toString().getBytes(StandardCharsets.UTF_8));
                }
                return;
            }

            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            boolean tooLarge = false;
            if (stream != null) {
                try (InputStream in = stream) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (active.cancelled.get()) return;
                        if (body.size() + n > maxBytes) { tooLarge = true; break; }
                        body.write(buf, 0, n);
                    }
                }
            }
            if (active.cancelled.get()) return;
            if (tooLarge) {
                JSONObject meta = new JSONObject();
                meta.put("kind", "error");
                meta.put("reason", "too-large");
                meta.put("fetchedAtMs", fetchedAtMs);
                synchronized (lock) {
                    writeAtomicBytes(resultMetaFile(app, id), meta.toString().getBytes(StandardCharsets.UTF_8));
                }
                return;
            }
            String newEtag = conn.getHeaderField("ETag");
            JSONObject meta = new JSONObject();
            meta.put("kind", "ok");
            meta.put("status", status);
            meta.put("fetchedAtMs", fetchedAtMs);
            meta.put("notModified", false);
            if (newEtag != null && !newEtag.isEmpty()) meta.put("etag", newEtag);
            synchronized (lock) {
                writeAtomicBytes(resultBodyFile(app, id), body.toByteArray());
                writeAtomicBytes(resultMetaFile(app, id), meta.toString().getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception e) {
            if (active.cancelled.get()) return;
            try {
                JSONObject meta = new JSONObject();
                meta.put("kind", "error");
                meta.put("reason", mapError(e));
                meta.put("fetchedAtMs", System.currentTimeMillis());
                synchronized (lock) {
                    writeAtomicBytes(resultMetaFile(app, id), meta.toString().getBytes(StandardCharsets.UTF_8));
                }
            } catch (Exception ignored) {}
        } finally {
            active.conn.set(null);
            if (conn != null) conn.disconnect();
        }
    }
}
