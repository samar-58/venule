package dev.venule.services;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PointF;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.location.Location;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ViewConfiguration;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.maplibre.android.MapLibre;
import org.maplibre.android.camera.CameraPosition;
import org.maplibre.android.camera.CameraUpdate;
import org.maplibre.android.camera.CameraUpdateFactory;
import org.maplibre.android.geometry.LatLng;
import org.maplibre.android.geometry.LatLngBounds;
import org.maplibre.android.location.LocationComponent;
import org.maplibre.android.location.LocationComponentActivationOptions;
import org.maplibre.android.location.engine.LocationEngine;
import org.maplibre.android.location.engine.LocationEngineCallback;
import org.maplibre.android.location.engine.LocationEngineDefault;
import org.maplibre.android.location.engine.LocationEngineRequest;
import org.maplibre.android.location.engine.LocationEngineResult;
import org.maplibre.android.location.modes.CameraMode;
import org.maplibre.android.location.modes.RenderMode;
import org.maplibre.android.maps.MapLibreMap;
import org.maplibre.android.maps.MapLibreMapOptions;
import org.maplibre.android.maps.MapView;
import org.maplibre.android.maps.Style;
import org.maplibre.android.style.expressions.Expression;
import org.maplibre.android.style.layers.FillLayer;
import org.maplibre.android.style.layers.LineLayer;
import org.maplibre.android.style.layers.PropertyFactory;
import org.maplibre.android.style.layers.SymbolLayer;
import org.maplibre.android.style.sources.GeoJsonSource;
import org.maplibre.geojson.Feature;

/** Maps with MapLibre. Wire formats: map.blood. */
public final class Map {
    private static final java.util.Map<Integer, Open> open = new HashMap<>();
    /** More titles than this are left out: each is a picture of its own. */
    private static final int MOST_TITLES = 200;
    private static final String MARKERS = "venule-markers", LINES = "venule-lines", AREAS = "venule-areas";

    private Map() {}

    public static void open(Call call) {
        Open map = new Open(call);
        map.look(bodyOf(call));
        Runnable close = Embeds.show(call, map);
        open.put((int) call.number(0), map);
        call.onCancel(() -> {
            open.remove((int) call.number(0), map);
            close.run();
            map.close();
        });
    }

    public static void set(Call call) { if (mapOf(call) != null) mapOf(call).look(bodyOf(call)); }

    public static void show(Call call) {
        Open map = mapOf(call);
        if (map == null) return;
        map.shapes = bodyOf(call);
        map.show();
    }

    public static void move(Call call) { if (mapOf(call) != null) mapOf(call).moveTo(cameraOf(call)); }

    public static void fit(Call call) {
        Open map = mapOf(call);
        if (map == null || call.argCount() < 4) return;
        map.fit = call;
        map.fit();
    }

    /** The map in the call's slot. Without one the call fails, and otherwise it isn't answered. */
    private static Open mapOf(Call call) {
        Open map = open.get((int) call.number(0));
        if (map == null) call.fail("no map");
        return map;
    }

    private static JSONObject bodyOf(Call call) {
        try { return new JSONObject(new String(call.body, StandardCharsets.UTF_8)); } catch (JSONException e) { return new JSONObject(); }
    }

    private static double decimal(Call call, int index) {
        try { return Double.parseDouble(call.arg(index)); } catch (NumberFormatException e) { return 0; }
    }

    private static CameraPosition cameraOf(Call call) {
        return new CameraPosition.Builder().target(new LatLng(decimal(call, 1), decimal(call, 2))).zoom(decimal(call, 3)).build();
    }

    private static boolean same(CameraPosition a, CameraPosition b) {
        if (a == null || b == null || a.target == null || b.target == null) return false;
        return Math.abs(a.target.getLatitude() - b.target.getLatitude()) < 1e-6 && Math.abs(a.target.getLongitude() - b.target.getLongitude()) < 1e-6
            && Math.abs(a.zoom - b.zoom) < 0.01;
    }

    private static String colorOf(JSONObject shape) { return String.format("#%06x", shape.optInt("color") & 0xffffff); }

    /** A map from {@code open} until it is cancelled. */
    @SuppressLint("ViewConstructor")
    private static final class Open extends FrameLayout implements LocationEngineCallback<LocationEngineResult> {
        private final VenuleActivity activity = VenuleActivity.current();
        private final Call call;
        private final MapView view;
        private final LinearLayout[] corners = new LinearLayout[4]; // As in `Corner`.
        private final LocationEngine engine;
        private final float density = getResources().getDisplayMetrics().density;
        private final int slop;
        private final Runnable follow = this::follow;

