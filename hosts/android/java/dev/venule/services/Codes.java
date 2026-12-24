package dev.venule.services;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Finds QR codes, and EAN and UPC barcodes, in a grey picture. Android has no reader of its own.
 * Uses nothing of Android's, so hosts/android/codes.test.ts can test it on a computer.
 */
final class Codes {
    static final class Code {
        /** As in examples/host/live_camera.blood. A UPC-A code is an "ean-13" with a 0 in front. */
        final String kind, text;
        /** Four corners in the picture's pixels: x, y, x, y and so on. */
        final float[] corners;
        Code(String kind, String text, float[] corners) { this.kind = kind; this.text = text; this.corners = corners; }
    }

    private Codes() {}

    /**
     * Everything found in {@code grey}, a row of {@code width} bytes after the other. A camera's pictures come one
     * after the other, so each {@code turn}, counting up, also looks in one of the ways that are seldom needed:
     * for blurred or noisy barcodes, or light QR codes on a dark ground. After four turns it has tried all.
     */
    static List<Code> read(byte[] grey, int width, int height, boolean qr, boolean bars, int turn) {
        List<Code> found = new ArrayList<>();
        if (qr) {
            // Half the size is quicker, and has less noise. Small codes need every pixel, and blurred ones fewer.
            Picture whole = new Picture(grey, width, height, turn % 4 == 3);
            Picture half = whole.half();
            Picture[] sizes = {half, whole, half.half()};
            for (int i = 0; i < sizes.length && found.isEmpty(); i++) {
                float scale = (float) width / sizes[i].width;
                for (Code code : new Qr(sizes[i]).read()) {
                    for (int c = 0; c < 8; c++) code.corners[c] *= scale;
                    found.add(code);
                }
            }
        }
        if (bars) found.addAll(new Bars(grey, width, height).read(turn));
        return found;
    }

    // ---- The picture ----

    private static final class Picture {
        private static final int BLOCK = 8;
        /** Differences smaller than this in a block are noise or shade. */
        private static final int FLAT = 16;

        final byte[] grey;
        final int width, height;
        private final int across;
        private final int[] limits; // For each block, what is darker than this is dark.

        Picture(byte[] grey, int width, int height, boolean inverted) {
            if (inverted) {
                byte[] turned = new byte[width * height];
                for (int i = 0; i < turned.length; i++) turned[i] = (byte) ~grey[i];
                grey = turned;
            }
            this.grey = grey;
            this.width = width;
            this.height = height;
            across = (width + BLOCK - 1) / BLOCK;
            limits = limits();
        }

        Picture half() {
            int w = width / 2, h = height / 2;
            byte[] out = new byte[w * h];
            for (int y = 0; y < h; y++) {
                int a = y * 2 * width, b = a + width, to = y * w;
                for (int x = 0; x < w; x++, a += 2, b += 2) {
                    out[to + x] = (byte) (((grey[a] & 255) + (grey[a + 1] & 255) + (grey[b] & 255) + (grey[b + 1] & 255) + 2) >> 2);
                }
            }
            return new Picture(out, w, h, false);
        }

        /** Dark and light are told apart by what is around, because light rarely falls evenly. */
        private int[] limits() {
            int down = (height + BLOCK - 1) / BLOCK;
            int[] mean = new int[across * down];
            for (int by = 0; by < down; by++) {
                for (int bx = 0; bx < across; bx++) {
                    int sum = 0, count = 0, least = 255, most = 0;
                    for (int y = by * BLOCK; y < Math.min(height, (by + 1) * BLOCK); y++) {
                        int end = y * width + Math.min(width, (bx + 1) * BLOCK);
                        for (int i = y * width + bx * BLOCK; i < end; i++) {
                            int value = grey[i] & 255;
                            sum += value;
                            count++;
                            if (value < least) least = value;
                            if (value > most) most = value;
                        }
                    }
                    int average = sum / count;
                    if (most - least <= FLAT) {
                        // All dark or all light. It is dark if it is darker than where its neighbours change.
                        average = least / 2;
                        if (bx > 0 && by > 0) {
                            int near = (mean[(by - 1) * across + bx] + 2 * mean[by * across + bx - 1] + mean[(by - 1) * across + bx - 1]) / 4;
                            if (least < near) average = near;
                        }
                    }
                    mean[by * across + bx] = average;
                }
            }
            int[] out = new int[mean.length];
            for (int by = 0; by < down; by++) {
                for (int bx = 0; bx < across; bx++) {
                    int cx = Math.max(2, Math.min(across - 3, bx)), cy = Math.max(2, Math.min(down - 3, by)), sum = 0, count = 0;
                    for (int y = Math.max(0, cy - 2); y <= Math.min(down - 1, cy + 2); y++) {
                        for (int x = Math.max(0, cx - 2); x <= Math.min(across - 1, cx + 2); x++) { sum += mean[y * across + x]; count++; }
                    }
                    out[by * across + bx] = sum / count;
                }
            }
            return out;
        }

        boolean dark(int x, int y) { return (grey[y * width + x] & 255) <= limits[y / BLOCK * across + x / BLOCK]; }

        /** How much darker than its surroundings a point is. Outside the picture it is 0. */
        float darkness(float x, float y) {
            int left = (int) Math.floor(x - 0.5f), top = (int) Math.floor(y - 0.5f);
            if (left < 0 || top < 0 || left + 1 >= width || top + 1 >= height) return 0;
            float fx = x - 0.5f - left, fy = y - 0.5f - top;
            int at = top * width + left;
            float upper = (grey[at] & 255) * (1 - fx) + (grey[at + 1] & 255) * fx;
            float lower = (grey[at + width] & 255) * (1 - fx) + (grey[at + width + 1] & 255) * fx;
            return limits[(int) y / BLOCK * across + (int) x / BLOCK] - (upper * (1 - fy) + lower * fy);
        }
    }

    // ---- QR codes ----

    /** One of the three square marks in a code's corners. */
    private static final class Mark {
        float x, y, module;
        int seen = 1;
        Mark(float x, float y, float module) { this.x = x; this.y = y; this.module = module; }
    }

    private static final class Qr {
        private static final int MOST_MARKS = 12, MOST_TRIES = 24;

        private final Picture picture;
        private final List<Mark> marks = new ArrayList<>();

        Qr(Picture picture) { this.picture = picture; }

