package dev.venule.services;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;

/**
 * Draws codes as a camera sees them and prints what Codes makes of them: "name", how many were read, how many
 * there were and how many were read as something else. codes.test.ts runs it.
 *
 * <p>qr.txt has a version, a text and the modules of a code on each line, the last two in hexadecimal. The first
 * ones were made by Apple's encoder. The last eight have the ways to write text that it doesn't use and one mask
 * each, and Apple's Vision reads them.
 */
final class CodesTest {
    private static final int WIDTH = 960, HEIGHT = 720;

    private static final class Drawn {
        final String kind, text;
        final boolean[] modules;
        final int across, down;
        final float high; // How many times taller than wide a module is.
        Drawn(String kind, String text, boolean[] modules, int across, float high) {
            this.kind = kind; this.text = text; this.modules = modules; this.across = across; this.high = high;
            down = modules.length / across;
        }
    }

    /** How a code is seen: pixels a module, tilt in degrees, blur in pixels, noise, and how dark and light it is. */
    private static final class Look {
        final double module, tilt, blur, noise, dark, light;
        Look(double module, double tilt, double blur, double noise, double dark, double light) {
            this.module = module; this.tilt = tilt; this.blur = blur; this.noise = noise; this.dark = dark; this.light = light;
        }
    }

    public static void main(String[] args) throws Exception {
        List<Drawn> all = new ArrayList<>(), small = new ArrayList<>();
        for (String line : Files.readAllLines(Paths.get(args[0]))) {
            String[] parts = line.split(" ");
            int version = Integer.parseInt(parts[0]), size = 17 + 4 * version;
            byte[] text = new byte[parts[1].length() / 2];
            for (int i = 0; i < text.length; i++) text[i] = (byte) Integer.parseInt(parts[1].substring(i * 2, i * 2 + 2), 16);
            boolean[] modules = new boolean[size * size];
            for (int i = 0; i < modules.length; i++) modules[i] = (Character.digit(parts[2].charAt(i / 4), 16) >> (3 - i % 4) & 1) == 1;
            Drawn code = new Drawn("qr", new String(text, StandardCharsets.UTF_8), modules, size, 1);
            all.add(code);
            if (version <= 10) small.add(code);
        }
        check("every version and mode", all, new Look(4, 0, 0.3, 1, 30, 220));
        check("tilted by 45 degrees", small, new Look(6, 45, 0.6, 3, 30, 220));
        check("blurred", small, new Look(6, 15, 2.2, 3, 30, 220));
        check("in the dark", small, new Look(6, 15, 0.6, 5, 12, 45));
        check("washed out", small, new Look(6, 15, 0.6, 3, 170, 235));
        check("light on dark", small, new Look(6, 15, 0.6, 3, 220, 30));

        Random random = new Random(1);
        List<Drawn> bars = new ArrayList<>();
        for (int i = 0; i < 24; i++) bars.add(barcode(random, i % 3));
        check("barcodes", bars, new Look(4.5, 15, 0.6, 3, 30, 220));
        check("barcodes tilted by 45 degrees", bars, new Look(5, 45, 0.6, 3, 30, 220));
        check("small barcodes", bars, new Look(2.4, 10, 0.5, 3, 30, 220));
        check("barcodes in the dark", bars, new Look(5, 15, 0.6, 5, 12, 45));

        List<Drawn> nothing = new ArrayList<>();
        for (int i = 0; i < 24; i++) {
            boolean[] stripes = new boolean[120 * 6];
            boolean dark = false;
            for (int x = 0; x < 120; dark = !dark) {
                for (int left = 1 + random.nextInt(4); left > 0 && x < 120; left--, x++) for (int y = 0; y < 6; y++) stripes[y * 120 + x] = dark && (x * 7 + y * 13) % 11 > 1;
            }
            nothing.add(new Drawn("bars", "", stripes, 120, 10));
        }
        check("no code", nothing, new Look(4, 15, 0.6, 3, 30, 220));
    }

