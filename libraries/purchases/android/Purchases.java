package dev.venule.services;

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import com.android.billingclient.api.AcknowledgePurchaseParams;
import com.android.billingclient.api.BillingClient;
import com.android.billingclient.api.BillingClient.BillingResponseCode;
import com.android.billingclient.api.BillingClient.ProductType;
import com.android.billingclient.api.BillingClientStateListener;
import com.android.billingclient.api.BillingFlowParams;
import com.android.billingclient.api.BillingFlowParams.ProductDetailsParams.SubscriptionProductReplacementParams;
import com.android.billingclient.api.BillingResult;
import com.android.billingclient.api.ConsumeParams;
import com.android.billingclient.api.PendingPurchasesParams;
import com.android.billingclient.api.ProductDetails;
import com.android.billingclient.api.Purchase;
import com.android.billingclient.api.QueryProductDetailsParams;
import com.android.billingclient.api.QueryPurchasesParams;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.IntConsumer;

/** Purchases with Google Play Billing. Wire formats: purchases.blood. Everything here is on the main thread. */
public final class Purchases {
    private static final String TAG = "VenulePurchases";

    /** What is to be done with a list from Google, or null and why there is none. */
    private interface Found<T> { void got(List<T> all, int why); }

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static BillingClient client;
    private static boolean connecting;
    private static final List<IntConsumer> waiting = new ArrayList<>();

    private static final Map<String, ProductDetails> known = new HashMap<>();
    private static Call buying;

    /** Everyone who watches, and what they were last told. */
    private static final Map<Call, List<String>> watchers = new LinkedHashMap<>();
    private static boolean listening, looking, lookAgain;
    private static List<Found<String>> afterLook = new ArrayList<>();
    /** By product, for a subscription that is to be replaced. */
    private static final Map<String, String> tokens = new HashMap<>();

    private Purchases() {}

    // ---- Google's service ----