        List<Code> read() {
            List<Code> found = new ArrayList<>();
            findMarks();
            marks.sort((a, b) -> b.seen - a.seen);
            while (marks.size() > MOST_MARKS) marks.remove(marks.size() - 1);
            List<Mark[]> tries = threes();
            int count = 0;
            for (Mark[] three : tries) {
                if (!marks.contains(three[0]) || !marks.contains(three[1]) || !marks.contains(three[2])) continue;
                if (++count > MOST_TRIES) break;
                Code code = read(three);
                if (code == null) continue;
                found.add(code);
                marks.removeAll(Arrays.asList(three));
            }
            return found;
        }

        // A line through a mark's middle is dark, light, dark, light and dark for 1, 1, 3, 1 and 1 modules.

        private void findMarks() {
            int[] runs = new int[5];
            for (int y = 1; y < picture.height; y += 2) {
                Arrays.fill(runs, 0);
                boolean dark = false;
                for (int x = 0; x <= picture.width; x++) {
                    boolean now = x < picture.width && picture.dark(x, y);
                    if (now == dark) { runs[4]++; continue; }
                    if (dark && isMark(runs)) checkMark(x - runs[4] - runs[3] - runs[2] / 2f, y, runs);
                    System.arraycopy(runs, 1, runs, 0, 4);
                    runs[4] = 1;
                    dark = now;
                }
            }
        }

        private static boolean isMark(int[] runs) {
            int all = 0;
            for (int run : runs) { if (run == 0) return false; all += run; }
            if (all < 7) return false;
            float module = all / 7f, off = module * 0.6f;
            return Math.abs(runs[0] - module) < off && Math.abs(runs[1] - module) < off && Math.abs(runs[2] - 3 * module) < 3 * off
                && Math.abs(runs[3] - module) < off && Math.abs(runs[4] - module) < off;
        }

        private void checkMark(float x, int y, int[] runs) {
            int across = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
            float[] vertical = middle((int) x, y, 0, 1, across * 2);
            if (vertical == null) return;
            float cy = vertical[0];
            float[] horizontal = middle((int) x, (int) cy, 1, 0, across * 2);
            if (horizontal == null) return;
            float cx = horizontal[0];
            float module = (float) Math.sqrt(vertical[1] * horizontal[1]) / 7;
            for (Mark mark : marks) {
                if (Math.abs(mark.x - cx) > mark.module * 1.5f || Math.abs(mark.y - cy) > mark.module * 1.5f) continue;
                if (module > mark.module * 1.6f || mark.module > module * 1.6f) continue;
                mark.x += (cx - mark.x) / (mark.seen + 1);
                mark.y += (cy - mark.y) / (mark.seen + 1);
                mark.module += (module - mark.module) / (mark.seen + 1);
                mark.seen++;
                return;
            }
            marks.add(new Mark(cx, cy, module));
        }

        /** The middle of the mark on the line through x, y in one direction, and how long the mark is there. */
        private float[] middle(int x, int y, int dx, int dy, int most) {
            if (x < 0 || y < 0 || x >= picture.width || y >= picture.height || !picture.dark(x, y)) return null;
            int[] runs = new int[5];
            int back = run(x, y, -dx, -dy, most, runs, 2, -1), ahead = run(x + dx, y + dy, dx, dy, most, runs, 2, 1);
            if (back < 0 || ahead < 0 || !isMark(runs)) return null;
            float at = (dx != 0 ? x : y) + 1 + ahead - runs[4] - runs[3] - runs[2] / 2f;
            return new float[] {at, runs[0] + runs[1] + runs[2] + runs[3] + runs[4]};
        }

        /** Counts the middle's, the next and the last run from the middle outwards. Returns how far that was, or -1. */
        private int run(int x, int y, int dx, int dy, int most, int[] runs, int first, int step) {
            int far = 0;
            boolean dark = true;
            for (int i = 0, at = first; i < 3; i++, at += step, dark = !dark) {
                while (x >= 0 && y >= 0 && x < picture.width && y < picture.height && picture.dark(x, y) == dark) {
                    runs[at]++;
                    far++;
                    x += dx;
                    y += dy;
                    if (far > most) return -1;
                }
            }
            return far;
        }

        /** Marks that could belong to one code, the likeliest first, each as top left, top right and bottom left. */
        private List<Mark[]> threes() {
            List<Mark[]> out = new ArrayList<>();
            Map<Mark[], Float> odd = new HashMap<>();
            for (int i = 0; i < marks.size(); i++) {
                for (int j = i + 1; j < marks.size(); j++) {
                    for (int k = j + 1; k < marks.size(); k++) {
                        Mark a = marks.get(i), b = marks.get(j), c = marks.get(k);
                        float ab = distance(a, b), bc = distance(b, c), ca = distance(c, a);
                        // The top left one is across from the longest side.
                        Mark[] three = bc >= ab && bc >= ca ? new Mark[] {a, b, c} : ca >= ab ? new Mark[] {b, c, a} : new Mark[] {c, a, b};
                        float right = distance(three[0], three[1]), down = distance(three[0], three[2]), far = distance(three[1], three[2]);
                        float least = Math.min(a.module, Math.min(b.module, c.module)), most = Math.max(a.module, Math.max(b.module, c.module));
                        float shorter = Math.min(right, down), longer = Math.max(right, down);
                        if (most > least * 2.2f || longer > shorter * 2.2f || shorter < least * 9) continue;
                        float corner = Math.abs(right * right + down * down - far * far) / (2 * right * down); // Its cosine.
                        if (corner > 0.75f) continue;
                        float turn = (three[1].x - three[0].x) * (three[2].y - three[0].y) - (three[1].y - three[0].y) * (three[2].x - three[0].x);
                        if (turn < 0) three = new Mark[] {three[0], three[2], three[1]};
                        out.add(three);
                        odd.put(three, most / least + longer / shorter + corner * 2);
                    }
                }
            }
            out.sort((a, b) -> Float.compare(odd.get(a), odd.get(b)));
            return out;
        }

        private static float distance(Mark a, Mark b) { return (float) Math.hypot(a.x - b.x, a.y - b.y); }

