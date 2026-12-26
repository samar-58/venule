package dev.venule;

import android.content.Context;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction;
import android.view.accessibility.AccessibilityNodeProvider;
import dev.venule.services.Languages;
import dev.venule.services.Typing;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * An invisible view that describes what Blood drew to TalkBack and other accessibility services.
 * Elements are read from native code when a service asks for them, never on an ordinary frame. What they are and
 * how they are written down is in framework/core/accessible.blood.
 */
final class Accessibility extends View {
    private static final int TEXT = 0, HEADING = 1, BUTTON = 2, LINK = 3, IMAGE = 4, SWITCH = 5, TAB = 6, FIELD = 7,
        ADJUSTABLE = 8, LIST = 9, PAGES = 10, SHEET = 11;
    private static final int CAN_PRESS = 1, DISABLED = 2, SELECTED = 4, CAN_BE_ON = 8, IS_ON = 16, CAN_OPEN = 32, IS_OPEN = 64,
        READ_ONLY = 128, SECRET = 256, LINES = 512, CAN_ADJUST = 1024, SEEN = 2048, SIDEWAYS = 4096, FORWARD = 8192, BACK = 16384,
        TURNED = 32768;
    /** What to ask Blood for. */
    private static final int ASK_PRESS = 1, ASK_REVEAL = 2, ASK_FORWARD = 3, ASK_BACK = 4, ASK_MORE = 5, ASK_LESS = 6, ASK_ACTION = 16;
    /** The first number of our own actions, away from Android's. */
    private static final int ACTIONS = 0x7E000000;

    private static final class Element {
        int view;        // Its number in Android's tree, which stays the same while it is on screen.
        long id, list;
        int role, bits, held, position, count;
        String label, value, hint;
        String[] actions;
        final Rect bounds = new Rect();

        boolean is(int bit) { return (bits & bit) != 0; }
        boolean scrolls() { return role == LIST || role == PAGES; }
    }

