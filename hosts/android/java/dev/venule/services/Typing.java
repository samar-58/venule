package dev.venule.services;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.ColorSpace;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.text.Editable;
import android.text.InputType;
import android.text.Layout;
import android.text.TextWatcher;
import android.text.method.DigitsKeyListener;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * The system text field shown over the one Blood drew, while it is being typed in. The design and the wire
 * format are described in framework/core/typing.blood.
 */
public final class Typing {
    private static final int TEXT = 0, NAME = 1, USERNAME = 2, EMAIL = 3, PASSWORD = 4, NEW_PASSWORD = 5, CODE = 6,
        NUMBER = 7, DECIMAL = 8, PHONE = 9, URL = 10, SEARCH = 11, PLAIN = 12;

    private static FrameLayout part; // The visible part of the field, which may be partly scrolled away.
    private static EditText input;
    private static String field = "";
    private static boolean setting; // The text is being changed by the app, not by typing.

    private Typing() {}

    public static void place(Call call) {
        if (call.argCount() < 5) {
            // The keyboard stays until the finger lifts: closing it moves everything, which would cancel a tap.
            if (part != null) part.setAlpha(0);
            VenuleActivity.setTypingArea(0, 0, 0, 0);
        } else {
            show(VenuleActivity.current(), call);
        }
        call.reply();
    }

    /** Puts the keyboard away. Called once no finger is down. */
    public static void close() {
        if (input == null) return;
        keyboard().hideSoftInputFromWindow(input.getWindowToken(), 0);
        part.removeAllViews();
        input = null;
        field = "";
    }

    /** The activity is going away, and its views with it. */
    public static void forget() {
        part = null;
        input = null;
        field = "";
    }

    /** Whether the element Blood drew is under the field, which speaks for itself. */
    public static boolean covers(long element) { return input != null && field.equals(Long.toUnsignedString(element)); }

    /** Android can close the keyboard without telling anyone. */
    public static void showKeyboard() { showKeyboard(input, 60); }

    private static void showKeyboard(EditText of, int tries) {
        if (of == null || of != input) return;
        // Refused until the window has the focus.
        if (!keyboard().showSoftInput(of, 0) && tries > 0) of.postDelayed(() -> showKeyboard(of, tries - 1), 16);
    }

    private static InputMethodManager keyboard() { return input.getContext().getSystemService(InputMethodManager.class); }