        private MapLibreMap map; // Null until it is ready,
        private Style style;     // and this one until it is loaded.
        private JSONObject looks = new JSONObject();
        JSONObject shapes = new JSONObject();
        Call fit; // What to show as soon as that can be done.
        private CameraPosition camera; // Where it is, or is going,
        private CameraPosition told;   // and where the app thinks it is.
        private boolean seen, closed, byFinger, following;
        private Location here;

        private float downX, downY;
        private boolean decided, scrolling; // What a finger does in a page: moves the map, or scrolls the page.

        Open(Call call) {
            super(VenuleActivity.current());
            this.call = call;
            slop = ViewConfiguration.get(activity).getScaledTouchSlop();
            camera = told = cameraOf(call);
            MapLibre.getInstance(activity);
            engine = LocationEngineDefault.INSTANCE.getDefaultLocationEngine(activity.getApplicationContext());
            // A texture, unlike a surface, is cut off at the edges of what is around it. North is up on both phones.
            view = new MapView(activity, MapLibreMapOptions.createFromAttributes(activity).textureMode(true).camera(camera)
                .rotateGesturesEnabled(false).tiltGesturesEnabled(false).compassEnabled(false).logoEnabled(false));
            view.onCreate(null);
            addView(view, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
            for (int i = 0; i < 4; i++) {
                corners[i] = new LinearLayout(activity);
                corners[i].setOrientation(LinearLayout.VERTICAL);
                corners[i].setClipToPadding(false);
                LayoutParams at = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT,
                    (i < 2 ? Gravity.TOP : Gravity.BOTTOM) | (i % 2 == 0 ? Gravity.LEFT : Gravity.RIGHT));
                // Not over whom the map is from, at the bottom.
                at.setMargins(px(8), px(8), px(8), px(i < 2 ? 8 : 32));
                addView(corners[i], at);
            }
            view.addOnDidFailLoadingMapListener(why -> call.send("failed", why == null ? "can't load the map" : why));
            view.getMapAsync(this::ready);
        }

        private int px(float points) { return Math.round(points * density); }

        private void ready(MapLibreMap made) {
            if (closed) return;
            map = made;
            map.moveCamera(CameraUpdateFactory.newCameraPosition(camera));
            map.addOnCameraMoveStartedListener(why -> byFinger = why != MapLibreMap.OnCameraMoveStartedListener.REASON_DEVELOPER_ANIMATION);
            map.addOnCameraIdleListener(this::rested);
            map.addOnMapClickListener(this::tapped);
            loadStyle();
            call.send("ready");
            fit();
        }

        @Override protected void onSizeChanged(int width, int height, int oldWidth, int oldHeight) {
            super.onSizeChanged(width, height, oldWidth, oldHeight);
            if (fit != null) post(this::fit);
        }

        // ---- Where it is ----

        void moveTo(CameraPosition to) {
            if (same(to, camera)) return;
            camera = to;
            go(CameraUpdateFactory.newCameraPosition(to));
        }

        private void go(CameraUpdate to) {
            if (map == null) return;
            if (seen) map.animateCamera(to, 400); else map.moveCamera(to);
        }

        void fit() {
            if (fit == null || map == null || view.getWidth() == 0 || view.getHeight() == 0) return;
            LatLngBounds.Builder all = new LatLngBounds.Builder();
            LatLng first = null;
            boolean one = true; // One place has no size to fit.
            for (int i = 2; i + 1 < fit.argCount(); i += 2) {
                LatLng at = new LatLng(decimal(fit, i), decimal(fit, i + 1));
                if (first == null) first = at; else if (!at.equals(first)) one = false;
                all.include(at);
            }
            int margin = Math.min(px(fit.number(1)), Math.min(view.getWidth(), view.getHeight()) / 3);
            fit = null;
            if (one) moveTo(new CameraPosition.Builder().target(first).zoom(15).build());
            else go(CameraUpdateFactory.newLatLngBounds(all.build(), margin));
        }