        private Code read(Mark[] three) {
            Slant corner = new Slant(three[0], three), right = new Slant(three[1], three), down = new Slant(three[2], three);
            if (corner.score < 0.5f || right.score < 0.5f || down.score < 0.5f) return null;
            // Seen at a slant, modules shrink with the distance. Between two marks their number still follows from
            // the sizes at both ends.
            float across = distance(three[0], three[1]) / (float) Math.sqrt(length(corner.at, 2) * length(right.at, 2));
            float along = distance(three[0], three[2]) / (float) Math.sqrt(length(corner.at, 4) * length(down.at, 4));
            float side = (across + along) / 2 + 7;
            int guess = Math.max(1, Math.min(40, Math.round((side - 17) / 4)));
            // The fourth corner is where the last column, down from one mark, meets the last row, across from the other.
            float[] r = right.at, d = down.at;
            float turn = r[4] * d[3] - r[5] * d[2];
            float far = ((d[0] - r[0]) * d[3] - (d[1] - r[1]) * d[2]) / turn;
            float[] points = {corner.at[0], corner.at[1], r[0], r[1], d[0], d[1], r[0] + r[4] * far, r[1] + r[5] * far};
            if (!(Math.abs(far) < side * 4)) return null;
            Fit best = null;
            int around = guess < 7 ? 1 : 2 + guess / 12;
            for (int version = Math.max(1, guess - around); version <= Math.min(40, guess + around); version++) {
                Fit fit = new Fit(picture, version, points);
                fit.findCorner();
                fit.improve(1);
                if (best == null || fit.score > best.score) best = fit;
            }
            if (best.score < 0.35f) return null;
            best.improve(3);
            String text = QrText.read(best.modules(), best.size);
            return text == null ? null : new Code("qr", text, best.corners());
        }

        private static float length(float[] at, int i) { return (float) Math.hypot(at[i], at[i + 1]); }

        /** How one mark lies in the picture: its middle, a module across and a module down. */
        private final class Slant {
            final float[] at;
            float score;
            private float full;

            Slant(Mark mark, Mark[] three) {
                at = new float[6];
                at[0] = mark.x;
                at[1] = mark.y;
                for (int i = 1; i <= 2; i++) {
                    float dx = three[i].x - three[0].x, dy = three[i].y - three[0].y, far = distance(three[0], three[i]);
                    float module = markAlong(mark, dx / far, dy / far) / 7;
                    if (module == 0) return;
                    at[i * 2] = dx / far * module;
                    at[i * 2 + 1] = dy / far * module;
                }
                for (int y = -3; y <= 3; y++) for (int x = -3; x <= 3; x++) full += Math.abs(darkness(x, y)) / 49;
                full = Math.max(4, full);
                score = match();
                if (score < 0.15f) return;
                float module = (length(at, 2) + length(at, 4)) / 2;
                for (float step = 0.2f; step > 0.02f; step /= 2) {
                    for (int i = 0; i < 6; i++) {
                        float by = module * step * (i < 2 ? 2 : 1), was = at[i];
                        at[i] = was + by;
                        float more = match();
                        at[i] = was - by;
                        float less = match();
                        if (more > score && more >= less) { at[i] = was + by; score = more; }
                        else if (less > score) score = less;
                        else at[i] = was;
                    }
                }
            }

            private float darkness(float x, float y) { return picture.darkness(at[0] + at[2] * x + at[4] * y, at[1] + at[3] * x + at[5] * y); }

            private float match() {
                float sum = 0;
                for (int y = -4; y <= 4; y++) {
                    for (int x = -4; x <= 4; x++) {
                        int ring = Math.max(Math.abs(x), Math.abs(y));
                        float dark = Math.max(-1, Math.min(1, darkness(x, y) / full));
                        sum += ring == 2 || ring == 4 ? -dark : dark;
                    }
                }
                return sum / 81;
            }
        }

        /** How long a mark is in a direction, or 0. */
        private float markAlong(Mark mark, float dx, float dy) {
            float all = 0;
            for (int way = -1; way <= 1; way += 2) {
                boolean dark = true;
                int changes = 0;
                float far = 0;
                for (; changes < 3; far += 0.25f) {
                    if (far > mark.module * 9) return 0;
                    boolean now = picture.darkness(mark.x + way * dx * far, mark.y + way * dy * far) > 0;
                    if (now != dark) { changes++; dark = now; }
                }
                all += far;
            }
            return all;
        }
    }

    /** Lays the grid of one version's modules over the picture. */
    private static final class Fit {
        final Picture picture;
        final int version, size;
        float score;
        private final int[] known; // x, y and 1 for dark or -1 for light, for the modules every code has.
        private final float[] points; // Where four modules of the grid are.
        private final float edge; // The last mark's middle, in modules.
        private float full = 1; // How dark dark is.

        /** {@code points} are the middles of the marks, and where a fourth one would have its middle. */
        Fit(Picture picture, int version, float[] points) {
            this.picture = picture;
            this.version = version;
            size = 17 + version * 4;
            edge = size - 3.5f;
            known = known(version);
            this.points = points.clone();
            float sum = 0;
            float[] grid = grid(points);
            for (int i = 0; i < 64 * 9; i += 3) sum += Math.abs(at(grid, known[i] + 0.5f, known[i + 1] + 0.5f));
            full = Math.max(4, sum / (64 * 3));
            score = score(points, 0, known.length);
        }

        /** From x, y in modules to the picture: the eight numbers of a perspective. */
        private float[] grid(float[] p) {
            // From the unit square to the four points, then scaled and moved so that they are the marks' middles.
            float dx1 = p[2] - p[6], dx2 = p[4] - p[6], dx3 = p[0] - p[2] + p[6] - p[4];
            float dy1 = p[3] - p[7], dy2 = p[5] - p[7], dy3 = p[1] - p[3] + p[7] - p[5];
            float all = dx1 * dy2 - dx2 * dy1;
            float g = (dx3 * dy2 - dx2 * dy3) / all, h = (dx1 * dy3 - dx3 * dy1) / all;
            float a = p[2] - p[0] + g * p[2], b = p[4] - p[0] + h * p[4];
            float d = p[3] - p[1] + g * p[3], e = p[5] - p[1] + h * p[5];
            float s = 1 / (edge - 3.5f), o = -3.5f * s;
            return new float[] {a * s, b * s, p[0] + (a + b) * o, d * s, e * s, p[1] + (d + e) * o, g * s, h * s, 1 + (g + h) * o};
        }