    private static void check(String name, List<Drawn> codes, Look look) {
        int[] counts = new int[2];
        java.util.stream.IntStream.range(0, codes.size()).parallel().forEach(i -> {
            Drawn code = codes.get(i);
            byte[] picture = draw(code, look, new Random(i));
            boolean qr = code.kind.equals("qr"), read = false, wrong = false;
            for (int turn = 0; turn < 4 && !read; turn++) {
                for (Codes.Code found : Codes.read(picture, WIDTH, HEIGHT, qr, !qr, turn)) {
                    if (found.kind.equals(code.kind) && found.text.equals(code.text) && isInTheMiddle(found)) read = true; else wrong = true;
                }
            }
            synchronized (counts) {
                if (read) counts[0]++;
                if (wrong) counts[1]++;
            }
        });
        System.out.println(name + "|" + counts[0] + "|" + codes.size() + "|" + counts[1]);
    }

    /** Every code is drawn there, and its middle is where its diagonals cross. A barcode is only as high as the lines that read it. */
    private static boolean isInTheMiddle(Codes.Code found) {
        float[] c = found.corners;
        float ax = c[4] - c[0], ay = c[5] - c[1], bx = c[6] - c[2], by = c[7] - c[3];
        float part = ((c[2] - c[0]) * by - (c[3] - c[1]) * bx) / (ax * by - ay * bx);
        return Math.hypot(c[0] + ax * part - WIDTH / 2.0, c[1] + ay * part - HEIGHT / 2.0) < (found.kind.equals("qr") ? 3 : 60);
    }

    // ---- Drawing ----

