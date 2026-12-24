package dev.venule;

import android.content.Context;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.view.accessibility.AccessibilityNodeProvider;
import dev.venule.services.Typing;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * An invisible view that describes what Blood drew to TalkBack and other accessibility services.
 * Elements are read from native code when a service asks for them, never on an ordinary frame.
 */
final class Accessibility extends View {
    // ui_host_abi.h: UI_A11Y_ROLE_* and UI_A11Y_FLAG_*.
    private static final int HEADING = 5, BUTTON = 7, FIELD = 8, SWITCH = 9;
    private static final int CHECKED = 1, SELECTED = 4, DISABLED = 8, READ_ONLY = 32;
    private static final int NODE_BYTES = 64;

    private static final class Element {
        int view;        // Its number in Android's tree, which stays the same while it is on screen.
        long id;
        int role, flags, position, setSize;
        String label, value;
        final Rect bounds = new Rect();
    }

    private final AccessibilityManager manager;
    private final AccessibilityManager.AccessibilityStateChangeListener onOrOff = on -> {
        Native.watch(on);
        if (on) changed(); // Nothing was reported while it was off.
    };
    private final Map<Long, Integer> numbers = new HashMap<>();
    private final Provider provider = new Provider();
    private List<Element> elements = new ArrayList<>();
    private int lastNumber;
    private int focused = View.NO_ID, hovered = View.NO_ID;
    private boolean stale = true, notifying;

    Accessibility(Context context) {
        super(context);
        manager = context.getSystemService(AccessibilityManager.class);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
        setWillNotDraw(true);
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        Native.watch(manager.isEnabled());
        manager.addAccessibilityStateChangeListener(onOrOff);
    }

    @Override
    protected void onDetachedFromWindow() {
        manager.removeAccessibilityStateChangeListener(onOrOff);
        super.onDetachedFromWindow();
    }

    @Override
    public AccessibilityNodeProvider getAccessibilityNodeProvider() { return provider; }

    /** Animations redraw constantly, so services hear about changes at most ten times a second. */
    void changed() {
        stale = true;
        if (notifying) return;
        notifying = true;
        postDelayed(() -> {
            notifying = false;
            send(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, HOST);
        }, 100);
    }

    private static final int HOST = AccessibilityNodeProvider.HOST_VIEW_ID;