        private float at(float[] m, float x, float y) {
            float w = m[6] * x + m[7] * y + m[8];
            return picture.darkness((m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w);
        }

        /** How well the known modules match, 1 being perfect. */
        private float score(float[] p, int from, int to) {
            float[] grid = grid(p);
            float sum = 0;
            for (int i = from; i < to; i += 3) {
                float dark = at(grid, known[i] + 0.5f, known[i + 1] + 0.5f) / full;
                sum += Math.max(-1, Math.min(1, dark)) * known[i + 2];
            }
            return sum * 3 / (to - from);
        }

        /** Three marks only say roughly how a code is tilted. The small mark near the fourth corner says it exactly. */
        void findCorner() {
            if (version == 1) return;
            float[] trial = points.clone(), best = points;
            float most = -1, reach = 2 + size * 0.06f, s = 1 / (edge - 3.5f);
            float ax = (points[2] - points[0]) * s, ay = (points[3] - points[1]) * s, bx = (points[4] - points[0]) * s, by = (points[5] - points[1]) * s;
            for (float i = -reach; i <= reach; i += 0.6f) {
                for (float j = -reach; j <= reach; j += 0.6f) {
                    trial[6] = points[6] + ax * i + bx * j;
                    trial[7] = points[7] + ay * i + by * j;
                    float now = score(trial, known.length - 25 * 3, known.length) - (Math.abs(i) + Math.abs(j)) * 0.004f;
                    if (now > most) { most = now; best = trial.clone(); }
                }
            }
            System.arraycopy(best, 0, points, 0, 8);
            score = score(points, 0, known.length);
        }

        /** Moves the four points about for as long as that makes the known modules match better. */
        void improve(int rounds) {
            float module = (float) Math.hypot(points[2] - points[0], points[3] - points[1]) / (edge - 3.5f);
            for (int round = 0; round < rounds; round++) {
                for (float step = 0.8f; step > 0.06f; step /= 2) {
                    for (int i = 7; i >= 0; i--) {
                        // The fourth point is a guess, and the others are measured.
                        float by = module * step * (i > 5 ? 1.5f : 0.6f), was = points[i];
                        points[i] = was + by;
                        float more = score(points, 0, known.length);
                        points[i] = was - by;
                        float less = score(points, 0, known.length);
                        if (more > score && more >= less) { points[i] = was + by; score = more; }
                        else if (less > score) score = less;
                        else points[i] = was;
                    }
                }
            }
        }

        boolean[] modules() {
            float[] grid = grid(points);
            boolean[] out = new boolean[size * size];
            for (int y = 0; y < size; y++) {
                for (int x = 0; x < size; x++) {
                    float sum = 2 * at(grid, x + 0.5f, y + 0.5f);
                    sum += at(grid, x + 0.3f, y + 0.5f) + at(grid, x + 0.7f, y + 0.5f) + at(grid, x + 0.5f, y + 0.3f) + at(grid, x + 0.5f, y + 0.7f);
                    out[y * size + x] = sum > 0;
                }
            }
            return out;
        }

        float[] corners() {
            float[] m = grid(points), out = new float[8];
            float[][] ends = {{0, 0}, {size, 0}, {size, size}, {0, size}};
            for (int i = 0; i < 4; i++) {
                float x = ends[i][0], y = ends[i][1], w = m[6] * x + m[7] * y + m[8];
                out[i * 2] = (m[0] * x + m[1] * y + m[2]) / w;
                out[i * 2 + 1] = (m[3] * x + m[4] * y + m[5]) / w;
            }
            return out;
        }

        /** The three marks come first, and the small mark nearest the fourth corner last. */
        private static int[] known(int version) {
            int size = 17 + version * 4;
            List<int[]> out = new ArrayList<>();
            int[][] corners = {{0, 0}, {size - 7, 0}, {0, size - 7}};
            for (int[] corner : corners) {
                for (int y = -1; y <= 7; y++) {
                    for (int x = -1; x <= 7; x++) {
                        // The light edge inside the code, and not the paper around it.
                        int px = corner[0] + x, py = corner[1] + y;
                        if (px < 0 || py < 0 || px >= size || py >= size) continue;
                        int ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
                        out.add(new int[] {px, py, ring == 2 || ring == 4 ? -1 : 1});
                    }
                }
            }
            for (int i = 8; i < size - 8; i++) {
                out.add(new int[] {i, 6, i % 2 == 0 ? 1 : -1});
                out.add(new int[] {6, i, i % 2 == 0 ? 1 : -1});
            }
            int[] places = smallMarks(version);
            for (int cy : places) {
                for (int cx : places) {
                    if (isCorner(cx, cy, size)) continue;
                    for (int y = -2; y <= 2; y++) {
                        for (int x = -2; x <= 2; x++) out.add(new int[] {cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) == 1 ? -1 : 1});
                    }
                }
            }
            int[] flat = new int[out.size() * 3];
            for (int i = 0; i < out.size(); i++) System.arraycopy(out.get(i), 0, flat, i * 3, 3);
            return flat;
        }
    }

    /** Where a version has its small marks, across and down. */
    private static int[] smallMarks(int version) {
        if (version == 1) return new int[0];
        int count = version / 7 + 2, last = 10 + version * 4;
        int step = version == 32 ? 26 : (version * 4 + count * 2 + 1) / (count * 2 - 2) * 2;
        int[] out = new int[count];
        out[0] = 6;
        for (int i = count - 1; i > 0; i--, last -= step) out[i] = last;
        return out;
    }

    /** Whether a small mark would be where a large one is. */
    private static boolean isCorner(int x, int y, int size) { return x == 6 && y == 6 || x == 6 && y == size - 7 || x == size - 7 && y == 6; }

    /** From modules to text. */
    private static final class QrText {
        // For each error correction level (L, M, Q, H) and version: check bytes in a block, and how many blocks.
        private static final int[][] CHECKS = {
            {7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30},
            {10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28},
            {13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30},
            {17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30},
        };
        private static final int[][] BLOCKS = {
            {1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25},
            {1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49},
            {1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68},
            {1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81},
        };
        private static final int[] LEVELS = {1, 0, 3, 2}; // By their number in the code.
        private static final String LETTERS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

