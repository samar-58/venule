package dev.venule;

import android.os.Bundle;
import dev.venule.services.Answers;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * One request from the app. Its arguments and body mean whatever the service says they do.
 *
 * <p>Finish each call once with {@link #reply} or {@link #fail}, from any thread. Before that it may
 * {@link #send} any number of partial replies, for example one for every location fix.
 */
public final class Call {
    public interface Work { void run() throws Exception; }

    private static final int FAILED = 0, DONE = 1, MORE = 2;
    private static final Map<Long, Call> open = new HashMap<>();
    private static long lateCalls;
    private static final ExecutorService background = Executors.newCachedThreadPool();

    private final long id; // Below 0 for a late one, which no longer has one in C.
    /** The app's own number for it. */
    private final int request;
    final String service;
    private final String[] args;
    public final byte[] body;
    private Runnable cancel;

    private Call(long id, int request, String service, String[] args, byte[] body) {
        this.id = id;
        this.request = request;
        this.service = service;
        this.args = args;
        this.body = body;
    }

    /** The argument at {@code index}, or an empty string. */
    public String arg(int index) { return index < args.length ? args[index] : ""; }
    public int argCount() { return args.length; }

    /** The argument at {@code index} as a whole number, or 0. */
    public long number(int index) {
        try { return Long.parseLong(arg(index)); } catch (NumberFormatException e) { return 0; }
    }

    public void reply(String... values) { reply(null, values); }
    public void reply(byte[] body, String... values) { finish(DONE, body, values); }
    public void fail(String reason) { finish(FAILED, null, reason == null ? "failed" : reason); }
    public void fail(Exception e) { fail(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()); }

    /** Sends a partial reply and keeps the call open. */
    public void send(String... values) { send(null, values); }
    public void send(byte[] body, String... values) {
        synchronized (open) {
            if (open.get(id) == this) Native.reply(id, MORE, pack(values, body));
        }
    }

    /** False once the app has its answer or has cancelled. A service that had to wait looks at it before it shows anything. */
    public boolean isOpen() { synchronized (open) { return open.get(id) == this; } }

    /** What to stop when the app cancels the request or closes. Set it before returning from the service. */
    public void onCancel(Runnable stop) { cancel = stop; }

    /**
     * For a call that is answered by itself within seconds, such as one to a server: an app at work in the background
     * waits for those. Say it first thing. Not for what people have to answer, nor for what is watched.
     */
    public void answersSoon() { answersSoon(true); }
    /** The same, but without {@code keepAfterMore} only until the first partial reply. */
    public void answersSoon(boolean keepAfterMore) { if (id > 0) Native.answersSoon(id, keepAfterMore); }

    /** Runs {@code work} on another thread. An exception it throws fails the call. */
    public void inBackground(Work work) {
        background.execute(() -> {
            try { work.run(); } catch (Exception e) { fail(e); } catch (OutOfMemoryError e) { fail("out of memory"); }
        });
    }

    private void finish(int state, byte[] body, String... values) {
        if (id < 0) {
            synchronized (open) { if (!open.remove(id, this)) return; }
            Answers.add(service, request, state == DONE, values, body);
            return;
        }
        byte[] packed = pack(values, body); // First, so that the call can still fail if this takes too much memory.
        synchronized (open) {
            if (open.get(id) != this) return; // Already finished, or cancelled.
            open.remove(id);
            Native.reply(id, state, packed);
        }
    }

    static Call start(long id, int request, String service, byte[] args, byte[] body) {
        return opened(new Call(id, request, service, unpack(args), body));
    }

    private static Call opened(Call call) {
        synchronized (open) { open.put(call.id, call); }
        return call;
    }

    /** What {@link #late} needs, without the body. */
    Bundle save() {
        Bundle out = new Bundle();
        out.putInt("request", request);
        out.putString("service", service);
        out.putStringArray("args", args);
        return out;
    }

    /** The call {@link #save} was asked of, if it is still open, or null. */
    static Call waiting(Bundle saved) {
        synchronized (open) {
            for (Call call : open.values()) {
                if (call.id > 0 && call.request == saved.getInt("request") && call.service.equals(saved.getString("service"))) return call;
            }
            return null;
        }
    }

    /** Goes on with a call of the app that Android ended. The app opened since asks for its answer. */
    static Call late(Bundle saved) {
        Answers.expect();
        return opened(new Call(-++lateCalls, saved.getInt("request"), saved.getString("service"), saved.getStringArray("args"), new byte[0]));
    }

    static void cancel(long id) {
        Call call;
        synchronized (open) { call = open.get(id); }
        if (call == null) return;
        call.fail("cancelled");
        if (call.cancel != null) call.cancel.run();
    }

    /** Drops every call without a reply. The library that made them is gone. */
    static void abandonAll() {
        ArrayList<Call> calls;
        synchronized (open) {
            calls = new ArrayList<>(open.values());
            open.clear();
        }
        for (Call call : calls) if (call.cancel != null) call.cancel.run();
    }

    // The wire format of framework/core/phone.blood.

    private static String[] unpack(byte[] bytes) {
        ByteBuffer in = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        if (in.remaining() < 4) return new String[0];
        ArrayList<String> items = new ArrayList<>();
        for (int count = in.getInt(); count > 0 && in.remaining() >= 4; count--) {
            int size = in.getInt();
            if (size < 0 || size > in.remaining()) break;
            items.add(new String(bytes, in.position(), size, StandardCharsets.UTF_8));
            in.position(in.position() + size);
        }
        return items.toArray(new String[0]);
    }

    private static byte[] pack(String[] values, byte[] body) {
        byte[][] encoded = new byte[values.length][];
        int size = 4 + (body == null ? 0 : body.length);
        for (int i = 0; i < values.length; i++) {
            encoded[i] = (values[i] == null ? "" : values[i]).getBytes(StandardCharsets.UTF_8);
            size += 4 + encoded[i].length;
        }
        ByteBuffer out = ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN).putInt(values.length);
        for (byte[] value : encoded) out.putInt(value.length).put(value);
        if (body != null) out.put(body);
        return out.array();
    }
}