    private void send(int type, int view) {
        if (!manager.isEnabled() || getParent() == null) return;
        AccessibilityEvent event = AccessibilityEvent.obtain(type);
        event.setPackageName(getContext().getPackageName());
        event.setSource(this, view);
        if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            event.setContentChangeTypes(AccessibilityEvent.CONTENT_CHANGE_TYPE_SUBTREE);
        }
        Element element = find(view);
        if (element != null) {
            event.setClassName(className(element));
            event.getText().add(element.label);
        }
        getParent().requestSendAccessibilityEvent(this, event);
    }

    private List<Element> elements() {
        if (!stale) return elements;
        stale = false;
        byte[] bytes = Native.elements();
        ByteBuffer in = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        int count = in.getInt();
        int text = 4 + count * NODE_BYTES;
        float scale = getResources().getDisplayMetrics().density;
        List<Element> next = new ArrayList<>(count);
        Map<Long, Integer> kept = new HashMap<>();
        for (int i = 0; i < count; i++) {
            int at = 4 + i * NODE_BYTES;
            Element e = new Element();
            e.id = in.getLong(at);
            if (Typing.covers(e.id)) continue;
            float x = in.getFloat(at + 16), y = in.getFloat(at + 20);
            e.bounds.set(Math.round(x * scale), Math.round(y * scale),
                Math.round((x + in.getFloat(at + 24)) * scale), Math.round((y + in.getFloat(at + 28)) * scale));
            e.label = new String(bytes, text + in.getInt(at + 32), in.getInt(at + 36), StandardCharsets.UTF_8);
            e.value = new String(bytes, text + in.getInt(at + 40), in.getInt(at + 44), StandardCharsets.UTF_8);
            e.position = in.getInt(at + 48);
            e.setSize = in.getInt(at + 52);
            e.role = in.get(at + 56);
            e.flags = in.get(at + 57);
            Integer number = numbers.get(e.id);
            e.view = number != null ? number : ++lastNumber;
            kept.put(e.id, e.view);
            next.add(e);
        }
        numbers.clear();
        numbers.putAll(kept);
        elements = next;
        return next;
    }

    private Element find(int view) {
        if (view == HOST) return null;
        for (Element e : elements()) if (e.view == view) return e;
        return null;
    }

    private static String className(Element e) {
        switch (e.role) {
            case BUTTON: return "android.widget.Button";
            case FIELD: return "android.widget.EditText";
            case SWITCH: return "android.widget.Switch";
            default: return "android.widget.TextView";
        }
    }

    /** Touch exploration: a finger resting on an element reads it out. */
    @Override
    public boolean dispatchHoverEvent(MotionEvent event) {
        if (!manager.isTouchExplorationEnabled()) return false;
        int over = View.NO_ID;
        if (event.getActionMasked() != MotionEvent.ACTION_HOVER_EXIT) {
            for (Element e : elements()) {
                if (e.bounds.contains((int) event.getX(), (int) event.getY())) over = e.view; // The topmost wins.
            }
        }
        if (over == hovered) return over != View.NO_ID;
        int left = hovered;
        hovered = over;
        if (over != View.NO_ID) send(AccessibilityEvent.TYPE_VIEW_HOVER_ENTER, over);
        if (left != View.NO_ID) send(AccessibilityEvent.TYPE_VIEW_HOVER_EXIT, left);
        return true;
    }

    private final class Provider extends AccessibilityNodeProvider {
        @Override
        public AccessibilityNodeInfo createAccessibilityNodeInfo(int view) {
            if (view == HOST) {
                AccessibilityNodeInfo host = AccessibilityNodeInfo.obtain(Accessibility.this);
                onInitializeAccessibilityNodeInfo(host);
                for (Element e : elements()) host.addChild(Accessibility.this, e.view);
                host.setScrollable(true);
                host.addAction(AccessibilityAction.ACTION_SCROLL_FORWARD);
                host.addAction(AccessibilityAction.ACTION_SCROLL_BACKWARD);
                return host;
            }
            Element e = find(view);
            if (e == null) return null;
            AccessibilityNodeInfo info = AccessibilityNodeInfo.obtain(Accessibility.this, view);
            info.setPackageName(getContext().getPackageName());
            info.setClassName(className(e));
            info.setParent(Accessibility.this);
            int[] origin = new int[2];
            getLocationOnScreen(origin);
            Rect onScreen = new Rect(e.bounds);
            onScreen.offset(origin[0], origin[1]);
            info.setBoundsInScreen(onScreen);
            info.setVisibleToUser(true);
            info.setEnabled((e.flags & DISABLED) == 0);
            info.setSelected((e.flags & SELECTED) != 0);
            info.setHeading(e.role == HEADING);
            if (e.role == FIELD) {
                info.setText(e.value.isEmpty() ? e.label : e.value);
                info.setHintText(e.label);
                info.setShowingHintText(e.value.isEmpty());
                info.setEditable((e.flags & READ_ONLY) == 0);
            } else if (e.role == SWITCH) {
                info.setText(e.label);
                info.setCheckable(true);
                info.setChecked((e.flags & CHECKED) != 0);
            } else {
                info.setText(e.label);
                if (!e.value.isEmpty()) info.setContentDescription(e.label + ", " + e.value);
            }
            if (e.setSize > 0) {
                info.setCollectionItemInfo(AccessibilityNodeInfo.CollectionItemInfo.obtain(e.position - 1, 1, 0, 1, false));
            }
            if ((e.role == BUTTON || e.role == SWITCH || e.role == FIELD) && info.isEnabled()) {
                info.setClickable(true);
                info.addAction(AccessibilityAction.ACTION_CLICK);
            }
            info.setFocusable(true);
            info.setAccessibilityFocused(view == focused);
            info.addAction(view == focused
                ? AccessibilityAction.ACTION_CLEAR_ACCESSIBILITY_FOCUS : AccessibilityAction.ACTION_ACCESSIBILITY_FOCUS);
            return info;
        }

        @Override
        public AccessibilityNodeInfo findFocus(int kind) {
            return kind == AccessibilityNodeInfo.FOCUS_ACCESSIBILITY && find(focused) != null
                ? createAccessibilityNodeInfo(focused) : null;
        }

        @Override
        public boolean performAction(int view, int action, Bundle arguments) {
            if (action == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD || action == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD) {
                float third = getHeight() / 3f;
                Native.scroll(getWidth() / 2f, getHeight() / 2f, action == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD ? -third : third);
                send(AccessibilityEvent.TYPE_VIEW_SCROLLED, HOST);
                return true;
            }
            Element e = find(view);
            if (e == null) return false;
            switch (action) {
                case AccessibilityNodeInfo.ACTION_CLICK:
                    if ((e.flags & DISABLED) != 0) return false;
                    Native.press(e.id);
                    send(AccessibilityEvent.TYPE_VIEW_CLICKED, view);
                    return true;
                case AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS:
                    if (focused == view) return false;
                    focused = view;
                    send(AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED, view);
                    return true;
                case AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS:
                    if (focused != view) return false;
                    focused = View.NO_ID;
                    send(AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED, view);
                    return true;
                default:
                    return false;
            }
        }
    }
}
