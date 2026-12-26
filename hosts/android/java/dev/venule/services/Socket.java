package dev.venule.services;

import android.security.NetworkSecurityPolicy;
import android.util.Base64;
import dev.venule.Call;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** RFC 6455 WebSocket client over SSLSocket. Wire formats are in framework/core/socket.blood. */
public final class Socket {
    private static final int MAX_MESSAGE = 16 * 1024 * 1024;
    private static final int MAX_HEADERS = 64 * 1024;
    private static final int HANDSHAKE_TIMEOUT_MS = 15_000;
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final ConcurrentHashMap<String, Connection> connections = new ConcurrentHashMap<>();

    private Socket() {}

    public static void open(Call call) {
        String id = call.arg(0);
        URI uri;
        try { uri = new URI(call.arg(1)); } catch (URISyntaxException e) { call.fail("bad-url"); return; }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String rawHost = uri.getHost();
        if (rawHost == null || rawHost.isEmpty() || (!scheme.equals("wss") && !scheme.equals("ws"))) {
            call.fail("bad-url");
            return;
        }
        boolean secure = scheme.equals("wss");
        String host = rawHost.startsWith("[") && rawHost.endsWith("]")
            ? rawHost.substring(1, rawHost.length() - 1) : rawHost;
        if (!secure && !NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted(host)) {
            call.fail("tls");
            return;
        }
        for (int i = 2; i + 1 < call.argCount(); i += 2) {
            if (hasLineBreak(call.arg(i)) || hasLineBreak(call.arg(i + 1))) {
                call.fail("failed: invalid header");
                return;
            }
        }
        int port = uri.getPort() > 0 ? uri.getPort() : (secure ? 443 : 80);
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) path = "/";
        if (uri.getRawQuery() != null) path = path + "?" + uri.getRawQuery();
        boolean defaultPort = (secure && port == 443) || (!secure && port == 80);
        String hostHeader = defaultPort ? rawHost : rawHost + ":" + port;

        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicReference<java.net.Socket> pendingSocket = new AtomicReference<>();
        AtomicReference<Connection> activeConn = new AtomicReference<>();

        call.onCancel(() -> {
            cancelled.set(true);
            Connection conn = activeConn.get();
            if (conn != null) {
                conn.closeAsync(1000);
            } else {
                java.net.Socket s = pendingSocket.get();
                if (s != null) call.inBackground(() -> closeQuietly(s));
            }
        });