    private final AccessibilityManager manager;
    private final AccessibilityManager.AccessibilityStateChangeListener onOrOff = on -> {
        Native.watch(on);
        if (on) changed(); // Nothing was reported while it was off.
    };
    private final Map<Long, Integer> numbers = new HashMap<>();
    private final Map<Long, Long> left = new HashMap<>(); // The element that had the focus on each screen.
    private final Provider provider = new Provider();
    private List<Element> elements = new ArrayList<>();
    private byte[] read = {};
    private long screen, start, focusedId;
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
            if (manager.isTouchExplorationEnabled()) {
                byte[] before = read;
                long from = screen;
                elements();
                if (Arrays.equals(before, read)) return;
                send(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, HOST);
                if (from != 0 && from != screen) follow(from);
            } else {
                send(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, HOST);
            }
        }, 100);
    }

    /** Another screen or sheet came up. TalkBack goes back to where it was on it, or to its title. */
    private void follow(long from) {
        if (left.size() > 64) left.clear();
        left.put(from, focusedId);
        if (find(focused) != null) return; // A tab, for one, is still there.
        Long before = left.get(screen);
        Element next = before == null ? null : withId(before);
        if (next == null) next = withId(start);
        if (next != null) provider.performAction(next.view, AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null);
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
            if (type == AccessibilityEvent.TYPE_VIEW_SCROLLED) describeScroll(event, element);
        }
        getParent().requestSendAccessibilityEvent(this, event);
    }

    private void describeScroll(AccessibilityEvent event, Element list) {
        event.setScrollable(true);
        int first = 0, last = 0, count = 0;
        if (list.role == PAGES) {
            first = last = list.position;
            count = list.count;
        } else for (Element e : elements()) {
            if (e.list != list.id || !e.is(SEEN) || e.count == 0) continue;
            if (first == 0) first = e.position;
            last = e.position;
            count = e.count;
        }
        if (count == 0) return;
        event.setItemCount(count);
        event.setFromIndex(first - 1);
        event.setToIndex(last - 1);
    }

    private List<Element> elements() {
        if (!stale) return elements;
        read = VenuleActivity.elements();
        stale = false;
        List<Element> next = new ArrayList<>();
        Map<Long, Integer> kept = new HashMap<>();
        ByteBuffer in = ByteBuffer.wrap(read).order(ByteOrder.LITTLE_ENDIAN);
        float scale = getResources().getDisplayMetrics().density;
        int total = in.remaining() < 20 ? 0 : in.getInt();
        if (total > 0) {
            screen = in.getLong();
            start = in.getLong();
        }
        for (int i = 0; i < total; i++) {
            Element e = new Element();
            e.id = in.getLong();
            e.list = in.getLong();
            float x = in.getFloat(), y = in.getFloat(), w = in.getFloat(), h = in.getFloat();
            e.bounds.set(Math.round(x * scale), Math.round(y * scale), Math.round((x + w) * scale), Math.round((y + h) * scale));
            e.role = in.getInt();
            int bits = in.getInt();
            e.bits = bits & 0xFFFF;
            e.held = (bits >>> 16) - 1;
            e.position = in.getInt();
            e.count = in.getInt();
            e.label = text(in);
            e.value = text(in);
            e.hint = text(in);
            e.actions = new String[in.getInt()];
            for (int k = 0; k < e.actions.length; k++) e.actions[k] = text(in);
            if (e.role == SHEET || Typing.covers(e.id)) continue;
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

    private static String text(ByteBuffer in) {
        byte[] bytes = new byte[in.getInt()];
        in.get(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private Element find(int view) {
        if (view == HOST || view == View.NO_ID) return null;
        for (Element e : elements()) if (e.view == view) return e;
        return null;
    }

    private Element withId(long id) {
        for (Element e : elements()) if (e.id == id) return e;
        return null;
    }

    private static String className(Element e) {
        switch (e.role) {
            case BUTTON: case TAB: return "android.widget.Button";
            case FIELD: return "android.widget.EditText";
            case SWITCH: return "android.widget.Switch";
            case IMAGE: return "android.widget.ImageView";
            case ADJUSTABLE: return "android.widget.SeekBar";
            case LIST: return e.is(SIDEWAYS) ? "android.widget.HorizontalScrollView" : "android.widget.ListView";
            case PAGES: return "androidx.viewpager.widget.ViewPager";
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
                if (!e.scrolls() && e.is(SEEN) && e.bounds.contains((int) event.getX(), (int) event.getY())) over = e.view; // The topmost wins.
            }
        }
        if (over == hovered) return over != View.NO_ID;
        int left = hovered;
        hovered = over;
        if (over != View.NO_ID) send(AccessibilityEvent.TYPE_VIEW_HOVER_ENTER, over);
        if (left != View.NO_ID) send(AccessibilityEvent.TYPE_VIEW_HOVER_EXIT, left);
        return true;
    }

    private static String joined(String... parts) {
        StringBuilder out = new StringBuilder();
        for (String part : parts) {
            if (part.isEmpty()) continue;
            if (out.length() > 0) out.append(", ");
            out.append(part);
        }
        return out.toString();
    }

    private final class Provider extends AccessibilityNodeProvider {
        @Override
        public AccessibilityNodeInfo createAccessibilityNodeInfo(int view) {
            if (view == HOST) {
                AccessibilityNodeInfo host = AccessibilityNodeInfo.obtain(Accessibility.this);
                onInitializeAccessibilityNodeInfo(host);
                for (Element e : elements()) if (withId(e.list) == null) host.addChild(Accessibility.this, e.view);
                return host;
            }
            Element e = find(view);
            if (e == null) return null;
            AccessibilityNodeInfo info = AccessibilityNodeInfo.obtain(Accessibility.this, view);
            info.setPackageName(getContext().getPackageName());
            info.setClassName(className(e));
            Element list = withId(e.list);
            if (list != null) info.setParent(Accessibility.this, list.view);
            else info.setParent(Accessibility.this);
            int[] origin = new int[2];
            getLocationOnScreen(origin);
            Rect onScreen = new Rect(e.bounds);
            onScreen.offset(origin[0], origin[1]);
            info.setBoundsInScreen(onScreen);
            info.setVisibleToUser(e.is(SEEN));
            info.setEnabled(!e.is(DISABLED));
            if (e.scrolls()) describeList(info, e);
            else describe(info, e, list != null);
            return info;
        }

        private void describeList(AccessibilityNodeInfo info, Element list) {
            int count = list.count;
            for (Element e : elements()) {
                if (e.list != list.id) continue;
                info.addChild(Accessibility.this, e.view);
                count = Math.max(count, e.count);
            }
            if (!list.label.isEmpty()) info.setContentDescription(list.label);
            if (count > 0) {
                info.setCollectionInfo(AccessibilityNodeInfo.CollectionInfo.obtain(list.is(SIDEWAYS) ? 1 : count, list.is(SIDEWAYS) ? count : 1, false));
            }
            info.setScrollable(true);
            // TalkBack goes on through these when it reaches the last element that can be seen.
            if (list.is(FORWARD)) {
                info.addAction(AccessibilityAction.ACTION_SCROLL_FORWARD);
                info.addAction(!list.is(SIDEWAYS) ? AccessibilityAction.ACTION_SCROLL_DOWN
                    : list.is(TURNED) ? AccessibilityAction.ACTION_SCROLL_LEFT : AccessibilityAction.ACTION_SCROLL_RIGHT);
            }
            if (list.is(BACK)) {
                info.addAction(AccessibilityAction.ACTION_SCROLL_BACKWARD);
                info.addAction(!list.is(SIDEWAYS) ? AccessibilityAction.ACTION_SCROLL_UP
                    : list.is(TURNED) ? AccessibilityAction.ACTION_SCROLL_RIGHT : AccessibilityAction.ACTION_SCROLL_LEFT);
            }
        }

        private void describe(AccessibilityNodeInfo info, Element e, boolean inList) {
            info.setSelected(e.is(SELECTED));
            info.setHeading(e.role == HEADING);
            boolean counted = e.count > 0;
            if (counted && inList) {
                info.setCollectionItemInfo(AccessibilityNodeInfo.CollectionItemInfo.obtain(e.position - 1, 1, 0, 1, e.role == HEADING, e.is(SELECTED)));
            }
            String place = counted && !inList ? Languages.place(e.position, e.count) : "";
            if (e.role == FIELD) {
                info.setText(e.value.isEmpty() ? e.label : e.value);
                info.setHintText(joined(e.label, e.hint));
                info.setShowingHintText(e.value.isEmpty());
                info.setEditable(!e.is(READ_ONLY));
                info.setPassword(e.is(SECRET));
                info.setMultiLine(e.is(LINES));
            } else {
                info.setText(e.label);
                String state = joined(e.value, place);
                if (Build.VERSION.SDK_INT >= 30 && !state.isEmpty()) {
                    info.setStateDescription(state);
                    state = "";
                }
                String all = joined(e.label, state, e.hint);
                if (!all.equals(e.label) || e.role == IMAGE || e.role == ADJUSTABLE) info.setContentDescription(all);
            }
            if (e.is(CAN_BE_ON)) {
                info.setCheckable(true);
                info.setChecked(e.is(IS_ON));
            }
            // Android has no class for these. AndroidX uses this name for the same.
            if (e.role == TAB) info.getExtras().putCharSequence("AccessibilityNodeInfo.roleDescription", Languages.word("tab", "Tab"));
            if (e.role == LINK) info.getExtras().putCharSequence("AccessibilityNodeInfo.roleDescription", Languages.word("link", "Link"));
            if (e.is(CAN_PRESS)) {
                info.setClickable(true);
                info.addAction(AccessibilityAction.ACTION_CLICK);
                // TalkBack says from these whether it is open.
                if (e.is(CAN_OPEN)) info.addAction(e.is(IS_OPEN) ? AccessibilityAction.ACTION_COLLAPSE : AccessibilityAction.ACTION_EXPAND);
            }
            if (e.is(CAN_ADJUST)) {
                info.addAction(AccessibilityAction.ACTION_SCROLL_FORWARD);
                info.addAction(AccessibilityAction.ACTION_SCROLL_BACKWARD);
            }
            for (int k = 0; k < e.actions.length; k++) {
                info.addAction(new AccessibilityAction(k == e.held ? AccessibilityNodeInfo.ACTION_LONG_CLICK : ACTIONS + k, e.actions[k]));
            }
            info.setLongClickable(e.held >= 0);
            info.setFocusable(true);
            info.addAction(AccessibilityAction.ACTION_SHOW_ON_SCREEN);
            info.setAccessibilityFocused(e.view == focused);
            info.addAction(e.view == focused
                ? AccessibilityAction.ACTION_CLEAR_ACCESSIBILITY_FOCUS : AccessibilityAction.ACTION_ACCESSIBILITY_FOCUS);
        }

        @Override
        public AccessibilityNodeInfo findFocus(int kind) {
            return kind == AccessibilityNodeInfo.FOCUS_ACCESSIBILITY && find(focused) != null
                ? createAccessibilityNodeInfo(focused) : null;
        }

        @Override
        public boolean performAction(int view, int action, Bundle arguments) {
            Element e = find(view);
            if (e == null) return false;
            if (action == AccessibilityAction.ACTION_SHOW_ON_SCREEN.getId()) return ask(ASK_REVEAL, e);
            if (e.scrolls() || e.is(CAN_ADJUST)) {
                int left = AccessibilityAction.ACTION_SCROLL_LEFT.getId(), right = AccessibilityAction.ACTION_SCROLL_RIGHT.getId();
                boolean on = action == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD || action == (e.is(TURNED) ? left : right)
                    || action == AccessibilityAction.ACTION_SCROLL_DOWN.getId();
                boolean back = action == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD || action == (e.is(TURNED) ? right : left)
                    || action == AccessibilityAction.ACTION_SCROLL_UP.getId();
                if (on || back) {
                    if (!e.scrolls()) return ask(on ? ASK_MORE : ASK_LESS, e);
                    if (!e.is(on ? FORWARD : BACK)) return false;
                    ask(on ? ASK_FORWARD : ASK_BACK, e);
                    send(AccessibilityEvent.TYPE_VIEW_SCROLLED, view);
                    return true;
                }
            }
            if (action >= ACTIONS && action < ACTIONS + e.actions.length) return ask(ASK_ACTION + action - ACTIONS, e);
            switch (action) {
                case AccessibilityNodeInfo.ACTION_LONG_CLICK:
                    if (e.held < 0) return false;
                    ask(ASK_ACTION + e.held, e);
                    send(AccessibilityEvent.TYPE_VIEW_LONG_CLICKED, view);
                    return true;
                case AccessibilityNodeInfo.ACTION_CLICK:
                case AccessibilityNodeInfo.ACTION_EXPAND:
                case AccessibilityNodeInfo.ACTION_COLLAPSE:
                    if (!e.is(CAN_PRESS)) return false;
                    ask(ASK_PRESS, e);
                    send(AccessibilityEvent.TYPE_VIEW_CLICKED, view);
                    return true;
                case AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS:
                    if (focused == view) return false;
                    focused = view;
                    focusedId = e.id;
                    ask(ASK_REVEAL, e); // It may be partly scrolled away.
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

        private boolean ask(int what, Element e) {
            VenuleActivity.assist(what, e.id);
            return true;
        }
    }
}
