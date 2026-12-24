package dev.bloodmobile.services;

import android.content.Context;
import android.os.SystemClock;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLException;

/** Streaming downloads (with resume) and uploads with progress. Wire formats: examples/host/transfers.blood. */
public final class Transfers {
    private static final long DEFAULT_MAX_DOWNLOAD = 268_435_456L;
    private static final long DEFAULT_MAX_BODY = 16_777_216L;

    private Transfers() {}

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

    public static void download(Call call) {
        String urlStr = call.arg(0);
        String name = call.arg(1);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        int timeoutMs = (int) (call.number(2) > 0 ? call.number(2) : 30_000L);
        long maxBytes = call.number(3) > 0 ? call.number(3) : DEFAULT_MAX_DOWNLOAD;
        Context app = BloodActivity.current().getApplicationContext();

        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicReference<HttpURLConnection> active = new AtomicReference<>();
        call.onCancel(() -> {
            cancelled.set(true);
            HttpURLConnection c = active.getAndSet(null);
            if (c != null) c.disconnect();
        });

        call.inBackground(() -> runDownload(call, app, urlStr, name, timeoutMs, maxBytes, cancelled, active, false));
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
            if (existing > maxBytes) {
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
            if (validator != null && !validator.isEmpty()) writeSmallText(meta, validator);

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
            if (dest.exists()) dest.delete();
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
        String method = call.arg(0).isEmpty() ? "POST" : call.arg(0);
        String urlStr = call.arg(1);
        String name = call.arg(2);
        if (!Files.validName(name)) { call.fail("invalid file name"); return; }
        int timeoutMs = (int) (call.number(3) > 0 ? call.number(3) : 30_000L);
        long maxBody = call.number(4) > 0 ? call.number(4) : DEFAULT_MAX_BODY;
        Context app = BloodActivity.current().getApplicationContext();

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
}