        private void rested() {
            CameraPosition now = map.getCameraPosition();
            if (closed || now.target == null) return;
            camera = now;
            if (same(now, told)) return;
            told = now;
            LatLngBounds seen = map.getProjection().getVisibleRegion().latLngBounds;
            call.send("moved", text(now.target.getLatitude()), text(now.target.getLongitude()), text(now.zoom), text(seen.getLatSouth()),
                text(seen.getLonWest()), text(seen.getLatNorth()), text(seen.getLonEast()), String.valueOf(byFinger));
        }

        private static String text(double number) { return String.valueOf(number); }

        private boolean tapped(LatLng at) {
            PointF on = map.getProjection().toScreenLocation(at);
            float near = px(12); // A finger is wider than a point.
            List<Feature> found = map.queryRenderedFeatures(new RectF(on.x - near, on.y - near, on.x + near, on.y + near), MARKERS);
            if (found.isEmpty()) call.send("tapped", text(at.getLatitude()), text(at.getLongitude()));
            else call.send("marker", found.get(0).getStringProperty("id"));
            return true;
        }

        // ---- What is on it ----

        void look(JSONObject to) {
            JSONObject old = looks;
            looks = to;
            if (!to.optString("style").equals(old.optString("style"))) loadStyle();
            else if (to.optBoolean("dark") != old.optBoolean("dark")) show(); // Titles have another color.
            if (to.optBoolean("dark") != old.optBoolean("dark") || !String.valueOf(to.optJSONArray("buttons")).equals(String.valueOf(old.optJSONArray("buttons")))) placeButtons();
            follow();
        }

        private void loadStyle() {
            if (map == null) return;
            style = null;
            map.setStyle(looks.optString("style"), loaded -> {
                if (closed) return;
                style = loaded;
                show();
                following = false; // What it drew belonged to the last style.
                follow();
            });
        }

        void show() {
            if (style == null) return;
            source(AREAS, features("areas", "Polygon"));
            source(LINES, features("lines", "LineString"));
            source(MARKERS, markers());
            if (style.getLayer(MARKERS) != null) return;
            style.addLayer(new FillLayer(AREAS, AREAS).withProperties(PropertyFactory.fillColor(Expression.toColor(Expression.get("color"))), PropertyFactory.fillOpacity(0.2f)));
            // Opacity goes for the edge too, so that is a line of its own.
            style.addLayer(lines(AREAS + "-edges", AREAS));
            style.addLayer(lines(LINES, LINES));
            style.addLayer(new SymbolLayer(MARKERS, MARKERS).withProperties(PropertyFactory.iconImage(Expression.get("picture")),
                PropertyFactory.iconAllowOverlap(true), PropertyFactory.iconIgnorePlacement(true)));
        }

        private static LineLayer lines(String name, String source) {
            return new LineLayer(name, source).withProperties(PropertyFactory.lineColor(Expression.toColor(Expression.get("color"))),
                PropertyFactory.lineWidth(Expression.get("width")), PropertyFactory.lineCap("round"), PropertyFactory.lineJoin("round"));
        }

        private void source(String name, JSONArray features) {
            String json;
            try {
                json = new JSONObject().put("type", "FeatureCollection").put("features", features).toString();
            } catch (JSONException e) { return; }
            GeoJsonSource known = style.getSourceAs(name);
            if (known != null) known.setGeoJson(json); else style.addSource(new GeoJsonSource(name, json));
        }

        private static JSONArray place(JSONObject at) throws JSONException { return new JSONArray().put(at.getDouble("longitude")).put(at.getDouble("latitude")); }

        private static JSONObject feature(String type, JSONArray coordinates, JSONObject properties) throws JSONException {
            return new JSONObject().put("type", "Feature").put("properties", properties)
                .put("geometry", new JSONObject().put("type", type).put("coordinates", coordinates));
        }

        private JSONArray features(String name, String type) {
            JSONArray out = new JSONArray(), all = shapes.optJSONArray(name);
            for (int i = 0; all != null && i < all.length(); i++) {
                try {
                    JSONObject one = all.getJSONObject(i);
                    JSONArray given = one.getJSONArray("points"), points = new JSONArray();
                    boolean area = type.equals("Polygon");
                    if (given.length() < (area ? 3 : 2)) continue;
                    for (int k = 0; k < given.length(); k++) points.put(place(given.getJSONObject(k)));
                    if (area) points.put(points.get(0)); // It ends where it began.
                    out.put(feature(type, area ? new JSONArray().put(points) : points, new JSONObject().put("color", colorOf(one)).put("width", one.optDouble("width", 2))));
                } catch (JSONException ignored) { } // The others can still be drawn.
            }
            return out;
        }