    private static byte[] draw(Drawn code, Look look, Random random) {
        double roll = random.nextDouble() * 2 * Math.PI, axis = random.nextDouble() * 2 * Math.PI, tilt = Math.toRadians(look.tilt);
        double ux = Math.cos(axis), uy = Math.sin(axis), c = Math.cos(tilt), s = Math.sin(tilt), cr = Math.cos(roll), sr = Math.sin(roll);
        double[][] turned = {{c + ux * ux * (1 - c), ux * uy * (1 - c)}, {ux * uy * (1 - c), c + uy * uy * (1 - c)}, {-uy * s, ux * s}};
        double[] m = new double[9];
        double far = 1.1 * WIDTH, z = far / look.module;
        for (int i = 0; i < 3; i++) {
            m[i * 3] = turned[i][0] * cr + turned[i][1] * sr;
            m[i * 3 + 1] = -turned[i][0] * sr + turned[i][1] * cr;
        }
        for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) m[i * 3 + j] = m[i * 3 + j] * far + m[6 + j] * (i == 0 ? WIDTH : HEIGHT) / 2;
        m[2] = WIDTH / 2.0 * z;
        m[5] = HEIGHT / 2.0 * z;
        m[8] = z;
        double[] v = {m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4],
            m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5],
            m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]};
        float[] light = new float[WIDTH * HEIGHT];
        for (int y = 0; y < HEIGHT; y++) {
            for (int x = 0; x < WIDTH; x++) {
                double sum = 0;
                for (int part = 0; part < 4; part++) {
                    double px = x + 0.25 + part % 2 * 0.5, py = y + 0.25 + part / 2 * 0.5, w = v[6] * px + v[7] * py + v[8];
                    double across = (v[0] * px + v[1] * py + v[2]) / w + code.across / 2.0;
                    double down = (v[3] * px + v[4] * py + v[5]) / w / code.high + code.down / 2.0, edge = code.kind.equals("qr") ? 4 : 9;
                    if (across < -edge || across > code.across + edge || down < -edge / code.high || down > code.down + edge / code.high) {
                        sum += 0.45 + 0.3 * Math.sin(x * 0.05) * Math.sin(y * 0.04) - (x / 7 * 31 + y / 9 * 17) % 23 / 60.0;
                    } else if (across < 0 || down < 0 || across >= code.across || down >= code.down || !code.modules[(int) down * code.across + (int) across]) {
                        sum += 1;
                    }
                }
                light[y * WIDTH + x] = (float) ((look.dark + (look.light - look.dark) * sum / 4) * (1 - 0.2 * x / WIDTH));
            }
        }
        light = blur(blur(light, look.blur, 1), look.blur, WIDTH);
        byte[] out = new byte[light.length];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Math.max(0, Math.min(255, Math.round(light[i] + random.nextGaussian() * look.noise)));
        return out;
    }

    private static float[] blur(float[] from, double size, int step) {
        int reach = (int) Math.ceil(size * 3);
        float[] out = new float[from.length];
        double all = 0;
        for (int i = -reach; i <= reach; i++) all += Math.exp(-i * i / (2 * size * size));
        for (int i = -reach; i <= reach; i++) {
            float part = (float) (Math.exp(-i * i / (2 * size * size)) / all);
            for (int at = 0; at < from.length; at++) out[at] += part * from[Math.max(0, Math.min(from.length - 1, at + i * step))];
        }
        return out;
    }

    // ---- Barcodes, drawn from their standard ----

    private static final String[] DIGITS = {
        "0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"};
    private static final String[] FIRST = {
        "LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"};

    private static final String[] CHECK = { // Of UPC-E.
        "GGGLLL", "GGLGLL", "GGLLGL", "GGLLLG", "GLGGLL", "GLLGGL", "GLLLGG", "GLGLGL", "GLGLLG", "GLLGLG"};

    private static Drawn barcode(Random random, int kind) {
        StringBuilder digits = new StringBuilder(kind == 2 ? "0" : "");
        while (digits.length() < (kind == 0 ? 12 : 7)) digits.append(random.nextInt(10));
        StringBuilder bars = new StringBuilder("101");
        if (kind == 2) {
            String d = digits.substring(1);
            char last = d.charAt(5);
            String whole = last < '3' ? d.substring(0, 2) + last + "0000" + d.substring(2, 5) : last == '3' ? d.substring(0, 3) + "00000" + d.substring(3, 5)
                : last == '4' ? d.substring(0, 4) + "00000" + d.charAt(4) : d.substring(0, 5) + "0000" + last;
            int check = check("0" + whole);
            for (int i = 0; i < 6; i++) bars.append(digit(d.charAt(i), CHECK[check].charAt(i)));
            digits.append(check);
            bars.append("010101");
        } else {
            digits.append(check(digits));
            int left = kind == 0 ? 6 : 4, from = kind == 0 ? 1 : 0;
            for (int i = 0; i < left; i++) bars.append(digit(digits.charAt(from + i), kind == 0 ? FIRST[digits.charAt(0) - '0'].charAt(i) : 'L'));
            bars.append("01010");
            for (int i = 0; i < left; i++) bars.append(digit(digits.charAt(from + left + i), 'R'));
            bars.append("101");
        }
        boolean[] modules = new boolean[bars.length()];
        for (int i = 0; i < modules.length; i++) modules[i] = bars.charAt(i) == '1';
        return new Drawn(kind == 0 ? "ean-13" : kind == 1 ? "ean-8" : "upc-e", digits.toString(), modules, modules.length, modules.length * 0.6f);
    }

    private static String digit(char digit, char set) {
        String left = DIGITS[digit - '0'], right = left.replace('0', 'x').replace('1', '0').replace('x', '1');
        return set == 'L' ? left : set == 'R' ? right : new StringBuilder(right).reverse().toString();
    }

    private static int check(CharSequence digits) {
        int sum = 0;
        for (int i = digits.length() - 1, weight = 3; i >= 0; i--, weight = 4 - weight) sum += (digits.charAt(i) - '0') * weight;
        return (10 - sum % 10) % 10;
    }
}
