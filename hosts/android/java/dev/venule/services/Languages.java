package dev.venule.services;

import android.app.LocaleManager;
import android.content.ComponentCallbacks;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.res.AssetManager;
import android.content.res.Configuration;
import android.content.res.Resources;
import android.icu.text.Collator;
import android.icu.text.DecimalFormat;
import android.icu.text.DecimalFormatSymbols;
import android.icu.text.NumberFormat;
import android.icu.text.RuleBasedCollator;
import android.icu.text.StringSearch;
import android.icu.util.Currency;
import android.os.Build;
import android.os.Handler;
import android.os.LocaleList;
import android.os.Looper;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.text.StringCharacterIterator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The person's languages, the app's language files, numbers, and text that has to follow a language's own
 * rules. Wire formats: framework/core/languages.blood.
 */
public final class Languages {
    private static final String FOLDER = "languages", SAVED = "venule_languages", CHOSEN = "chosen";

    private static final Handler main = new Handler(Looper.getMainLooper());
    /** One at a time, so that a request sees the language set by the one before it. */
    private static final ExecutorService work = Executors.newSingleThreadExecutor();
    private static final List<Runnable> watchers = new CopyOnWriteArrayList<>();
    private static final List<Runnable> localeWatchers = new CopyOnWriteArrayList<>();
    /** What the app said it is in, or null until it has. */
    private static volatile Locale used;

    private Languages() {}

    /** The language and region to write dates, numbers and names in. Safe on any thread. */
    static Locale locale() {
        Locale chosen = used;
        return chosen == null ? Locale.getDefault() : chosen;
    }

    /** Runs {@code changed} on the main thread whenever {@link #locale} is another one. */
    static void addLocaleWatcher(Runnable changed) { localeWatchers.add(changed); }
    static void removeLocaleWatcher(Runnable changed) { localeWatchers.remove(changed); }

    // ---- The person's languages ----

    /** The language chosen for this app, here or in the phone's settings, or an empty string. */
    private static String chosen(Context app) {
        if (Build.VERSION.SDK_INT >= 33) {
            LocaleList languages = app.getSystemService(LocaleManager.class).getApplicationLocales();
            return languages.isEmpty() ? "" : languages.get(0).toLanguageTag();
        }
        return saved(app).getString(CHOSEN, "");
    }

    private static SharedPreferences saved(Context app) { return app.getSharedPreferences(SAVED, Context.MODE_PRIVATE); }

    private static LocaleList preferred(Context app) {
        if (Build.VERSION.SDK_INT >= 33) return app.getSystemService(LocaleManager.class).getSystemLocales();
        return Resources.getSystem().getConfiguration().getLocales();
    }

    private static List<String> files(Context app) throws IOException {
        List<String> files = new ArrayList<>();
        String[] names = app.getAssets().list(FOLDER);
        Arrays.sort(names);
        for (String name : names) if (name.endsWith(".json")) files.add(name.substring(0, name.length() - 5));
        return files;
    }

    public static void watch(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        String[][] last = new String[1][];
        Runnable send = () -> work.execute(() -> {
            try {
                String[] now = describe(app);
                if (Arrays.equals(now, last[0])) return;
                last[0] = now;
                call.send(now);
            } catch (IOException e) {
                call.fail(e);
            }
        });
        ComponentCallbacks phone = new ComponentCallbacks() {
            @Override public void onConfigurationChanged(Configuration now) { send.run(); }
            @Override public void onLowMemory() {}
        };
        call.onCancel(() -> {
            watchers.remove(send);
            app.unregisterComponentCallbacks(phone);
        });
        watchers.add(send);
        app.registerComponentCallbacks(phone);
        send.run();
    }