        /** The text, or null when these modules aren't a code. */
        static String read(boolean[] modules, int size) {
            int version = (size - 17) / 4, format = format(modules, size);
            if (format < 0) return null;
            int level = LEVELS[format >> 3], mask = format & 7;
            byte[] all = bytes(modules, size, version, mask);
            int blocks = BLOCKS[level][version - 1], checks = CHECKS[level][version - 1];
            int most = version == 1 && level < 2 || version == 2 && level == 0 ? (level == 0 && version == 1 ? 2 : 4) : checks / 2;
            int shorter = all.length / blocks, longFrom = blocks - all.length % blocks;
            byte[] data = new byte[all.length - blocks * checks];
            for (int block = 0, to = 0; block < blocks; block++) {
                int length = shorter + (block >= longFrom ? 1 : 0), own = length - checks;
                byte[] bytes = new byte[length];
                for (int i = 0; i < length; i++) {
                    // The blocks take turns. The longer ones have one more turn before the checks start.
                    bytes[i] = all[i >= own ? data.length + (i - own) * blocks + block
                        : i < shorter - checks ? i * blocks + block : i * blocks + block - longFrom];
                }
                if (!Correction.fix(bytes, checks, most)) return null;
                System.arraycopy(bytes, 0, data, to, own);
                to += own;
            }
            return text(data, version);
        }

        /** The level and the mask, or -1. */
        private static int format(boolean[] m, int size) {
            int first = 0, second = 0;
            for (int i = 0; i < 15; i++) {
                int near = i < 6 ? i : i == 6 ? 7 : i == 7 ? 8 : 0;
                boolean a = i < 8 ? m[near * size + 8] : i == 8 ? m[8 * size + 7] : m[8 * size + 14 - i];
                boolean b = i < 8 ? m[8 * size + size - 1 - i] : m[(size - 15 + i) * size + 8];
                if (a) first |= 1 << i;
                if (b) second |= 1 << i;
            }
            int best = -1, least = 7;
            for (int value = 0; value < 32; value++) {
                int check = value;
                for (int i = 0; i < 10; i++) check = check << 1 ^ (check >> 9) * 0x537;
                int code = (value << 10 | check) ^ 0x5412;
                int wrong = Math.min(Integer.bitCount(first ^ code), 7) + Math.min(Integer.bitCount(second ^ code), 7);
                int nearer = Math.min(Integer.bitCount(first ^ code), Integer.bitCount(second ^ code));
                if (nearer <= 3 && Math.min(wrong, nearer * 2) < least) { least = Math.min(wrong, nearer * 2); best = value; }
            }
            return best;
        }

        private static byte[] bytes(boolean[] m, int size, int version, int mask) {
            boolean[] taken = taken(size, version);
            int free = 0;
            for (boolean t : taken) if (!t) free++;
            byte[] out = new byte[free / 8];
            int bit = 0;
            for (int right = size - 1; right > 0; right -= 2) {
                if (right == 6) right--;
                boolean up = (right + 1 & 2) == 0;
                for (int i = 0; i < size; i++) {
                    int y = up ? size - 1 - i : i;
                    for (int x = right; x > right - 2; x--) {
                        if (taken[y * size + x] || bit >= out.length * 8) continue;
                        if (m[y * size + x] != masked(mask, x, y)) out[bit >> 3] |= (byte) (128 >> (bit & 7));
                        bit++;
                    }
                }
            }
            return out;
        }

        private static boolean masked(int mask, int x, int y) {
            switch (mask) {
                case 0: return (x + y) % 2 == 0;
                case 1: return y % 2 == 0;
                case 2: return x % 3 == 0;
                case 3: return (x + y) % 3 == 0;
                case 4: return (x / 3 + y / 2) % 2 == 0;
                case 5: return x * y % 2 + x * y % 3 == 0;
                case 6: return (x * y % 2 + x * y % 3) % 2 == 0;
                default: return ((x + y) % 2 + x * y % 3) % 2 == 0;
            }
        }

        /** The modules that aren't data. */
        private static boolean[] taken(int size, int version) {
            boolean[] out = new boolean[size * size];
            fill(out, size, 0, 0, 9, 9);
            fill(out, size, size - 8, 0, 8, 9);
            fill(out, size, 0, size - 8, 9, 8);
            fill(out, size, 6, 0, 1, size);
            fill(out, size, 0, 6, size, 1);
            int[] places = smallMarks(version);
            for (int y : places) for (int x : places) if (!isCorner(x, y, size)) fill(out, size, x - 2, y - 2, 5, 5);
            if (version >= 7) {
                fill(out, size, size - 11, 0, 3, 6);
                fill(out, size, 0, size - 11, 6, 3);
            }
            return out;
        }

        private static void fill(boolean[] out, int size, int x, int y, int w, int h) {
            for (int i = y; i < y + h; i++) Arrays.fill(out, i * size + x, i * size + x + w, true);
        }

        private static String text(byte[] data, int version) {
            Bits bits = new Bits(data);
            StringBuilder out = new StringBuilder();
            Charset charset = null;
            int size = version < 10 ? 0 : version < 27 ? 1 : 2;
            try {
                while (bits.left() >= 4) {
                    int mode = bits.take(4);
                    if (mode == 0) break;
                    switch (mode) {
                        case 1: // Digits, three in ten bits.
                            for (int left = bits.take(10 + size * 2); left > 0; left -= 3) {
                                int digits = Math.min(3, left), value = bits.take(digits * 3 + 1);
                                if (value >= (digits == 3 ? 1000 : digits == 2 ? 100 : 10)) return null;
                                for (int unit = digits == 3 ? 100 : digits == 2 ? 10 : 1; unit > 0; unit /= 10) out.append((char) ('0' + value / unit % 10));
                            }
                            break;
                        case 2: // Capitals, two in eleven bits.
                            for (int left = bits.take(9 + size * 2); left > 0; left -= 2) {
                                int value = bits.take(left > 1 ? 11 : 6);
                                if (value >= (left > 1 ? 45 * 45 : 45)) return null;
                                if (left > 1) out.append(LETTERS.charAt(value / 45));
                                out.append(LETTERS.charAt(value % 45));
                            }
                            break;
                        case 4: { // Bytes.
                            byte[] bytes = new byte[bits.take(size == 0 ? 8 : 16)];
                            for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) bits.take(8);
                            out.append(decode(bytes, charset));
                            break;
                        }
                        case 8: { // Kanji, in thirteen bits each.
                            byte[] bytes = new byte[bits.take(8 + size * 2) * 2];
                            for (int i = 0; i < bytes.length; i += 2) {
                                int value = bits.take(13);
                                value = (value / 0xC0 << 8) + value % 0xC0;
                                value += value < 0x1F00 ? 0x8140 : 0xC140;
                                bytes[i] = (byte) (value >> 8);
                                bytes[i + 1] = (byte) value;
                            }
                            out.append(new String(bytes, "Shift_JIS"));
                            break;
                        }
                        case 7: { // The bytes that follow are in another alphabet.
                            int value = bits.take(8);
                            if ((value & 0x80) != 0) value = (value & 0x40) == 0 ? (value & 0x3F) << 8 | bits.take(8) : (value & 0x1F) << 16 | bits.take(16);
                            charset = alphabet(value);
                            break;
                        }
                        case 3: bits.take(16); break; // One of several codes that belong together.
                        case 5: break; // Goods, numbered as in GS1.
                        case 9: bits.take(8); break;
                        default: return null;
                    }
                }
            } catch (IndexOutOfBoundsException | java.io.UnsupportedEncodingException e) {
                return null;
            }
            return out.toString();
        }