    private static void show(VenuleActivity activity, Call call) {
        ByteBuffer in = ByteBuffer.wrap(call.body).order(ByteOrder.LITTLE_ENDIAN);
        float[] n = new float[18];
        for (int i = 0; i < n.length; i++) n[i] = in.getFloat();
        int face = in.getInt(), align = in.getInt(), kind = in.getInt();
        boolean area = in.getInt() == 1;
        float tapX = in.getFloat(), tapY = in.getFloat();
        float scale = activity.getResources().getDisplayMetrics().density;

        if (part == null) {
            part = new FrameLayout(activity);
            activity.addContentView(part, new FrameLayout.LayoutParams(0, 0, Gravity.TOP | Gravity.LEFT));
        }
        EditText old = null;
        boolean opened = input == null || !field.equals(call.arg(4));
        if (opened) {
            // A new view each time, so that one field's undo history and suggestions never reach another.
            old = input;
            input = create(activity, kind, area);
            field = call.arg(4);
        }
        int[] px = new int[8];
        for (int i = 0; i < 8; i++) px[i] = Math.round(n[i] * scale);
        FrameLayout.LayoutParams outside = new FrameLayout.LayoutParams(px[6], px[7], Gravity.TOP | Gravity.LEFT);
        outside.leftMargin = px[4];
        outside.topMargin = px[5];
        part.setLayoutParams(outside);
        FrameLayout.LayoutParams inside = new FrameLayout.LayoutParams(px[2], px[3], Gravity.TOP | Gravity.LEFT);
        inside.leftMargin = px[0] - px[4];
        inside.topMargin = px[1] - px[5];
        if (opened) part.addView(input, inside);
        else input.setLayoutParams(inside);
        part.setAlpha(1);
        VenuleActivity.setTypingArea(px[4], px[5], px[4] + px[6], px[5] + px[7]);

        int ink = color(n, 9), caret = color(n, 13);
        input.setTypeface(typeface(activity, face));
        input.setTextSize(TypedValue.COMPLEX_UNIT_PX, n[8] * scale);
        input.setGravity((area ? Gravity.TOP : Gravity.CENTER_VERTICAL) | (align == 1 ? Gravity.CENTER_HORIZONTAL : align == 2 ? Gravity.RIGHT : Gravity.LEFT));
        input.setTextColor(ink);
        input.setHint(call.arg(0));
        input.setHintTextColor(area ? 0 : ink & 0xFFFFFF | Math.round(n[17] * 255) << 24); // Blood draws an area's.
        input.setHighlightColor(caret & 0xFFFFFF | 0x40000000);
        if (Build.VERSION.SDK_INT >= 29) {
            GradientDrawable line = new GradientDrawable();
            line.setColor(caret);
            line.setSize(Math.round(2 * scale), 0);
            input.setTextCursorDrawable(line);
            for (android.graphics.drawable.Drawable handle : new android.graphics.drawable.Drawable[] {
                input.getTextSelectHandle(), input.getTextSelectHandleLeft(), input.getTextSelectHandleRight(),
            }) if (handle != null) handle.mutate().setTintList(ColorStateList.valueOf(caret));
        }
        if (call.arg(2).equals("true") && !input.getText().toString().equals(call.arg(1))) {
            setting = true;
            input.setText(call.arg(1));
            input.setSelection(unitsBefore(call.arg(1), call.number(3)));
            setting = false;
        }
        if (!opened) return;
        if (area && tapY >= 0) {
            input.measure(View.MeasureSpec.makeMeasureSpec(px[2], View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(px[3], View.MeasureSpec.EXACTLY));
            input.layout(inside.leftMargin, inside.topMargin, inside.leftMargin + px[2], inside.topMargin + px[3]);
            input.setSelection(input.getOffsetForPosition(tapX * scale, tapY * scale));
        } else {
            input.setSelection(unitsBefore(input.getText().toString(), call.number(3)));
        }
        input.requestFocus();
        if (old != null) part.removeView(old); // After the new one took over, so the keyboard stays up.
        showKeyboard();
    }

    private static void report() {
        int top = 0, bottom = 0, height = 0;
        Layout lines = input instanceof Area ? input.getLayout() : null;
        if (lines != null) {
            int line = lines.getLineForOffset(input.getSelectionEnd());
            top = lines.getLineTop(line);
            bottom = lines.getLineBottom(line);
            height = ((Area) input).reported = lines.getHeight();
        }
        VenuleActivity.typed(input.getText().toString().getBytes(StandardCharsets.UTF_8), top, bottom, height);
    }

    private static EditText create(Context context, int kind, boolean area) {
        EditText made = area ? new Area(context) : new EditText(context);
        made.setBackground(null);
        made.setPadding(0, 0, 0, 0);
        made.setIncludeFontPadding(false);
        if (!area) made.setSingleLine(true); // Before the type, which hides passwords. This would show them again.
        made.setInputType(inputType(kind) | (area ? InputType.TYPE_TEXT_FLAG_MULTI_LINE : 0));
        if (kind == DECIMAL) {
            // By itself Android only takes a point, and drops a comma without a word: 23,41 would be 2341.
            made.setKeyListener(DigitsKeyListener.getInstance("0123456789.,"));
            made.setRawInputType(inputType(kind)); // The listener asks for a keyboard without either.
        }
        // The keyboard never covers the app with a text box of its own.
        made.setImeOptions((area ? EditorInfo.IME_ACTION_NONE : kind == SEARCH ? EditorInfo.IME_ACTION_SEARCH : EditorInfo.IME_ACTION_DONE)
            | EditorInfo.IME_FLAG_NO_FULLSCREEN | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        String hint = autofill(kind);
        if (hint != null) made.setAutofillHints(hint);
        made.setImportantForAutofill(hint == null ? View.IMPORTANT_FOR_AUTOFILL_NO : View.IMPORTANT_FOR_AUTOFILL_YES);
        made.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence text, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence text, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable text) {
                if (!setting && made == input) report();
            }
        });
        if (!area) made.setOnEditorActionListener((view, action, event) -> {
            if (event == null || event.getAction() == KeyEvent.ACTION_DOWN) VenuleActivity.typedReturn();
            return true;
        });
        return made;
    }

    /** Several lines. Dragging it scrolls what is around it, unless it has more text than it shows. */
    @SuppressLint("ViewConstructor")
    private static final class Area extends EditText {
        private final int slop;
        private float x, y;
        private boolean decided;
        int reported; // The height of the text the app was last told.

        Area(Context context) {
            super(context);
            slop = ViewConfiguration.get(context).getScaledTouchSlop();
            if (Build.VERSION.SDK_INT >= 28) setFallbackLineSpacing(false); // Blood's lines are all the same.
        }

        @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
            super.onLayout(changed, left, top, right, bottom);
            Layout lines = getLayout();
            if (this == input && lines != null && lines.getHeight() > bottom - top && lines.getHeight() != reported) report();
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override public boolean onTouchEvent(MotionEvent event) {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                x = event.getX();
                y = event.getY();
                decided = canScrollVertically(1) || canScrollVertically(-1);
            } else if (!decided && event.getActionMasked() == MotionEvent.ACTION_MOVE) {
                float dx = Math.abs(event.getX() - x), dy = Math.abs(event.getY() - y);
                // A finger that rested first is selecting.
                if (event.getEventTime() - event.getDownTime() >= ViewConfiguration.getLongPressTimeout()) decided = true;
                else if (Math.max(dx, dy) > slop) {
                    decided = true;
                    if (dy > dx) {
                        VenuleActivity.giveUpTouch();
                        event.setAction(MotionEvent.ACTION_CANCEL);
                    }
                }
            }
            return super.onTouchEvent(event);
        }
    }

    private static int inputType(int kind) {
        int text = InputType.TYPE_CLASS_TEXT, quiet = text | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
        switch (kind) {
            case TEXT: return text | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES | InputType.TYPE_TEXT_FLAG_AUTO_CORRECT;
            case NAME: return text | InputType.TYPE_TEXT_VARIATION_PERSON_NAME | InputType.TYPE_TEXT_FLAG_CAP_WORDS;
            case EMAIL: return text | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS;
            case PASSWORD: case NEW_PASSWORD: return text | InputType.TYPE_TEXT_VARIATION_PASSWORD;
            case CODE: case NUMBER: return InputType.TYPE_CLASS_NUMBER;
            case DECIMAL: return InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL;
            case PHONE: return InputType.TYPE_CLASS_PHONE;
            case URL: return text | InputType.TYPE_TEXT_VARIATION_URI;
            case SEARCH: return text | InputType.TYPE_TEXT_FLAG_AUTO_CORRECT;
            default: return quiet; // USERNAME and PLAIN.
        }
    }

    /** What saved logins and one-time codes look for. */
    private static String autofill(int kind) {
        switch (kind) {
            case NAME: return "name";
            case USERNAME: return "username";
            case EMAIL: return "emailAddress";
            case PASSWORD: return "password";
            case NEW_PASSWORD: return "newPassword";
            case CODE: return "smsOTPCode";
            case PHONE: return "phone";
            default: return null;
        }
    }

    /** The font Blood draws {@code face} with. */
    private static Typeface typeface(VenuleActivity activity, int face) {
        if (face >= 16) {
            Typeface own = activity.font(face);
            return own != null ? own : Typeface.DEFAULT;
        }
        if (face == 4 || face == 6) return Typeface.MONOSPACE;
        int[] weights = {400, 500, 600, 700, 400, 300};
        return Typeface.create(Typeface.DEFAULT, weights[Math.min(face, 5)], false);
    }

    /** Colors arrive as light, which is what the renderer mixes. */
    private static int color(float[] n, int at) {
        return Color.valueOf(n[at], n[at + 1], n[at + 2], n[at + 3], ColorSpace.get(ColorSpace.Named.LINEAR_SRGB))
            .convert(ColorSpace.get(ColorSpace.Named.SRGB)).toArgb();
    }

    /** Where {@code bytes} of UTF-8 end in {@code text}, never inside a character. */
    private static int unitsBefore(String text, long bytes) {
        int units = 0;
        for (long seen = 0; units < text.length() && seen < bytes; ) {
            int c = text.codePointAt(units);
            seen += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
            units += Character.charCount(c);
        }
        return units;
    }
}