    /** Calls {@code then} with OK once Google can be asked, or with why not. Later it connects again by itself. */
    private static void connect(IntConsumer then) {
        if (client == null) {
            client = BillingClient.newBuilder(VenuleActivity.context().getApplicationContext())
                .setListener((result, purchases) -> main.post(() -> bought(result, purchases)))
                .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().enablePrepaidPlans().build())
                .enableAutoServiceReconnection().build();
        }
        if (client.isReady()) { then.accept(BillingResponseCode.OK); return; }
        waiting.add(then);
        if (connecting) return;
        connecting = true;
        client.startConnection(new BillingClientStateListener() {
            @Override public void onBillingSetupFinished(BillingResult result) { main.post(() -> connected(code(result))); }
            @Override public void onBillingServiceDisconnected() { main.post(() -> connected(BillingResponseCode.SERVICE_DISCONNECTED)); }
        });
    }

    private static void connected(int why) {
        connecting = false;
        List<IntConsumer> all = new ArrayList<>(waiting);
        waiting.clear();
        for (IntConsumer then : all) then.accept(why);
    }

    private static int code(BillingResult result) {
        int code = result.getResponseCode();
        if (code != BillingResponseCode.OK && code != BillingResponseCode.USER_CANCELED) Log.w(TAG, result.toString());
        return code;
    }

    private static String reason(int code) {
        switch (code) {
            case BillingResponseCode.USER_CANCELED: return "cancelled";
            case BillingResponseCode.NETWORK_ERROR:
            case BillingResponseCode.SERVICE_DISCONNECTED:
            case BillingResponseCode.SERVICE_TIMEOUT:
            case BillingResponseCode.SERVICE_UNAVAILABLE: return "unreachable";
            case BillingResponseCode.FEATURE_NOT_SUPPORTED:
            case BillingResponseCode.BILLING_UNAVAILABLE: return "unavailable";
            case BillingResponseCode.ITEM_UNAVAILABLE: return "not for sale";
            case BillingResponseCode.ITEM_ALREADY_OWNED: return "already owned";
            default: return "refused";
        }
    }

    // ---- What is for sale ----

    public static void products(Call call) {
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < call.argCount(); i++) ids.add(call.arg(i));
        look(ids, why -> {
            if (why != BillingResponseCode.OK) { call.fail(reason(why)); return; }
            List<String> values = new ArrayList<>();
            for (String id : ids) if (known.containsKey(id)) describe(known.get(id), values);
            call.reply(values.toArray(new String[0]));
        });
    }

    /** Finds out about products, which Google keeps apart by kind. */
    private static void look(List<String> ids, IntConsumer then) {
        if (ids.isEmpty()) { then.accept(BillingResponseCode.OK); return; }
        connect(ready -> {
            if (ready != BillingResponseCode.OK) { then.accept(ready); return; }
            look(ids, ProductType.INAPP, once -> {
                if (once != BillingResponseCode.OK) then.accept(once); else look(ids, ProductType.SUBS, then);
            });
        });
    }

    private static void look(List<String> ids, String kind, IntConsumer then) {
        List<QueryProductDetailsParams.Product> asked = new ArrayList<>();
        for (String id : ids) asked.add(QueryProductDetailsParams.Product.newBuilder().setProductId(id).setProductType(kind).build());
        client.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(asked).build(), (result, found) -> main.post(() -> {
            int why = code(result);
            if (why == BillingResponseCode.OK) for (ProductDetails one : found.getProductDetailsList()) known.put(one.getProductId(), one);
            then.accept(why);
        }));
    }

    /** The first base plan of a subscription, with the first offer for it. Google only lists those the person can have. */
    private static ProductDetails.SubscriptionOfferDetails plan(ProductDetails product) {
        List<ProductDetails.SubscriptionOfferDetails> all = product.getSubscriptionOfferDetails();
        if (all == null) return null;
        ProductDetails.SubscriptionOfferDetails base = null;
        for (ProductDetails.SubscriptionOfferDetails one : all) if (base == null && one.getOfferId() == null) base = one;
        if (base == null) return all.isEmpty() ? null : all.get(0);
        for (ProductDetails.SubscriptionOfferDetails one : all) {
            if (one.getOfferId() != null && one.getBasePlanId().equals(base.getBasePlanId())) return one;
        }
        return base;
    }

    private static void describe(ProductDetails product, List<String> out) {
        String price, currency, period = "";
        long micros;
        String[] offer = {"", "", "", ""};
        if (product.getProductType().equals(ProductType.SUBS)) {
            ProductDetails.SubscriptionOfferDetails plan = plan(product);
            if (plan == null) return;
            List<ProductDetails.PricingPhase> phases = plan.getPricingPhases().getPricingPhaseList();
            ProductDetails.PricingPhase first = phases.get(0), last = phases.get(phases.size() - 1);
            price = last.getFormattedPrice();
            micros = last.getPriceAmountMicros();
            currency = last.getPriceCurrencyCode();
            period = last.getBillingPeriod();
            if (phases.size() > 1) {
                offer = new String[] {
                    first.getFormattedPrice(), String.valueOf(first.getPriceAmountMicros()), first.getBillingPeriod(), String.valueOf(first.getBillingCycleCount()),
                };
            }
        } else {
            ProductDetails.OneTimePurchaseOfferDetails once = product.getOneTimePurchaseOfferDetails();
            if (once == null) return;
            price = once.getFormattedPrice();
            micros = once.getPriceAmountMicros();
            currency = once.getPriceCurrencyCode();
        }
        Collections.addAll(out, product.getProductId(), product.getName(), product.getDescription(), price, String.valueOf(micros), currency, period);
        Collections.addAll(out, offer);
    }

    // ---- Buying ----

    public static void buy(Call call) {
        if (buying != null && buying.isOpen()) { call.fail("busy"); return; }
        String product = call.arg(0), account = call.arg(1), replaced = call.arg(2);
        try {
            if (!account.isEmpty() && !UUID.fromString(account).toString().equalsIgnoreCase(account)) throw new IllegalArgumentException();
        } catch (IllegalArgumentException e) {
            call.fail("bad account");
            return;
        }
        buying = call;
        // Prices and offers may have changed since the app asked, and an old one can't be bought.
        look(Collections.singletonList(product), why -> {
            if (why != BillingResponseCode.OK) { call.fail(reason(why)); return; }
            if (!known.containsKey(product)) { call.fail("not for sale"); return; }
            if (replaced.isEmpty()) { open(call, known.get(product), account, "", null); return; }
            owned((values, failed) -> {
                if (values == null) call.fail(reason(failed)); else open(call, known.get(product), account, replaced, tokens.get(replaced));
            });
        });
    }

    private static void open(Call call, ProductDetails product, String account, String replaced, String token) {
        Activity activity = VenuleActivity.current();
        if (!call.isOpen()) return;
        if (activity == null) { call.fail("unavailable"); return; }
        BillingFlowParams.ProductDetailsParams.Builder item = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(product);
        if (product.getProductType().equals(ProductType.SUBS)) {
            ProductDetails.SubscriptionOfferDetails plan = plan(product);
            if (plan == null) { call.fail("not for sale"); return; }
            item.setOfferToken(plan.getOfferToken());
        } else if (product.getOneTimePurchaseOfferDetails() != null && product.getOneTimePurchaseOfferDetails().getOfferToken() != null) {
            item.setOfferToken(product.getOneTimePurchaseOfferDetails().getOfferToken());
        }
        BillingFlowParams.Builder flow = BillingFlowParams.newBuilder();
        if (token != null) { // Now, with what is left of the old one counted towards the new one, as Apple does.
            item.setSubscriptionProductReplacementParams(SubscriptionProductReplacementParams.newBuilder().setOldProductId(replaced)
                .setReplacementMode(SubscriptionProductReplacementParams.ReplacementMode.WITH_TIME_PRORATION).build());
            flow.setSubscriptionUpdateParams(BillingFlowParams.SubscriptionUpdateParams.newBuilder().setOldPurchaseToken(token).build());
        }
        if (!account.isEmpty()) flow.setObfuscatedAccountId(account);
        int why = code(client.launchBillingFlow(activity, flow.setProductDetailsParamsList(Collections.singletonList(item.build())).build()));
        if (why != BillingResponseCode.OK) closed(call, why);
    }

    /** The sheet has closed, or something was bought elsewhere. */
    private static void bought(BillingResult result, List<Purchase> purchases) {
        Call call = buying;
        buying = null;
        int why = code(result);
        if (why != BillingResponseCode.OK) { closed(call, why); return; }
        boolean paid = false;
        if (purchases != null) for (Purchase one : purchases) paid |= one.getPurchaseState() == Purchase.PurchaseState.PURCHASED;
        String outcome = paid ? "bought" : "pending";
        owned((values, failed) -> { if (call != null) call.reply(outcome); });
    }

    private static void closed(Call call, int why) {
        if (why == BillingResponseCode.ITEM_ALREADY_OWNED) owned((values, failed) -> {}); // Then the app should know, too.
        if (call != null) call.fail(reason(why));
    }

    public static void finish(Call call) {
        String token = call.arg(0);
        IntConsumer done = why -> {
            // One that isn't owned was used up before.
            if (why != BillingResponseCode.OK && why != BillingResponseCode.ITEM_NOT_OWNED) { call.fail(reason(why)); return; }
            owned((values, failed) -> call.reply());
        };
        connect(ready -> {
            if (ready != BillingResponseCode.OK) { call.fail(reason(ready)); return; }
            if (call.arg(1).equals("use up")) {
                client.consumeAsync(ConsumeParams.newBuilder().setPurchaseToken(token).build(), (result, same) -> main.post(() -> done.accept(code(result))));
            } else {
                client.acknowledgePurchase(AcknowledgePurchaseParams.newBuilder().setPurchaseToken(token).build(), result -> main.post(() -> done.accept(code(result))));
            }
        });
    }

    public static void manage(Call call) {
        Activity activity = VenuleActivity.current();
        activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/account/subscriptions?package=" + activity.getPackageName())));
        call.reply();
    }

    // ---- What is owned ----

    public static void watch(Call call) {
        watchers.put(call, null);
        call.onCancel(() -> watchers.remove(call));
        listen();
        owned((values, why) -> {
            if (values != null || why != BillingResponseCode.BILLING_UNAVAILABLE && why != BillingResponseCode.FEATURE_NOT_SUPPORTED) return;
            watchers.remove(call);
            call.fail("unavailable"); // Otherwise it goes on, and asks again when the app is next seen.
        });
    }

    public static void restore(Call call) {
        owned((values, why) -> { if (values == null) call.fail(reason(why)); else call.reply(values.toArray(new String[0])); });
    }

    /** Google doesn't say when something is refunded, ends or is bought elsewhere, so this looks whenever the app is back. */
    private static void listen() {
        Context app = VenuleActivity.context().getApplicationContext();
        if (listening || !(app instanceof Application)) return;
        listening = true;
        ((Application) app).registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
            @Override public void onActivityResumed(Activity activity) { if (activity instanceof VenuleActivity && !watchers.isEmpty()) owned((values, why) -> {}); }
            @Override public void onActivityCreated(Activity activity, Bundle saved) {}
            @Override public void onActivityStarted(Activity activity) {}
            @Override public void onActivityPaused(Activity activity) {}
            @Override public void onActivityStopped(Activity activity) {}
            @Override public void onActivitySaveInstanceState(Activity activity, Bundle out) {}
            @Override public void onActivityDestroyed(Activity activity) {}
        });
    }

    /** Looks for what is owned and tells those who watch, then {@code then}. One look at a time, each as new as its asking. */
    private static void owned(Found<String> then) {
        afterLook.add(then);
        if (looking) { lookAgain = true; return; }
        looking = true;
        List<Found<String>> after = afterLook;
        afterLook = new ArrayList<>();
        purchases(ProductType.INAPP, (once, why) -> {
            if (once == null) { looked(after, null, why); return; }
            purchases(ProductType.SUBS, (subscriptions, failed) -> looked(after, subscriptions == null ? null : values(once, subscriptions), failed));
        });
    }

    private static void looked(List<Found<String>> after, List<String> values, int why) {
        looking = false;
        if (values != null) {
            for (Map.Entry<Call, List<String>> one : new ArrayList<>(watchers.entrySet())) {
                if (values.equals(one.getValue())) continue;
                watchers.put(one.getKey(), values);
                one.getKey().send(values.toArray(new String[0]));
            }
        }
        for (Found<String> then : after) then.got(values, why);
        if (looking || !lookAgain) return;
        lookAgain = false;
        owned((again, failed) -> {});
    }

    private static void purchases(String kind, Found<Purchase> then) {
        connect(ready -> {
            if (ready != BillingResponseCode.OK) { then.got(null, ready); return; }
            QueryPurchasesParams.Builder asked = QueryPurchasesParams.newBuilder().setProductType(kind);
            if (kind.equals(ProductType.SUBS)) asked.includeSuspendedSubscriptions(true);
            client.queryPurchasesAsync(asked.build(), (result, found) -> main.post(() -> {
                int why = code(result);
                then.got(why == BillingResponseCode.OK ? found : null, why);
            }));
        });
    }

    static List<String> values(List<Purchase> once, List<Purchase> subscriptions) {
        List<String> suspended = new ArrayList<>(), purchases = new ArrayList<>();
        tokens.clear();
        for (List<Purchase> all : Arrays.asList(once, subscriptions)) {
            List<Purchase> sorted = new ArrayList<>(all);
            sorted.sort((a, b) -> Long.compare(a.getPurchaseTime(), b.getPurchaseTime()));
            for (Purchase one : sorted) {
                if (one.getPurchaseState() != Purchase.PurchaseState.PURCHASED) continue; // Not paid yet.
                for (Purchase.Product item : one.getProductsList()) {
                    String product = item.getProductId(), token = one.getPurchaseToken();
                    if (one.isSuspended()) { suspended.add(product); continue; }
                    tokens.put(product, token);
                    Boolean said = item.isAutoRenewing(); // Null from an older Play Store.
                    boolean renews = said != null ? said : one.isAutoRenewing();
                    Collections.addAll(purchases, token, product, token, String.valueOf(item.getQuantity()), String.valueOf(one.isAcknowledged()),
                        String.valueOf(one.getPurchaseTime()), "false", all == once ? "" : renews ? "renews" : "ends", "");
                }
            }
        }
        Collections.sort(suspended);
        List<String> out = new ArrayList<>();
        out.add(String.valueOf(suspended.size()));
        out.addAll(suspended);
        out.addAll(purchases);
        return out;
    }
}