    private static String[] describe(Context app) throws IOException {
        LocaleList preferred = preferred(app);
        List<String> files = files(app), values = new ArrayList<>();
        values.add((app.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0 ? "true" : "false");
        values.add(chosen(app));
        values.add(preferred.isEmpty() ? "" : preferred.get(0).getCountry());
        values.add(preferred.toLanguageTags().replace(',', ' '));
        values.add(String.join(" ", files));
        for (String file : files) {
            Locale language = Locale.forLanguageTag(file);
            String name = language.getDisplayName(language);
            int first = name.isEmpty() ? 0 : name.offsetByCodePoints(0, 1);
            values.add(name.substring(0, first).toUpperCase(language) + name.substring(first));
        }
        return values.toArray(new String[0]);
    }

    public static void choose(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        String tag = call.arg(0);
        if (Build.VERSION.SDK_INT >= 33) {
            // Android restarts nothing for this: the manifest says the activity handles a new language itself.
            app.getSystemService(LocaleManager.class).setApplicationLocales(LocaleList.forLanguageTags(tag));
        } else {
            saved(app).edit().putString(CHOSEN, tag).apply();
        }
        for (Runnable watcher : watchers) watcher.run();
        call.reply();
    }

    // ---- Numbers ----

    private static void use(String tag) {
        Locale wanted = Locale.forLanguageTag(tag), phones = Locale.getDefault();
        // The phone's own also carries what the person set about it, such as its digits.
        boolean same = phones.getLanguage().equals(wanted.getLanguage()) && phones.getCountry().equals(wanted.getCountry())
            && (phones.getScript().equals(wanted.getScript()) || phones.getScript().isEmpty() || wanted.getScript().isEmpty());
        Locale next = same ? phones : wanted;
        boolean changed = !next.equals(locale());
        used = next;
        if (changed) main.post(() -> { for (Runnable watcher : localeWatchers) watcher.run(); });
    }

    public static void load(Call call) {
        AssetManager assets = VenuleActivity.context().getApplicationContext().getAssets();
        inTurn(call, () -> {
            use(call.arg(0));
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            List<String> sizes = new ArrayList<>();
            for (int i = 1; i < call.argCount(); i++) {
                int before = body.size();
                try (InputStream file = assets.open(FOLDER + "/" + call.arg(i) + ".json")) {
                    byte[] part = new byte[16384];
                    for (int size = file.read(part); size >= 0; size = file.read(part)) body.write(part, 0, size);
                } catch (IOException e) {
                    call.fail("no language file " + call.arg(i) + ".json");
                    return;
                }
                sizes.add(String.valueOf(body.size() - before));
            }
            Locale locale = locale();
            List<String> values = numbers(locale);
            values.add(String.join(" ", sizes));
            addCurrencies(locale, values);
            call.reply(body.toByteArray(), values.toArray(new String[0]));
        });
    }

    private static List<String> numbers(Locale locale) {
        NumberFormat plain = NumberFormat.getNumberInstance(locale);
        DecimalFormatSymbols signs = DecimalFormatSymbols.getInstance(locale);
        String group = signs.getGroupingSeparatorString();
        // Some languages, such as Spanish, only group from five digits.
        boolean four = !group.isEmpty() && plain.format(1234).contains(group);
        Currency currency = locale.getCountry().isEmpty() ? null : Currency.getInstance(locale);
        return new ArrayList<>(Arrays.asList(
            plain.format(0), signs.getDecimalSeparatorString(), group, signs.getMinusSignString(), four ? "1" : "2",
            pattern(plain), pattern(NumberFormat.getPercentInstance(locale)), signs.getPercentString(),
            pattern(NumberFormat.getCurrencyInstance(locale)), signs.getMonetaryDecimalSeparatorString(),
            signs.getMonetaryGroupingSeparatorString(), currency == null ? "" : currency.getCurrencyCode()));
    }

    private static String pattern(NumberFormat format) {
        return format instanceof DecimalFormat ? ((DecimalFormat) format).toPattern() : "#,##0.###";
    }

    /** Code, sign and number of decimals of every currency that isn't just written as its code with two. */
    private static void addCurrencies(Locale locale, List<String> values) {
        for (Currency currency : Currency.getAvailableCurrencies()) {
            String code = currency.getCurrencyCode(), sign = currency.getSymbol(locale);
            int places = currency.getDefaultFractionDigits();
            if (sign.equals(code) && places == 2) continue;
            values.addAll(Arrays.asList(code, sign, String.valueOf(places)));
        }
    }

    // ---- What the framework says by itself ----

    private static volatile Map<String, String> words = new HashMap<>();

    /** What the app says for {@code name}, such as "page", in its own language, or else {@code english}. Safe on any thread. */
    public static String word(String name, String english) { return words.getOrDefault(name, english); }

    /** Such as "1 of 4". */
    public static String place(int position, int count) {
        return word("place", "{position} of {count}").replace("{position}", String.valueOf(position)).replace("{count}", String.valueOf(count));
    }

    /** The phone's own word, in the app's language, or an empty string. */
    private static String phonesWord(Resources phone, String name) {
        String known;
        switch (name) {
            case "back": known = "back_button_label"; break;
            case "close": known = "close_button_text"; break;
            case "play": known = "lockscreen_transport_play_description"; break;
            case "pause": known = "lockscreen_transport_pause_description"; break;
            case "next": known = "lockscreen_transport_next_description"; break;
            case "previous": known = "lockscreen_transport_prev_description"; break;
            default: return "";
        }
        int id = phone.getIdentifier(known, "string", "android"); // Not every phone has to have them.
        return id == 0 ? "" : phone.getString(id);
    }

    public static void words(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        inTurn(call, () -> {
            Configuration language = new Configuration(app.getResources().getConfiguration());
            language.setLocale(locale());
            Resources phone = app.createConfigurationContext(language).getResources();
            Map<String, String> next = new HashMap<>();
            String[] out = new String[call.argCount() / 2];
            for (int i = 0; i < out.length; i++) {
                String name = call.arg(i * 2), own = call.arg(i * 2 + 1);
                out[i] = own.isEmpty() ? phonesWord(phone, name) : own;
                if (!out[i].isEmpty()) next.put(name, out[i]);
            }
            words = next;
            call.reply(out);
        });
    }

    // ---- Letters, order and search ----

    public static void letters(Call call) {
        boolean upper = call.arg(0).equals("upper");
        if (!upper && !call.arg(0).equals("lower")) { call.fail("unknown case"); return; }
        inTurn(call, () -> {
            Locale locale = locale();
            String[] out = new String[call.argCount() - 1];
            for (int i = 0; i < out.length; i++) {
                String text = call.arg(i + 1);
                out[i] = upper ? android.icu.lang.UCharacter.toUpperCase(locale, text) : text.toLowerCase(locale);
            }
            call.reply(out);
        });
    }

    public static void sort(Call call) {
        inTurn(call, () -> {
            Collator collator = Collator.getInstance(locale());
            if (collator instanceof RuleBasedCollator) ((RuleBasedCollator) collator).setNumericCollation(true);
            Integer[] order = new Integer[call.argCount()];
            for (int i = 0; i < order.length; i++) order[i] = i;
            Arrays.sort(order, (a, b) -> collator.compare(call.arg(a), call.arg(b)));
            String[] out = new String[order.length];
            for (int i = 0; i < out.length; i++) out[i] = String.valueOf(order[i]);
            call.reply(out);
        });
    }

    public static void search(Call call) {
        inTurn(call, () -> {
            RuleBasedCollator collator = (RuleBasedCollator) Collator.getInstance(locale()).clone();
            collator.setStrength(Collator.PRIMARY); // Neither accents nor capitals.
            String query = call.arg(0);
            List<String> out = new ArrayList<>();
            for (int i = 1; i < call.argCount(); i++) {
                String text = call.arg(i);
                int start = 0, end = 0;
                if (!query.isEmpty()) {
                    if (text.isEmpty()) continue;
                    StringSearch search = new StringSearch(query, new StringCharacterIterator(text), collator);
                    start = search.first();
                    if (start == StringSearch.DONE) continue;
                    end = start + search.getMatchLength();
                }
                out.addAll(Arrays.asList(String.valueOf(i - 1), bytes(text, start), bytes(text, end)));
            }
            call.reply(out.toArray(new String[0]));
        });
    }

    private static String bytes(String text, int end) {
        return String.valueOf(text.substring(0, end).getBytes(StandardCharsets.UTF_8).length);
    }

    private static void inTurn(Call call, Call.Work job) {
        work.execute(() -> {
            try { job.run(); } catch (Exception e) { call.fail(e); }
        });
    }
}