        private JSONArray markers() {
            JSONArray out = new JSONArray(), all = shapes.optJSONArray("markers");
            for (int i = 0; all != null && i < all.length(); i++) {
                try {
                    JSONObject one = all.getJSONObject(i);
                    String title = all.length() > MOST_TITLES ? "" : one.optString("title"), color = colorOf(one);
                    String picture = "venule " + color + (looks.optBoolean("dark") ? " dark " : " light ") + title;
                    if (style.getImage(picture) == null) style.addImage(picture, draw(color, title));
                    out.put(feature("Point", place(one.getJSONObject("at")), new JSONObject().put("id", one.getString("id")).put("picture", picture)));
                } catch (JSONException ignored) { }
            }
            return out;
        }

        /** A pin that points at the middle of the picture, with its title under that. */
        private Bitmap draw(String color, String title) {
            Paint words = new Paint(Paint.ANTI_ALIAS_FLAG);
            words.setTextSize(px(12) * getResources().getConfiguration().fontScale);
            words.setTextAlign(Paint.Align.CENTER);
            words.setFakeBoldText(true);
            boolean dark = looks.optBoolean("dark");
            if (title.length() > 28) title = title.substring(0, 27).trim() + "…";
            float line = title.isEmpty() ? 0 : words.getFontSpacing(), half = Math.max(px(36), line + px(4));
            int width = Math.round(Math.max(px(30), words.measureText(title) + px(8)));
            Bitmap made = Bitmap.createBitmap(width, Math.round(half * 2), Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(made);
            float x = width / 2f, radius = px(12), y = half - px(22);
            Path pin = new Path();
            pin.addCircle(x, y, radius, Path.Direction.CW);
            Path tip = new Path();
            tip.moveTo(x - radius * 0.86f, y + radius * 0.5f);
            tip.lineTo(x, half);
            tip.lineTo(x + radius * 0.86f, y + radius * 0.5f);
            tip.close();
            pin.op(tip, Path.Op.UNION);
            Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
            fill.setColor(android.graphics.Color.parseColor(color));
            canvas.drawPath(pin, fill);
            fill.setColor(0xffffffff);
            fill.setStyle(Paint.Style.STROKE);
            fill.setStrokeWidth(px(1.5f));
            canvas.drawPath(pin, fill);
            fill.setStyle(Paint.Style.FILL);
            canvas.drawCircle(x, y, px(4), fill);
            if (title.isEmpty()) return made;
            float base = half + line * 0.85f + px(2);
            words.setStyle(Paint.Style.STROKE);
            words.setStrokeWidth(px(3));
            words.setColor(dark ? 0xcc000000 : 0xccffffff); // Can be read on anything.
            canvas.drawText(title, x, base, words);
            words.setStyle(Paint.Style.FILL);
            words.setColor(dark ? 0xffffffff : 0xff202124);
            canvas.drawText(title, x, base, words);
            return made;
        }

        private void placeButtons() {
            for (LinearLayout corner : corners) corner.removeAllViews();
            JSONArray all = looks.optJSONArray("buttons");
            boolean dark = looks.optBoolean("dark");
            for (int i = 0; all != null && i < all.length(); i++) {
                JSONObject one = all.optJSONObject(i);
                if (one == null) continue;
                Button button = new Button(activity);
                button.setText(one.optString("label"));
                button.setAllCaps(false);
                button.setTextColor(dark ? 0xffffffff : 0xff202124);
                GradientDrawable shape = new GradientDrawable();
                shape.setCornerRadius(px(24));
                shape.setColor(dark ? 0xff2c2c2e : 0xffffffff);
                button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x40808080), shape, null));
                button.setMinimumWidth(px(48));
                button.setMinWidth(px(48));
                button.setMinimumHeight(px(48));
                button.setMinHeight(px(48));
                button.setPadding(px(16), 0, px(16), 0);
                button.setOnClickListener(pressed -> call.send("button", one.optString("id")));
                int corner = List.of("TopLeft", "TopRight", "BottomLeft", "BottomRight").indexOf(one.optString("corner"));
                if (corner < 0) corner = 1;
                LinearLayout.LayoutParams at = new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                at.gravity = corner % 2 == 0 ? Gravity.LEFT : Gravity.RIGHT;
                at.setMargins(px(4), px(4), px(4), px(4)); // Room for its shadow.
                corners[corner].addView(button, at);
            }
        }

        // ---- Fingers in a page ----

        @Override public boolean dispatchTouchEvent(MotionEvent event) {
            if (!looks.optBoolean("in_page")) return super.dispatchTouchEvent(event);
            int action = event.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downX = event.getRawX();
                downY = event.getRawY();
                decided = scrolling = false;
            }
            if (action == MotionEvent.ACTION_POINTER_DOWN && !scrolling) decided = true; // Two move the map.
            if (scrolling) {
                if (action == MotionEvent.ACTION_MOVE) drag(1, event.getRawX(), event.getRawY());
                if (action == MotionEvent.ACTION_POINTER_UP && event.getActionIndex() == 0 || action == MotionEvent.ACTION_UP) {
                    drag(2, event.getRawX(), event.getRawY());
                    scrolling = false;
                    decided = true;
                } else if (action == MotionEvent.ACTION_CANCEL) drag(3, event.getRawX(), event.getRawY());
                return true;
            }
            if (!decided && action == MotionEvent.ACTION_MOVE) {
                if (Math.hypot(event.getRawX() - downX, event.getRawY() - downY) <= slop) return true;
                scrolling = true;
                MotionEvent over = MotionEvent.obtain(event);
                over.setAction(MotionEvent.ACTION_CANCEL);
                super.dispatchTouchEvent(over);
                over.recycle();
                drag(0, downX, downY);
                drag(1, event.getRawX(), event.getRawY());
                return true;
            }
            return super.dispatchTouchEvent(event);
        }

        /** The map moves with the page, so only where the finger is on the screen says how far it has gone. */
        private void drag(int phase, float x, float y) {
            int[] at = new int[2];
            activity.getWindow().getDecorView().getLocationOnScreen(at);
            VenuleActivity.dragged(phase, x - at[0], y - at[1]);
        }

        // ---- Where the phone is ----

        private boolean mayKnow() {
            return activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || activity.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        }

        @SuppressLint("MissingPermission")
        private void follow() {
            removeCallbacks(follow);
            boolean wanted = seen && !closed && looks.optBoolean("me");
            if (wanted && !mayKnow()) postDelayed(follow, 1000); // Someone may be answering that now.
            boolean on = wanted && style != null && mayKnow();
            if (on == following) return;
            following = on;
            engine.removeLocationUpdates(this);
            if (map == null) return;
            LocationComponent me = map.getLocationComponent();
            if (!on) {
                if (me.isLocationComponentActivated() && style != null) me.setLocationComponentEnabled(false);
                return;
            }
            LocationEngineRequest often = new LocationEngineRequest.Builder(1000).setFastestInterval(1000).setPriority(LocationEngineRequest.PRIORITY_HIGH_ACCURACY).build();
            me.activateLocationComponent(LocationComponentActivationOptions.builder(activity, style).locationEngine(engine).locationEngineRequest(often).build());
            me.setLocationComponentEnabled(true);
            me.setCameraMode(CameraMode.NONE);
            me.setRenderMode(RenderMode.NORMAL);
            engine.requestLocationUpdates(often, this, activity.getMainLooper());
        }

        @Override public void onSuccess(LocationEngineResult result) {
            Location at = result == null ? null : result.getLastLocation();
            if (at == null || closed || here != null && at.distanceTo(here) < 1 && Math.abs(at.getAccuracy() - here.getAccuracy()) < 1) return;
            here = at;
            call.send("here", text(at.getLatitude()), text(at.getLongitude()), text(at.getAccuracy()));
        }
        @Override public void onFailure(Exception e) {} // It goes on trying.

        // ---- While it is seen ----

        /** Runs when the app is left or comes back, and when the app stops or starts drawing the map. */
        @Override protected void onWindowVisibilityChanged(int visibility) {
            super.onWindowVisibilityChanged(visibility);
            boolean now = visibility == VISIBLE;
            if (closed || now == seen) return;
            seen = now;
            if (now) { view.onStart(); view.onResume(); }
            follow();
            if (!now) { view.onPause(); view.onStop(); }
        }

        void close() {
            if (closed) return;
            closed = true;
            removeCallbacks(follow);
            engine.removeLocationUpdates(this);
            if (seen) { view.onPause(); view.onStop(); }
            seen = false;
            view.onDestroy();
        }
    }
}
