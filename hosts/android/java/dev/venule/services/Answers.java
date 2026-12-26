package dev.venule.services;

import dev.venule.Call;
import java.util.ArrayDeque;

/**
 * What the camera, a picker or a file dialog answered after Android had ended the app behind it. The app opened since
 * asks for it, because it numbers its requests from 1 again. Wire format: framework/core/answers.blood.
 */
public final class Answers {
    private static final class Answer {
        final String[] values;
        final byte[] body;

        Answer(String[] values, byte[] body) { this.values = values; this.body = body; }
    }

    private static final ArrayDeque<Answer> ready = new ArrayDeque<>();
    private static int expected; // Still to come, for example because a photo is being read.
    private static Call asking;

    private Answers() {}

    public static void late(Call call) { ask(call); }

    private static synchronized void ask(Call call) {
        if (asking != null) asking.fail("cancelled");
        asking = null;
        if (ready.isEmpty() && expected > 0) {
            asking = call;
            call.onCancel(() -> stopAsking(call));
        } else {
            answer(call);
        }
    }

    private static synchronized void stopAsking(Call call) { if (asking == call) asking = null; }

    private static void answer(Call call) {
        Answer next = ready.poll();
        if (next == null) call.reply(); else call.reply(next.body, next.values);
    }

    public static synchronized void expect() { expected++; }

    public static synchronized void add(String service, int request, boolean ok, String[] values, byte[] body) {
        if (expected > 0) expected--;
        String[] all = new String[values.length + 3];
        all[0] = service;
        all[1] = String.valueOf(request);
        all[2] = ok ? "1" : "0";
        System.arraycopy(values, 0, all, 3, values.length);
        ready.add(new Answer(all, body));
        if (asking == null) return;
        answer(asking);
        asking = null;
    }

    /** The app is opened. What it hasn't asked for yet stays, unless it was closed for good before. */
    public static synchronized void reopened(boolean again) {
        if (!again) ready.clear();
        expected = 0;
        asking = null;
    }
}