        String targetPath = path;
        call.inBackground(() -> {
            java.net.Socket sock = null;
            Connection conn = null;
            try {
                if (secure) {
                    SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket();
                    SSLParameters params = ssl.getSSLParameters();
                    params.setEndpointIdentificationAlgorithm("HTTPS");
                    ssl.setSSLParameters(params);
                    pendingSocket.set(ssl);
                    if (cancelled.get()) { closeQuietly(ssl); return; }
                    ssl.connect(new InetSocketAddress(host, port), HANDSHAKE_TIMEOUT_MS);
                    ssl.setSoTimeout(HANDSHAKE_TIMEOUT_MS);
                    ssl.startHandshake();
                    if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.getSession())) {
                        throw new SSLPeerUnverifiedException("hostname mismatch");
                    }
                    sock = ssl;
                } else {
                    sock = new java.net.Socket();
                    pendingSocket.set(sock);
                    if (cancelled.get()) { closeQuietly(sock); return; }
                    sock.connect(new InetSocketAddress(host, port), HANDSHAKE_TIMEOUT_MS);
                    sock.setSoTimeout(HANDSHAKE_TIMEOUT_MS);
                }

                BufferedInputStream in = new BufferedInputStream(sock.getInputStream(), 8192);
                OutputStream out = sock.getOutputStream();
                handshake(call, in, out, hostHeader, targetPath);
                sock.setSoTimeout(0);

                conn = new Connection(id, sock, out);
                activeConn.set(conn);
                if (cancelled.get()) { conn.closeAsync(1000); return; }
                Connection prev = connections.put(id, conn);
                if (prev != null) prev.closeAsync(1000);

                call.send("opened");
                readLoop(call, conn, in);
            } catch (Exception e) {
                if (!cancelled.get() && (conn == null || !conn.closed.get())) {
                    call.fail(reasonFor(e));
                }
            } finally {
                if (conn != null) {
                    conn.finish();
                } else if (sock != null) {
                    closeQuietly(sock);
                }
            }
        });
    }

    public static void sendText(Call call) {
        byte[] payload = call.arg(1).getBytes(StandardCharsets.UTF_8);
        sendData(call, 0x1, payload);
    }

    public static void sendBytes(Call call) {
        byte[] payload = call.body != null ? call.body : new byte[0];
        sendData(call, 0x2, payload);
    }

    private static void sendData(Call call, int opcode, byte[] payload) {
        if (payload.length > MAX_MESSAGE) { call.fail("too-large"); return; }
        Connection conn = connections.get(call.arg(0));
        if (conn == null || conn.closed.get()) { call.fail("closed"); return; }
        try {
            conn.writer.execute(() -> {
                if (conn.closed.get()) { call.fail("closed"); return; }
                try {
                    conn.writeFrame(opcode, payload);
                    call.reply();
                } catch (Exception e) {
                    call.fail(reasonFor(e));
                }
            });
        } catch (Exception e) {
            call.fail("closed");
        }
    }

    private static void handshake(Call call, InputStream in, OutputStream out, String hostHeader, String path)
        throws Exception {
        byte[] keyBytes = new byte[16];
        new SecureRandom().nextBytes(keyBytes);
        String wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP);
        byte[] sha1 = MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).getBytes(StandardCharsets.US_ASCII));
        String expectedAccept = Base64.encodeToString(sha1, Base64.NO_WRAP);

        StringBuilder req = new StringBuilder();
        req.append("GET ").append(path).append(" HTTP/1.1\r\n");
        req.append("Host: ").append(hostHeader).append("\r\n");
        req.append("Upgrade: websocket\r\n");
        req.append("Connection: Upgrade\r\n");
        req.append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n");
        req.append("Sec-WebSocket-Version: 13\r\n");
        for (int i = 2; i + 1 < call.argCount(); i += 2) {
            req.append(call.arg(i)).append(": ").append(call.arg(i + 1)).append("\r\n");
        }
        req.append("\r\n");
        out.write(req.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();

        int[] total = { 0 };
        String statusLine = readHeaderLine(in, total);
        if (statusLine == null || !isStatus101(statusLine)) {
            throw new IOException("handshake rejected: " + (statusLine == null ? "eof" : statusLine));
        }
        boolean hasUpgrade = false, hasConnection = false, hasAccept = false;
        for (;;) {
            String line = readHeaderLine(in, total);
            if (line == null) throw new EOFException("unexpected end of headers");
            if (line.isEmpty()) break;
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = line.substring(colon + 1).trim();
            if (name.equals("upgrade") && value.equalsIgnoreCase("websocket")) {
                hasUpgrade = true;
            } else if (name.equals("connection")) {
                for (String token : value.split(",")) {
                    if (token.trim().equalsIgnoreCase("upgrade")) hasConnection = true;
                }
            } else if (name.equals("sec-websocket-accept") && value.equals(expectedAccept)) {
                hasAccept = true;
            }
        }
        if (!hasUpgrade || !hasConnection || !hasAccept) {
            throw new IOException("invalid websocket handshake");
        }
    }

    private static void readLoop(Call call, Connection conn, InputStream in) throws IOException {
        ByteArrayOutputStream fragBuf = null;
        int fragOpcode = 0;
        while (!conn.closed.get()) {
            int b0 = in.read();
            if (b0 < 0) throw new EOFException("connection closed");
            int b1 = in.read();
            if (b1 < 0) throw new EOFException("connection closed");

            boolean fin = (b0 & 0x80) != 0;
            int rsv = b0 & 0x70;
            int opcode = b0 & 0x0F;
            boolean masked = (b1 & 0x80) != 0;
            if (rsv != 0 || masked) {
                conn.sendClose(1002);
                call.fail("failed: protocol error");
                return;
            }

            long len = b1 & 0x7F;
            if (len == 126) {
                len = ((readByte(in) & 0xFFL) << 8) | (readByte(in) & 0xFFL);
            } else if (len == 127) {
                long hi = 0;
                for (int i = 0; i < 8; i++) hi = (hi << 8) | (readByte(in) & 0xFFL);
                if (hi < 0) { conn.sendClose(1002); call.fail("failed: protocol error"); return; }
                len = hi;
            }

            if (opcode >= 0x8) {
                if (!fin || len > 125) { conn.sendClose(1002); call.fail("failed: protocol error"); return; }
                byte[] payload = readExact(in, (int) len);
                if (opcode == 0x9) {
                    conn.sendControlAsync(0xA, payload);
                } else if (opcode == 0xA) {
                    // Pong: nothing to do.
                } else if (opcode == 0x8) {
                    if (payload.length == 1) { conn.sendClose(1002); call.fail("failed: protocol error"); return; }
                    int code = 1005;
                    String reason = "";
                    if (payload.length >= 2) {
                        code = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
                        if (!isValidCloseCode(code)) { conn.sendClose(1002); call.fail("failed: protocol error"); return; }
                        try {
                            reason = decodeUtf8Strict(payload, 2, payload.length - 2);
                        } catch (CharacterCodingException e) {
                            conn.sendClose(1007);
                            call.fail("failed: invalid utf-8");
                            return;
                        }
                    }
                    conn.sendClose(code == 1005 ? 0 : code);
                    conn.closed.set(true);
                    call.reply("closed", String.valueOf(code), reason);
                    return;
                } else {
                    conn.sendClose(1002);
                    call.fail("failed: protocol error");
                    return;
                }
                continue;
            }

            if (opcode != 0x0 && opcode != 0x1 && opcode != 0x2) {
                conn.sendClose(1002);
                call.fail("failed: protocol error");
                return;
            }
            if ((opcode == 0x0 && fragOpcode == 0) || (opcode != 0x0 && fragOpcode != 0)) {
                conn.sendClose(1002);
                call.fail("failed: protocol error");
                return;
            }
            long soFar = fragBuf != null ? fragBuf.size() : 0;
            if (len > MAX_MESSAGE || soFar + len > MAX_MESSAGE) {
                conn.sendClose(1009);
                call.fail("too-large");
                return;
            }
            byte[] chunk = readExact(in, (int) len);
            if (!fin) {
                if (fragBuf == null) { fragBuf = new ByteArrayOutputStream(); fragOpcode = opcode; }
                fragBuf.write(chunk);
                continue;
            }
            int msgType = fragOpcode != 0 ? fragOpcode : opcode;
            byte[] full;
            if (fragBuf != null) {
                fragBuf.write(chunk);
                full = fragBuf.toByteArray();
                fragBuf = null;
                fragOpcode = 0;
            } else {
                full = chunk;
            }
            if (msgType == 0x1) {
                try {
                    call.send("text", decodeUtf8Strict(full, 0, full.length));
                } catch (CharacterCodingException e) {
                    conn.sendClose(1007);
                    call.fail("failed: invalid utf-8");
                    return;
                }
            } else {
                call.send(full, "binary");
            }
        }
    }

    private static final class Connection {
        final String id;
        final java.net.Socket socket;
        final OutputStream out;
        final ExecutorService writer = Executors.newSingleThreadExecutor();
        final SecureRandom rng = new SecureRandom();
        final AtomicBoolean closed = new AtomicBoolean(false);
        final AtomicBoolean closeSent = new AtomicBoolean(false);

        Connection(String id, java.net.Socket socket, OutputStream out) {
            this.id = id;
            this.socket = socket;
            this.out = out;
        }

        void writeFrame(int opcode, byte[] payload) throws IOException {
            byte[] mask = new byte[4];
            rng.nextBytes(mask);
            int len = payload.length;
            int headerLen = 2 + (len <= 125 ? 0 : len <= 65535 ? 2 : 8) + 4;
            byte[] frame = new byte[headerLen + len];
            frame[0] = (byte) (0x80 | (opcode & 0x0F));
            int pos = 2;
            if (len <= 125) {
                frame[1] = (byte) (0x80 | len);
            } else if (len <= 65535) {
                frame[1] = (byte) (0x80 | 126);
                frame[2] = (byte) (len >> 8);
                frame[3] = (byte) len;
                pos = 4;
            } else {
                frame[1] = (byte) (0x80 | 127);
                long llen = len;
                for (int i = 7; i >= 0; i--) { frame[2 + i] = (byte) llen; llen >>= 8; }
                pos = 10;
            }
            System.arraycopy(mask, 0, frame, pos, 4);
            pos += 4;
            for (int i = 0; i < len; i++) frame[pos + i] = (byte) (payload[i] ^ mask[i & 3]);
            synchronized (out) {
                out.write(frame);
                out.flush();
            }
        }

        void sendControlAsync(int opcode, byte[] payload) {
            if (closed.get()) return;
            try {
                writer.execute(() -> {
                    if (closed.get()) return;
                    try { writeFrame(opcode, payload); } catch (IOException ignored) {}
                });
            } catch (Exception ignored) {}
        }

        void sendClose(int code) {
            if (!closeSent.compareAndSet(false, true)) return;
            byte[] payload = code > 0 ? new byte[] { (byte) (code >> 8), (byte) code } : new byte[0];
            try { writeFrame(0x8, payload); } catch (IOException ignored) {}
        }

        void closeAsync(int code) {
            closed.set(true);
            connections.remove(id, this);
            try {
                writer.execute(() -> {
                    sendClose(code);
                    closeQuietly(socket);
                });
            } catch (Exception ignored) {
                closeQuietly(socket);
            }
            writer.shutdown();
        }

        void finish() {
            closed.set(true);
            connections.remove(id, this);
            closeQuietly(socket);
            writer.shutdown(); // What still waits to be sent finds the socket closed, and says so.
        }
    }

    private static boolean hasLineBreak(String s) { return s.indexOf('\r') >= 0 || s.indexOf('\n') >= 0; }

    private static boolean isStatus101(String line) {
        if (!line.startsWith("HTTP/1.1 ")) return false;
        String rest = line.substring(9).trim();
        return rest.equals("101") || rest.startsWith("101 ");
    }

    private static boolean isValidCloseCode(int code) {
        if (code >= 1000 && code <= 1003) return true;
        if (code >= 1007 && code <= 1014) return true;
        return code >= 3000 && code <= 4999;
    }

    private static String readHeaderLine(InputStream in, int[] total) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) >= 0) {
            if (++total[0] > MAX_HEADERS) throw new IOException("headers too large");
            if (b == '\n') {
                byte[] bytes = buf.toByteArray();
                int end = bytes.length > 0 && bytes[bytes.length - 1] == '\r' ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, end, StandardCharsets.ISO_8859_1);
            }
            buf.write(b);
        }
        return buf.size() == 0 ? null : new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static int readByte(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) throw new EOFException("connection closed");
        return b;
    }

    private static byte[] readExact(InputStream in, int len) throws IOException {
        byte[] out = new byte[len];
        int at = 0;
        while (at < len) {
            int n = in.read(out, at, len - at);
            if (n < 0) throw new EOFException("connection closed");
            at += n;
        }
        return out;
    }

    private static String decodeUtf8Strict(byte[] bytes, int offset, int length) throws CharacterCodingException {
        return StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes, offset, length))
            .toString();
    }

    private static String reasonFor(Exception e) {
        if (e instanceof SocketTimeoutException) return "timeout";
        if (e instanceof SSLException) return "tls";
        if (e instanceof UnknownHostException || e instanceof SocketException || e instanceof EOFException) {
            return "unreachable";
        }
        String msg = e.getMessage();
        return "failed: " + (msg != null ? msg : e.getClass().getSimpleName());
    }

    private static void closeQuietly(java.net.Socket s) {
        try { s.close(); } catch (IOException ignored) {}
    }
}