        private static Charset alphabet(int number) {
            String name = number == 26 ? "UTF-8" : number == 20 ? "Shift_JIS" : number == 25 ? "UTF-16BE" : number == 28 ? "Big5"
                : number == 29 ? "GB18030" : number == 30 ? "EUC-KR" : number == 27 ? "US-ASCII"
                : number >= 21 && number <= 24 ? "windows-125" + (number == 24 ? 6 : number - 21)
                : number >= 3 && number <= 18 ? "ISO-8859-" + (number - 2) : "ISO-8859-1";
            try { return Charset.forName(name); } catch (IllegalArgumentException e) { return null; }
        }

        /** Most codes hold UTF-8 without saying so. */
        private static String decode(byte[] bytes, Charset charset) {
            if (charset != null) return new String(bytes, charset);
            try {
                return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
            } catch (CharacterCodingException e) {
                return new String(bytes, StandardCharsets.ISO_8859_1);
            }
        }
    }

    private static final class Bits {
        private final byte[] bytes;
        private int at;
        Bits(byte[] bytes) { this.bytes = bytes; }
        int left() { return bytes.length * 8 - at; }
        int take(int count) {
            if (count > left()) throw new IndexOutOfBoundsException();
            int value = 0;
            for (; count > 0; count--, at++) value = value << 1 | bytes[at >> 3] >> (7 - (at & 7)) & 1;
            return value;
        }
    }

    /** Reed-Solomon error correction, as QR codes use it. */
    private static final class Correction {
        private static final int[] POWER = new int[510], LOG = new int[256];
        static {
            for (int i = 0, value = 1; i < 255; i++) {
                POWER[i] = POWER[i + 255] = value;
                LOG[value] = i;
                value <<= 1;
                if (value > 255) value ^= 0x11D;
            }
        }

        private static int times(int a, int b) { return a == 0 || b == 0 ? 0 : POWER[LOG[a] + LOG[b]]; }

        /** Repairs {@code bytes}, whose last {@code checks} are the checks. False when more than {@code most} are wrong. */
        static boolean fix(byte[] bytes, int checks, int most) {
            int[] syndromes = new int[checks];
            boolean good = true;
            for (int i = 0; i < checks; i++) {
                int value = 0;
                for (byte b : bytes) value = times(value, POWER[i]) ^ b & 255;
                syndromes[i] = value;
                good &= value == 0;
            }
            if (good) return true;

            // Berlekamp and Massey's way to the polynomial whose roots say which bytes are wrong.
            int[] where = new int[checks + 1], before = new int[checks + 1];
            where[0] = before[0] = 1;
            int errors = 0, last = 1;
            for (int i = 0, shift = 1; i < checks; i++) {
                int off = syndromes[i];
                for (int j = 1; j <= errors; j++) off ^= times(where[j], syndromes[i - j]);
                if (off == 0) { shift++; continue; }
                int[] was = where.clone();
                int factor = times(off, POWER[255 - LOG[last]]);
                for (int j = shift; j <= checks; j++) where[j] ^= times(factor, before[j - shift]);
                if (errors * 2 > i) { shift++; continue; }
                errors = i + 1 - errors;
                before = was;
                last = off;
                shift = 1;
            }
            if (errors > most) return false;

            // Forney's way to what they should have been.
            int[] size = new int[checks];
            for (int i = 0; i < checks; i++) for (int j = 0; j <= i; j++) size[i] ^= times(syndromes[i - j], where[j]);
            int fixed = 0;
            for (int i = 0; i < bytes.length; i++) {
                int power = bytes.length - 1 - i, inverse = (255 - power) % 255, value = 0, slope = 0, amount = 0;
                for (int j = 0; j <= errors; j++) {
                    int term = times(where[j], POWER[inverse * j % 255]);
                    value ^= term;
                    if (j % 2 == 1) slope ^= term;
                }
                if (value != 0) continue;
                if (slope == 0) return false;
                for (int j = 0; j < checks; j++) amount ^= times(size[j], POWER[inverse * j % 255]);
                bytes[i] ^= (byte) times(amount, POWER[255 - LOG[slope]]);
                fixed++;
            }
            return fixed == errors;
        }
    }

    // ---- EAN and UPC barcodes ----

    /** Reads along many lines across the picture, and believes what several of them agree on. */
    private static final class Bars {
        // How wide a digit's light, dark, light and dark parts are. Digits with the other parity are these backwards.
        private static final int[][] DIGITS = {
            {3, 2, 1, 1}, {2, 2, 2, 1}, {2, 1, 2, 2}, {1, 4, 1, 1}, {1, 1, 3, 2}, {1, 2, 3, 1}, {1, 1, 1, 4}, {1, 3, 1, 2}, {1, 2, 1, 3}, {3, 1, 1, 2},
        };
        // Which of the left six digits are backwards says what the first of the thirteen is.
        private static final int[] FIRST = {0, 11, 13, 14, 19, 25, 28, 21, 22, 26};
        // And in UPC-E, what the check digit is.
        private static final int[] CHECK = {56, 52, 50, 49, 44, 38, 35, 42, 41, 37};
        private static final int[] FILTERS = {1, 3, 5, 8};
        private static final int LINES_THAT_AGREE = 3;
        /** How far the widths of a digit's parts may be off, in modules added up, and on average for a whole code. */
        private static final float WORST_DIGIT = 1.3f, WORST_CODE = 0.6f;
        private static final int QUIET = 5; // Modules of light on both sides. The standards ask for 7 or more.

        private static final class Votes {
            int lines;
            float far;
            final float[] corners = new float[8];
        }

        private final byte[] grey;
        private final int width, height;
        private final Map<String, Votes> votes = new HashMap<>();
        private final float[] shades, clean; // Along one line.
        private int filter;
        private final int[] peaks; // Where it is lightest, darkest, lightest and so on.
        private final float[] starts; // Where the parts around those start, and where the last one ends.
        private final float[] parts = new float[59]; // How long a code's parts are, in modules.

        Bars(byte[] grey, int width, int height) {
            this.grey = grey;
            this.width = width;
            this.height = height;
            int longest = (int) Math.hypot(width, height) + 2; // The longest line.
            shades = new float[longest];
            clean = new float[longest];
            peaks = new int[longest];
            starts = new float[longest + 1];
        }

        /** As the picture is, and then without noise, or with the blur of one of three sizes undone. */
        List<Code> read(int turn) {
            look(0);
            List<Code> found = agreed();
            if (!found.isEmpty()) return found;
            look(FILTERS[turn % FILTERS.length]);
            return agreed();
        }

        private void look(int filter) {
            this.filter = filter;
            int gap = Math.max(4, Math.min(width, height) / 64);
            for (int y = gap / 2; y < height; y += gap) line(0, y, 1, 0);
            for (int x = gap / 2; x < width; x += gap) line(x, 0, 0, 1);
            float slope = (float) Math.sqrt(0.5);
            for (int i = gap; i < width + height; i += gap * 3 / 2) {
                line(Math.max(0, i - height), Math.min(height - 1, i), slope, -slope);
                line(Math.max(0, width - i), Math.max(0, i - width), slope, slope);
            }
        }

        private List<Code> agreed() {
            List<Code> out = new ArrayList<>();
            for (Map.Entry<String, Votes> entry : votes.entrySet()) {
                Votes mine = entry.getValue();
                boolean best = mine.lines >= LINES_THAT_AGREE;
                for (Votes other : votes.values()) if (other != mine && near(mine, other) && other.lines * 4 > mine.lines) best = false;
                if (!best) continue;
                int space = entry.getKey().indexOf(' ');
                out.add(new Code(entry.getKey().substring(0, space), entry.getKey().substring(space + 1), mine.corners));
            }
            return out;
        }

        private static boolean near(Votes a, Votes b) {
            float ax = 0, ay = 0, bx = 0, by = 0;
            for (int i = 0; i < 8; i += 2) { ax += a.corners[i] / 4; ay += a.corners[i + 1] / 4; bx += b.corners[i] / 4; by += b.corners[i + 1] / 4; }
            double wide = Math.hypot(a.corners[0] - a.corners[2], a.corners[1] - a.corners[3]);
            return Math.hypot(ax - bx, ay - by) < wide * 0.6;
        }

        private void line(float x, float y, float dx, float dy) {
            // A few pixels across the line, too, which takes out some noise.
            int wide = filter == 0 ? 1 : 3, length = 0;
            for (float px = x, py = y; px >= 0 && py >= 0 && px < width && py < height; px += dx, py += dy) {
                float sum = 0;
                for (int i = -wide; i <= wide; i++) sum += dx * dy == 0 ? pixel((int) (px - dy * i), (int) (py + dx * i)) : between(px - dy * i, py + dx * i);
                shades[length++] = sum / (wide * 2 + 1);
            }
            if (length < 60) return;
            if (filter > 0) {
                System.arraycopy(shades, 0, clean, 0, length);
                for (int i = 0; i < length; i++) {
                    float before = clean[Math.max(0, i - filter)], after = clean[Math.min(length - 1, i + filter)];
                    shades[i] = filter == 1 ? (before + clean[i] + after) / 3 : clean[i] + (2 * clean[i] - before - after) * 0.6f;
                }
            }
            int count = split(length);
            for (int from = 1; from < count; from += 2) {
                for (int step = -1; step <= 1; step += 2) {
                    String code = ean13(from, step, count);
                    int parts = 59;
                    if (code == null) { code = ean8(from, step, count); parts = 43; }
                    if (code == null) { code = upcE(from, step, count); parts = 33; }
                    if (code == null) continue;
                    float start = starts[step > 0 ? from : from + 1], end = starts[step > 0 ? from + parts : from + 1 - parts];
                    vote(code, x + dx * start, y + dy * start, x + dx * end, y + dy * end);
                }
            }
        }

        private void vote(String code, float x, float y, float endX, float endY) {
            Votes mine = votes.get(code);
            if (mine == null) votes.put(code, mine = new Votes());
            float[] at = mine.corners;
            if (mine.lines++ == 0) { at[0] = x; at[1] = y; at[2] = endX; at[3] = endY; }
            float far = (float) Math.hypot(x - at[0], y - at[1]);
            if (far < mine.far) return;
            mine.far = far;
            at[4] = endX; at[5] = endY; at[6] = x; at[7] = y;
        }

        private int pixel(int x, int y) {
            return grey[Math.max(0, Math.min(height - 1, y)) * width + Math.max(0, Math.min(width - 1, x))] & 255;
        }

        /** Mixes the four pixels around a point. Taking the nearest one would make thin bars uneven. */
        private float between(float x, float y) {
            int left = Math.max(0, Math.min(width - 2, (int) x)), top = Math.max(0, Math.min(height - 2, (int) y)), at = top * width + left;
            float fx = Math.max(0, Math.min(1, x - left)), fy = Math.max(0, Math.min(1, y - top));
            return ((grey[at] & 255) * (1 - fx) + (grey[at + 1] & 255) * fx) * (1 - fy)
                + ((grey[at + width] & 255) * (1 - fx) + (grey[at + width + 1] & 255) * fx) * fy;
        }

        /**
         * Splits the line into light and dark parts, light first, and returns how many. One ends halfway between its
         * peak and the next, so that thin bars count too when they are blurred and only a little darker.
         */
        private int split(int length) {
            int count = 0, at = 0;
            float range = 0;
            boolean light = true;
            for (int i = 1; i < length; i++) {
                float back = light ? shades[at] - shades[i] : shades[i] - shades[at];
                if (back <= 0) { at = i; continue; }
                range *= 0.995f;
                if (back < Math.max(8, range * 0.2f)) continue;
                if (count > 0) range = Math.max(range, Math.abs(shades[at] - shades[peaks[count - 1]]));
                peaks[count++] = at;
                light = !light;
                at = i;
            }
            peaks[count++] = at;
            starts[0] = 0;
            for (int i = 1; i < count; i++) {
                float half = (shades[peaks[i - 1]] + shades[peaks[i]]) / 2;
                int j = peaks[i];
                while (j > peaks[i - 1] + 1 && shades[j - 1] < half == shades[j] < half) j--;
                float before = shades[j - 1], after = shades[j];
                starts[i] = j - 1 + (before == after ? 0.5f : (half - before) / (after - before));
            }
            starts[count] = length - 1;
            return count;
        }

        /**
         * Measures the {@code count} parts from {@code from} on, which together are {@code modules} wide. False when
         * there is no light around them, or the parts in {@code guards}, which are one module each, aren't.
         */
        private boolean measure(int from, int step, int all, int count, int modules, int[] guards) {
            int last = from + step * (count - 1);
            if (last <= 0 || last >= all - 1 || from <= 0 || from >= all - 1) return false;
            float module = Math.abs(starts[step > 0 ? last + 1 : last] - starts[step > 0 ? from : from + 1]) / modules;
            if (module < 0.9f || length(from - step) < QUIET * module || length(last + step) < QUIET * module) return false;
            float dark = 0, light = 0;
            int darks = 0;
            for (int i : guards) {
                if (i % 2 == 0) { dark += length(from + step * i); darks++; } else light += length(from + step * i);
            }
            // Blur and too much ink make every bar wider by as much as they make every gap narrower.
            float wider = (dark / darks - light / (guards.length - darks)) / 2;
            if (Math.abs(wider) > module * 0.7f) return false;
            for (int i = 0; i < count; i++) parts[i] = (length(from + step * i) + (i % 2 == 0 ? -wider : wider)) / module;
            for (int i : guards) if (Math.abs(parts[i] - 1) > 0.65f) return false;
            return true;
        }

        private float length(int part) { return starts[part + 1] - starts[part]; }

        private float off; // How far the digits read so far were from perfect.

        /** The digit in the four parts from {@code at} on, plus 10 if it is backwards, or -1. */
        private int digit(int at, boolean either) {
            float scale = 7 / (parts[at] + parts[at + 1] + parts[at + 2] + parts[at + 3]);
            if (!(scale > 0.65f && scale < 1.5f)) return -1;
            int best = -1;
            float least = WORST_DIGIT, second = 9;
            for (int digit = 0; digit < (either ? 20 : 10); digit++) {
                float sum = 0;
                for (int i = 0; i < 4; i++) sum += Math.abs(parts[at + i] * scale - DIGITS[digit % 10][digit < 10 ? i : 3 - i]);
                if (sum < least) { second = least; least = sum; best = digit; } else if (sum < second) second = sum;
            }
            off += least;
            return second - least < 0.25f ? -1 : best;
        }

        /** Adds {@code count} digits to {@code text}. Returns which are backwards, as bits, or -1. */
        private int digits(StringBuilder text, int at, int count, boolean either) {
            int backwards = 0;
            for (int i = 0; i < count; i++) {
                int digit = digit(at + i * 4, either);
                if (digit < 0) return -1;
                backwards = backwards << 1 | digit / 10;
                text.append((char) ('0' + digit % 10));
            }
            return backwards;
        }

        private static int find(int[] list, int value) {
            for (int i = 0; i < list.length; i++) if (list[i] == value) return i;
            return -1;
        }

        /** Whether the last digit is the right one for the others. */
        private static boolean checks(CharSequence text) {
            int sum = 0;
            for (int i = text.length() - 1, weight = 1; i >= 0; i--, weight = 4 - weight) sum += (text.charAt(i) - '0') * weight;
            return sum % 10 == 0;
        }

        private static final int[] GUARDS_13 = {0, 1, 2, 27, 28, 29, 30, 31, 56, 57, 58}, GUARDS_8 = {0, 1, 2, 19, 20, 21, 22, 23, 40, 41, 42},
            GUARDS_E = {0, 1, 2, 27, 28, 29, 30, 31, 32};

        private String ean13(int from, int step, int count) {
            if (!measure(from, step, count, 59, 95, GUARDS_13)) return null;
            StringBuilder text = new StringBuilder("0");
            off = 0;
            int first = find(FIRST, digits(text, 3, 6, true));
            if (first < 0 || digits(text, 32, 6, false) != 0 || off > WORST_CODE * 12) return null;
            text.setCharAt(0, (char) ('0' + first));
            return checks(text) ? "ean-13 " + text : null;
        }

        private String ean8(int from, int step, int count) {
            if (!measure(from, step, count, 43, 67, GUARDS_8)) return null;
            StringBuilder text = new StringBuilder();
            off = 0;
            if (digits(text, 3, 4, false) != 0 || digits(text, 24, 4, false) != 0 || off > WORST_CODE * 8) return null;
            return checks(text) ? "ean-8 " + text : null;
        }

        private String upcE(int from, int step, int count) {
            if (!measure(from, step, count, 33, 51, GUARDS_E)) return null;
            StringBuilder text = new StringBuilder();
            off = 0;
            int backwards = digits(text, 3, 6, true);
            if (backwards < 0 || off > WORST_CODE * 6) return null;
            int check = find(CHECK, backwards), system = 0;
            if (check < 0) { check = find(CHECK, 63 - backwards); system = 1; }
            if (check < 0) return null;
            // It stands for a longer number with some zeros left out, which is what the check digit is for.
            String d = text.toString();
            char last = d.charAt(5);
            String whole = last <= '2' ? d.substring(0, 2) + last + "0000" + d.substring(2, 5)
                : last == '3' ? d.substring(0, 3) + "00000" + d.substring(3, 5)
                : last == '4' ? d.substring(0, 4) + "00000" + d.charAt(4) : d.substring(0, 5) + "0000" + last;
            return checks(system + whole + check) ? "upc-e " + system + d + check : null;
        }
    }
}
